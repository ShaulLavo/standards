use crate::extract::{FlatUse, ItemVis};
use crate::loader::LoadedTarget;
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::{BTreeMap, VecDeque};
use structure_lint_core::model::{EdgeKind, UnresolvedImport};

#[derive(Debug, Clone)]
pub struct ResolvedModEdge {
    pub from_mod: usize,
    pub to_mod: usize,
    pub kind: EdgeKind,
    pub line: u32,
}

#[derive(Debug, Default)]
pub struct ModuleScope {
    pub local_defs: FxHashSet<String>,
    pub local_type_defs: FxHashMap<String, usize>,
    pub has_macro_item: bool,
    pub mod_aliases: FxHashMap<String, usize>,
    pub pub_mod_aliases: FxHashMap<String, usize>,
    pub pub_mod_alias_vis: FxHashMap<String, usize>,
    pub sym_imports: FxHashMap<String, (usize, String)>,
    pub pub_sym_reexports: FxHashMap<String, (usize, String)>,
    pub pub_sym_reexport_vis: FxHashMap<String, usize>,
    pub glob_sources: Vec<usize>,
    pub pub_glob_sources: Vec<usize>,
    pub pub_glob_vis: FxHashMap<usize, usize>,
    pub pub_external_reexports: FxHashSet<String>,
    pub pub_external_reexport_vis: FxHashMap<String, usize>,
    pub priv_external_bindings: FxHashSet<String>,
    pub external_sym_targets: FxHashMap<String, Vec<String>>,
    pub has_external_pub_glob: bool,
    pub has_external_priv_glob: bool,
    pub external_aliases: FxHashSet<String>,
}

pub struct ResolvedTarget {
    pub scopes: Vec<ModuleScope>,
    pub edges: Vec<ResolvedModEdge>,
    pub unresolved: Vec<UnresolvedImport>,
    pub external_unresolved: u32,
}

enum UseOutcome {
    InternalMod {
        target_mod: usize,
        bind_name: Option<String>,
    },
    InternalSym {
        edge_mod: usize,
        def_mod: usize,
        def_name: String,
        bind_name: Option<String>,
    },
    InternalGlob {
        source_mod: usize,
    },
    External {
        bind_name: Option<String>,
        target_segs: Vec<String>,
        is_glob: bool,
        unknown_crate: bool,
    },
    OpaqueMacro,
    LocalOrSelf,
    Pending,
    Broken(String),
}

enum RootKind {
    Internal(usize, usize),
    External(bool),
    LocalOrPrelude,
    SuperPastRoot,
}

struct UseOutput {
    edge_map: BTreeMap<(usize, usize, bool), u32>,
    unresolved: Vec<UnresolvedImport>,
    external_unresolved: u32,
}

struct ResolveEnv<'a> {
    target: &'a LoadedTarget,
    scopes: &'a [ModuleScope],
    crate_macros: &'a FxHashMap<String, usize>,
}

pub fn resolve_target(target: &LoadedTarget) -> ResolvedTarget {
    let mod_count = target.modules.len();
    let mut scopes: Vec<ModuleScope> = (0..mod_count).map(|_| ModuleScope::default()).collect();
    let mut crate_macros: FxHashMap<String, usize> = FxHashMap::default();

    for (mod_idx, module) in target.modules.iter().enumerate() {
        init_module_scope(
            target,
            mod_idx,
            module,
            &mut scopes[mod_idx],
            &mut crate_macros,
        );
    }

    let mut out = UseOutput {
        edge_map: BTreeMap::new(),
        unresolved: Vec::new(),
        external_unresolved: 0,
    };

    // Convergent fixed-point loop for module-level `use` / `pub use` chains of arbitrary depth.
    // Zero edges are recorded during convergence so provisional bindings never pollute the graph.
    let total_uses: usize = target.modules.iter().map(|m| m.data.uses.len()).sum();
    let max_rounds = total_uses.saturating_add(mod_count).saturating_add(16);
    for _ in 0..max_rounds {
        let changed = run_use_round(target, &crate_macros, &mut scopes);
        if !changed {
            break;
        }
    }

    let env = ResolveEnv {
        target,
        scopes: &scopes,
        crate_macros: &crate_macros,
    };
    run_final_use_diagnostics(&env, &mut out);

    for (mod_idx, module) in target.modules.iter().enumerate() {
        record_qualified_path_edges(
            &env,
            mod_idx,
            &module.file_rel,
            None,
            &module.data.qualified_paths,
            &mut out,
        );
        resolve_module_block_scopes(
            &env,
            mod_idx,
            &module.file_rel,
            &module.data.block_scopes,
            &mut out,
        );
    }

    let edges = out
        .edge_map
        .into_iter()
        .map(|((from_mod, to_mod, is_reexport), line)| ResolvedModEdge {
            from_mod,
            to_mod,
            kind: if is_reexport {
                EdgeKind::ReExport
            } else {
                EdgeKind::Runtime
            },
            line,
        })
        .collect();

    ResolvedTarget {
        scopes,
        edges,
        unresolved: out.unresolved,
        external_unresolved: out.external_unresolved,
    }
}

fn init_module_scope(
    target: &LoadedTarget,
    mod_idx: usize,
    module: &crate::loader::LoadedModule,
    scope: &mut ModuleScope,
    crate_macros: &mut FxHashMap<String, usize>,
) {
    scope.has_macro_item = module.data.has_macro_item;
    for def in &module.data.local_defs {
        scope.local_defs.insert(def.clone());
    }
    for (name, vis) in &module.data.local_type_defs {
        let vis_scope = resolve_vis_scope(target, mod_idx, vis);
        update_widest_vis(target, &mut scope.local_type_defs, name.clone(), vis_scope);
    }
    for mac in &module.data.local_macros {
        crate_macros.entry(mac.clone()).or_insert(mod_idx);
    }
    for alias in &module.data.external_aliases {
        scope.external_aliases.insert(alias.clone());
    }
}

#[derive(Debug, Clone, Default)]
struct LocalOverlay {
    parent: Option<usize>,
    mod_aliases: FxHashMap<String, usize>,
    sym_imports: FxHashMap<String, (usize, String)>,
    external_bindings: FxHashSet<String>,
    external_sym_targets: FxHashMap<String, Vec<String>>,
    glob_sources: Vec<usize>,
    has_external_glob: bool,
}

#[derive(Clone, Copy)]
struct BlockScopeRef<'a> {
    overlays: &'a [LocalOverlay],
    idx: usize,
}

fn run_use_round(
    target: &LoadedTarget,
    crate_macros: &FxHashMap<String, usize>,
    scopes: &mut [ModuleScope],
) -> bool {
    let mut changed = false;
    for (mod_idx, module) in target.modules.iter().enumerate() {
        for flat in &module.data.uses {
            let env = ResolveEnv {
                target,
                scopes,
                crate_macros,
            };
            let outcome = resolve_flat_use(&env, mod_idx, None, flat, false);
            changed |= apply_use_outcome(target, mod_idx, flat, outcome, scopes);
        }
    }
    changed
}

fn run_final_use_diagnostics(env: &ResolveEnv<'_>, out: &mut UseOutput) {
    for (mod_idx, module) in env.target.modules.iter().enumerate() {
        check_module_final_uses(env, mod_idx, &module.file_rel, None, &module.data.uses, out);
    }
}

fn resolve_module_block_scopes(
    env: &ResolveEnv<'_>,
    mod_idx: usize,
    rel_path: &str,
    block_scopes: &[crate::extract::ScopedBlock],
    out: &mut UseOutput,
) {
    if block_scopes.is_empty() {
        return;
    }
    let mut overlays: Vec<LocalOverlay> = Vec::with_capacity(block_scopes.len());
    for block in block_scopes {
        let idx = overlays.len();
        overlays.push(LocalOverlay {
            parent: block.parent,
            ..LocalOverlay::default()
        });
        converge_block_overlay(env, mod_idx, &block.uses, &mut overlays, idx);
        let scope_ref = BlockScopeRef {
            overlays: &overlays,
            idx,
        };
        check_module_final_uses(env, mod_idx, rel_path, Some(scope_ref), &block.uses, out);
        record_qualified_path_edges(env, mod_idx, rel_path, Some(scope_ref), &block.paths, out);
    }
}

fn converge_block_overlay(
    env: &ResolveEnv<'_>,
    mod_idx: usize,
    uses: &[FlatUse],
    overlays: &mut [LocalOverlay],
    idx: usize,
) {
    let max_rounds = uses.len().saturating_add(8);
    for _ in 0..max_rounds {
        let mut changed = false;
        for flat in uses {
            let scope_ref = BlockScopeRef { overlays, idx };
            let outcome = resolve_flat_use(env, mod_idx, Some(scope_ref), flat, false);
            changed |= apply_overlay_outcome(outcome, &mut overlays[idx]);
        }
        if !changed {
            break;
        }
    }
}

fn apply_overlay_outcome(outcome: UseOutcome, overlay: &mut LocalOverlay) -> bool {
    match outcome {
        UseOutcome::InternalMod {
            target_mod,
            bind_name: Some(name),
        } => {
            overlay.external_bindings.remove(&name);
            overlay.external_sym_targets.remove(&name);
            overlay.sym_imports.remove(&name);
            overlay.mod_aliases.insert(name, target_mod) != Some(target_mod)
        }
        UseOutcome::InternalSym {
            def_mod,
            def_name,
            bind_name: Some(name),
            ..
        } => {
            overlay.mod_aliases.remove(&name);
            overlay.external_bindings.remove(&name);
            overlay.external_sym_targets.remove(&name);
            let sym = (def_mod, def_name);
            overlay.sym_imports.insert(name, sym.clone()) != Some(sym)
        }
        UseOutcome::InternalGlob { source_mod } => apply_overlay_glob(overlay, source_mod),
        UseOutcome::External {
            bind_name,
            target_segs,
            is_glob,
            ..
        } => apply_overlay_external(overlay, bind_name, target_segs, is_glob),
        _ => false,
    }
}

fn apply_overlay_glob(overlay: &mut LocalOverlay, source_mod: usize) -> bool {
    if overlay.glob_sources.contains(&source_mod) {
        return false;
    }
    overlay.glob_sources.push(source_mod);
    true
}

fn apply_overlay_external(
    overlay: &mut LocalOverlay,
    bind_name: Option<String>,
    target_segs: Vec<String>,
    is_glob: bool,
) -> bool {
    let mut changed = false;
    if is_glob && !overlay.has_external_glob {
        overlay.has_external_glob = true;
        changed = true;
    }
    if let Some(name) = bind_name {
        overlay.mod_aliases.remove(&name);
        overlay.sym_imports.remove(&name);
        changed |= overlay.external_bindings.insert(name.clone());
        if !target_segs.is_empty() {
            changed |= overlay
                .external_sym_targets
                .insert(name, target_segs.clone())
                != Some(target_segs);
        }
    }
    changed
}

fn check_module_final_uses(
    env: &ResolveEnv<'_>,
    mod_idx: usize,
    rel_path: &str,
    overlay: Option<BlockScopeRef<'_>>,
    uses: &[FlatUse],
    out: &mut UseOutput,
) {
    for flat in uses {
        let outcome = resolve_flat_use(env, mod_idx, overlay, flat, true);
        record_final_use_outcome(mod_idx, rel_path, flat, outcome, out);
    }
}

fn record_final_use_outcome(
    mod_idx: usize,
    rel_path: &str,
    flat: &FlatUse,
    outcome: UseOutcome,
    out: &mut UseOutput,
) {
    let is_reexport = flat.vis.is_cross_module();
    match outcome {
        UseOutcome::InternalMod { target_mod, .. } if target_mod != mod_idx => {
            record_edge(
                &mut out.edge_map,
                mod_idx,
                target_mod,
                is_reexport,
                flat.line,
            );
        }
        UseOutcome::InternalSym { edge_mod, .. } if edge_mod != mod_idx => {
            record_edge(&mut out.edge_map, mod_idx, edge_mod, is_reexport, flat.line);
        }
        UseOutcome::InternalGlob { source_mod } if source_mod != mod_idx => {
            record_edge(
                &mut out.edge_map,
                mod_idx,
                source_mod,
                is_reexport,
                flat.line,
            );
        }
        UseOutcome::External {
            unknown_crate: true,
            ..
        } => {
            out.external_unresolved = out.external_unresolved.saturating_add(1);
        }
        UseOutcome::Broken(reason) => {
            out.unresolved.push(UnresolvedImport {
                file: rel_path.to_string(),
                line: flat.line,
                specifier: format_flat_use(flat),
                reason,
            });
        }
        _ => {}
    }
}

fn record_qualified_path_edges(
    env: &ResolveEnv<'_>,
    mod_idx: usize,
    rel_path: &str,
    overlay: Option<BlockScopeRef<'_>>,
    paths: &[(Vec<String>, u32)],
    out: &mut UseOutput,
) {
    for (segs, line) in paths {
        let result = resolve_qualified_path(env, mod_idx, overlay, segs);
        record_qualified_path_outcome(mod_idx, rel_path, segs, *line, result, out);
    }
}

fn record_qualified_path_outcome(
    mod_idx: usize,
    rel_path: &str,
    segs: &[String],
    line: u32,
    result: QualifiedPathResult,
    out: &mut UseOutput,
) {
    match result {
        QualifiedPathResult::InternalMod(dest) if dest != mod_idx => {
            record_edge(&mut out.edge_map, mod_idx, dest, false, line);
        }
        QualifiedPathResult::Broken(reason) => {
            out.unresolved.push(UnresolvedImport {
                file: rel_path.to_string(),
                line,
                specifier: segs.join("::"),
                reason,
            });
        }
        QualifiedPathResult::InternalMod(_)
        | QualifiedPathResult::ExternalOrIgnored
        | QualifiedPathResult::Opaque => {}
    }
}

enum QualifiedPathResult {
    InternalMod(usize),
    ExternalOrIgnored,
    Opaque,
    Broken(String),
}

fn resolve_qualified_path(
    env: &ResolveEnv<'_>,
    mod_idx: usize,
    overlay: Option<BlockScopeRef<'_>>,
    segs: &[String],
) -> QualifiedPathResult {
    if segs.len() < 2 {
        return QualifiedPathResult::ExternalOrIgnored;
    }
    let first = segs[0].as_str();
    let start_mod =
        match resolve_root_mod_with_overlay(env.target, env.scopes, mod_idx, overlay, first) {
            RootModLookup::Found(m) => m,
            RootModLookup::SuperPastRoot => {
                return QualifiedPathResult::Broken("super:: walks past crate root".to_string());
            }
            RootModLookup::NotInternalMod => return QualifiedPathResult::ExternalOrIgnored,
        };

    walk_qualified_internal(env, mod_idx, start_mod, &segs[1..])
}

enum QualifiedStep {
    Continue(usize),
    Done(QualifiedPathResult),
}

fn walk_qualified_internal(
    env: &ResolveEnv<'_>,
    origin_mod: usize,
    start_mod: usize,
    rest: &[String],
) -> QualifiedPathResult {
    let mut cur = start_mod;
    for (idx, seg_str) in rest.iter().enumerate() {
        let has_trailing = idx + 1 < rest.len();
        match step_qualified_segment(env, origin_mod, cur, seg_str.as_str(), has_trailing) {
            QualifiedStep::Continue(next) => cur = next,
            QualifiedStep::Done(res) => return res,
        }
    }
    QualifiedPathResult::InternalMod(cur)
}

fn step_qualified_segment(
    env: &ResolveEnv<'_>,
    origin_mod: usize,
    cur: usize,
    seg: &str,
    has_trailing: bool,
) -> QualifiedStep {
    if seg == "self" {
        return QualifiedStep::Continue(cur);
    }
    if seg == "super" {
        return match env.target.modules[cur].parent {
            Some(parent) => QualifiedStep::Continue(parent),
            None => QualifiedStep::Done(QualifiedPathResult::Broken(
                "super:: walks past crate root".to_string(),
            )),
        };
    }
    if env.target.modules[cur].external_children.contains(seg) {
        return QualifiedStep::Done(QualifiedPathResult::ExternalOrIgnored);
    }
    let sees_private = is_self_or_descendant(env.target, origin_mod, cur);
    if let Some(next) =
        lookup_child_or_reexported_mod(env.target, env.scopes, cur, seg, sees_private)
    {
        return QualifiedStep::Continue(next);
    }
    if let Some(dest) =
        lookup_terminal_symbol_mod(env, origin_mod, cur, seg, sees_private, has_trailing)
    {
        return QualifiedStep::Done(dest);
    }
    if is_macro_or_external_opaque(env.target, env.scopes, cur, sees_private) {
        return QualifiedStep::Done(QualifiedPathResult::Opaque);
    }
    QualifiedStep::Done(QualifiedPathResult::Broken(format!(
        "cannot resolve `{seg}` in `{}`",
        env.target.modules[cur].logical_path
    )))
}

fn lookup_terminal_symbol_mod(
    env: &ResolveEnv<'_>,
    origin_mod: usize,
    cur: usize,
    seg: &str,
    sees_private: bool,
    needs_type_ns: bool,
) -> Option<QualifiedPathResult> {
    let scopes = env.scopes;
    let has_local = if needs_type_ns {
        scopes[cur].local_type_defs.contains_key(seg)
    } else {
        scopes[cur].local_defs.contains(seg)
    };
    if has_local {
        return Some(QualifiedPathResult::InternalMod(cur));
    }
    if let Some((def_mod, def_name)) = scopes[cur].pub_sym_reexports.get(seg)
        && (!needs_type_ns || scopes[*def_mod].local_type_defs.contains_key(def_name))
    {
        return Some(QualifiedPathResult::InternalMod(choose_edge_mod(
            origin_mod, cur, *def_mod,
        )));
    }
    if sees_private
        && let Some((def_mod, def_name)) = scopes[cur].sym_imports.get(seg)
        && (!needs_type_ns || scopes[*def_mod].local_type_defs.contains_key(def_name))
    {
        return Some(QualifiedPathResult::InternalMod(choose_edge_mod(
            origin_mod, cur, *def_mod,
        )));
    }
    if let Some((def_mod, _)) = lookup_glob_symbol(scopes, cur, seg, sees_private, needs_type_ns) {
        return Some(QualifiedPathResult::InternalMod(choose_edge_mod(
            origin_mod, cur, def_mod,
        )));
    }
    if !needs_type_ns
        && cur == 0
        && let Some(&mac_mod) = env.crate_macros.get(seg)
    {
        return Some(QualifiedPathResult::InternalMod(mac_mod));
    }
    if scopes[cur].pub_external_reexports.contains(seg)
        || (sees_private && scopes[cur].priv_external_bindings.contains(seg))
        || lookup_glob_external_reexport(scopes, cur, seg, sees_private).is_some()
    {
        return Some(QualifiedPathResult::ExternalOrIgnored);
    }
    None
}

enum RootModLookup {
    Found(usize),
    SuperPastRoot,
    NotInternalMod,
}

fn resolve_root_mod_with_overlay(
    target: &LoadedTarget,
    scopes: &[ModuleScope],
    mod_idx: usize,
    overlay: Option<BlockScopeRef<'_>>,
    first: &str,
) -> RootModLookup {
    if first == "crate" {
        return RootModLookup::Found(0);
    }
    if first == "self" {
        return RootModLookup::Found(mod_idx);
    }
    if first == "super" {
        return match target.modules[mod_idx].parent {
            Some(p) => RootModLookup::Found(p),
            None => RootModLookup::SuperPastRoot,
        };
    }
    if let Some(scope_ref) = overlay
        && let Some(hit) = lookup_block_scope_chain(target, scopes, mod_idx, scope_ref, first)
    {
        return hit;
    }
    resolve_root_mod(target, scopes, mod_idx, first)
}

fn lookup_block_scope_chain(
    target: &LoadedTarget,
    scopes: &[ModuleScope],
    origin_mod: usize,
    scope_ref: BlockScopeRef<'_>,
    first: &str,
) -> Option<RootModLookup> {
    let mut cur = Some(scope_ref.idx);
    while let Some(idx) = cur {
        if let Some(hit) =
            lookup_single_overlay(target, scopes, origin_mod, &scope_ref.overlays[idx], first)
        {
            return Some(hit);
        }
        cur = scope_ref.overlays[idx].parent;
    }
    None
}

fn lookup_single_overlay(
    target: &LoadedTarget,
    scopes: &[ModuleScope],
    origin_mod: usize,
    ov: &LocalOverlay,
    first: &str,
) -> Option<RootModLookup> {
    if let Some(&aliased) = ov.mod_aliases.get(first) {
        return Some(RootModLookup::Found(aliased));
    }
    if overlay_has_internal_type_sym(scopes, ov, first) {
        return Some(RootModLookup::NotInternalMod);
    }
    if matches!(
        overlay_external_namespace(ov, first),
        Some(ExternalNamespace::Type | ExternalNamespace::Unknown)
    ) {
        return Some(RootModLookup::NotInternalMod);
    }
    match lookup_overlay_glob_type_ns(target, scopes, origin_mod, &ov.glob_sources, first) {
        GlobLookupResult::Definite(hit) => Some(hit),
        GlobLookupResult::UnknownExternal => Some(RootModLookup::NotInternalMod),
        GlobLookupResult::None => None,
    }
}

fn overlay_has_internal_type_sym(scopes: &[ModuleScope], ov: &LocalOverlay, name: &str) -> bool {
    let Some((def_mod, def_name)) = ov.sym_imports.get(name) else {
        return false;
    };
    scopes[*def_mod].local_type_defs.contains_key(def_name)
}

fn overlay_external_namespace(ov: &LocalOverlay, name: &str) -> Option<ExternalNamespace> {
    if !ov.external_bindings.contains(name) {
        return None;
    }
    Some(external_binding_namespace(&ov.external_sym_targets, name))
}

enum GlobLookupResult {
    Definite(RootModLookup),
    UnknownExternal,
    None,
}

fn lookup_overlay_glob_type_ns(
    target: &LoadedTarget,
    scopes: &[ModuleScope],
    origin_mod: usize,
    sources: &[usize],
    name: &str,
) -> GlobLookupResult {
    let mut visited: FxHashSet<(usize, Option<usize>)> = FxHashSet::default();
    let mut queue: VecDeque<(usize, Option<usize>)> = sources.iter().map(|&m| (m, None)).collect();
    let mut saw_unknown_external = false;
    while let Some((m, via_mod)) = queue.pop_front() {
        if !visited.insert((m, via_mod)) {
            continue;
        }
        let direct = module_direct_type_ns_binding(target, scopes, origin_mod, m, via_mod, name);
        if let GlobLookupResult::Definite(hit) = direct {
            return GlobLookupResult::Definite(hit);
        }
        if matches!(direct, GlobLookupResult::UnknownExternal) {
            saw_unknown_external = true;
        }
        push_visible_globs(target, scopes, origin_mod, m, via_mod, &mut queue);
    }
    if saw_unknown_external {
        return GlobLookupResult::UnknownExternal;
    }
    GlobLookupResult::None
}

fn module_direct_type_ns_binding(
    target: &LoadedTarget,
    scopes: &[ModuleScope],
    origin_mod: usize,
    m: usize,
    via_mod: Option<usize>,
    name: &str,
) -> GlobLookupResult {
    if let Some(&child) = target.modules[m].children.get(name)
        && child_mod_visible_from(target, origin_mod, m, via_mod, name)
    {
        return GlobLookupResult::Definite(RootModLookup::Found(child));
    }
    if let Some(&aliased) = scopes[m].pub_mod_aliases.get(name)
        && let Some(&scope_mod) = scopes[m].pub_mod_alias_vis.get(name)
        && item_visible_from(target, origin_mod, via_mod, scope_mod)
    {
        return GlobLookupResult::Definite(RootModLookup::Found(aliased));
    }
    if item_visible_from(target, origin_mod, via_mod, m)
        && let Some(&aliased) = scopes[m].mod_aliases.get(name)
    {
        return GlobLookupResult::Definite(RootModLookup::Found(aliased));
    }
    module_exports_type_to(target, scopes, origin_mod, m, via_mod, name)
}

fn module_exports_type_to(
    target: &LoadedTarget,
    scopes: &[ModuleScope],
    origin_mod: usize,
    m: usize,
    via_mod: Option<usize>,
    name: &str,
) -> GlobLookupResult {
    if let Some(&scope_mod) = scopes[m].local_type_defs.get(name)
        && item_visible_from(target, origin_mod, via_mod, scope_mod)
    {
        return GlobLookupResult::Definite(RootModLookup::NotInternalMod);
    }
    if let Some((def_mod, def_name)) = scopes[m].pub_sym_reexports.get(name)
        && scopes[*def_mod].local_type_defs.contains_key(def_name)
        && let Some(&scope_mod) = scopes[m].pub_sym_reexport_vis.get(name)
        && item_visible_from(target, origin_mod, via_mod, scope_mod)
    {
        return GlobLookupResult::Definite(RootModLookup::NotInternalMod);
    }
    let sees_private = item_visible_from(target, origin_mod, via_mod, m);
    if sees_private
        && let Some((def_mod, def_name)) = scopes[m].sym_imports.get(name)
        && scopes[*def_mod].local_type_defs.contains_key(def_name)
    {
        return GlobLookupResult::Definite(RootModLookup::NotInternalMod);
    }
    let has_visible_ext = (sees_private && scopes[m].priv_external_bindings.contains(name))
        || scopes[m]
            .pub_external_reexport_vis
            .get(name)
            .is_some_and(|&scope_mod| item_visible_from(target, origin_mod, via_mod, scope_mod));
    if !has_visible_ext {
        return GlobLookupResult::None;
    }
    match external_binding_namespace(&scopes[m].external_sym_targets, name) {
        ExternalNamespace::Type => GlobLookupResult::Definite(RootModLookup::NotInternalMod),
        ExternalNamespace::Unknown => GlobLookupResult::UnknownExternal,
        ExternalNamespace::NonType => GlobLookupResult::None,
    }
}

fn push_visible_globs(
    target: &LoadedTarget,
    scopes: &[ModuleScope],
    origin_mod: usize,
    m: usize,
    via_mod: Option<usize>,
    queue: &mut VecDeque<(usize, Option<usize>)>,
) {
    if item_visible_from(target, origin_mod, via_mod, m) {
        for &src in &scopes[m].glob_sources {
            queue.push_back((src, Some(m)));
        }
        return;
    }
    for &src in &scopes[m].pub_glob_sources {
        let glob_scope = scopes[m].pub_glob_vis.get(&src).copied().unwrap_or(m);
        if item_visible_from(target, origin_mod, via_mod, glob_scope) {
            queue.push_back((src, Some(m)));
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ExternalNamespace {
    Type,
    NonType,
    Unknown,
}

fn external_binding_namespace(
    targets: &FxHashMap<String, Vec<String>>,
    name: &str,
) -> ExternalNamespace {
    let Some(segs) = targets.get(name) else {
        return ExternalNamespace::Unknown;
    };
    classify_external_namespace(segs)
}

fn classify_external_namespace(target_segs: &[String]) -> ExternalNamespace {
    let Some(last) = target_segs.last() else {
        return ExternalNamespace::Unknown;
    };
    if target_segs.len() == 1 {
        return ExternalNamespace::Type;
    }
    if !matches!(target_segs[0].as_str(), "std" | "core" | "alloc") {
        return ExternalNamespace::Unknown;
    }
    let rest = &target_segs[1..];
    if is_known_std_type_or_mod_path(rest) || is_std_camel_case(last) {
        return ExternalNamespace::Type;
    }
    if is_upper_const_name(last) || is_known_std_non_type_path(rest) {
        return ExternalNamespace::NonType;
    }
    ExternalNamespace::Unknown
}

fn is_std_camel_case(ident: &str) -> bool {
    let mut chars = ident.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_uppercase() && chars.any(|c| c.is_ascii_lowercase())
}

fn is_upper_const_name(ident: &str) -> bool {
    let mut has_upper = false;
    for ch in ident.chars() {
        if ch.is_ascii_uppercase() {
            has_upper = true;
            continue;
        }
        if !ch.is_ascii_digit() && ch != '_' {
            return false;
        }
    }
    has_upper
}

fn is_known_std_type_or_mod_path(rest: &[String]) -> bool {
    let refs: Vec<&str> = rest.iter().map(String::as_str).collect();
    match refs.as_slice() {
        [top] => is_std_top_module(top),
        ["primitive", sub] => is_rust_primitive_type(sub),
        ["env", "consts"] | ["f16" | "f32" | "f64" | "f128", "consts"] => true,
        ["ffi", leaf] => matches!(*leaf, "c_str" | "os_str") || is_std_c_type(leaf),
        ["io", "prelude"] | ["os", "fd", "raw"] | ["os", "macos", "fs"] | ["os", "uefi", "env"] => {
            true
        }
        ["os", "hermit", "io"] | ["os", "xous", "ffi" | "services"] => true,
        ["os", sub] => is_std_os_module(sub),
        ["os", "raw", leaf] => is_std_c_type(leaf),
        ["os", os_mod, "raw", _] => is_std_os_module(os_mod),
        ["os", "unix", sub] => matches!(
            *sub,
            "ffi" | "fs" | "io" | "net" | "prelude" | "process" | "raw" | "thread"
        ),
        ["os", "linux", sub] => matches!(*sub, "fs" | "net" | "process" | "raw"),
        ["os", "windows", sub] => {
            matches!(*sub, "ffi" | "fs" | "io" | "prelude" | "process" | "raw")
        }
        ["os", "wasi", sub] => matches!(*sub, "ffi" | "fs" | "io" | "net" | "prelude"),
        ["os", "darwin" | "android" | "illumos" | "solaris", sub] => {
            matches!(*sub, "fs" | "net" | "raw")
        }
        ["os", "freebsd" | "netbsd" | "openbsd" | "dragonfly", "raw"] => true,
        ["collections", sub] => matches!(
            *sub,
            "binary_heap"
                | "btree_map"
                | "btree_set"
                | "hash_map"
                | "hash_set"
                | "linked_list"
                | "vec_deque"
        ),
        ["sync", sub] => matches!(*sub, "atomic" | "mpmc" | "mpsc" | "nonpoison" | "poison"),
        ["prelude", sub] => matches!(
            *sub,
            "rust_2015" | "rust_2018" | "rust_2021" | "rust_2024" | "v1"
        ),
        ["simd", sub] => matches!(*sub, "cmp" | "num" | "prelude" | "ptr"),
        ["arch", sub] => is_std_arch_module(sub),
        _ => false,
    }
}

fn is_known_std_non_type_path(rest: &[String]) -> bool {
    let refs: Vec<&str> = rest.iter().map(String::as_str).collect();
    match refs.as_slice() {
        [mac] => is_known_std_top_macro(mac),
        ["arch", item] => is_known_std_arch_macro(item),
        ["mem", item] => is_known_std_mem_fn(item),
        ["ptr", item] => is_known_std_ptr_fn(item),
        ["hint", item] => matches!(
            *item,
            "assert_unchecked" | "black_box" | "spin_loop" | "unreachable_unchecked"
        ),
        ["cmp", item] => matches!(
            *item,
            "min" | "max" | "min_by" | "max_by" | "min_by_key" | "max_by_key"
        ),
        ["convert", "identity"] | ["pin", "pin"] | ["task", "ready"] => true,
        [
            "fmt",
            "format" | "format_args" | "from_fn" | "write" | "writeln",
        ] => true,
        ["any", "type_name" | "type_name_of_val"] => true,
        ["array", "from_fn" | "from_mut" | "from_ref"] => true,
        [
            "char",
            "decode_utf16" | "from_digit" | "from_u32" | "from_u32_unchecked",
        ] => true,
        ["future", "pending" | "poll_fn" | "ready"] => true,
        ["iter", item] => matches!(
            *item,
            "empty"
                | "from_fn"
                | "once"
                | "once_with"
                | "repeat"
                | "repeat_n"
                | "repeat_with"
                | "successors"
                | "zip"
        ),
        ["fs", item] => is_known_std_fs_fn(item),
        ["env", item] => is_known_std_env_fn(item),
        ["thread", item] => matches!(
            *item,
            "available_parallelism"
                | "current"
                | "panicking"
                | "park"
                | "park_timeout"
                | "scope"
                | "sleep"
                | "spawn"
                | "yield_now"
        ),
        ["process", "abort" | "exit" | "id"] => true,
        [
            "panic",
            "catch_unwind" | "panic_any" | "resume_unwind" | "set_hook" | "take_hook",
        ] => true,
        [
            "io",
            "copy" | "empty" | "pipe" | "read_to_string" | "repeat" | "sink" | "stderr" | "stdin"
            | "stdout",
        ] => true,
        [
            "str",
            "from_utf8" | "from_utf8_mut" | "from_utf8_unchecked" | "from_utf8_unchecked_mut",
        ] => true,
        [
            "slice",
            "from_mut" | "from_raw_parts" | "from_raw_parts_mut" | "from_ref",
        ] => true,
        ["sync", "atomic", "compiler_fence" | "fence"] => true,
        ["sync", "mpsc", "channel" | "sync_channel"] => true,
        [
            "os",
            "unix",
            "fs",
            "chown" | "chroot" | "lchown" | "symlink",
        ] => true,
        ["os", "windows", "fs", "symlink_dir" | "symlink_file"] => true,
        ["path", "absolute" | "is_separator"] => true,
        _ => false,
    }
}

fn is_known_std_top_macro(name: &str) -> bool {
    matches!(
        name,
        "assert"
            | "assert_eq"
            | "assert_ne"
            | "cfg"
            | "column"
            | "compile_error"
            | "concat"
            | "dbg"
            | "debug_assert"
            | "debug_assert_eq"
            | "debug_assert_ne"
            | "eprint"
            | "eprintln"
            | "file"
            | "format"
            | "format_args"
            | "include"
            | "include_bytes"
            | "include_str"
            | "is_x86_feature_detected"
            | "line"
            | "matches"
            | "module_path"
            | "option_env"
            | "print"
            | "println"
            | "stringify"
            | "thread_local"
            | "todo"
            | "unimplemented"
            | "unreachable"
            | "write"
            | "writeln"
    )
}

fn is_known_std_arch_macro(name: &str) -> bool {
    matches!(name, "asm" | "global_asm" | "naked_asm")
        || (name.starts_with("is_") && name.ends_with("_feature_detected"))
}

fn is_known_std_mem_fn(name: &str) -> bool {
    matches!(
        name,
        "align_of"
            | "align_of_val"
            | "discriminant"
            | "drop"
            | "forget"
            | "needs_drop"
            | "offset_of"
            | "replace"
            | "size_of"
            | "size_of_val"
            | "swap"
            | "take"
            | "transmute"
            | "transmute_copy"
            | "variant_count"
            | "zeroed"
    )
}

fn is_known_std_ptr_fn(name: &str) -> bool {
    matches!(
        name,
        "addr_of"
            | "addr_of_mut"
            | "copy"
            | "copy_nonoverlapping"
            | "dangling"
            | "dangling_mut"
            | "drop_in_place"
            | "eq"
            | "fn_addr_eq"
            | "from_mut"
            | "from_ref"
            | "null"
            | "null_mut"
            | "read"
            | "read_unaligned"
            | "read_volatile"
            | "replace"
            | "slice_from_raw_parts"
            | "slice_from_raw_parts_mut"
            | "swap"
            | "swap_nonoverlapping"
            | "with_exposed_provenance"
            | "with_exposed_provenance_mut"
            | "without_provenance"
            | "without_provenance_mut"
            | "write"
            | "write_bytes"
            | "write_unaligned"
            | "write_volatile"
    )
}

fn is_known_std_fs_fn(name: &str) -> bool {
    matches!(
        name,
        "canonicalize"
            | "copy"
            | "create_dir"
            | "create_dir_all"
            | "exists"
            | "hard_link"
            | "metadata"
            | "read"
            | "read_dir"
            | "read_link"
            | "read_to_string"
            | "remove_dir"
            | "remove_dir_all"
            | "remove_file"
            | "rename"
            | "set_permissions"
            | "soft_link"
            | "symlink_metadata"
            | "write"
    )
}

fn is_known_std_env_fn(name: &str) -> bool {
    matches!(
        name,
        "args"
            | "args_os"
            | "current_dir"
            | "current_exe"
            | "join_paths"
            | "remove_var"
            | "set_current_dir"
            | "set_var"
            | "split_paths"
            | "temp_dir"
            | "var"
            | "var_os"
            | "vars"
            | "vars_os"
    )
}

fn is_rust_primitive_type(name: &str) -> bool {
    matches!(
        name,
        "bool"
            | "char"
            | "str"
            | "f16"
            | "f32"
            | "f64"
            | "f128"
            | "i8"
            | "i16"
            | "i32"
            | "i64"
            | "i128"
            | "isize"
            | "u8"
            | "u16"
            | "u32"
            | "u64"
            | "u128"
            | "usize"
    )
}

fn is_std_c_type(name: &str) -> bool {
    matches!(
        name,
        "c_char"
            | "c_double"
            | "c_float"
            | "c_int"
            | "c_long"
            | "c_longlong"
            | "c_ptrdiff_t"
            | "c_schar"
            | "c_short"
            | "c_size_t"
            | "c_ssize_t"
            | "c_uchar"
            | "c_uint"
            | "c_ulong"
            | "c_ulonglong"
            | "c_ushort"
            | "c_void"
    )
}

fn is_std_top_module(name: &str) -> bool {
    matches!(
        name,
        "alloc"
            | "any"
            | "arch"
            | "array"
            | "ascii"
            | "async_iter"
            | "backtrace"
            | "borrow"
            | "boxed"
            | "bstr"
            | "cell"
            | "char"
            | "clone"
            | "cmp"
            | "collections"
            | "convert"
            | "default"
            | "env"
            | "error"
            | "f16"
            | "f32"
            | "f64"
            | "f128"
            | "ffi"
            | "fmt"
            | "fs"
            | "future"
            | "hash"
            | "hint"
            | "i8"
            | "i16"
            | "i32"
            | "i64"
            | "i128"
            | "intrinsics"
            | "io"
            | "isize"
            | "iter"
            | "marker"
            | "mem"
            | "net"
            | "num"
            | "ops"
            | "option"
            | "os"
            | "panic"
            | "pat"
            | "path"
            | "pin"
            | "prelude"
            | "primitive"
            | "process"
            | "ptr"
            | "random"
            | "range"
            | "rc"
            | "result"
            | "simd"
            | "slice"
            | "str"
            | "string"
            | "sync"
            | "task"
            | "thread"
            | "time"
            | "u8"
            | "u16"
            | "u32"
            | "u64"
            | "u128"
            | "usize"
            | "vec"
    )
}

fn is_std_os_module(name: &str) -> bool {
    matches!(
        name,
        "android"
            | "cygwin"
            | "darwin"
            | "dragonfly"
            | "emscripten"
            | "espidf"
            | "fd"
            | "fortanix_sgx"
            | "freebsd"
            | "fuchsia"
            | "haiku"
            | "hermit"
            | "horizon"
            | "hurd"
            | "illumos"
            | "ios"
            | "l4re"
            | "linux"
            | "macos"
            | "netbsd"
            | "nto"
            | "nuttx"
            | "openbsd"
            | "raw"
            | "redox"
            | "rtems"
            | "solaris"
            | "solid"
            | "trusty"
            | "uefi"
            | "unix"
            | "vita"
            | "vxworks"
            | "wasi"
            | "windows"
            | "xous"
    )
}

fn is_std_arch_module(name: &str) -> bool {
    matches!(
        name,
        "aarch64"
            | "arm"
            | "arm64ec"
            | "avr"
            | "bpf"
            | "csky"
            | "hexagon"
            | "loongarch32"
            | "loongarch64"
            | "m68k"
            | "mips"
            | "mips32r6"
            | "mips64"
            | "mips64r6"
            | "msp430"
            | "nvptx64"
            | "powerpc"
            | "powerpc64"
            | "riscv32"
            | "riscv64"
            | "s390x"
            | "sparc"
            | "sparc64"
            | "wasm32"
            | "wasm64"
            | "x86"
            | "x86_64"
    )
}

fn item_visible_from(
    target: &LoadedTarget,
    origin_mod: usize,
    via_mod: Option<usize>,
    scope_mod: usize,
) -> bool {
    if !is_self_or_descendant(target, origin_mod, scope_mod) {
        return false;
    }
    match via_mod {
        Some(via) => is_self_or_descendant(target, via, scope_mod),
        None => true,
    }
}

fn overlay_chain_has_external(overlay: Option<BlockScopeRef<'_>>, first: &str) -> bool {
    let Some(scope_ref) = overlay else {
        return false;
    };
    let mut cur = Some(scope_ref.idx);
    while let Some(idx) = cur {
        let ov = &scope_ref.overlays[idx];
        if ov.external_bindings.contains(first) {
            return true;
        }
        if ov.mod_aliases.contains_key(first) || ov.sym_imports.contains_key(first) {
            return false;
        }
        cur = ov.parent;
    }
    false
}

fn overlay_chain_find_sym(
    overlay: Option<BlockScopeRef<'_>>,
    first: &str,
) -> Option<(usize, String)> {
    let scope_ref = overlay?;
    let mut cur = Some(scope_ref.idx);
    while let Some(idx) = cur {
        let ov = &scope_ref.overlays[idx];
        if let Some(sym) = ov.sym_imports.get(first) {
            return Some(sym.clone());
        }
        if ov.mod_aliases.contains_key(first) || ov.external_bindings.contains(first) {
            return None;
        }
        cur = ov.parent;
    }
    None
}

fn expand_external_use_segs(
    scopes: &[ModuleScope],
    mod_idx: usize,
    overlay: Option<BlockScopeRef<'_>>,
    segs: &[String],
) -> Vec<String> {
    if segs.is_empty() {
        return Vec::new();
    }
    let first = &segs[0];
    let mapped = overlay_chain_external_target(overlay, first)
        .or_else(|| scopes[mod_idx].external_sym_targets.get(first).cloned());
    let Some(mut prefix) = mapped else {
        return segs.to_vec();
    };
    prefix.extend_from_slice(&segs[1..]);
    prefix
}

fn overlay_chain_external_target(
    overlay: Option<BlockScopeRef<'_>>,
    first: &str,
) -> Option<Vec<String>> {
    let scope_ref = overlay?;
    let mut cur = Some(scope_ref.idx);
    while let Some(idx) = cur {
        let ov = &scope_ref.overlays[idx];
        if let Some(target) = ov.external_sym_targets.get(first) {
            return Some(target.clone());
        }
        if ov.mod_aliases.contains_key(first) || ov.sym_imports.contains_key(first) {
            return None;
        }
        cur = ov.parent;
    }
    None
}

fn child_mod_visible_from(
    target: &LoadedTarget,
    origin_mod: usize,
    parent_mod: usize,
    via_mod: Option<usize>,
    name: &str,
) -> bool {
    let scope_mod = target.modules[parent_mod]
        .child_vis
        .get(name)
        .map_or(parent_mod, |vis| resolve_vis_scope(target, parent_mod, vis));
    item_visible_from(target, origin_mod, via_mod, scope_mod)
}

/// Shared first-segment internal module lookup for both `use` and qualified paths,
/// including glob-imported child modules (`use crate::b::*; child::g()`).
fn resolve_root_mod(
    target: &LoadedTarget,
    scopes: &[ModuleScope],
    mod_idx: usize,
    first: &str,
) -> RootModLookup {
    if first == "crate" {
        return RootModLookup::Found(0);
    }
    if first == "self" {
        return RootModLookup::Found(mod_idx);
    }
    if first == "super" {
        return match target.modules[mod_idx].parent {
            Some(p) => RootModLookup::Found(p),
            None => RootModLookup::SuperPastRoot,
        };
    }
    if let Some(&child) = target.modules[mod_idx].children.get(first) {
        return RootModLookup::Found(child);
    }
    if let Some(&aliased) = scopes[mod_idx].mod_aliases.get(first) {
        return RootModLookup::Found(aliased);
    }
    if scopes[mod_idx].external_aliases.contains(first)
        || scopes[mod_idx].priv_external_bindings.contains(first)
    {
        return RootModLookup::NotInternalMod;
    }
    if let Some(glob_mod) = lookup_glob_mod(target, scopes, mod_idx, first, true) {
        return RootModLookup::Found(glob_mod);
    }
    RootModLookup::NotInternalMod
}

fn resolve_flat_use(
    env: &ResolveEnv<'_>,
    mod_idx: usize,
    overlay: Option<BlockScopeRef<'_>>,
    flat: &FlatUse,
    is_final: bool,
) -> UseOutcome {
    if flat.segments.is_empty() {
        return UseOutcome::LocalOrSelf;
    }
    let first = flat.segments[0].as_str();
    let bind_name = compute_bind_name(flat);

    if flat.leading_colon {
        let known = env.target.external_crates.contains(first)
            || env.scopes[mod_idx].external_aliases.contains(first);
        return UseOutcome::External {
            bind_name,
            target_segs: flat.segments.clone(),
            is_glob: flat.is_glob,
            unknown_crate: !known,
        };
    }

    if flat.segments.len() == 1
        && !flat.is_glob
        && let Some(outcome) = resolve_single_segment_use(env, mod_idx, overlay, first, &bind_name)
    {
        return outcome;
    }

    let (start_mod, rest_start) =
        match classify_use_root(env.target, env.scopes, mod_idx, overlay, first) {
            RootKind::Internal(m, idx) => (m, idx),
            RootKind::External(unknown_crate) => {
                let target_segs =
                    expand_external_use_segs(env.scopes, mod_idx, overlay, &flat.segments);
                return UseOutcome::External {
                    bind_name,
                    target_segs,
                    is_glob: flat.is_glob,
                    unknown_crate,
                };
            }
            RootKind::LocalOrPrelude => return UseOutcome::LocalOrSelf,
            RootKind::SuperPastRoot => {
                return UseOutcome::Broken("super:: walks past crate root".to_string());
            }
        };

    walk_internal_use(
        env,
        mod_idx,
        start_mod,
        &flat.segments[rest_start..],
        flat.is_glob,
        bind_name,
        is_final,
    )
}

fn resolve_single_segment_use(
    env: &ResolveEnv<'_>,
    mod_idx: usize,
    overlay: Option<BlockScopeRef<'_>>,
    first: &str,
    bind_name: &Option<String>,
) -> Option<UseOutcome> {
    if let Some((def_mod, def_name)) = overlay_chain_find_sym(overlay, first) {
        return Some(UseOutcome::InternalSym {
            edge_mod: mod_idx,
            def_mod,
            def_name,
            bind_name: bind_name.clone(),
        });
    }
    if env.scopes[mod_idx].local_defs.contains(first) {
        return Some(UseOutcome::InternalSym {
            edge_mod: mod_idx,
            def_mod: mod_idx,
            def_name: first.to_string(),
            bind_name: bind_name.clone(),
        });
    }
    if let Some((def_mod, def_name)) = env.scopes[mod_idx].sym_imports.get(first) {
        return Some(UseOutcome::InternalSym {
            edge_mod: mod_idx,
            def_mod: *def_mod,
            def_name: def_name.clone(),
            bind_name: bind_name.clone(),
        });
    }
    None
}

fn classify_use_root(
    target: &LoadedTarget,
    scopes: &[ModuleScope],
    mod_idx: usize,
    overlay: Option<BlockScopeRef<'_>>,
    first: &str,
) -> RootKind {
    match resolve_root_mod_with_overlay(target, scopes, mod_idx, overlay, first) {
        RootModLookup::Found(m) => return RootKind::Internal(m, 1),
        RootModLookup::SuperPastRoot => return RootKind::SuperPastRoot,
        RootModLookup::NotInternalMod => {}
    }
    if overlay_chain_has_external(overlay, first) {
        return RootKind::External(false);
    }
    if overlay_chain_find_sym(overlay, first).is_some() {
        return RootKind::LocalOrPrelude;
    }
    if target.modules[mod_idx].external_children.contains(first) {
        return RootKind::External(false);
    }
    if target.external_crates.contains(first)
        || scopes[mod_idx].external_aliases.contains(first)
        || scopes[mod_idx].priv_external_bindings.contains(first)
    {
        return RootKind::External(false);
    }
    if scopes[mod_idx].local_defs.contains(first)
        || scopes[mod_idx].sym_imports.contains_key(first)
        || is_rust_prelude_type(first)
    {
        return RootKind::LocalOrPrelude;
    }
    RootKind::External(true)
}

enum UseStep {
    Continue(usize),
    Done(UseOutcome),
}

fn walk_internal_use(
    env: &ResolveEnv<'_>,
    origin_mod: usize,
    start_mod: usize,
    rest: &[String],
    is_glob: bool,
    bind_name: Option<String>,
    is_final: bool,
) -> UseOutcome {
    let mut cur = start_mod;
    for (idx, seg_str) in rest.iter().enumerate() {
        let trailing = &rest[idx + 1..];
        let ctx = UseStepCtx {
            env,
            origin_mod,
            is_last: trailing.is_empty(),
            is_glob,
            is_final,
            trailing,
        };
        match step_internal_use_segment(&ctx, cur, seg_str.as_str(), bind_name.clone()) {
            UseStep::Continue(next) => cur = next,
            UseStep::Done(outcome) => return outcome,
        }
    }
    if is_glob {
        return UseOutcome::InternalGlob { source_mod: cur };
    }
    UseOutcome::InternalMod {
        target_mod: cur,
        bind_name,
    }
}

struct UseStepCtx<'a> {
    env: &'a ResolveEnv<'a>,
    origin_mod: usize,
    is_last: bool,
    is_glob: bool,
    is_final: bool,
    trailing: &'a [String],
}

fn step_internal_use_segment(
    ctx: &UseStepCtx<'_>,
    cur: usize,
    seg: &str,
    bind_name: Option<String>,
) -> UseStep {
    if seg == "self" && ctx.is_last && !ctx.is_glob {
        return UseStep::Done(UseOutcome::InternalMod {
            target_mod: cur,
            bind_name,
        });
    }
    if seg == "self" {
        return UseStep::Continue(cur);
    }
    if seg == "super" {
        return match ctx.env.target.modules[cur].parent {
            Some(parent) => UseStep::Continue(parent),
            None => UseStep::Done(UseOutcome::Broken(
                "super:: walks past crate root".to_string(),
            )),
        };
    }
    if ctx.env.target.modules[cur].external_children.contains(seg) {
        return UseStep::Done(UseOutcome::External {
            bind_name,
            target_segs: Vec::new(),
            is_glob: ctx.is_glob,
            unknown_crate: false,
        });
    }
    let sees_private = is_self_or_descendant(ctx.env.target, ctx.origin_mod, cur);
    if let Some(next_mod) =
        lookup_child_or_reexported_mod(ctx.env.target, ctx.env.scopes, cur, seg, sees_private)
    {
        return UseStep::Continue(next_mod);
    }
    if let Some(outcome) = resolve_leaf_symbol(ctx, cur, seg, sees_private, bind_name) {
        return UseStep::Done(outcome);
    }
    if !ctx.is_final {
        return UseStep::Done(UseOutcome::Pending);
    }
    if is_macro_or_external_opaque(ctx.env.target, ctx.env.scopes, cur, sees_private) {
        return UseStep::Done(UseOutcome::OpaqueMacro);
    }
    UseStep::Done(UseOutcome::Broken(format!(
        "cannot resolve `{seg}` in `{}`",
        ctx.env.target.modules[cur].logical_path
    )))
}

fn is_self_or_descendant(target: &LoadedTarget, mut node: usize, ancestor: usize) -> bool {
    loop {
        if node == ancestor {
            return true;
        }
        let Some(parent) = target.modules[node].parent else {
            return false;
        };
        node = parent;
    }
}

fn lookup_child_or_reexported_mod(
    target: &LoadedTarget,
    scopes: &[ModuleScope],
    cur: usize,
    seg: &str,
    sees_private: bool,
) -> Option<usize> {
    if let Some(&child) = target.modules[cur].children.get(seg) {
        return Some(child);
    }
    if let Some(&aliased) = scopes[cur].pub_mod_aliases.get(seg) {
        return Some(aliased);
    }
    if sees_private && let Some(&aliased) = scopes[cur].mod_aliases.get(seg) {
        return Some(aliased);
    }
    lookup_glob_mod(target, scopes, cur, seg, sees_private)
}

fn lookup_glob_mod(
    target: &LoadedTarget,
    scopes: &[ModuleScope],
    start_mod: usize,
    name: &str,
    sees_private: bool,
) -> Option<usize> {
    let mut visited: FxHashSet<usize> = FxHashSet::default();
    let mut queue: Vec<usize> = if sees_private {
        scopes[start_mod].glob_sources.clone()
    } else {
        scopes[start_mod].pub_glob_sources.clone()
    };
    visited.insert(start_mod);

    while let Some(m) = queue.pop() {
        if !visited.insert(m) {
            continue;
        }
        if let Some(&child) = target.modules[m].children.get(name) {
            return Some(child);
        }
        if let Some(&aliased) = scopes[m].pub_mod_aliases.get(name) {
            return Some(aliased);
        }
        queue.extend(&scopes[m].pub_glob_sources);
    }
    None
}

fn resolve_leaf_symbol(
    ctx: &UseStepCtx<'_>,
    cur: usize,
    seg: &str,
    sees_private: bool,
    bind_name: Option<String>,
) -> Option<UseOutcome> {
    let env = ctx.env;
    let origin_mod = ctx.origin_mod;
    let is_glob = ctx.is_glob;
    let needs_type_ns = !ctx.trailing.is_empty() || is_glob;
    let scopes = env.scopes;
    let has_local = if needs_type_ns {
        scopes[cur].local_type_defs.contains_key(seg)
    } else {
        scopes[cur].local_defs.contains(seg)
    };
    if has_local {
        return Some(if is_glob {
            UseOutcome::InternalGlob { source_mod: cur }
        } else {
            UseOutcome::InternalSym {
                edge_mod: cur,
                def_mod: cur,
                def_name: seg.to_string(),
                bind_name,
            }
        });
    }
    if let Some((def_mod, def_name)) = scopes[cur].pub_sym_reexports.get(seg)
        && (!needs_type_ns || scopes[*def_mod].local_type_defs.contains_key(def_name))
    {
        return Some(UseOutcome::InternalSym {
            edge_mod: choose_edge_mod(origin_mod, cur, *def_mod),
            def_mod: *def_mod,
            def_name: def_name.clone(),
            bind_name,
        });
    }
    if sees_private
        && let Some((def_mod, def_name)) = scopes[cur].sym_imports.get(seg)
        && (!needs_type_ns || scopes[*def_mod].local_type_defs.contains_key(def_name))
    {
        return Some(UseOutcome::InternalSym {
            edge_mod: choose_edge_mod(origin_mod, cur, *def_mod),
            def_mod: *def_mod,
            def_name: def_name.clone(),
            bind_name,
        });
    }
    if let Some((def_mod, def_name)) =
        lookup_glob_symbol(scopes, cur, seg, sees_private, needs_type_ns)
    {
        return Some(UseOutcome::InternalSym {
            edge_mod: choose_edge_mod(origin_mod, cur, def_mod),
            def_mod,
            def_name,
            bind_name,
        });
    }
    if !needs_type_ns
        && cur == 0
        && let Some(&mac_mod) = env.crate_macros.get(seg)
    {
        return Some(UseOutcome::InternalSym {
            edge_mod: mac_mod,
            def_mod: mac_mod,
            def_name: seg.to_string(),
            bind_name,
        });
    }
    if scopes[cur].pub_external_reexports.contains(seg)
        || (sees_private && scopes[cur].priv_external_bindings.contains(seg))
    {
        let mut target_segs = scopes[cur]
            .external_sym_targets
            .get(seg)
            .cloned()
            .unwrap_or_default();
        if !target_segs.is_empty() {
            target_segs.extend_from_slice(ctx.trailing);
        }
        return Some(UseOutcome::External {
            bind_name,
            target_segs,
            is_glob,
            unknown_crate: false,
        });
    }
    if let Some(mut target_segs) = lookup_glob_external_reexport(scopes, cur, seg, sees_private) {
        if !target_segs.is_empty() {
            target_segs.extend_from_slice(ctx.trailing);
        }
        return Some(UseOutcome::External {
            bind_name,
            target_segs,
            is_glob,
            unknown_crate: false,
        });
    }
    None
}

fn lookup_glob_external_reexport(
    scopes: &[ModuleScope],
    start_mod: usize,
    sym: &str,
    sees_private: bool,
) -> Option<Vec<String>> {
    let mut visited: FxHashSet<usize> = FxHashSet::default();
    let mut queue: Vec<usize> = if sees_private {
        scopes[start_mod].glob_sources.clone()
    } else {
        scopes[start_mod].pub_glob_sources.clone()
    };
    visited.insert(start_mod);

    while let Some(m) = queue.pop() {
        if !visited.insert(m) {
            continue;
        }
        if scopes[m].pub_external_reexports.contains(sym) {
            return Some(
                scopes[m]
                    .external_sym_targets
                    .get(sym)
                    .cloned()
                    .unwrap_or_default(),
            );
        }
        queue.extend(&scopes[m].pub_glob_sources);
    }
    None
}

fn choose_edge_mod(origin_mod: usize, via_mod: usize, def_mod: usize) -> usize {
    if via_mod == 0 && def_mod != 0 && def_mod != origin_mod {
        return def_mod;
    }
    via_mod
}

fn lookup_glob_symbol(
    scopes: &[ModuleScope],
    start_mod: usize,
    sym: &str,
    sees_private: bool,
    needs_type_ns: bool,
) -> Option<(usize, String)> {
    let mut visited: FxHashSet<usize> = FxHashSet::default();
    let mut queue: Vec<usize> = if sees_private {
        scopes[start_mod].glob_sources.clone()
    } else {
        scopes[start_mod].pub_glob_sources.clone()
    };
    visited.insert(start_mod);

    while let Some(m) = queue.pop() {
        if !visited.insert(m) {
            continue;
        }
        let has_local = if needs_type_ns {
            scopes[m].local_type_defs.contains_key(sym)
        } else {
            scopes[m].local_defs.contains(sym)
        };
        if has_local {
            return Some((m, sym.to_string()));
        }
        if let Some((def_mod, def_name)) = scopes[m].pub_sym_reexports.get(sym)
            && (!needs_type_ns || scopes[*def_mod].local_type_defs.contains_key(def_name))
        {
            return Some((*def_mod, def_name.clone()));
        }
        queue.extend(&scopes[m].pub_glob_sources);
    }
    None
}

/// Only item-level `include!(...)`, non-`macro_rules!` module items, or external glob re-exports
/// can introduce module-level declarations. Function-body `include!(...)` expressions never relax
/// module symbol resolution.
fn is_macro_or_external_opaque(
    target: &LoadedTarget,
    scopes: &[ModuleScope],
    start_mod: usize,
    sees_private: bool,
) -> bool {
    let mut visited: FxHashSet<usize> = FxHashSet::default();
    let mut queue: Vec<usize> = vec![start_mod];
    while let Some(m) = queue.pop() {
        if !visited.insert(m) {
            continue;
        }
        let check_priv = m == start_mod && sees_private;
        if target.modules[m].data.has_item_opaque_include
            || scopes[m].has_macro_item
            || scopes[m].has_external_pub_glob
            || (check_priv && scopes[m].has_external_priv_glob)
        {
            return true;
        }
        if check_priv {
            queue.extend(&scopes[m].glob_sources);
        } else {
            queue.extend(&scopes[m].pub_glob_sources);
        }
    }
    false
}

fn apply_use_outcome(
    target: &LoadedTarget,
    mod_idx: usize,
    flat: &FlatUse,
    outcome: UseOutcome,
    scopes: &mut [ModuleScope],
) -> bool {
    let is_pub = flat.vis.is_cross_module();
    let vis_scope = resolve_vis_scope(target, mod_idx, &flat.vis);
    match outcome {
        UseOutcome::InternalMod {
            target_mod,
            bind_name,
        } => apply_internal_mod_outcome(
            target, mod_idx, is_pub, vis_scope, target_mod, bind_name, scopes,
        ),
        UseOutcome::InternalSym {
            def_mod,
            def_name,
            bind_name,
            ..
        } => apply_internal_sym_outcome(
            target,
            mod_idx,
            is_pub,
            vis_scope,
            (def_mod, def_name),
            bind_name,
            scopes,
        ),
        UseOutcome::InternalGlob { source_mod } => {
            apply_internal_glob_outcome(target, mod_idx, is_pub, vis_scope, source_mod, scopes)
        }
        UseOutcome::External {
            bind_name,
            target_segs,
            is_glob,
            ..
        } => apply_external_use_outcome(
            target,
            &mut scopes[mod_idx],
            is_pub,
            vis_scope,
            bind_name,
            target_segs,
            is_glob,
        ),
        UseOutcome::OpaqueMacro
        | UseOutcome::LocalOrSelf
        | UseOutcome::Pending
        | UseOutcome::Broken(_) => false,
    }
}

fn apply_internal_mod_outcome(
    target: &LoadedTarget,
    mod_idx: usize,
    is_pub: bool,
    vis_scope: usize,
    target_mod: usize,
    bind_name: Option<String>,
    scopes: &mut [ModuleScope],
) -> bool {
    let Some(name) = bind_name else {
        return false;
    };
    let mut changed =
        scopes[mod_idx].mod_aliases.insert(name.clone(), target_mod) != Some(target_mod);
    if is_pub {
        changed |= scopes[mod_idx]
            .pub_mod_aliases
            .insert(name.clone(), target_mod)
            != Some(target_mod);
        changed |= update_widest_vis(
            target,
            &mut scopes[mod_idx].pub_mod_alias_vis,
            name,
            vis_scope,
        );
    }
    changed
}

fn apply_internal_sym_outcome(
    target: &LoadedTarget,
    mod_idx: usize,
    is_pub: bool,
    vis_scope: usize,
    target_sym: (usize, String),
    bind_name: Option<String>,
    scopes: &mut [ModuleScope],
) -> bool {
    let Some(name) = bind_name else {
        return false;
    };
    let mut changed = scopes[mod_idx]
        .sym_imports
        .insert(name.clone(), target_sym.clone())
        != Some(target_sym.clone());
    if is_pub {
        changed |= scopes[mod_idx]
            .pub_sym_reexports
            .insert(name.clone(), target_sym.clone())
            != Some(target_sym);
        changed |= update_widest_vis(
            target,
            &mut scopes[mod_idx].pub_sym_reexport_vis,
            name,
            vis_scope,
        );
    }
    changed
}

fn apply_internal_glob_outcome(
    target: &LoadedTarget,
    mod_idx: usize,
    is_pub: bool,
    vis_scope: usize,
    source_mod: usize,
    scopes: &mut [ModuleScope],
) -> bool {
    let mut changed = false;
    if !scopes[mod_idx].glob_sources.contains(&source_mod) {
        scopes[mod_idx].glob_sources.push(source_mod);
        changed = true;
    }
    if is_pub {
        if !scopes[mod_idx].pub_glob_sources.contains(&source_mod) {
            scopes[mod_idx].pub_glob_sources.push(source_mod);
            changed = true;
        }
        changed |= update_widest_glob_vis(
            target,
            &mut scopes[mod_idx].pub_glob_vis,
            source_mod,
            vis_scope,
        );
    }
    changed
}

fn apply_external_use_outcome(
    target: &LoadedTarget,
    scope: &mut ModuleScope,
    is_pub: bool,
    vis_scope: usize,
    bind_name: Option<String>,
    target_segs: Vec<String>,
    is_glob: bool,
) -> bool {
    let mut changed = false;
    if is_glob {
        if !scope.has_external_priv_glob {
            scope.has_external_priv_glob = true;
            changed = true;
        }
        if is_pub && !scope.has_external_pub_glob {
            scope.has_external_pub_glob = true;
            changed = true;
        }
    }
    if let Some(name) = bind_name {
        changed |= scope.priv_external_bindings.insert(name.clone());
        if !target_segs.is_empty() {
            changed |= scope
                .external_sym_targets
                .insert(name.clone(), target_segs.clone())
                != Some(target_segs);
        }
        if is_pub {
            changed |= scope.pub_external_reexports.insert(name.clone());
            changed |= update_widest_vis(
                target,
                &mut scope.pub_external_reexport_vis,
                name,
                vis_scope,
            );
        }
    }
    changed
}

fn resolve_vis_scope(target: &LoadedTarget, declaring_mod: usize, vis: &ItemVis) -> usize {
    match vis {
        ItemVis::Crate => 0,
        ItemVis::Private => declaring_mod,
        ItemVis::Super => target.modules[declaring_mod].parent.unwrap_or(0),
        ItemVis::In(segs) => walk_vis_path(target, declaring_mod, segs),
    }
}

fn walk_vis_path(target: &LoadedTarget, declaring_mod: usize, segs: &[String]) -> usize {
    let mut cur = declaring_mod;
    for (idx, seg) in segs.iter().enumerate() {
        let Some(next) = step_vis_segment(target, cur, seg, idx == 0) else {
            return declaring_mod;
        };
        cur = next;
    }
    cur
}

fn step_vis_segment(target: &LoadedTarget, cur: usize, seg: &str, is_first: bool) -> Option<usize> {
    if is_first && seg == "crate" {
        return Some(0);
    }
    if seg == "self" {
        return Some(cur);
    }
    if seg == "super" {
        return Some(target.modules[cur].parent.unwrap_or(0));
    }
    if is_first && let Some(&child) = target.modules[0].children.get(seg) {
        return Some(child);
    }
    target.modules[cur].children.get(seg).copied()
}

fn update_widest_vis(
    target: &LoadedTarget,
    map: &mut FxHashMap<String, usize>,
    name: String,
    scope: usize,
) -> bool {
    let Some(&existing) = map.get(&name) else {
        map.insert(name, scope);
        return true;
    };
    if existing != scope && is_self_or_descendant(target, existing, scope) {
        map.insert(name, scope);
        return true;
    }
    false
}

fn update_widest_glob_vis(
    target: &LoadedTarget,
    map: &mut FxHashMap<usize, usize>,
    source_mod: usize,
    scope: usize,
) -> bool {
    let Some(&existing) = map.get(&source_mod) else {
        map.insert(source_mod, scope);
        return true;
    };
    if existing != scope && is_self_or_descendant(target, existing, scope) {
        map.insert(source_mod, scope);
        return true;
    }
    false
}

fn record_edge(
    edge_map: &mut BTreeMap<(usize, usize, bool), u32>,
    from_mod: usize,
    to_mod: usize,
    is_reexport: bool,
    line: u32,
) {
    let entry = edge_map
        .entry((from_mod, to_mod, is_reexport))
        .or_insert(line);
    if line < *entry {
        *entry = line;
    }
}

fn compute_bind_name(flat: &FlatUse) -> Option<String> {
    if flat.is_glob {
        return None;
    }
    if let Some(alias) = &flat.alias {
        return Some(alias.clone());
    }
    let last = flat.segments.last()?;
    if last == "self" {
        return flat
            .segments
            .len()
            .checked_sub(2)
            .map(|i| &flat.segments[i])
            .filter(|prev| !matches!(prev.as_str(), "crate" | "super" | "self"))
            .cloned();
    }
    if matches!(last.as_str(), "crate" | "super") {
        return None;
    }
    Some(last.clone())
}

fn format_flat_use(flat: &FlatUse) -> String {
    let prefix = if flat.leading_colon { "::" } else { "" };
    let joined = flat.segments.join("::");
    if flat.is_glob {
        return format!("use {prefix}{joined}::*;");
    }
    if let Some(alias) = &flat.alias {
        return format!("use {prefix}{joined} as {alias};");
    }
    format!("use {prefix}{joined};")
}

/// Resolves a qualified path slice (len >= 2) to its target internal module, if any.
pub fn resolve_qualified_segs_mod(
    target: &LoadedTarget,
    scopes: &[ModuleScope],
    mod_idx: usize,
    segs: &[String],
) -> Option<usize> {
    if segs.len() < 2 {
        return None;
    }
    let mut cur = match resolve_root_mod(target, scopes, mod_idx, segs[0].as_str()) {
        RootModLookup::Found(m) => m,
        RootModLookup::SuperPastRoot | RootModLookup::NotInternalMod => return None,
    };

    for seg in &segs[1..] {
        match step_qualified_mod(target, scopes, mod_idx, cur, seg) {
            StepOutcome::Advance(next) => cur = next,
            StepOutcome::Terminal(dest) => return Some(dest),
            StepOutcome::Stop => break,
            StepOutcome::Invalid => return None,
        }
    }
    Some(cur)
}

enum StepOutcome {
    Advance(usize),
    Terminal(usize),
    Stop,
    Invalid,
}

fn step_qualified_mod(
    target: &LoadedTarget,
    scopes: &[ModuleScope],
    origin_mod: usize,
    cur: usize,
    seg: &str,
) -> StepOutcome {
    if seg == "self" {
        return StepOutcome::Advance(cur);
    }
    if seg == "super" {
        return match target.modules[cur].parent {
            Some(p) => StepOutcome::Advance(p),
            None => StepOutcome::Invalid,
        };
    }
    let sees_private = is_self_or_descendant(target, origin_mod, cur);
    if let Some(next) = lookup_child_or_reexported_mod(target, scopes, cur, seg, sees_private) {
        return StepOutcome::Advance(next);
    }
    if let Some((def_mod, _)) = scopes[cur].pub_sym_reexports.get(seg) {
        return StepOutcome::Terminal(choose_edge_mod(origin_mod, cur, *def_mod));
    }
    if sees_private && let Some((def_mod, _)) = scopes[cur].sym_imports.get(seg) {
        return StepOutcome::Terminal(choose_edge_mod(origin_mod, cur, *def_mod));
    }
    if let Some((def_mod, _)) = lookup_glob_symbol(scopes, cur, seg, sees_private, false) {
        return StepOutcome::Terminal(choose_edge_mod(origin_mod, cur, def_mod));
    }
    StepOutcome::Stop
}

/// Resolves a symbol or type path slice in `mod_idx` to `(defining_mod_idx, canonical_name)`.
pub fn resolve_symbol_segs(
    target: &LoadedTarget,
    scopes: &[ModuleScope],
    mod_idx: usize,
    segs: &[String],
) -> Option<(usize, String)> {
    if segs.is_empty() {
        return None;
    }
    if segs.len() == 1 {
        let name = &segs[0];
        if scopes[mod_idx].local_defs.contains(name) {
            return Some((mod_idx, name.clone()));
        }
        if let Some(imported) = scopes[mod_idx].sym_imports.get(name) {
            return Some(imported.clone());
        }
        return lookup_glob_symbol_for_mod(scopes, mod_idx, name);
    }

    let dest_mod = resolve_qualified_segs_mod(target, scopes, mod_idx, segs)?;
    let last = segs.last()?;
    let sees_private = is_self_or_descendant(target, mod_idx, dest_mod);
    if scopes[dest_mod].local_defs.contains(last) {
        return Some((dest_mod, last.clone()));
    }
    if let Some(reexp) = scopes[dest_mod].pub_sym_reexports.get(last) {
        return Some(reexp.clone());
    }
    if sees_private && let Some(imp) = scopes[dest_mod].sym_imports.get(last) {
        return Some(imp.clone());
    }
    lookup_glob_symbol(scopes, dest_mod, last, sees_private, false)
}

fn lookup_glob_symbol_for_mod(
    scopes: &[ModuleScope],
    mod_idx: usize,
    sym: &str,
) -> Option<(usize, String)> {
    for &src in &scopes[mod_idx].glob_sources {
        if scopes[src].local_defs.contains(sym) {
            return Some((src, sym.to_string()));
        }
        if let Some(reexp) = scopes[src].pub_sym_reexports.get(sym) {
            return Some(reexp.clone());
        }
        if let Some(found) = lookup_glob_symbol(scopes, src, sym, false, false) {
            return Some(found);
        }
    }
    None
}

fn is_rust_prelude_type(ident: &str) -> bool {
    matches!(
        ident,
        "Option"
            | "Result"
            | "Vec"
            | "String"
            | "Box"
            | "Send"
            | "Sync"
            | "Sized"
            | "Copy"
            | "Clone"
            | "Drop"
            | "Default"
            | "PartialEq"
            | "Eq"
            | "PartialOrd"
            | "Ord"
            | "From"
            | "Into"
            | "TryFrom"
            | "TryInto"
            | "AsRef"
            | "AsMut"
            | "Iterator"
            | "IntoIterator"
            | "Fn"
            | "FnMut"
            | "FnOnce"
            | "ToOwned"
            | "ToString"
    )
}
