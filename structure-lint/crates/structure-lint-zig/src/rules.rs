use crate::extract::{ZigStruct, ZigTypeEdge, ZigTypeKind, ZigTypeShape};
use crate::loader::{LoadedZigFile, LoadedZigWorkspace};
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::{BTreeMap, BTreeSet};
use structure_lint_core::config::Config;
use structure_lint_core::model::{Finding, plural, scoped_key};
use structure_lint_core::rules::Language;

struct StructInfo<'a> {
    file_idx: usize,
    def: &'a ZigStruct,
}

struct WorkspaceIndex<'a> {
    structs_by_file_name: FxHashMap<(usize, &'a str), StructInfo<'a>>,
    pub_vars_by_file_name: FxHashMap<(usize, &'a str), u32>,
    callable_types: FxHashSet<(usize, String)>,
}

type ZigTypeId<'a> = (usize, &'a str);
type TangleEdgeMap<'a> = BTreeMap<(ZigTypeId<'a>, ZigTypeId<'a>), (usize, u32)>;

pub fn run_zig_rules(ws: &LoadedZigWorkspace, config: &Config) -> Vec<Finding> {
    let index = build_workspace_index(ws);
    let mut findings = Vec::new();
    run_tangle(ws, &index, &mut findings);
    run_field_leak(ws, &index, config, &mut findings);
    run_shared_state(ws, &index, config, &mut findings);
    run_shallow_module(ws, config, &mut findings);
    run_wide_injection(ws, config, &mut findings);
    run_duplicate_type(ws, config, &mut findings);
    findings
}

fn build_workspace_index(ws: &LoadedZigWorkspace) -> WorkspaceIndex<'_> {
    let mut structs_by_file_name = FxHashMap::default();
    let mut pub_vars_by_file_name = FxHashMap::default();
    let mut callable_types: FxHashSet<(usize, String)> = FxHashSet::default();

    for (fidx, file) in ws.files.iter().enumerate() {
        index_file_decls(
            fidx,
            file,
            &mut structs_by_file_name,
            &mut pub_vars_by_file_name,
            &mut callable_types,
        );
    }

    propagate_callable_aliases(ws, &mut callable_types);

    WorkspaceIndex {
        structs_by_file_name,
        pub_vars_by_file_name,
        callable_types,
    }
}

fn index_file_decls<'a>(
    fidx: usize,
    file: &'a LoadedZigFile,
    structs_by_file_name: &mut FxHashMap<(usize, &'a str), StructInfo<'a>>,
    pub_vars_by_file_name: &mut FxHashMap<(usize, &'a str), u32>,
    callable_types: &mut FxHashSet<(usize, String)>,
) {
    for st in &file.facts.structs {
        structs_by_file_name.insert(
            (fidx, st.name.as_str()),
            StructInfo {
                file_idx: fidx,
                def: st,
            },
        );
        if is_callback_only_struct(st) {
            callable_types.insert((fidx, st.name.clone()));
        }
    }
    for pv in &file.facts.pub_vars {
        pub_vars_by_file_name.insert((fidx, pv.name.as_str()), pv.line);
    }
    for (alias, tref) in &file.facts.type_aliases {
        if tref.is_callable {
            callable_types.insert((fidx, alias.clone()));
        }
    }
}

fn is_callback_only_struct(st: &ZigStruct) -> bool {
    !st.is_ffi
        && !st.fields.is_empty()
        && st
            .fields
            .iter()
            .all(|f| f.type_ref.as_ref().is_some_and(|t| t.is_callable))
}

fn propagate_callable_aliases(
    ws: &LoadedZigWorkspace,
    callable_types: &mut FxHashSet<(usize, String)>,
) {
    loop {
        let mut changed = false;
        for (fidx, file) in ws.files.iter().enumerate() {
            changed |= propagate_file_callable_aliases(ws, fidx, file, callable_types);
        }
        if !changed {
            break;
        }
    }
}

fn propagate_file_callable_aliases(
    ws: &LoadedZigWorkspace,
    fidx: usize,
    file: &LoadedZigFile,
    callable_types: &mut FxHashSet<(usize, String)>,
) -> bool {
    let mut changed = false;
    for (alias, tref) in &file.facts.type_aliases {
        if callable_types.contains(&(fidx, alias.clone())) {
            continue;
        }
        let Some((target_file, target_name)) =
            resolve_type_target(ws, fidx, tref.pkg_alias.as_deref(), &tref.name)
        else {
            continue;
        };
        if callable_types.contains(&(target_file, target_name)) {
            callable_types.insert((fidx, alias.clone()));
            changed = true;
        }
    }
    changed
}

fn resolve_type_target(
    ws: &LoadedZigWorkspace,
    from_file: usize,
    pkg_alias: Option<&str>,
    type_name: &str,
) -> Option<(usize, String)> {
    let bindings = &ws.bindings[from_file];
    if let Some(alias) = pkg_alias {
        let &target_file = bindings.module_bindings.get(alias)?;
        return Some((target_file, type_name.to_string()));
    }
    if let Some((target_file, member)) = bindings.member_bindings.get(type_name) {
        return Some((*target_file, member.clone()));
    }
    if let Some(&target_file) = bindings.module_bindings.get(type_name) {
        return Some((
            target_file,
            ws.files[target_file].facts.file_struct_name.clone(),
        ));
    }
    Some((from_file, type_name.to_string()))
}

fn run_tangle(ws: &LoadedZigWorkspace, index: &WorkspaceIndex<'_>, out: &mut Vec<Finding>) {
    let mut edges: TangleEdgeMap<'_> = BTreeMap::new();
    for (fidx, file) in ws.files.iter().enumerate() {
        collect_file_tangle_edges(ws, index, fidx, file, &mut edges);
    }

    let mut emitted: BTreeSet<(ZigTypeId<'_>, ZigTypeId<'_>)> = BTreeSet::new();
    for (&(a, b), &(a_file, a_line)) in &edges {
        let Some(&(b_file, b_line)) = edges.get(&(b, a)) else {
            continue;
        };
        emit_tangle_pair(
            ws,
            a,
            b,
            (a_file, a_line),
            (b_file, b_line),
            &mut emitted,
            out,
        );
    }
}

fn collect_file_tangle_edges<'a>(
    ws: &'a LoadedZigWorkspace,
    index: &WorkspaceIndex<'a>,
    fidx: usize,
    file: &'a LoadedZigFile,
    edges: &mut TangleEdgeMap<'a>,
) {
    for edge in &file.facts.type_edges {
        record_tangle_edge(ws, index, fidx, edge, edges);
    }
}

fn record_tangle_edge<'a>(
    ws: &'a LoadedZigWorkspace,
    index: &WorkspaceIndex<'a>,
    fidx: usize,
    edge: &'a ZigTypeEdge,
    edges: &mut TangleEdgeMap<'a>,
) {
    let Some(src_info) = index
        .structs_by_file_name
        .get(&(fidx, edge.from_type.as_str()))
    else {
        return;
    };
    let Some((dst_file, dst_name)) =
        resolve_type_target(ws, fidx, edge.to_pkg.as_deref(), &edge.to_type)
    else {
        return;
    };
    let Some(dst_info) = index
        .structs_by_file_name
        .get(&(dst_file, dst_name.as_str()))
    else {
        return;
    };
    if src_info.file_idx == dst_info.file_idx {
        return;
    }
    if let Some(method) = &edge.called_method
        && dst_info.def.constructor_methods.contains(method)
    {
        return;
    }
    let from_id = (src_info.file_idx, src_info.def.name.as_str());
    let to_id = (dst_info.file_idx, dst_info.def.name.as_str());
    edges
        .entry((from_id, to_id))
        .and_modify(|existing| *existing = (*existing).min((fidx, edge.line)))
        .or_insert((fidx, edge.line));
}

fn emit_tangle_pair<'a>(
    ws: &'a LoadedZigWorkspace,
    a: ZigTypeId<'a>,
    b: ZigTypeId<'a>,
    a_loc: (usize, u32),
    b_loc: (usize, u32),
    emitted: &mut BTreeSet<(ZigTypeId<'a>, ZigTypeId<'a>)>,
    out: &mut Vec<Finding>,
) {
    let a_path = ws.files[a.0].rel_path.as_str();
    let b_path = ws.files[b.0].rel_path.as_str();
    let (first, second, f1, l1, f2, l2) = if (a_path, a.1) <= (b_path, b.1) {
        (a, b, a_loc.0, a_loc.1, b_loc.0, b_loc.1)
    } else {
        (b, a, b_loc.0, b_loc.1, a_loc.0, a_loc.1)
    };
    if !emitted.insert((first, second)) {
        return;
    }
    let first_path = &ws.files[first.0].rel_path;
    let second_path = &ws.files[second.0].rel_path;
    out.push(Finding {
        rule: "tangle".to_string(),
        language: Language::Zig,
        key: scoped_key(
            Language::Zig,
            "",
            format!("{first_path}#{} ~ {second_path}#{}", first.1, second.1),
        ),
        measure: 1,
        unit: "pair".to_string(),
        title: format!("`{}` and `{}` know each other", first.1, second.1),
        at: format!("{}:{}", ws.files[f1].rel_path, l1),
        notes: vec![
            format!(
                "{}:{}: {} uses {}",
                ws.files[f1].rel_path, l1, first.1, second.1
            ),
            format!(
                "{}:{}: {} uses {}",
                ws.files[f2].rel_path, l2, second.1, first.1
            ),
        ],
        body: vec![format!(
            "{} ({first_path}) ◀━━▶ {} ({second_path})",
            first.1, second.1
        )],
    });
}

type FieldLeakKey<'a> = (usize, &'a str, &'a str);

fn run_field_leak(
    ws: &LoadedZigWorkspace,
    index: &WorkspaceIndex<'_>,
    config: &Config,
    out: &mut Vec<Finding>,
) {
    let min_users = usize::try_from(config.rule_limit("field-leak", "minUsers")).expect("fits");
    let mut writers: BTreeMap<FieldLeakKey<'_>, BTreeMap<usize, u32>> = BTreeMap::new();

    for (fidx, file) in ws.files.iter().enumerate() {
        collect_file_field_writes(ws, index, fidx, file, &mut writers);
    }

    for ((owner_file, st_name, field_name), file_lines) in writers {
        if file_lines.len() < min_users {
            continue;
        }
        emit_field_leak(ws, owner_file, st_name, field_name, &file_lines, out);
    }
}

fn collect_file_field_writes<'a>(
    ws: &'a LoadedZigWorkspace,
    index: &WorkspaceIndex<'a>,
    fidx: usize,
    file: &'a LoadedZigFile,
    writers: &mut BTreeMap<FieldLeakKey<'a>, BTreeMap<usize, u32>>,
) {
    for write in &file.facts.field_writes {
        record_single_field_write(ws, index, fidx, write, writers);
    }
}

fn record_single_field_write<'a>(
    ws: &'a LoadedZigWorkspace,
    index: &WorkspaceIndex<'a>,
    fidx: usize,
    write: &crate::extract::ZigFieldWrite,
    writers: &mut BTreeMap<FieldLeakKey<'a>, BTreeMap<usize, u32>>,
) {
    let Some((target_file, target_name)) =
        resolve_type_target(ws, fidx, write.target_pkg.as_deref(), &write.target_type)
    else {
        return;
    };
    let Some(st_info) = index
        .structs_by_file_name
        .get(&(target_file, target_name.as_str()))
    else {
        return;
    };
    if st_info.file_idx == fidx || st_info.def.is_ffi || !st_info.def.has_methods {
        return;
    }
    let Some(field) = st_info
        .def
        .fields
        .iter()
        .find(|f| f.name == write.field_name)
    else {
        return;
    };
    if is_callable_field(ws, index, target_file, field) {
        return;
    }
    writers
        .entry((
            st_info.file_idx,
            st_info.def.name.as_str(),
            field.name.as_str(),
        ))
        .or_default()
        .entry(fidx)
        .and_modify(|existing| *existing = (*existing).min(write.line))
        .or_insert(write.line);
}

fn is_callable_field(
    ws: &LoadedZigWorkspace,
    index: &WorkspaceIndex<'_>,
    owner_file: usize,
    field: &crate::extract::ZigField,
) -> bool {
    let Some(tref) = &field.type_ref else {
        return false;
    };
    if tref.is_callable {
        return true;
    }
    let Some((tfile, tname)) =
        resolve_type_target(ws, owner_file, tref.pkg_alias.as_deref(), &tref.name)
    else {
        return false;
    };
    index.callable_types.contains(&(tfile, tname))
}

fn emit_field_leak(
    ws: &LoadedZigWorkspace,
    owner_file: usize,
    st_name: &str,
    field_name: &str,
    file_lines: &BTreeMap<usize, u32>,
    out: &mut Vec<Finding>,
) {
    let owner_path = &ws.files[owner_file].rel_path;
    let (&first_writer, &first_line) = file_lines.iter().next().expect("non-empty");
    let notes: Vec<String> = file_lines
        .iter()
        .map(|(&wf, &wl)| format!("written in {}:{}", ws.files[wf].rel_path, wl))
        .collect();
    out.push(Finding {
        rule: "field-leak".to_string(),
        language: Language::Zig,
        key: scoped_key(
            Language::Zig,
            "",
            format!("{owner_path}#{st_name}.{field_name}"),
        ),
        measure: u32::try_from(file_lines.len()).expect("fits"),
        unit: "files".to_string(),
        title: format!(
            "`{st_name}.{field_name}` is mutated directly by {} external {}",
            file_lines.len(),
            plural(file_lines.len(), "file", "files")
        ),
        at: format!("{}:{first_line}", ws.files[first_writer].rel_path),
        notes,
        body: Vec::new(),
    });
}

fn run_shared_state(
    ws: &LoadedZigWorkspace,
    index: &WorkspaceIndex<'_>,
    config: &Config,
    out: &mut Vec<Finding>,
) {
    let min_writers =
        usize::try_from(config.rule_limit("shared-state", "minWriters")).expect("fits");
    let mut writers: BTreeMap<(usize, &str), BTreeMap<usize, u32>> = BTreeMap::new();

    for (fidx, file) in ws.files.iter().enumerate() {
        collect_file_var_writes(ws, index, fidx, file, &mut writers);
    }

    for ((owner_file, var_name), file_lines) in writers {
        if file_lines.len() < min_writers {
            continue;
        }
        emit_shared_state(ws, owner_file, var_name, &file_lines, out);
    }
}

fn collect_file_var_writes<'a>(
    ws: &'a LoadedZigWorkspace,
    index: &WorkspaceIndex<'a>,
    fidx: usize,
    file: &'a LoadedZigFile,
    writers: &mut BTreeMap<(usize, &'a str), BTreeMap<usize, u32>>,
) {
    let bindings = &ws.bindings[fidx];
    for write in &file.facts.var_writes {
        let Some(pkg_alias) = write.target_pkg.as_deref() else {
            continue;
        };
        let Some(&target_file) = bindings.module_bindings.get(pkg_alias) else {
            continue;
        };
        if target_file == fidx {
            continue;
        }
        let Some((&(_tf, var_ref), _line)) = index
            .pub_vars_by_file_name
            .get_key_value(&(target_file, write.var_name.as_str()))
        else {
            continue;
        };
        writers
            .entry((target_file, var_ref))
            .or_default()
            .entry(fidx)
            .and_modify(|existing| *existing = (*existing).min(write.line))
            .or_insert(write.line);
    }
}

fn emit_shared_state(
    ws: &LoadedZigWorkspace,
    owner_file: usize,
    var_name: &str,
    file_lines: &BTreeMap<usize, u32>,
    out: &mut Vec<Finding>,
) {
    let owner_path = &ws.files[owner_file].rel_path;
    let (&first_writer, &first_line) = file_lines.iter().next().expect("non-empty");
    let notes: Vec<String> = file_lines
        .iter()
        .map(|(&wf, &wl)| format!("written in {}:{}", ws.files[wf].rel_path, wl))
        .collect();
    out.push(Finding {
        rule: "shared-state".to_string(),
        language: Language::Zig,
        key: scoped_key(Language::Zig, "", format!("{owner_path}#{var_name}")),
        measure: u32::try_from(file_lines.len()).expect("fits"),
        unit: "files".to_string(),
        title: format!(
            "`{var_name}` is mutated directly by {} external {}",
            file_lines.len(),
            plural(file_lines.len(), "file", "files")
        ),
        at: format!("{}:{first_line}", ws.files[first_writer].rel_path),
        notes,
        body: Vec::new(),
    });
}

fn run_shallow_module(ws: &LoadedZigWorkspace, config: &Config, out: &mut Vec<Finding>) {
    let min_forwards =
        usize::try_from(config.rule_limit("shallow-module", "minForwards")).expect("fits");
    for (fidx, file) in ws.files.iter().enumerate() {
        check_file_shallow_module(ws, fidx, file, min_forwards, out);
    }
}

fn check_file_shallow_module(
    ws: &LoadedZigWorkspace,
    fidx: usize,
    file: &LoadedZigFile,
    min_forwards: usize,
    out: &mut Vec<Finding>,
) {
    let bindings = &ws.bindings[fidx];
    let mut eligible = 0usize;
    let mut forwards: Vec<(&str, u32, String)> = Vec::new();

    for func in &file.facts.top_fns {
        if !is_shallow_eligible_fn(func) {
            continue;
        }
        eligible += 1;
        let Some(fwd) = &func.forward_target else {
            continue;
        };
        if bindings.module_bindings.contains_key(&fwd.qualifier)
            || bindings.external_bindings.contains(&fwd.qualifier)
        {
            forwards.push((
                func.name.as_str(),
                func.line,
                format!("{}.{}", fwd.qualifier, fwd.member),
            ));
        }
    }

    if forwards.len() < min_forwards || forwards.len() * 2 < eligible {
        return;
    }
    let first_line = forwards[0].1;
    let notes: Vec<String> = forwards
        .iter()
        .map(|(name, line, target)| {
            format!("{}:{line}: `{name}` forwards to `{target}`", file.rel_path)
        })
        .collect();
    out.push(Finding {
        rule: "shallow-module".to_string(),
        language: Language::Zig,
        key: scoped_key(Language::Zig, "", file.rel_path.clone()),
        measure: u32::try_from(forwards.len()).expect("fits"),
        unit: "forwards".to_string(),
        title: format!(
            "`{}` forwards {} of {} public functions directly to another module",
            file.rel_path,
            forwards.len(),
            eligible
        ),
        at: format!("{}:{first_line}", file.rel_path),
        notes,
        body: Vec::new(),
    });
}

fn is_shallow_eligible_fn(func: &crate::extract::ZigFn) -> bool {
    func.is_pub
        && !func.owner_is_ffi
        && !func.is_export
        && !func.is_extern
        && !func.is_c_callconv
        && func.name != "main"
        && func.name != "build"
}

fn run_wide_injection(ws: &LoadedZigWorkspace, config: &Config, out: &mut Vec<Finding>) {
    let max = usize::try_from(config.rule_limit("wide-injection", "max")).expect("fits");
    for file in &ws.files {
        check_file_wide_injection(file, max, out);
    }
}

fn check_file_wide_injection(file: &LoadedZigFile, max: usize, out: &mut Vec<Finding>) {
    for st in &file.facts.structs {
        if st.is_ffi {
            continue;
        }
        let field_collabs = count_struct_field_collabs(st);
        let init_collabs = count_init_param_collabs(st);
        let collabs = field_collabs.max(init_collabs);
        if collabs <= max {
            continue;
        }
        out.push(Finding {
            rule: "wide-injection".to_string(),
            language: Language::Zig,
            key: scoped_key(Language::Zig, "", format!("{}#{}", file.rel_path, st.name)),
            measure: u32::try_from(collabs).expect("fits"),
            unit: "collaborators".to_string(),
            title: format!(
                "`{}` injects {collabs} collaborators, more than {max}",
                st.name
            ),
            at: format!("{}:{}", file.rel_path, st.line),
            notes: Vec::new(),
            body: Vec::new(),
        });
    }
}

fn count_struct_field_collabs(st: &ZigStruct) -> usize {
    if !st.has_methods {
        return 0;
    }
    st.fields
        .iter()
        .filter(|f| {
            f.type_ref
                .as_ref()
                .is_some_and(|t| !t.is_primitive && !t.is_callable)
        })
        .count()
}

fn count_init_param_collabs(st: &ZigStruct) -> usize {
    st.init_params
        .iter()
        .filter(|p| {
            p.type_ref
                .as_ref()
                .is_some_and(|t| !t.is_primitive && !t.is_callable)
        })
        .count()
}

type DuplicateTypeKey<'a> = (usize, &'a str, String);
type DuplicateTypeGroups<'a> = BTreeMap<DuplicateTypeKey<'a>, Vec<(usize, u32)>>;

fn run_duplicate_type(ws: &LoadedZigWorkspace, config: &Config, out: &mut Vec<Finding>) {
    let min_members =
        usize::try_from(config.rule_limit("duplicate-type", "minMembers")).expect("fits");
    let mut groups: DuplicateTypeGroups<'_> = BTreeMap::new();

    for (fidx, file) in ws.files.iter().enumerate() {
        collect_file_type_shapes(fidx, file, min_members, &mut groups);
    }

    for ((_pkg_idx, name, hash8), copies) in groups {
        emit_duplicate_type_group(ws, name, &hash8, copies, out);
    }
}

fn collect_file_type_shapes<'a>(
    fidx: usize,
    file: &'a LoadedZigFile,
    min_members: usize,
    groups: &mut DuplicateTypeGroups<'a>,
) {
    for shape in &file.facts.type_shapes {
        if shape.members.len() < min_members {
            continue;
        }
        let hash8 = shape_hash8(shape);
        groups
            .entry((file.pkg_idx, shape.name.as_str(), hash8))
            .or_default()
            .push((fidx, shape.line));
    }
}

fn emit_duplicate_type_group(
    ws: &LoadedZigWorkspace,
    name: &str,
    hash8: &str,
    copies: Vec<(usize, u32)>,
    out: &mut Vec<Finding>,
) {
    let mut by_file: BTreeMap<usize, u32> = BTreeMap::new();
    for (fidx, line) in copies {
        by_file
            .entry(fidx)
            .and_modify(|existing| *existing = (*existing).min(line))
            .or_insert(line);
    }
    if by_file.len() < 2 {
        return;
    }
    let (&first_file, &first_line) = by_file.iter().next().expect("non-empty");
    let pkg_label = &ws.files[first_file].pkg_label;
    let notes: Vec<String> = by_file
        .iter()
        .map(|(&f, &l)| format!("defined in {}:{l}", ws.files[f].rel_path))
        .collect();
    out.push(Finding {
        rule: "duplicate-type".to_string(),
        language: Language::Zig,
        key: scoped_key(Language::Zig, "", format!("{pkg_label}#{name}#{hash8}")),
        measure: u32::try_from(by_file.len()).expect("fits"),
        unit: "copies".to_string(),
        title: format!(
            "`{name}` is duplicated identically across {} files in `{pkg_label}`",
            by_file.len()
        ),
        at: format!("{}:{first_line}", ws.files[first_file].rel_path),
        notes,
        body: Vec::new(),
    });
}

fn shape_hash8(shape: &ZigTypeShape) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    let kind_tag = match shape.kind {
        ZigTypeKind::Struct => b"struct\0".as_slice(),
        ZigTypeKind::Enum => b"enum\0".as_slice(),
        ZigTypeKind::Union => b"union\0".as_slice(),
    };
    fnv1a_update(&mut h, kind_tag);
    if let Some(tag) = &shape.tag_type {
        fnv1a_update(&mut h, tag.as_bytes());
    }
    fnv1a_update(&mut h, b"\0");
    for (name, ty) in &shape.members {
        fnv1a_update(&mut h, name.as_bytes());
        fnv1a_update(&mut h, b":");
        fnv1a_update(&mut h, ty.as_bytes());
        fnv1a_update(&mut h, b"\0");
    }
    format!("{:08x}", (h ^ (h >> 32)) as u32)
}

fn fnv1a_update(hash: &mut u64, bytes: &[u8]) {
    for &b in bytes {
        *hash ^= u64::from(b);
        *hash = hash.wrapping_mul(0x100000001b3);
    }
}
