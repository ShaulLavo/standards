use crate::extract::{ForwardTarget, GoFileFacts, GoStruct};
use crate::loader::{LoadedGoFile, LoadedGoWorkspace};
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::{BTreeMap, BTreeSet};
use structure_lint_core::config::Config;
use structure_lint_core::model::{Finding, escape_key_atom, plural, scoped_key};
use structure_lint_core::rules::Language;

struct StructIndex<'a> {
    file_idx: usize,
    pkg_idx: usize,
    def: &'a GoStruct,
    has_methods: bool,
}

struct WorkspaceIndex<'a> {
    structs_by_pkg_name: FxHashMap<(usize, &'a str), StructIndex<'a>>,
    callable_types: FxHashSet<(usize, &'a str)>,
    file_alias_to_pkg: Vec<FxHashMap<&'a str, usize>>,
    file_pkg_idx: Vec<usize>,
}

pub fn run_go_rules(ws: &LoadedGoWorkspace, config: &Config) -> Vec<Finding> {
    let index = build_workspace_index(ws);
    let mut findings = Vec::new();
    run_wide_package(ws, config, &mut findings);
    run_tangle(ws, &index, &mut findings);
    run_field_leak(ws, &index, config, &mut findings);
    run_shared_state(ws, &index, config, &mut findings);
    run_shallow_module(ws, &index, config, &mut findings);
    run_wide_injection(ws, &index, config, &mut findings);
    run_duplicate_type(ws, config, &mut findings);
    run_scattered_string_domain(ws, &mut findings);
    run_magic_numeric_branch(ws, &mut findings);
    findings
}

fn build_workspace_index<'a>(ws: &'a LoadedGoWorkspace) -> WorkspaceIndex<'a> {
    let mut file_pkg_idx = vec![0usize; ws.files.len()];
    for (pkg_idx, pkg) in ws.packages.iter().enumerate() {
        for &fidx in &pkg.file_indices {
            file_pkg_idx[fidx] = pkg_idx;
        }
    }

    let mut file_alias_to_pkg = Vec::with_capacity(ws.files.len());
    for resolved in &ws.resolved_imports {
        let mut map: FxHashMap<&str, usize> = FxHashMap::default();
        for (alias, pkg_idx) in resolved {
            map.insert(alias.as_str(), *pkg_idx);
        }
        file_alias_to_pkg.push(map);
    }

    let mut method_owners: FxHashSet<(usize, &str)> = FxHashSet::default();
    let mut callable_types: FxHashSet<(usize, &str)> = FxHashSet::default();
    for (fidx, file) in ws.files.iter().enumerate() {
        let pkg_idx = file_pkg_idx[fidx];
        for func in &file.facts.funcs {
            if let Some(recv) = func.receiver_type.as_deref() {
                method_owners.insert((pkg_idx, recv));
            }
        }
        for iface in &file.facts.interfaces {
            if iface.is_callback_only {
                callable_types.insert((pkg_idx, iface.name.as_str()));
            }
        }
        for ft in &file.facts.func_type_defs {
            callable_types.insert((pkg_idx, ft.as_str()));
        }
    }

    propagate_callable_type_chains(ws, &file_pkg_idx, &file_alias_to_pkg, &mut callable_types);

    let mut structs_by_pkg_name: FxHashMap<(usize, &str), StructIndex<'a>> = FxHashMap::default();
    for (fidx, file) in ws.files.iter().enumerate() {
        let pkg_idx = file_pkg_idx[fidx];
        for st in &file.facts.structs {
            let has_methods = method_owners.contains(&(pkg_idx, st.name.as_str()));
            structs_by_pkg_name
                .entry((pkg_idx, st.name.as_str()))
                .or_insert(StructIndex {
                    file_idx: fidx,
                    pkg_idx,
                    def: st,
                    has_methods,
                });
        }
    }

    WorkspaceIndex {
        structs_by_pkg_name,
        callable_types,
        file_alias_to_pkg,
        file_pkg_idx,
    }
}

/// Propagates callable status across Go type definitions and aliases (`type Base func(); type Hook Base`).
fn propagate_callable_type_chains<'a>(
    ws: &'a LoadedGoWorkspace,
    file_pkg_idx: &[usize],
    file_alias_to_pkg: &[FxHashMap<&'a str, usize>],
    callable_types: &mut FxHashSet<(usize, &'a str)>,
) {
    while run_callable_chain_pass(ws, file_pkg_idx, file_alias_to_pkg, callable_types) {}
}

fn run_callable_chain_pass<'a>(
    ws: &'a LoadedGoWorkspace,
    file_pkg_idx: &[usize],
    file_alias_to_pkg: &[FxHashMap<&'a str, usize>],
    callable_types: &mut FxHashSet<(usize, &'a str)>,
) -> bool {
    let mut changed = false;
    for (fidx, file) in ws.files.iter().enumerate() {
        changed |= propagate_file_chains(
            fidx,
            file,
            file_pkg_idx,
            file_alias_to_pkg,
            ws,
            callable_types,
        );
    }
    changed
}

fn propagate_file_chains<'a>(
    fidx: usize,
    file: &'a crate::loader::LoadedGoFile,
    file_pkg_idx: &[usize],
    file_alias_to_pkg: &[FxHashMap<&'a str, usize>],
    ws: &'a LoadedGoWorkspace,
    callable_types: &mut FxHashSet<(usize, &'a str)>,
) -> bool {
    let pkg_idx = file_pkg_idx[fidx];
    let mut changed = false;
    for (name, target_ref) in &file.facts.type_chains {
        let ok = is_type_ref_callable(
            target_ref,
            fidx,
            file_pkg_idx,
            file_alias_to_pkg,
            ws,
            callable_types,
        );
        if ok {
            changed |= callable_types.insert((pkg_idx, name.as_str()));
        }
    }
    changed
}

fn is_type_ref_callable(
    tref: &crate::extract::GoTypeRef,
    file_idx: usize,
    file_pkg_idx: &[usize],
    file_alias_to_pkg: &[FxHashMap<&str, usize>],
    ws: &LoadedGoWorkspace,
    callable_types: &FxHashSet<(usize, &str)>,
) -> bool {
    if let Some(alias) = tref.pkg_alias.as_deref()
        && ws.files[file_idx].facts.http_aliases.contains(alias)
        && matches!(tref.type_name.as_str(), "Handler" | "HandlerFunc")
    {
        return true;
    }
    let target_pkg = match tref.pkg_alias.as_deref() {
        None => Some(file_pkg_idx[file_idx]),
        Some(alias) => file_alias_to_pkg[file_idx].get(alias).copied(),
    };
    target_pkg.is_some_and(|pkg| callable_types.contains(&(pkg, tref.type_name.as_str())))
}

fn resolve_target_pkg(
    index: &WorkspaceIndex<'_>,
    file_idx: usize,
    pkg_alias: Option<&str>,
) -> Option<usize> {
    match pkg_alias {
        None => Some(index.file_pkg_idx[file_idx]),
        Some(alias) => index.file_alias_to_pkg[file_idx].get(alias).copied(),
    }
}

fn run_wide_package(ws: &LoadedGoWorkspace, config: &Config, out: &mut Vec<Finding>) {
    let max = usize::try_from(config.rule_limit("go/wide-package", "max")).expect("fits in usize");
    for pkg in &ws.packages {
        let count = pkg.file_indices.len();
        if count <= max {
            continue;
        }
        let at = ws.files[pkg.file_indices[0]].rel_path.clone();
        out.push(Finding {
            rule: "go/wide-package".to_string(),
            language: Language::Go,
            key: scoped_key(Language::Go, "", pkg.rel_dir.clone()),
            measure: u32::try_from(count).expect("file count fits in u32"),
            unit: "files".to_string(),
            title: format!(
                "`{}/` package holds {} files, more than {max}",
                pkg.rel_dir, count
            ),
            at,
            notes: Vec::new(),
            body: Vec::new(),
        });
    }
}

type TangleTypeId<'a> = (usize, &'a str);
type TangleEdgeMap<'a> = BTreeMap<(TangleTypeId<'a>, TangleTypeId<'a>), (usize, u32)>;

fn run_tangle(ws: &LoadedGoWorkspace, index: &WorkspaceIndex<'_>, out: &mut Vec<Finding>) {
    let mut edges: TangleEdgeMap<'_> = BTreeMap::new();

    for (fidx, file) in ws.files.iter().enumerate() {
        collect_file_tangle_edges(index, fidx, file, &mut edges);
    }

    let mut emitted: BTreeSet<(TangleTypeId<'_>, TangleTypeId<'_>)> = BTreeSet::new();
    for (&(a, b), &(a_file, a_line)) in &edges {
        let Some(&(b_file, b_line)) = edges.get(&(b, a)) else {
            continue;
        };
        let a_info = &index.structs_by_pkg_name[&a];
        let b_info = &index.structs_by_pkg_name[&b];
        let a_path = ws.files[a_info.file_idx].rel_path.as_str();
        let b_path = ws.files[b_info.file_idx].rel_path.as_str();
        let (first, second, f1, l1, f2, l2) = if (a_path, a.1) <= (b_path, b.1) {
            (a, b, a_file, a_line, b_file, b_line)
        } else {
            (b, a, b_file, b_line, a_file, a_line)
        };
        if !emitted.insert((first, second)) {
            continue;
        }
        let first_path = &ws.files[index.structs_by_pkg_name[&first].file_idx].rel_path;
        let second_path = &ws.files[index.structs_by_pkg_name[&second].file_idx].rel_path;
        out.push(Finding {
            rule: "tangle".to_string(),
            language: Language::Go,
            key: scoped_key(
                Language::Go,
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
}

fn collect_file_tangle_edges<'a>(
    index: &WorkspaceIndex<'a>,
    fidx: usize,
    file: &'a LoadedGoFile,
    edges: &mut TangleEdgeMap<'a>,
) {
    let src_pkg = index.file_pkg_idx[fidx];
    for edge in &file.facts.type_edges {
        record_tangle_edge(index, src_pkg, fidx, edge, edges);
    }
}

fn record_tangle_edge<'a>(
    index: &WorkspaceIndex<'a>,
    src_pkg: usize,
    fidx: usize,
    edge: &'a crate::extract::GoTypeEdge,
    edges: &mut TangleEdgeMap<'a>,
) {
    let Some(src_info) = index
        .structs_by_pkg_name
        .get(&(src_pkg, edge.from_type.as_str()))
    else {
        return;
    };
    let Some(dst_pkg) = resolve_target_pkg(index, fidx, edge.to_pkg.as_deref()) else {
        return;
    };
    let Some(dst_info) = index
        .structs_by_pkg_name
        .get(&(dst_pkg, edge.to_type.as_str()))
    else {
        return;
    };
    if src_info.file_idx == dst_info.file_idx {
        return;
    }
    let from_id = (src_info.pkg_idx, src_info.def.name.as_str());
    let to_id = (dst_info.pkg_idx, dst_info.def.name.as_str());
    edges
        .entry((from_id, to_id))
        .and_modify(|existing| *existing = (*existing).min((fidx, edge.line)))
        .or_insert((fidx, edge.line));
}

fn run_field_leak(
    ws: &LoadedGoWorkspace,
    index: &WorkspaceIndex<'_>,
    config: &Config,
    out: &mut Vec<Finding>,
) {
    let min_users = usize::try_from(config.rule_limit("field-leak", "minUsers")).expect("fits");
    type FieldKey<'a> = (usize, &'a str, &'a str);
    let mut writers: BTreeMap<FieldKey<'_>, BTreeMap<usize, u32>> = BTreeMap::new();

    for (fidx, file) in ws.files.iter().enumerate() {
        for write in &file.facts.field_writes {
            let Some(target_pkg) = resolve_target_pkg(index, fidx, write.target_pkg.as_deref())
            else {
                continue;
            };
            let Some(st_info) = index
                .structs_by_pkg_name
                .get(&(target_pkg, write.target_type.as_str()))
            else {
                continue;
            };
            if !st_info.has_methods || st_info.file_idx == fidx {
                continue;
            }
            if index.file_pkg_idx[fidx] == st_info.pkg_idx
                && write.owner_type.as_deref() == Some(st_info.def.name.as_str())
            {
                continue;
            }
            let Some(field) = st_info
                .def
                .fields
                .iter()
                .find(|f| f.name == write.field_name && f.exported)
            else {
                continue;
            };
            if is_declared_callable_field(field, st_info.file_idx, ws, index) {
                continue;
            }
            let entry = writers
                .entry((
                    st_info.pkg_idx,
                    st_info.def.name.as_str(),
                    field.name.as_str(),
                ))
                .or_default();
            entry
                .entry(fidx)
                .and_modify(|line| *line = (*line).min(write.line))
                .or_insert(write.line);
        }
    }

    for ((pkg_idx, st_name, field_name), file_map) in writers {
        if file_map.len() < min_users {
            continue;
        }
        let st_info = &index.structs_by_pkg_name[&(pkg_idx, st_name)];
        let field = st_info
            .def
            .fields
            .iter()
            .find(|f| f.name == field_name)
            .expect("field exists");
        let def_path = &ws.files[st_info.file_idx].rel_path;
        let mut writer_pkgs: BTreeSet<&str> = BTreeSet::new();
        let mut notes = Vec::with_capacity(file_map.len());
        for (&w_fidx, &w_line) in &file_map {
            writer_pkgs.insert(&ws.packages[index.file_pkg_idx[w_fidx]].rel_dir);
            notes.push(format!("{}:{}", ws.files[w_fidx].rel_path, w_line));
        }
        notes.sort();
        let pkgs_joined = writer_pkgs.iter().copied().collect::<Vec<_>>().join(", ");
        out.push(Finding {
            rule: "field-leak".to_string(),
            language: Language::Go,
            key: scoped_key(
                Language::Go,
                "",
                format!("{def_path}#{st_name}.{field_name}"),
            ),
            measure: u32::try_from(file_map.len()).expect("fits in u32"),
            unit: "files".to_string(),
            title: format!(
                "`{st_name}.{field_name}` is changed outside `{st_name}`: {} in {}",
                plural(file_map.len(), "file", "files"),
                plural(writer_pkgs.len(), "package", "packages")
            ),
            at: format!("{def_path}:{}", field.line),
            notes,
            body: vec![format!("{st_name}.{field_name} ◀━ {pkgs_joined}")],
        });
    }
}

fn is_declared_callable_field(
    field: &crate::extract::GoField,
    def_file_idx: usize,
    ws: &LoadedGoWorkspace,
    index: &WorkspaceIndex<'_>,
) -> bool {
    if field.is_inline_func {
        return true;
    }
    let Some(tref) = &field.type_ref else {
        return false;
    };
    is_type_ref_callable(
        tref,
        def_file_idx,
        &index.file_pkg_idx,
        &index.file_alias_to_pkg,
        ws,
        &index.callable_types,
    )
}

fn run_shared_state(
    ws: &LoadedGoWorkspace,
    index: &WorkspaceIndex<'_>,
    config: &Config,
    out: &mut Vec<Finding>,
) {
    let min_writers =
        usize::try_from(config.rule_limit("shared-state", "minWriters")).expect("fits");
    let mut vars_by_pkg: FxHashMap<(usize, &str), (usize, u32)> = FxHashMap::default();
    for (fidx, file) in ws.files.iter().enumerate() {
        let pkg_idx = index.file_pkg_idx[fidx];
        for v in &file.facts.package_vars {
            if !v.exported || v.is_sentinel_err {
                continue;
            }
            vars_by_pkg.insert((pkg_idx, v.name.as_str()), (fidx, v.line));
        }
    }

    let mut writers: BTreeMap<(usize, &str), BTreeMap<usize, u32>> = BTreeMap::new();
    for (fidx, file) in ws.files.iter().enumerate() {
        for write in &file.facts.var_writes {
            let Some(target_pkg) = resolve_target_pkg(index, fidx, write.target_pkg.as_deref())
            else {
                continue;
            };
            let Some(&(def_file, _)) = vars_by_pkg.get(&(target_pkg, write.var_name.as_str()))
            else {
                continue;
            };
            if def_file == fidx {
                continue;
            }
            let entry = writers
                .entry((target_pkg, write.var_name.as_str()))
                .or_default();
            entry
                .entry(fidx)
                .and_modify(|line| *line = (*line).min(write.line))
                .or_insert(write.line);
        }
    }

    for ((pkg_idx, var_name), file_map) in writers {
        if file_map.len() < min_writers {
            continue;
        }
        let (def_file, def_line) = vars_by_pkg[&(pkg_idx, var_name)];
        let def_path = &ws.files[def_file].rel_path;
        let mut notes: Vec<String> = file_map
            .iter()
            .map(|(&wf, &wl)| format!("{}:{}", ws.files[wf].rel_path, wl))
            .collect();
        notes.sort();
        out.push(Finding {
            rule: "shared-state".to_string(),
            language: Language::Go,
            key: scoped_key(Language::Go, "", format!("{def_path}#{var_name}")),
            measure: u32::try_from(file_map.len()).expect("fits in u32"),
            unit: "files".to_string(),
            title: format!(
                "`{var_name}` is mutated directly from {}",
                plural(file_map.len(), "other file", "other files")
            ),
            at: format!("{def_path}:{def_line}"),
            notes,
            body: Vec::new(),
        });
    }
}

fn run_shallow_module(
    ws: &LoadedGoWorkspace,
    index: &WorkspaceIndex<'_>,
    config: &Config,
    out: &mut Vec<Finding>,
) {
    let min_forwards =
        usize::try_from(config.rule_limit("shallow-module", "minForwards")).expect("fits");
    for (fidx, file) in ws.files.iter().enumerate() {
        let (total_exported, forwards, targets, first_line) = count_file_forwards(
            &file.facts,
            &index.file_alias_to_pkg[fidx],
            &ws.external_import_aliases[fidx],
        );
        if forwards < min_forwards || forwards * 2 < total_exported {
            continue;
        }
        let target_list = targets.into_iter().collect::<Vec<_>>().join(", ");
        out.push(Finding {
            rule: "shallow-module".to_string(),
            language: Language::Go,
            key: scoped_key(Language::Go, "", file.rel_path.clone()),
            measure: u32::try_from(forwards).expect("fits in u32"),
            unit: "forwards".to_string(),
            title: format!(
                "`{}` mostly forwards calls ({forwards} of {total_exported} exported functions)",
                file.rel_path
            ),
            at: format!("{}:{first_line}", file.rel_path),
            notes: vec![format!("forwards to: {target_list}")],
            body: Vec::new(),
        });
    }
}

fn count_file_forwards(
    facts: &GoFileFacts,
    internal_aliases: &FxHashMap<&str, usize>,
    external_aliases: &FxHashSet<String>,
) -> (usize, usize, BTreeSet<String>, u32) {
    let mut total_exported = 0usize;
    let mut forwards = 0usize;
    let mut targets = BTreeSet::new();
    let mut first_line = 1u32;
    for func in &facts.funcs {
        if !func.exported || func.is_http_handler {
            continue;
        }
        total_exported += 1;
        let Some(target) = resolve_forward_label(
            func.forward_target.as_ref(),
            internal_aliases,
            external_aliases,
        ) else {
            continue;
        };
        if forwards == 0 {
            first_line = func.line;
        }
        forwards += 1;
        targets.insert(target);
    }
    (total_exported, forwards, targets, first_line)
}

fn resolve_forward_label(
    candidate: Option<&ForwardTarget>,
    internal_aliases: &FxHashMap<&str, usize>,
    external_aliases: &FxHashSet<String>,
) -> Option<String> {
    match candidate? {
        ForwardTarget::PkgAlias(alias) => {
            if internal_aliases.contains_key(alias.as_str()) || external_aliases.contains(alias) {
                return Some(alias.clone());
            }
            None
        }
        ForwardTarget::Delegate(expr) => Some(expr.clone()),
    }
}

fn run_wide_injection(
    ws: &LoadedGoWorkspace,
    index: &WorkspaceIndex<'_>,
    config: &Config,
    out: &mut Vec<Finding>,
) {
    let max = usize::try_from(config.rule_limit("wide-injection", "max")).expect("fits");
    for (fidx, file) in ws.files.iter().enumerate() {
        let pkg_idx = index.file_pkg_idx[fidx];
        for st in &file.facts.structs {
            let has_methods = index
                .structs_by_pkg_name
                .get(&(pkg_idx, st.name.as_str()))
                .is_some_and(|info| info.has_methods);
            if !has_methods {
                continue;
            }
            let collabs: Vec<&str> = st
                .fields
                .iter()
                .filter(|f| !f.is_primitive && !is_declared_callable_field(f, fidx, ws, index))
                .map(|f| f.type_text.as_str())
                .collect();
            if collabs.len() <= max {
                continue;
            }
            emit_wide_injection(&file.rel_path, &st.name, st.line, &collabs, max, out);
        }

        for func in &file.facts.funcs {
            if func.receiver_type.is_some() || !func.exported || !func.name.starts_with("New") {
                continue;
            }
            let collabs: Vec<&str> = func
                .params
                .iter()
                .filter(|p| !p.is_primitive)
                .map(|p| p.type_text.as_str())
                .collect();
            if collabs.len() <= max {
                continue;
            }
            emit_wide_injection(&file.rel_path, &func.name, func.line, &collabs, max, out);
        }
    }
}

fn emit_wide_injection(
    rel_path: &str,
    name: &str,
    line: u32,
    collabs: &[&str],
    max: usize,
    out: &mut Vec<Finding>,
) {
    out.push(Finding {
        rule: "wide-injection".to_string(),
        language: Language::Go,
        key: scoped_key(Language::Go, "", format!("{rel_path}#{name}")),
        measure: u32::try_from(collabs.len()).expect("fits in u32"),
        unit: "collaborators".to_string(),
        title: format!(
            "`{name}` depends on {} collaborators, more than {max}",
            collabs.len()
        ),
        at: format!("{rel_path}:{line}"),
        notes: Vec::new(),
        body: vec![format!("{name} ━▶ {}", collabs.join(", "))],
    });
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
enum TypeShape {
    Struct(Vec<(String, String, Vec<u8>)>),
    Interface(Vec<String>),
}

impl TypeShape {
    fn hash8(&self) -> String {
        let mut h: u64 = 0xcbf2_9ce4_8422_2325;
        match self {
            TypeShape::Struct(fields) => {
                fnv1a_update(&mut h, b"struct");
                for (name, ty, tag) in fields {
                    fnv1a_len_prefixed(&mut h, name.as_bytes());
                    fnv1a_len_prefixed(&mut h, ty.as_bytes());
                    fnv1a_len_prefixed(&mut h, tag);
                }
            }
            TypeShape::Interface(members) => {
                fnv1a_update(&mut h, b"interface");
                for m in members {
                    fnv1a_len_prefixed(&mut h, m.as_bytes());
                }
            }
        }
        format!("{:08x}", (h >> 32) as u32 ^ (h as u32))
    }
}

fn run_duplicate_type(ws: &LoadedGoWorkspace, config: &Config, out: &mut Vec<Finding>) {
    let min_members =
        usize::try_from(config.rule_limit("duplicate-type", "minMembers")).expect("fits");
    type DupKey = (usize, String, TypeShape);
    let mut groups: BTreeMap<DupKey, BTreeMap<String, u32>> = BTreeMap::new();

    for file in &ws.files {
        for st in &file.facts.structs {
            if st.fields.len() < min_members {
                continue;
            }
            let mut fields: Vec<(String, String, Vec<u8>)> = st
                .fields
                .iter()
                .map(|f| (f.name.clone(), f.type_text.clone(), f.tag.clone()))
                .collect();
            fields.sort();
            groups
                .entry((file.module_idx, st.name.clone(), TypeShape::Struct(fields)))
                .or_default()
                .entry(file.rel_path.clone())
                .and_modify(|l| *l = (*l).min(st.line))
                .or_insert(st.line);
        }
        for iface in &file.facts.interfaces {
            if iface.members.len() < min_members {
                continue;
            }
            let mut members = iface.members.clone();
            members.sort();
            groups
                .entry((
                    file.module_idx,
                    iface.name.clone(),
                    TypeShape::Interface(members),
                ))
                .or_default()
                .entry(file.rel_path.clone())
                .and_modify(|l| *l = (*l).min(iface.line))
                .or_insert(iface.line);
        }
    }

    let mut used_keys: FxHashSet<String> = FxHashSet::default();
    for ((mod_idx, type_name, shape), copies) in groups {
        if copies.len() < 2 {
            continue;
        }
        let mod_label = &ws.modules[mod_idx].rel_dir;
        let hash8 = shape.hash8();
        let base_key = scoped_key(Language::Go, "", format!("{mod_label}#{type_name}#{hash8}"));
        let key = disambiguate_dup_key(base_key, &mut used_keys);
        let (first_file, first_line) = copies.iter().next().expect("at least 2 copies");
        let notes: Vec<String> = copies
            .iter()
            .map(|(path, line)| format!("{path}:{line}"))
            .collect();
        out.push(Finding {
            rule: "duplicate-type".to_string(),
            language: Language::Go,
            key,
            measure: u32::try_from(copies.len()).expect("fits in u32"),
            unit: "copies".to_string(),
            title: format!(
                "`{type_name}` is declared identically in {}",
                plural(copies.len(), "file", "files")
            ),
            at: format!("{first_file}:{first_line}"),
            notes,
            body: Vec::new(),
        });
    }
}

fn run_scattered_string_domain(ws: &LoadedGoWorkspace, out: &mut Vec<Finding>) {
    for pkg in &ws.packages {
        let mut evidenced: FxHashSet<&str> = FxHashSet::default();
        let mut sites_by_literal: BTreeMap<&str, Vec<(&str, u32)>> = BTreeMap::new();
        for &fidx in &pkg.file_indices {
            let file = &ws.files[fidx];
            for token in &file.facts.string_domains.cluster_evidenced {
                evidenced.insert(token.as_str());
            }
            for disc in &file.facts.string_domains.discriminators {
                sites_by_literal
                    .entry(disc.value.as_str())
                    .or_default()
                    .push((file.rel_path.as_str(), disc.line));
            }
        }
        emit_package_string_domains(&pkg.rel_dir, &evidenced, sites_by_literal, out);
    }
}

fn emit_package_string_domains(
    pkg_dir: &str,
    evidenced: &FxHashSet<&str>,
    sites_by_literal: BTreeMap<&str, Vec<(&str, u32)>>,
    out: &mut Vec<Finding>,
) {
    for (literal, mut sites) in sites_by_literal {
        if !evidenced.contains(literal) {
            continue;
        }
        sites.sort_unstable();
        let distinct_files: BTreeSet<&str> = sites.iter().map(|(path, _)| *path).collect();
        if distinct_files.len() < 2 {
            continue;
        }
        let (first_file, first_line) = sites[0];
        let key = scoped_key(
            Language::Go,
            "",
            format!("{}::{}", escape_key_atom(pkg_dir), escape_key_atom(literal)),
        );
        let notes: Vec<String> = sites
            .iter()
            .take(8)
            .map(|(path, line)| format!("{path}:{line}"))
            .collect();
        out.push(Finding {
            rule: "scattered-string-domain".to_string(),
            language: Language::Go,
            key,
            measure: u32::try_from(sites.len()).expect("fits in u32"),
            unit: "sites".to_string(),
            title: format!(
                "string literal \"{literal}\" is compared in {} across {} in package {pkg_dir}; define a typed Go const enum",
                plural(sites.len(), "place", "places"),
                plural(distinct_files.len(), "file", "files"),
            ),
            at: format!("{first_file}:{first_line}"),
            notes,
            body: Vec::new(),
        });
    }
}

fn run_magic_numeric_branch(ws: &LoadedGoWorkspace, out: &mut Vec<Finding>) {
    const MAX_NOTES: usize = 8;
    for file in &ws.files {
        let sites = &file.facts.magic_numbers.branch_sites;
        if sites.is_empty() {
            continue;
        }
        let total = u32::try_from(sites.len()).expect("site count fits in u32");
        let first_line = sites.values().map(|s| s.line).min().unwrap_or(1);
        let mut sorted: Vec<(u32, &str, &str)> = sites
            .values()
            .map(|s| (s.line, s.context, s.raw.as_str()))
            .collect();
        sorted.sort_by_key(|(l, _, _)| *l);
        let notes: Vec<String> = sorted
            .iter()
            .take(MAX_NOTES)
            .map(|(line, ctx, raw)| format!("{}:{line}: raw literal {raw} in {ctx}", file.rel_path))
            .collect();
        let mut body = Vec::new();
        if sorted.len() > MAX_NOTES {
            body.push(format!("and {} more sites", sorted.len() - MAX_NOTES));
        }
        out.push(Finding {
            rule: "magic-numeric-branch".to_string(),
            language: Language::Go,
            key: scoped_key(Language::Go, "", file.rel_path.clone()),
            measure: total,
            unit: "sites".to_string(),
            title: format!(
                "`{}` branches on raw integer literals ({})",
                file.rel_path,
                plural(sites.len(), "site", "sites")
            ),
            at: format!("{}:{first_line}", file.rel_path),
            notes,
            body,
        });
    }
}

fn disambiguate_dup_key(base: String, used: &mut FxHashSet<String>) -> String {
    if used.insert(base.clone()) {
        return base;
    }
    let mut n = 2u32;
    loop {
        let candidate = format!("{base}#{n}");
        if used.insert(candidate.clone()) {
            return candidate;
        }
        n += 1;
    }
}

fn fnv1a_len_prefixed(hash: &mut u64, data: &[u8]) {
    let len = u64::try_from(data.len()).unwrap_or(u64::MAX).to_le_bytes();
    fnv1a_update(hash, &len);
    fnv1a_update(hash, data);
}

fn fnv1a_update(hash: &mut u64, data: &[u8]) {
    for &byte in data {
        *hash ^= u64::from(byte);
        *hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
}
