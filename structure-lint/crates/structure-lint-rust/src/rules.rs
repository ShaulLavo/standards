use crate::extract::{
    ApiTypeSite, CtorParam, ExtractedField, ForwardCandidate, ForwardTarget, ReceiverRef,
    SimpleType,
};
use crate::loader::LoadedTarget;
use crate::resolve::{
    ModuleScope, ResolvedTarget, resolve_qualified_segs_mod, resolve_symbol_segs,
};
use rustc_hash::FxHashSet;
use std::collections::{BTreeMap, BTreeSet};
use structure_lint_core::config::Config;
use structure_lint_core::model::{Finding, dir_of, plural, scoped_key};
use structure_lint_core::rules::Language;

#[derive(Debug, Clone)]
struct FieldInfo {
    name: String,
    is_pub: bool,
    line: u32,
    type_ref: Option<(usize, String)>,
    raw_type_name: String,
    is_trait_object: bool,
    is_std_value: bool,
}

#[derive(Debug, Clone)]
struct TypeInfo {
    mod_idx: usize,
    file_rel: String,
    name: String,
    line: u32,
    is_struct: bool,
    is_repr_c: bool,
    is_copy: bool,
    is_serde_dto_candidate: bool,
    inherent_methods: u32,
    has_mutating_method: bool,
    fields: Vec<FieldInfo>,
    ctor_collab_types: Vec<String>,
    ctor_line: Option<u32>,
}

impl TypeInfo {
    fn is_dto(&self) -> bool {
        self.is_struct && self.is_serde_dto_candidate && !self.has_mutating_method
    }

    fn is_behavior(&self) -> bool {
        !self.is_repr_c && !self.is_dto() && self.inherent_methods > 0
    }

    fn is_collaborator(&self) -> bool {
        self.is_struct && !self.is_copy && self.is_behavior()
    }
}

#[derive(Debug, Clone)]
struct StaticInfo {
    file_rel: String,
    name: String,
    line: u32,
}

#[derive(Debug, Clone)]
struct ShapeInfo {
    file_rel: String,
    name: String,
    line: u32,
    member_count: u32,
    shape: String,
}

#[derive(Debug, Clone)]
struct LockLeakSite {
    line: u32,
    owner: String,
    pattern: &'static str,
}

#[derive(Debug, Clone)]
struct ForwardSite {
    name: String,
    line: u32,
    target_desc: String,
}

type TypeKey = (usize, String);
type TypeRefMap = BTreeMap<TypeKey, BTreeMap<TypeKey, (u32, bool)>>;
type DupTypeGroups = BTreeMap<(String, String, String), BTreeMap<String, (u32, u32)>>;
type ImplForwardGroup = (usize, Vec<(String, ForwardSite)>);

#[derive(Default)]
struct TargetFacts {
    types: BTreeMap<TypeKey, TypeInfo>,
    traits: FxHashSet<TypeKey>,
    mutable_statics: BTreeMap<TypeKey, StaticInfo>,
    shapes: Vec<ShapeInfo>,
    lock_leaks: BTreeMap<String, Vec<LockLeakSite>>,
    type_refs: TypeRefMap,
    field_writes: BTreeMap<(usize, String, String), BTreeMap<String, u32>>,
    static_writes: BTreeMap<TypeKey, BTreeMap<String, u32>>,
    file_forwards: BTreeMap<String, Vec<ForwardSite>>,
    impl_forward_groups: BTreeMap<TypeKey, ImplForwardGroup>,
}

pub fn run_rust_rules(
    targets: &[LoadedTarget],
    resolved: &[ResolvedTarget],
    config: &Config,
) -> Vec<Finding> {
    let mut best_findings: BTreeMap<(String, String), Finding> = BTreeMap::new();
    let mut dup_groups: DupTypeGroups = BTreeMap::new();
    let min_members = config.rule_limit("duplicate-type", "minMembers");

    for (target, res) in targets.iter().zip(resolved.iter()) {
        let facts = collect_target_facts(target, res);
        record_dup_shapes(
            &target.package_key,
            &facts.shapes,
            min_members,
            &mut dup_groups,
        );
        merge_target_findings(&facts, config, &mut best_findings);
    }

    for finding in emit_duplicate_types(dup_groups) {
        insert_best_finding(&mut best_findings, finding);
    }

    best_findings.into_values().collect()
}

fn record_dup_shapes(
    package_key: &str,
    shapes: &[ShapeInfo],
    min_members: u32,
    dup_groups: &mut DupTypeGroups,
) {
    for shape in shapes {
        if shape.member_count < min_members {
            continue;
        }
        dup_groups
            .entry((
                package_key.to_string(),
                shape.name.clone(),
                shape.shape.clone(),
            ))
            .or_default()
            .entry(shape.file_rel.clone())
            .or_insert((shape.line, shape.member_count));
    }
}

fn merge_target_findings(
    facts: &TargetFacts,
    config: &Config,
    best_findings: &mut BTreeMap<(String, String), Finding>,
) {
    let mut target_findings = Vec::new();
    target_findings.extend(emit_arc_mutex_leaks(facts));
    target_findings.extend(emit_tangles(facts));
    target_findings.extend(emit_field_leaks(facts, config));
    target_findings.extend(emit_shared_state(facts, config));
    target_findings.extend(emit_shallow_modules(facts, config));
    target_findings.extend(emit_wide_injections(facts, config));

    for finding in target_findings {
        insert_best_finding(best_findings, finding);
    }
}

/// Retains the highest-measure finding for each `(rule, key)` so an earlier-sorted target
/// (e.g. a narrow `bin`) never hides a larger measure reported by `lib`.
fn insert_best_finding(best_findings: &mut BTreeMap<(String, String), Finding>, finding: Finding) {
    let id = (finding.rule.clone(), finding.key.clone());
    match best_findings.get_mut(&id) {
        Some(existing) if finding.measure > existing.measure => {
            *existing = finding;
        }
        None => {
            best_findings.insert(id, finding);
        }
        Some(_) => {}
    }
}

fn collect_target_facts(target: &LoadedTarget, resolved: &ResolvedTarget) -> TargetFacts {
    let mut facts = TargetFacts::default();
    let scopes = &resolved.scopes;

    for (mod_idx, module) in target.modules.iter().enumerate() {
        if module.is_generated {
            continue;
        }
        register_module_decls(
            target,
            scopes,
            mod_idx,
            &module.file_rel,
            &module.data.rule_facts,
            &mut facts,
        );
    }

    for (mod_idx, module) in target.modules.iter().enumerate() {
        if module.is_generated {
            continue;
        }
        register_impl_method_counts(target, scopes, mod_idx, &module.data.rule_facts, &mut facts);
    }

    for (mod_idx, module) in target.modules.iter().enumerate() {
        if module.is_generated {
            continue;
        }
        register_module_behaviors(
            target,
            scopes,
            mod_idx,
            &module.file_rel,
            &module.data.rule_facts,
            &mut facts,
        );
    }

    finalize_impl_forward_groups(&mut facts);
    facts
}

fn register_module_decls(
    target: &LoadedTarget,
    scopes: &[ModuleScope],
    mod_idx: usize,
    file_rel: &str,
    rf: &crate::extract::ModRuleFacts,
    facts: &mut TargetFacts,
) {
    collect_resolved_lock_leaks(target, scopes, mod_idx, file_rel, &rf.pub_api_types, facts);
    for tr in &rf.traits {
        facts.traits.insert((mod_idx, tr.clone()));
    }
    for st in &rf.mutable_statics {
        facts.mutable_statics.insert(
            (mod_idx, st.name.clone()),
            StaticInfo {
                file_rel: file_rel.to_string(),
                name: st.name.clone(),
                line: st.line,
            },
        );
    }
    for s in &rf.structs {
        if let Some((member_count, shape)) = &s.shape {
            facts.shapes.push(ShapeInfo {
                file_rel: file_rel.to_string(),
                name: s.name.clone(),
                line: s.line,
                member_count: *member_count,
                shape: shape.clone(),
            });
        }
        let fields = resolve_struct_fields(target, scopes, mod_idx, &s.fields);
        facts.types.insert(
            (mod_idx, s.name.clone()),
            TypeInfo {
                mod_idx,
                file_rel: file_rel.to_string(),
                name: s.name.clone(),
                line: s.line,
                is_struct: true,
                is_repr_c: s.is_repr_c,
                is_copy: s.is_copy,
                is_serde_dto_candidate: s.is_serde_dto_candidate,
                inherent_methods: 0,
                has_mutating_method: false,
                fields,
                ctor_collab_types: Vec::new(),
                ctor_line: None,
            },
        );
    }
    for e in &rf.enums {
        if let Some((member_count, shape)) = &e.shape {
            facts.shapes.push(ShapeInfo {
                file_rel: file_rel.to_string(),
                name: e.name.clone(),
                line: e.line,
                member_count: *member_count,
                shape: shape.clone(),
            });
        }
        facts.types.insert(
            (mod_idx, e.name.clone()),
            TypeInfo {
                mod_idx,
                file_rel: file_rel.to_string(),
                name: e.name.clone(),
                line: e.line,
                is_struct: false,
                is_repr_c: e.is_repr_c,
                is_copy: false,
                is_serde_dto_candidate: false,
                inherent_methods: 0,
                has_mutating_method: false,
                fields: Vec::new(),
                ctor_collab_types: Vec::new(),
                ctor_line: None,
            },
        );
    }
}

fn collect_resolved_lock_leaks(
    target: &LoadedTarget,
    scopes: &[ModuleScope],
    mod_idx: usize,
    file_rel: &str,
    api_sites: &[ApiTypeSite],
    facts: &mut TargetFacts,
) {
    for site in api_sites {
        let Some(pattern) = site
            .types
            .iter()
            .find_map(|st| find_resolved_lock_leak(target, scopes, mod_idx, st))
        else {
            continue;
        };
        facts
            .lock_leaks
            .entry(file_rel.to_string())
            .or_default()
            .push(LockLeakSite {
                line: site.line,
                owner: site.owner.clone(),
                pattern,
            });
    }
}

fn find_resolved_lock_leak(
    target: &LoadedTarget,
    scopes: &[ModuleScope],
    mod_idx: usize,
    st: &SimpleType,
) -> Option<&'static str> {
    if let Some(direct) = match_direct_lock_leak(target, scopes, mod_idx, st) {
        return Some(direct);
    }
    st.args
        .iter()
        .find_map(|inner| find_resolved_lock_leak(target, scopes, mod_idx, inner))
}

fn match_direct_lock_leak(
    target: &LoadedTarget,
    scopes: &[ModuleScope],
    mod_idx: usize,
    st: &SimpleType,
) -> Option<&'static str> {
    let outer = classify_lock_wrapper_type(target, scopes, mod_idx, st)?;
    let has_inner = |kind: &str| {
        st.args
            .iter()
            .any(|a| classify_lock_inner_type(target, scopes, mod_idx, a) == Some(kind))
    };
    if outer == "Arc" && has_inner("Mutex") {
        return Some("Arc<Mutex<...>>");
    }
    if outer == "Arc" && has_inner("RwLock") {
        return Some("Arc<RwLock<...>>");
    }
    if outer == "Rc" && has_inner("RefCell") {
        return Some("Rc<RefCell<...>>");
    }
    None
}

fn classify_lock_wrapper_type(
    target: &LoadedTarget,
    scopes: &[ModuleScope],
    mod_idx: usize,
    st: &SimpleType,
) -> Option<&'static str> {
    let resolved = resolve_external_type_canonical(target, scopes, mod_idx, st)?;
    let last = resolved.last()?.as_str();
    let root = resolved.first()?.as_str();
    let is_std_or_alloc = matches!(root, "std" | "alloc" | "core") || resolved.len() == 1;
    if !is_std_or_alloc {
        return None;
    }
    match last {
        "Arc" => Some("Arc"),
        "Rc" => Some("Rc"),
        _ => None,
    }
}

fn classify_lock_inner_type(
    target: &LoadedTarget,
    scopes: &[ModuleScope],
    mod_idx: usize,
    st: &SimpleType,
) -> Option<&'static str> {
    let resolved = resolve_external_type_canonical(target, scopes, mod_idx, st)?;
    let last = resolved.last()?.as_str();
    let root = resolved.first()?.as_str();
    let known_lock_crate = matches!(
        root,
        "std" | "alloc" | "core" | "parking_lot" | "tokio" | "async_lock" | "futures" | "spin"
    ) || resolved.len() == 1;
    if !known_lock_crate {
        return None;
    }
    match last {
        "Mutex" => Some("Mutex"),
        "RwLock" => Some("RwLock"),
        "RefCell" => Some("RefCell"),
        _ => None,
    }
}

/// Resolves a type path to its canonical external path, returning `None` if it resolves to a
/// first-party definition inside the crate (preventing false positives on local `struct Arc<T>`).
fn resolve_external_type_canonical(
    target: &LoadedTarget,
    scopes: &[ModuleScope],
    mod_idx: usize,
    st: &SimpleType,
) -> Option<Vec<String>> {
    if st.path.is_empty() {
        return None;
    }
    if !st.leading_colon && resolve_symbol_segs(target, scopes, mod_idx, &st.path).is_some() {
        return None;
    }
    if !st.leading_colon
        && st.path.len() == 1
        && let Some(mapped) = scopes[mod_idx].external_sym_targets.get(&st.path[0])
    {
        return Some(mapped.clone());
    }
    Some(st.path.clone())
}

fn resolve_struct_fields(
    target: &LoadedTarget,
    scopes: &[ModuleScope],
    mod_idx: usize,
    extracted: &[ExtractedField],
) -> Vec<FieldInfo> {
    extracted
        .iter()
        .map(|f| FieldInfo {
            name: f.name.clone(),
            is_pub: f.is_pub,
            line: f.line,
            type_ref: f
                .type_path
                .as_ref()
                .and_then(|p| resolve_symbol_segs(target, scopes, mod_idx, p)),
            raw_type_name: f.raw_type_name.clone(),
            is_trait_object: f.is_trait_object,
            is_std_value: f.is_std_value,
        })
        .collect()
}

fn register_impl_method_counts(
    target: &LoadedTarget,
    scopes: &[ModuleScope],
    mod_idx: usize,
    rf: &crate::extract::ModRuleFacts,
    facts: &mut TargetFacts,
) {
    for imp in &rf.impls {
        if imp.is_trait_impl {
            maybe_mark_manual_copy(target, scopes, mod_idx, imp, facts);
            continue;
        }
        let Some(owner) = resolve_symbol_segs(target, scopes, mod_idx, &imp.self_ty_path) else {
            continue;
        };
        let Some(ty) = facts.types.get_mut(&owner) else {
            continue;
        };
        ty.inherent_methods = ty.inherent_methods.saturating_add(imp.active_method_count);
        ty.has_mutating_method |= imp.has_mutating_method;
    }
}

fn maybe_mark_manual_copy(
    target: &LoadedTarget,
    scopes: &[ModuleScope],
    mod_idx: usize,
    imp: &crate::extract::ExtractedImpl,
    facts: &mut TargetFacts,
) {
    let Some((leading_colon, trait_path)) = &imp.trait_impl_path else {
        return;
    };
    if !is_std_copy_trait(target, scopes, mod_idx, *leading_colon, trait_path) {
        return;
    }
    let Some(owner) = resolve_symbol_segs(target, scopes, mod_idx, &imp.self_ty_path) else {
        return;
    };
    if let Some(ty) = facts.types.get_mut(&owner) {
        ty.is_copy = true;
    }
}

fn is_std_copy_trait(
    target: &LoadedTarget,
    scopes: &[ModuleScope],
    mod_idx: usize,
    leading_colon: bool,
    trait_path: &[String],
) -> bool {
    if trait_path.is_empty() {
        return false;
    }
    if !leading_colon && resolve_symbol_segs(target, scopes, mod_idx, trait_path).is_some() {
        return false;
    }
    let resolved = expand_external_trait_path(scopes, mod_idx, leading_colon, trait_path);
    matches!(
        resolved
            .iter()
            .map(String::as_str)
            .collect::<Vec<_>>()
            .as_slice(),
        ["Copy"] | ["core", "marker", "Copy"] | ["std", "marker", "Copy"]
    )
}

fn expand_external_trait_path(
    scopes: &[ModuleScope],
    mod_idx: usize,
    leading_colon: bool,
    trait_path: &[String],
) -> Vec<String> {
    if leading_colon {
        return trait_path.to_vec();
    }
    let Some(mapped) = scopes[mod_idx].external_sym_targets.get(&trait_path[0]) else {
        return trait_path.to_vec();
    };
    let mut out = mapped.clone();
    out.extend_from_slice(&trait_path[1..]);
    out
}

fn register_module_behaviors(
    target: &LoadedTarget,
    scopes: &[ModuleScope],
    mod_idx: usize,
    file_rel: &str,
    rf: &crate::extract::ModRuleFacts,
    facts: &mut TargetFacts,
) {
    for s in &rf.structs {
        record_struct_field_refs(&(mod_idx, s.name.clone()), facts);
    }

    for imp in &rf.impls {
        if imp.is_trait_impl {
            continue;
        }
        let owner = resolve_symbol_segs(target, scopes, mod_idx, &imp.self_ty_path);
        if let Some(owner_key) = &owner {
            update_ctor_collaborators(
                target,
                scopes,
                mod_idx,
                owner_key,
                imp.ctor_line,
                &imp.ctor_params,
                facts,
            );
            accumulate_impl_forwards(target, scopes, mod_idx, file_rel, owner_key, imp, facts);
        }
    }

    collect_free_forwards(
        target,
        scopes,
        mod_idx,
        file_rel,
        rf.free_pub_fn_count,
        &rf.free_forwards,
        facts,
    );

    for tr in &rf.type_refs {
        let Some(owner) = resolve_symbol_segs(target, scopes, mod_idx, &tr.owner_path) else {
            continue;
        };
        let Some(dest) = resolve_symbol_segs(target, scopes, mod_idx, &tr.target_path) else {
            continue;
        };
        if owner != dest && facts.types.contains_key(&dest) {
            record_type_ref(&mut facts.type_refs, owner, dest, tr.line, tr.is_non_wiring);
        }
    }

    for fw in &rf.field_writes {
        if let Some(owner) = resolve_receiver_ref(target, scopes, mod_idx, &fw.receiver, facts) {
            record_field_write(owner, &fw.field, file_rel, fw.line, facts);
        }
    }

    for sw in &rf.static_writes {
        if let Some(sym) = resolve_symbol_segs(target, scopes, mod_idx, &sw.path) {
            record_static_write(sym, file_rel, sw.line, facts);
        }
    }
}

fn record_struct_field_refs(owner_key: &TypeKey, facts: &mut TargetFacts) {
    let Some(ty) = facts.types.get(owner_key) else {
        return;
    };
    if ty.is_repr_c || ty.is_dto() {
        return;
    }
    let refs: Vec<(TypeKey, u32)> = ty
        .fields
        .iter()
        .filter_map(|f| f.type_ref.clone().map(|r| (r, f.line)))
        .collect();
    for (dest, line) in refs {
        if dest != *owner_key && facts.types.contains_key(&dest) {
            record_type_ref(&mut facts.type_refs, owner_key.clone(), dest, line, true);
        }
    }
}

fn update_ctor_collaborators(
    target: &LoadedTarget,
    scopes: &[ModuleScope],
    mod_idx: usize,
    owner_key: &TypeKey,
    ctor_line: Option<u32>,
    params: &[CtorParam],
    facts: &mut TargetFacts,
) {
    if params.is_empty() {
        return;
    }
    let collabs: Vec<String> = params
        .iter()
        .filter(|p| is_ctor_param_collaborator(target, scopes, mod_idx, p, facts))
        .map(|p| p.raw_type_name.clone())
        .collect();
    let Some(ty) = facts.types.get_mut(owner_key) else {
        return;
    };
    if collabs.len() > ty.ctor_collab_types.len() {
        ty.ctor_collab_types = collabs;
        ty.ctor_line = ctor_line;
    }
}

fn is_ctor_param_collaborator(
    target: &LoadedTarget,
    scopes: &[ModuleScope],
    mod_idx: usize,
    p: &CtorParam,
    facts: &TargetFacts,
) -> bool {
    if p.is_trait_object {
        return true;
    }
    if p.is_std_value {
        return false;
    }
    let Some(tpath) = &p.type_path else {
        return false;
    };
    let Some(resolved) = resolve_symbol_segs(target, scopes, mod_idx, tpath) else {
        return false;
    };
    facts.traits.contains(&resolved)
        || facts
            .types
            .get(&resolved)
            .is_some_and(TypeInfo::is_collaborator)
}

fn accumulate_impl_forwards(
    target: &LoadedTarget,
    scopes: &[ModuleScope],
    mod_idx: usize,
    file_rel: &str,
    owner_key: &TypeKey,
    imp: &crate::extract::ExtractedImpl,
    facts: &mut TargetFacts,
) {
    let accepted: Vec<ForwardSite> = imp
        .forwards
        .iter()
        .filter_map(|cand| {
            resolve_forward_candidate(
                target,
                scopes,
                mod_idx,
                file_rel,
                cand,
                Some(owner_key),
                facts,
            )
        })
        .collect();
    let entry = facts
        .impl_forward_groups
        .entry(owner_key.clone())
        .or_insert_with(|| (0, Vec::new()));
    entry.0 += imp.pub_method_count;
    for site in accepted {
        entry.1.push((file_rel.to_string(), site));
    }
}

fn finalize_impl_forward_groups(facts: &mut TargetFacts) {
    let groups = std::mem::take(&mut facts.impl_forward_groups);
    for (_owner, (total_pub, forwards)) in groups {
        if total_pub == 0 || forwards.len() * 2 < total_pub {
            continue;
        }
        for (file_rel, site) in forwards {
            facts.file_forwards.entry(file_rel).or_default().push(site);
        }
    }
}

fn collect_free_forwards(
    target: &LoadedTarget,
    scopes: &[ModuleScope],
    mod_idx: usize,
    file_rel: &str,
    total_pub: usize,
    candidates: &[ForwardCandidate],
    facts: &mut TargetFacts,
) {
    if total_pub == 0 || candidates.is_empty() {
        return;
    }
    let accepted: Vec<ForwardSite> = candidates
        .iter()
        .filter_map(|cand| {
            resolve_forward_candidate(target, scopes, mod_idx, file_rel, cand, None, facts)
        })
        .collect();
    if accepted.len() * 2 >= total_pub {
        facts
            .file_forwards
            .entry(file_rel.to_string())
            .or_default()
            .extend(accepted);
    }
}

fn resolve_forward_candidate(
    target: &LoadedTarget,
    scopes: &[ModuleScope],
    mod_idx: usize,
    file_rel: &str,
    cand: &ForwardCandidate,
    owner_key: Option<&TypeKey>,
    facts: &TargetFacts,
) -> Option<ForwardSite> {
    match &cand.target {
        ForwardTarget::CallPath { path, display } => {
            resolve_call_forward(target, scopes, mod_idx, file_rel, cand, path, display)
        }
        ForwardTarget::SelfFieldMethod { field, method } => {
            resolve_self_field_forward(target, file_rel, cand, owner_key, field, method, facts)
        }
    }
}

fn resolve_call_forward(
    target: &LoadedTarget,
    scopes: &[ModuleScope],
    mod_idx: usize,
    file_rel: &str,
    cand: &ForwardCandidate,
    path: &[String],
    display: &str,
) -> Option<ForwardSite> {
    let dest_mod = if path.len() >= 2 {
        resolve_qualified_segs_mod(target, scopes, mod_idx, path)?
    } else {
        resolve_symbol_segs(target, scopes, mod_idx, path)?.0
    };
    let dest_rel = &target.modules[dest_mod].file_rel;
    if dest_rel == file_rel {
        return None;
    }
    Some(ForwardSite {
        name: cand.name.clone(),
        line: cand.line,
        target_desc: format!("{display} ({dest_rel})"),
    })
}

fn resolve_self_field_forward(
    target: &LoadedTarget,
    file_rel: &str,
    cand: &ForwardCandidate,
    owner_key: Option<&TypeKey>,
    field: &str,
    method: &str,
    facts: &TargetFacts,
) -> Option<ForwardSite> {
    let owner = owner_key?;
    let ty = facts.types.get(owner)?;
    let fld = ty.fields.iter().find(|f| f.name == field)?;
    let (dest_mod, _) = fld.type_ref.as_ref()?;
    let dest_rel = &target.modules[*dest_mod].file_rel;
    if dest_rel == file_rel {
        return None;
    }
    Some(ForwardSite {
        name: cand.name.clone(),
        line: cand.line,
        target_desc: format!("{method}() ({dest_rel})"),
    })
}

fn resolve_receiver_ref(
    target: &LoadedTarget,
    scopes: &[ModuleScope],
    mod_idx: usize,
    recv: &ReceiverRef,
    facts: &TargetFacts,
) -> Option<TypeKey> {
    match recv {
        ReceiverRef::TypePath(path) => resolve_symbol_segs(target, scopes, mod_idx, path),
        ReceiverRef::SelfField { owner_path, field } => {
            let owner = resolve_symbol_segs(target, scopes, mod_idx, owner_path)?;
            let ty = facts.types.get(&owner)?;
            ty.fields
                .iter()
                .find(|f| f.name == *field)
                .and_then(|f| f.type_ref.clone())
        }
    }
}

fn record_field_write(
    owner: TypeKey,
    field_name: &str,
    writer_rel: &str,
    line: u32,
    facts: &mut TargetFacts,
) {
    let Some(ty) = facts.types.get(&owner) else {
        return;
    };
    if !ty.is_behavior() || ty.file_rel == writer_rel {
        return;
    }
    if !ty.fields.iter().any(|f| f.name == field_name && f.is_pub) {
        return;
    }
    let entry = facts
        .field_writes
        .entry((owner.0, owner.1, field_name.to_string()))
        .or_default()
        .entry(writer_rel.to_string())
        .or_insert(line);
    if line < *entry {
        *entry = line;
    }
}

fn record_static_write(sym: TypeKey, writer_rel: &str, line: u32, facts: &mut TargetFacts) {
    let Some(st) = facts.mutable_statics.get(&sym) else {
        return;
    };
    if st.file_rel == writer_rel {
        return;
    }
    let entry = facts
        .static_writes
        .entry(sym)
        .or_default()
        .entry(writer_rel.to_string())
        .or_insert(line);
    if line < *entry {
        *entry = line;
    }
}

fn record_type_ref(
    map: &mut TypeRefMap,
    from: TypeKey,
    to: TypeKey,
    line: u32,
    is_non_wiring: bool,
) {
    let entry = map
        .entry(from)
        .or_default()
        .entry(to)
        .or_insert((line, is_non_wiring));
    if line < entry.0 {
        entry.0 = line;
    }
    entry.1 |= is_non_wiring;
}

fn emit_arc_mutex_leaks(facts: &TargetFacts) -> Vec<Finding> {
    let mut out = Vec::new();
    for (file_rel, sites) in &facts.lock_leaks {
        if sites.is_empty() {
            continue;
        }
        let mut sorted = sites.clone();
        sorted.sort_by(|a, b| a.line.cmp(&b.line).then_with(|| a.owner.cmp(&b.owner)));
        let first_line = sorted[0].line;
        out.push(Finding {
            rule: "rust/arc-mutex-leak".to_string(),
            language: Language::Rust,
            key: scoped_key(Language::Rust, "", file_rel.clone()),
            measure: u32::try_from(sorted.len()).unwrap_or(1),
            unit: "sites".to_string(),
            title: format!(
                "`{file_rel}` exposes shared lock handles in {}",
                plural(sorted.len(), "public API site", "public API sites")
            ),
            at: format!("{file_rel}:{first_line}"),
            notes: sorted
                .iter()
                .take(8)
                .map(|s| {
                    format!(
                        "{file_rel}:{}: `{}` exposes `{}`",
                        s.line, s.owner, s.pattern
                    )
                })
                .collect(),
            body: vec![
                "keep Arc<Mutex/RwLock> or Rc<RefCell> private behind domain methods".to_string(),
            ],
        });
    }
    out
}

fn emit_tangles(facts: &TargetFacts) -> Vec<Finding> {
    let mut seen: FxHashSet<String> = FxHashSet::default();
    let mut out = Vec::new();

    for (a, targets) in &facts.type_refs {
        let Some(ty_a) = facts.types.get(a) else {
            continue;
        };
        if !ty_a.is_behavior() {
            continue;
        }
        emit_tangles_for_type(a, ty_a, targets, facts, &mut seen, &mut out);
    }
    out
}

fn emit_tangles_for_type(
    a: &TypeKey,
    ty_a: &TypeInfo,
    targets: &BTreeMap<TypeKey, (u32, bool)>,
    facts: &TargetFacts,
    seen: &mut FxHashSet<String>,
    out: &mut Vec<Finding>,
) {
    for (b, &(line_a, non_wiring_a)) in targets {
        let Some(&(line_b, non_wiring_b)) = facts.type_refs.get(b).and_then(|m| m.get(a)) else {
            continue;
        };
        if !non_wiring_a || !non_wiring_b {
            continue;
        }
        let Some(ty_b) = facts.types.get(b) else {
            continue;
        };
        if !ty_b.is_behavior() || ty_a.file_rel == ty_b.file_rel || ty_a.mod_idx == ty_b.mod_idx {
            continue;
        }
        let id_a = format!("{}#{}", ty_a.file_rel, ty_a.name);
        let id_b = format!("{}#{}", ty_b.file_rel, ty_b.name);
        let mut pair = [id_a, id_b];
        pair.sort();
        let key = scoped_key(Language::Rust, "", format!("{} ~ {}", pair[0], pair[1]));
        if !seen.insert(key.clone()) {
            continue;
        }
        out.push(Finding {
            rule: "tangle".to_string(),
            language: Language::Rust,
            key,
            measure: 1,
            unit: "pair".to_string(),
            title: format!("`{}` and `{}` know each other", ty_a.name, ty_b.name),
            at: format!("{}:{line_a}", ty_a.file_rel),
            notes: vec![
                format!(
                    "{}:{line_a}: {} uses {}",
                    ty_a.file_rel, ty_a.name, ty_b.name
                ),
                format!(
                    "{}:{line_b}: {} uses {}",
                    ty_b.file_rel, ty_b.name, ty_a.name
                ),
            ],
            body: vec![format!(
                "{} ({}) ◀━━▶ {} ({})",
                ty_a.name, ty_a.file_rel, ty_b.name, ty_b.file_rel
            )],
        });
    }
}

fn emit_field_leaks(facts: &TargetFacts, config: &Config) -> Vec<Finding> {
    let min_users = usize::try_from(config.rule_limit("field-leak", "minUsers")).unwrap_or(1);
    let mut out = Vec::new();

    for ((mod_idx, type_name, field_name), users) in &facts.field_writes {
        if users.len() < min_users {
            continue;
        }
        let Some(ty) = facts.types.get(&(*mod_idx, type_name.clone())) else {
            continue;
        };
        let field_line = ty
            .fields
            .iter()
            .find(|f| f.name == *field_name)
            .map(|f| f.line)
            .unwrap_or(ty.line);
        let modules: BTreeSet<&str> = users.keys().map(|p| dir_of(p)).collect();
        out.push(Finding {
            rule: "field-leak".to_string(),
            language: Language::Rust,
            key: scoped_key(
                Language::Rust,
                "",
                format!("{}#{type_name}.{field_name}", ty.file_rel),
            ),
            measure: u32::try_from(users.len()).unwrap_or(1),
            unit: "files".to_string(),
            title: format!(
                "`{type_name}.{field_name}` is changed outside `{type_name}`: {} in {}",
                plural(users.len(), "file", "files"),
                plural(modules.len(), "module", "modules")
            ),
            at: format!("{}:{field_line}", ty.file_rel),
            notes: users
                .iter()
                .take(8)
                .map(|(f, line)| format!("{f}:{line}"))
                .collect(),
            body: vec![format!(
                "{type_name}.{field_name} ◀━ {}",
                modules.into_iter().collect::<Vec<_>>().join(", ")
            )],
        });
    }
    out
}

fn emit_shared_state(facts: &TargetFacts, config: &Config) -> Vec<Finding> {
    let min_writers = usize::try_from(config.rule_limit("shared-state", "minWriters")).unwrap_or(2);
    let mut out = Vec::new();

    for (sym, writers) in &facts.static_writes {
        if writers.len() < min_writers {
            continue;
        }
        let Some(st) = facts.mutable_statics.get(sym) else {
            continue;
        };
        let mut body = Vec::new();
        if writers.len() > 8 {
            body.push(format!("and {} more writers", writers.len() - 8));
        }
        out.push(Finding {
            rule: "shared-state".to_string(),
            language: Language::Rust,
            key: scoped_key(Language::Rust, "", format!("{}#{}", st.file_rel, st.name)),
            measure: u32::try_from(writers.len()).unwrap_or(1),
            unit: "files".to_string(),
            title: format!(
                "`{}` is shared static state that {}",
                st.name,
                plural(writers.len(), "other file changes", "other files change")
            ),
            at: format!("{}:{}", st.file_rel, st.line),
            notes: writers
                .iter()
                .take(8)
                .map(|(file, line)| format!("{file}:{line}: writes to {}", st.name))
                .collect(),
            body,
        });
    }
    out
}

fn emit_shallow_modules(facts: &TargetFacts, config: &Config) -> Vec<Finding> {
    let min_forwards =
        usize::try_from(config.rule_limit("shallow-module", "minForwards")).unwrap_or(3);
    let mut out = Vec::new();

    for (file_rel, forwards) in &facts.file_forwards {
        if forwards.len() < min_forwards {
            continue;
        }
        let first_line = forwards[0].line;
        out.push(Finding {
            rule: "shallow-module".to_string(),
            language: Language::Rust,
            key: scoped_key(Language::Rust, "", file_rel.clone()),
            measure: u32::try_from(forwards.len()).unwrap_or(1),
            unit: "forwards".to_string(),
            title: format!(
                "`{file_rel}` has {} that only pass their arguments on",
                plural(forwards.len(), "function", "functions")
            ),
            at: format!("{file_rel}:{first_line}"),
            notes: forwards
                .iter()
                .take(8)
                .map(|f| format!("{file_rel}:{}: {} ━▶ {}", f.line, f.name, f.target_desc))
                .collect(),
            body: vec!["each one adds a name to learn and hides nothing".to_string()],
        });
    }
    out
}

fn emit_wide_injections(facts: &TargetFacts, config: &Config) -> Vec<Finding> {
    let max = usize::try_from(config.rule_limit("wide-injection", "max")).unwrap_or(9);
    let mut out = Vec::new();

    for ty in facts.types.values() {
        if !ty.is_struct || ty.is_repr_c || ty.is_dto() {
            continue;
        }
        let field_collabs: Vec<String> = ty
            .fields
            .iter()
            .filter(|f| is_field_collaborator(f, facts))
            .map(|f| f.raw_type_name.clone())
            .collect();
        let (deps, line) = if ty.ctor_collab_types.len() > field_collabs.len() {
            (&ty.ctor_collab_types, ty.ctor_line.unwrap_or(ty.line))
        } else {
            (&field_collabs, ty.line)
        };
        if deps.len() <= max {
            continue;
        }
        out.push(Finding {
            rule: "wide-injection".to_string(),
            language: Language::Rust,
            key: scoped_key(Language::Rust, "", format!("{}#{}", ty.file_rel, ty.name)),
            measure: u32::try_from(deps.len()).unwrap_or(1),
            unit: "collaborators".to_string(),
            title: format!(
                "`{}` depends on {} collaborators, more than {max}",
                ty.name,
                deps.len()
            ),
            at: format!("{}:{line}", ty.file_rel),
            notes: Vec::new(),
            body: vec![format!("{} ━▶ {}", ty.name, deps.join(", "))],
        });
    }
    out
}

fn is_field_collaborator(field: &FieldInfo, facts: &TargetFacts) -> bool {
    if field.is_trait_object {
        return true;
    }
    if field.is_std_value {
        return false;
    }
    let Some(ref_key) = &field.type_ref else {
        return false;
    };
    facts.traits.contains(ref_key)
        || facts
            .types
            .get(ref_key)
            .is_some_and(TypeInfo::is_collaborator)
}

fn emit_duplicate_types(groups: DupTypeGroups) -> Vec<Finding> {
    let mut out = Vec::new();
    let mut used_keys: FxHashSet<String> = FxHashSet::default();

    for ((package_key, name, shape), copies) in groups {
        if copies.len() < 2 {
            continue;
        }
        let first_file = copies.keys().next().expect("at least 2 copies");
        let (first_line, member_count) = copies[first_file];
        let hash = fnv1a_64_hex(&shape);
        let base_key = scoped_key(Language::Rust, "", format!("{package_key}#{name}#{hash}"));
        let mut key = base_key.clone();
        let mut suffix = 2u32;
        while !used_keys.insert(key.clone()) {
            key = format!("{base_key}#{suffix}");
            suffix += 1;
        }
        let mut body = Vec::new();
        if copies.len() > 8 {
            body.push(format!("and {} more copies", copies.len() - 8));
        }
        out.push(Finding {
            rule: "duplicate-type".to_string(),
            language: Language::Rust,
            key,
            measure: u32::try_from(copies.len()).unwrap_or(2),
            unit: "copies".to_string(),
            title: format!(
                "`{name}` is declared {} times with the same {}",
                copies.len(),
                plural(member_count as usize, "member", "members")
            ),
            at: format!("{first_file}:{first_line}"),
            notes: copies
                .iter()
                .take(8)
                .map(|(file, (line, _))| format!("{file}:{line}: a copy of {name}"))
                .collect(),
            body,
        });
    }
    out
}

fn fnv1a_64_hex(input: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for b in input.as_bytes() {
        hash ^= u64::from(*b);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}
