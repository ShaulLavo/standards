use crate::cargo::{CrateSpec, CrateTarget};
use crate::cfg::TargetProfile;
use crate::extract::{
    ExternalModDecl, ExtractedFile, ExtractedModule, InlineModData, extract_rust_file,
};
use rayon::prelude::*;
use rustc_hash::FxHashSet;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use structure_lint_core::discover::{IgnoreFilter, normalize_rel_path};
use structure_lint_core::engine::{CollectMode, ScanError};
use structure_lint_core::model::UnresolvedImport;

pub struct LoadedModule {
    pub mod_idx: usize,
    pub parent: Option<usize>,
    pub logical_path: String,
    pub file_path: PathBuf,
    pub file_rel: String,
    pub is_generated: bool,
    pub code_lines: u32,
    pub data: ExtractedModule,
    pub children: BTreeMap<String, usize>,
    pub pub_children: FxHashSet<String>,
    pub external_children: FxHashSet<String>,
    pub mod_decl_edges: Vec<(usize, u32)>,
}

pub struct LoadedTarget {
    pub package_index: u32,
    pub package_key: String,
    pub target_id: String,
    pub external_crates: FxHashSet<String>,
    pub modules: Vec<LoadedModule>,
}

pub struct LoadedWorkspace {
    pub targets: Vec<LoadedTarget>,
    pub unresolved: Vec<UnresolvedImport>,
    pub external_unresolved: u32,
    pub opaque_includes: u32,
}

#[derive(Clone)]
struct DirContext {
    default_dir: PathBuf,
    path_attr_dir: PathBuf,
}

struct PendingTarget {
    crate_idx: usize,
    target_idx: usize,
    modules: Vec<LoadedModule>,
    frontier: Vec<(usize, DirContext)>,
}

struct FrontierState<'a> {
    root: &'a Path,
    filter: &'a IgnoreFilter,
    discoveries: &'a mut Vec<ChildModDiscovery>,
    unresolved: &'a mut Vec<UnresolvedImport>,
    external_unresolved: &'a mut u32,
    counted_include_keys: &'a mut FxHashSet<(PathBuf, String)>,
    opaque_includes: &'a mut u32,
}

struct ChildSpec {
    parent_mod_idx: usize,
    child_name: String,
    file_path: PathBuf,
    file_rel: String,
    is_generated: bool,
    code_lines: u32,
    data: ExtractedModule,
    is_pub: bool,
    is_external: bool,
    decl_line: u32,
}

struct ChildModDiscovery {
    pt_idx: usize,
    crate_idx: usize,
    parent_mod_idx: usize,
    child_name: String,
    is_pub: bool,
    decl_line: u32,
    canon_path: PathBuf,
    child_dir_ctx: DirContext,
}

type FileCacheKey = (usize, PathBuf);
type WaveResult = Result<Vec<(FileCacheKey, ExtractedFile)>, ScanError>;

pub fn load_workspace(
    root: &Path,
    crates: &[CrateSpec],
    base_profile: &TargetProfile,
    filter: &IgnoreFilter,
    mode: CollectMode,
) -> Result<LoadedWorkspace, ScanError> {
    let crate_profiles: Vec<TargetProfile> = crates
        .iter()
        .map(|k| base_profile.with_features(&k.active_features))
        .collect();

    let mut file_cache: BTreeMap<FileCacheKey, Arc<ExtractedFile>> = BTreeMap::new();
    let initial_wave = collect_initial_wave(root, filter, crates);
    extract_wave(root, initial_wave, &crate_profiles, mode, &mut file_cache)?;

    let mut pending_targets = build_initial_targets(root, filter, crates, &file_cache);
    let mut unresolved: Vec<UnresolvedImport> = Vec::new();
    let mut external_unresolved = 0u32;
    let mut counted_include_keys: FxHashSet<(PathBuf, String)> = FxHashSet::default();
    let mut opaque_includes = 0u32;

    loop {
        let mut discoveries: Vec<ChildModDiscovery> = Vec::new();
        let mut state = FrontierState {
            root,
            filter,
            discoveries: &mut discoveries,
            unresolved: &mut unresolved,
            external_unresolved: &mut external_unresolved,
            counted_include_keys: &mut counted_include_keys,
            opaque_includes: &mut opaque_includes,
        };
        for (pt_idx, pt) in pending_targets.iter_mut().enumerate() {
            let frontier = std::mem::take(&mut pt.frontier);
            expand_target_frontier(pt_idx, pt, frontier, &mut state);
        }
        if discoveries.is_empty() {
            break;
        }
        let next_wave: Vec<FileCacheKey> = discoveries
            .iter()
            .filter(|d| !file_cache.contains_key(&(d.crate_idx, d.canon_path.clone())))
            .map(|d| (d.crate_idx, d.canon_path.clone()))
            .collect();
        extract_wave(root, next_wave, &crate_profiles, mode, &mut file_cache)?;

        for disc in discoveries {
            let extracted = &file_cache[&(disc.crate_idx, disc.canon_path.clone())];
            attach_external_child(
                &mut pending_targets[disc.pt_idx],
                disc,
                extracted,
                &mut unresolved,
            );
        }
    }

    let targets = pending_targets
        .into_iter()
        .map(|pt| {
            let krate = &crates[pt.crate_idx];
            let target = &krate.targets[pt.target_idx];
            LoadedTarget {
                package_index: krate.package_index,
                package_key: krate.package_key.clone(),
                target_id: target.target_id.clone(),
                external_crates: krate.external_crates.clone(),
                modules: pt.modules,
            }
        })
        .collect();

    Ok(LoadedWorkspace {
        targets,
        unresolved,
        external_unresolved,
        opaque_includes,
    })
}

fn is_crate_target_ignored(root: &Path, filter: &IgnoreFilter, target: &CrateTarget) -> bool {
    is_path_ignored_by_filter(root, filter, &target.canon_root_file)
        || is_path_ignored_by_filter(root, filter, &target.lexical_root_file)
}

fn collect_initial_wave(
    root: &Path,
    filter: &IgnoreFilter,
    crates: &[CrateSpec],
) -> Vec<FileCacheKey> {
    let mut wave = Vec::new();
    for (crate_idx, krate) in crates.iter().enumerate() {
        append_crate_wave_targets(root, filter, crate_idx, krate, &mut wave);
    }
    wave
}

fn append_crate_wave_targets(
    root: &Path,
    filter: &IgnoreFilter,
    crate_idx: usize,
    krate: &CrateSpec,
    wave: &mut Vec<FileCacheKey>,
) {
    for target in &krate.targets {
        if !is_crate_target_ignored(root, filter, target) {
            wave.push((crate_idx, target.canon_root_file.clone()));
        }
    }
}

fn build_initial_targets(
    root: &Path,
    filter: &IgnoreFilter,
    crates: &[CrateSpec],
    file_cache: &BTreeMap<FileCacheKey, Arc<ExtractedFile>>,
) -> Vec<PendingTarget> {
    let mut pending = Vec::new();
    for (crate_idx, krate) in crates.iter().enumerate() {
        append_crate_initial_targets(root, filter, crate_idx, krate, file_cache, &mut pending);
    }
    pending
}

fn append_crate_initial_targets(
    root: &Path,
    filter: &IgnoreFilter,
    crate_idx: usize,
    krate: &CrateSpec,
    file_cache: &BTreeMap<FileCacheKey, Arc<ExtractedFile>>,
    pending: &mut Vec<PendingTarget>,
) {
    for (target_idx, target) in krate.targets.iter().enumerate() {
        if is_crate_target_ignored(root, filter, target) {
            continue;
        }
        let extracted = &file_cache[&(crate_idx, target.canon_root_file.clone())];
        if !extracted.is_active {
            continue;
        }
        let dir = target
            .lexical_root_file
            .parent()
            .expect("crate root file has parent dir")
            .to_path_buf();
        let root_mod = LoadedModule {
            mod_idx: 0,
            parent: None,
            logical_path: "crate".to_string(),
            file_path: target.canon_root_file.clone(),
            file_rel: extracted.rel_path.clone(),
            is_generated: extracted.is_generated,
            code_lines: extracted.code_lines,
            data: extracted.root_module.clone(),
            children: BTreeMap::new(),
            pub_children: FxHashSet::default(),
            external_children: FxHashSet::default(),
            mod_decl_edges: Vec::new(),
        };
        pending.push(PendingTarget {
            crate_idx,
            target_idx,
            modules: vec![root_mod],
            frontier: vec![(
                0,
                DirContext {
                    default_dir: dir.clone(),
                    path_attr_dir: dir,
                },
            )],
        });
    }
}

fn extract_wave(
    root: &Path,
    mut keys: Vec<FileCacheKey>,
    crate_profiles: &[TargetProfile],
    mode: CollectMode,
    cache: &mut BTreeMap<FileCacheKey, Arc<ExtractedFile>>,
) -> Result<(), ScanError> {
    keys.sort();
    keys.dedup();
    keys.retain(|k| !cache.contains_key(k));
    if keys.is_empty() {
        return Ok(());
    }

    let results: WaveResult = keys
        .par_iter()
        .map(|(crate_idx, path)| {
            let extracted = extract_rust_file(root, path, &crate_profiles[*crate_idx], mode)?;
            Ok(((*crate_idx, path.clone()), extracted))
        })
        .collect();

    for (key, extracted) in results? {
        cache.insert(key, Arc::new(extracted));
    }
    Ok(())
}

fn expand_target_frontier(
    pt_idx: usize,
    pt: &mut PendingTarget,
    frontier: Vec<(usize, DirContext)>,
    state: &mut FrontierState<'_>,
) {
    let mut stack = frontier;
    while let Some((mod_idx, dir_ctx)) = stack.pop() {
        record_opaque_includes(
            &pt.modules[mod_idx],
            state.counted_include_keys,
            state.opaque_includes,
        );

        let inline_mods = std::mem::take(&mut pt.modules[mod_idx].data.inline_mods);
        let external_mods = std::mem::take(&mut pt.modules[mod_idx].data.external_mods);
        attach_inline_mods(
            pt,
            mod_idx,
            &dir_ctx,
            inline_mods,
            &mut stack,
            state.unresolved,
        );
        queue_external_mods(pt_idx, pt, mod_idx, &dir_ctx, external_mods, state);
    }
}

fn attach_inline_mods(
    pt: &mut PendingTarget,
    mod_idx: usize,
    dir_ctx: &DirContext,
    inline_mods: Vec<InlineModData>,
    stack: &mut Vec<(usize, DirContext)>,
    unresolved: &mut Vec<UnresolvedImport>,
) {
    let parent_file = pt.modules[mod_idx].file_path.clone();
    let parent_rel = pt.modules[mod_idx].file_rel.clone();
    let parent_gen = pt.modules[mod_idx].is_generated;
    let parent_lines = pt.modules[mod_idx].code_lines;

    for inline in inline_mods {
        let child_dir = match inline.path_attr {
            Some(explicit) => dir_ctx.path_attr_dir.join(explicit),
            None => dir_ctx.default_dir.join(&inline.name),
        };
        let spec = ChildSpec {
            parent_mod_idx: mod_idx,
            child_name: inline.name,
            file_path: parent_file.clone(),
            file_rel: parent_rel.clone(),
            is_generated: parent_gen,
            code_lines: parent_lines,
            data: inline.module,
            is_pub: inline.is_pub,
            is_external: false,
            decl_line: inline.line,
        };
        let Some(child_idx) = register_child(pt, spec, unresolved) else {
            continue;
        };
        stack.push((
            child_idx,
            DirContext {
                default_dir: child_dir.clone(),
                path_attr_dir: child_dir,
            },
        ));
    }
}

fn queue_external_mods(
    pt_idx: usize,
    pt: &mut PendingTarget,
    mod_idx: usize,
    dir_ctx: &DirContext,
    external_mods: Vec<ExternalModDecl>,
    state: &mut FrontierState<'_>,
) {
    let parent_rel = pt.modules[mod_idx].file_rel.clone();
    for ext in external_mods {
        queue_single_external_mod(pt_idx, pt, mod_idx, &parent_rel, dir_ctx, ext, state);
    }
}

fn queue_single_external_mod(
    pt_idx: usize,
    pt: &mut PendingTarget,
    mod_idx: usize,
    parent_rel: &str,
    dir_ctx: &DirContext,
    ext: ExternalModDecl,
    state: &mut FrontierState<'_>,
) {
    match resolve_external_mod_file(
        state.root,
        state.filter,
        dir_ctx,
        &ext.name,
        ext.path_attr.as_deref(),
    ) {
        ExternalModResolution::Found(canon_path, child_dir_ctx) => {
            enqueue_found_external_mod(
                pt,
                parent_rel,
                FoundMod {
                    pt_idx,
                    mod_idx,
                    ext,
                    canon_path,
                    child_dir_ctx,
                },
                state,
            );
        }
        ExternalModResolution::IgnoredExternal => {
            pt.modules[mod_idx].external_children.insert(ext.name);
            *state.external_unresolved = state.external_unresolved.saturating_add(1);
        }
        ExternalModResolution::Missing(reason) => {
            state.unresolved.push(UnresolvedImport {
                file: parent_rel.to_string(),
                line: ext.line,
                specifier: format_mod_specifier(&ext.name, ext.path_attr.as_deref()),
                reason,
            });
        }
    }
}

struct FoundMod {
    pt_idx: usize,
    mod_idx: usize,
    ext: ExternalModDecl,
    canon_path: PathBuf,
    child_dir_ctx: DirContext,
}

fn enqueue_found_external_mod(
    pt: &PendingTarget,
    parent_rel: &str,
    found: FoundMod,
    state: &mut FrontierState<'_>,
) {
    if has_ancestor_file(pt, found.mod_idx, &found.canon_path) {
        state.unresolved.push(UnresolvedImport {
            file: parent_rel.to_string(),
            line: found.ext.line,
            specifier: format_mod_specifier(&found.ext.name, found.ext.path_attr.as_deref()),
            reason: format!(
                "circular module file include: {} is already an ancestor of {}",
                found.canon_path.display(),
                pt.modules[found.mod_idx].logical_path
            ),
        });
        return;
    }
    state.discoveries.push(ChildModDiscovery {
        pt_idx: found.pt_idx,
        crate_idx: pt.crate_idx,
        parent_mod_idx: found.mod_idx,
        child_name: found.ext.name,
        is_pub: found.ext.is_pub,
        decl_line: found.ext.line,
        canon_path: found.canon_path,
        child_dir_ctx: found.child_dir_ctx,
    });
}

fn format_mod_specifier(name: &str, path_attr: Option<&str>) -> String {
    match path_attr {
        Some(p) => format!("#[path = \"{p}\"] mod {name};"),
        None => format!("mod {name};"),
    }
}

fn has_ancestor_file(pt: &PendingTarget, start_mod: usize, canon_path: &Path) -> bool {
    let mut cur = Some(start_mod);
    while let Some(idx) = cur {
        if pt.modules[idx].file_path == canon_path {
            return true;
        }
        cur = pt.modules[idx].parent;
    }
    false
}

fn record_opaque_includes(
    module: &LoadedModule,
    counted: &mut FxHashSet<(PathBuf, String)>,
    total: &mut u32,
) {
    if module.data.opaque_includes == 0 {
        return;
    }
    if counted.insert((module.file_path.clone(), module.logical_path.clone())) {
        *total = total.saturating_add(module.data.opaque_includes);
    }
}

fn attach_external_child(
    pt: &mut PendingTarget,
    disc: ChildModDiscovery,
    extracted: &ExtractedFile,
    unresolved: &mut Vec<UnresolvedImport>,
) {
    if !extracted.is_active {
        return;
    }
    let spec = ChildSpec {
        parent_mod_idx: disc.parent_mod_idx,
        child_name: disc.child_name,
        file_path: disc.canon_path,
        file_rel: extracted.rel_path.clone(),
        is_generated: extracted.is_generated,
        code_lines: extracted.code_lines,
        data: extracted.root_module.clone(),
        is_pub: disc.is_pub,
        is_external: true,
        decl_line: disc.decl_line,
    };
    let Some(child_idx) = register_child(pt, spec, unresolved) else {
        return;
    };
    pt.frontier.push((child_idx, disc.child_dir_ctx));
}

fn register_child(
    pt: &mut PendingTarget,
    spec: ChildSpec,
    unresolved: &mut Vec<UnresolvedImport>,
) -> Option<usize> {
    if pt.modules[spec.parent_mod_idx]
        .children
        .contains_key(&spec.child_name)
    {
        let parent_rel = pt.modules[spec.parent_mod_idx].file_rel.clone();
        unresolved.push(UnresolvedImport {
            file: parent_rel,
            line: spec.decl_line,
            specifier: format!("mod {};", spec.child_name),
            reason: format!(
                "duplicate active module \"{}\" in {} under active Rust cfg profile",
                spec.child_name, pt.modules[spec.parent_mod_idx].logical_path
            ),
        });
        return None;
    }

    let logical_path = format!(
        "{}::{}",
        pt.modules[spec.parent_mod_idx].logical_path, spec.child_name
    );
    let child_idx = pt.modules.len();
    pt.modules.push(LoadedModule {
        mod_idx: child_idx,
        parent: Some(spec.parent_mod_idx),
        logical_path,
        file_path: spec.file_path,
        file_rel: spec.file_rel,
        is_generated: spec.is_generated,
        code_lines: spec.code_lines,
        data: spec.data,
        children: BTreeMap::new(),
        pub_children: FxHashSet::default(),
        external_children: FxHashSet::default(),
        mod_decl_edges: Vec::new(),
    });
    if spec.is_pub {
        pt.modules[spec.parent_mod_idx]
            .pub_children
            .insert(spec.child_name.clone());
    }
    pt.modules[spec.parent_mod_idx]
        .children
        .insert(spec.child_name, child_idx);
    if spec.is_external {
        pt.modules[spec.parent_mod_idx]
            .mod_decl_edges
            .push((child_idx, spec.decl_line));
    }
    Some(child_idx)
}

enum ExternalModResolution {
    Found(PathBuf, DirContext),
    IgnoredExternal,
    Missing(String),
}

fn is_path_ignored_by_filter(root: &Path, filter: &IgnoreFilter, lexical_path: &Path) -> bool {
    let Ok(Some(rel)) = normalize_rel_path(root, lexical_path) else {
        return false;
    };
    filter.is_ignored(&rel)
}

fn path_has_parent_dir(path: &Path) -> bool {
    path.components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
}

/// Resolves real existing prefix components (including `..` and symlinks on existing prefixes)
/// and checks both lexical and canonical-prefix targets against `filter`. Never collapses `absent/..`.
fn is_missing_path_ignored(root: &Path, filter: &IgnoreFilter, raw: &Path) -> bool {
    let Some((lexical_resolved, canon_resolved)) = resolve_existing_prefix_candidates(raw) else {
        return false;
    };
    is_path_ignored_by_filter(root, filter, &lexical_resolved)
        || is_path_ignored_by_filter(root, filter, &canon_resolved)
}

fn resolve_existing_prefix_candidates(raw: &Path) -> Option<(PathBuf, PathBuf)> {
    let comps: Vec<std::path::Component<'_>> = raw.components().collect();
    let mut lex_cur = PathBuf::new();
    let mut canon_cur = PathBuf::new();
    let mut last_existing: Option<PathBuf> = None;
    for (idx, comp) in comps.iter().enumerate() {
        if matches!(comp, std::path::Component::ParentDir) {
            canon_cur.push("..");
            canon_cur = canon_cur.canonicalize().ok()?;
            last_existing = Some(canon_cur.clone());
            pop_or_push_parent(&mut lex_cur, *comp);
            continue;
        }
        let next_canon = canon_cur.join(comp.as_os_str());
        if next_canon.symlink_metadata().is_err() {
            return build_missing_candidates(&lex_cur, last_existing.as_deref(), &comps[idx..]);
        }
        lex_cur.push(comp.as_os_str());
        canon_cur = next_canon;
        last_existing = Some(canon_cur.clone());
    }
    let canon = canon_cur.canonicalize().unwrap_or(canon_cur);
    Some((lex_cur, canon))
}

fn pop_or_push_parent(path: &mut PathBuf, comp: std::path::Component<'_>) {
    if !path.pop() {
        path.push(comp.as_os_str());
    }
}

fn build_missing_candidates(
    lexical_prefix: &Path,
    existing_prefix: Option<&Path>,
    rest: &[std::path::Component<'_>],
) -> Option<(PathBuf, PathBuf)> {
    let lexical = append_remaining_without_parent(lexical_prefix.to_path_buf(), rest)?;
    let canon_base = existing_prefix
        .and_then(|p| p.canonicalize().ok())
        .unwrap_or_else(|| lexical_prefix.to_path_buf());
    let canon = append_remaining_without_parent(canon_base, rest)?;
    Some((lexical, canon))
}

fn append_remaining_without_parent(
    mut base: PathBuf,
    rest: &[std::path::Component<'_>],
) -> Option<PathBuf> {
    for comp in rest {
        if matches!(comp, std::path::Component::ParentDir) {
            return None;
        }
        base.push(comp.as_os_str());
    }
    Some(base)
}

fn resolve_external_mod_file(
    root: &Path,
    filter: &IgnoreFilter,
    dir_ctx: &DirContext,
    child_name: &str,
    path_attr: Option<&str>,
) -> ExternalModResolution {
    if let Some(explicit) = path_attr {
        return resolve_explicit_path_attr(root, filter, dir_ctx, explicit);
    }

    let named = dir_ctx.default_dir.join(format!("{child_name}.rs"));
    let nested = dir_ctx.default_dir.join(child_name).join("mod.rs");
    let has_named = named.is_file();
    let has_nested = nested.is_file();
    if has_named && has_nested {
        return ExternalModResolution::Missing(format!(
            "ambiguous module \"{child_name}\": both {} and {} exist",
            named.display(),
            nested.display()
        ));
    }
    if has_named {
        return resolve_named_mod_file(root, filter, &named, child_name);
    }
    if has_nested {
        return resolve_nested_mod_rs(root, filter, &nested);
    }
    if is_missing_path_ignored(root, filter, &named)
        || is_missing_path_ignored(root, filter, &nested)
    {
        return ExternalModResolution::IgnoredExternal;
    }
    ExternalModResolution::Missing(format!(
        "module file not found (tried {} and {})",
        named.display(),
        nested.display()
    ))
}

fn resolve_explicit_path_attr(
    root: &Path,
    filter: &IgnoreFilter,
    dir_ctx: &DirContext,
    explicit: &str,
) -> ExternalModResolution {
    let raw = dir_ctx.path_attr_dir.join(explicit);
    if !raw.is_file() {
        if is_missing_path_ignored(root, filter, &raw) {
            return ExternalModResolution::IgnoredExternal;
        }
        return ExternalModResolution::Missing(format!(
            "#[path = \"{explicit}\"] target not found at {}",
            raw.display()
        ));
    }
    let Ok(canon) = raw.canonicalize() else {
        return ExternalModResolution::Missing(format!("cannot canonicalize {}", raw.display()));
    };
    if is_path_ignored_by_filter(root, filter, &canon)
        || (!path_has_parent_dir(&raw) && is_path_ignored_by_filter(root, filter, &raw))
    {
        return ExternalModResolution::IgnoredExternal;
    }
    let parent_dir = raw
        .parent()
        .expect("module file has parent dir")
        .to_path_buf();
    ExternalModResolution::Found(
        canon,
        DirContext {
            default_dir: parent_dir.clone(),
            path_attr_dir: parent_dir,
        },
    )
}

fn resolve_named_mod_file(
    root: &Path,
    filter: &IgnoreFilter,
    raw: &Path,
    child_name: &str,
) -> ExternalModResolution {
    let Ok(canon) = raw.canonicalize() else {
        return ExternalModResolution::Missing(format!("cannot canonicalize {}", raw.display()));
    };
    if is_path_ignored_by_filter(root, filter, &canon)
        || (!path_has_parent_dir(raw) && is_path_ignored_by_filter(root, filter, raw))
    {
        return ExternalModResolution::IgnoredExternal;
    }
    let raw_dir = raw
        .parent()
        .expect("module file has parent dir")
        .to_path_buf();
    ExternalModResolution::Found(
        canon,
        DirContext {
            default_dir: raw_dir.join(child_name),
            path_attr_dir: raw_dir,
        },
    )
}

fn resolve_nested_mod_rs(root: &Path, filter: &IgnoreFilter, raw: &Path) -> ExternalModResolution {
    let Ok(canon) = raw.canonicalize() else {
        return ExternalModResolution::Missing(format!("cannot canonicalize {}", raw.display()));
    };
    if is_path_ignored_by_filter(root, filter, &canon)
        || (!path_has_parent_dir(raw) && is_path_ignored_by_filter(root, filter, raw))
    {
        return ExternalModResolution::IgnoredExternal;
    }
    let raw_dir = raw
        .parent()
        .expect("module file has parent dir")
        .to_path_buf();
    ExternalModResolution::Found(
        canon,
        DirContext {
            default_dir: raw_dir.clone(),
            path_attr_dir: raw_dir,
        },
    )
}
