use crate::buildtags::should_build;
use crate::extract::{GoFileFacts, extract_go_file};
use crate::modfile::{GoModFile, ReplaceRule, RequireRule, parse_go_mod, parse_go_work};
use crate::syslist::{GoTarget, good_os_arch_file};
use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};
use std::cmp::Ordering;
use std::collections::{BTreeMap, VecDeque};
use std::fs;
use std::path::{Component, Path, PathBuf};
use structure_lint_core::config::Config;
use structure_lint_core::discover::{IgnoreFilter, normalize_rel_path};
use structure_lint_core::engine::{CollectMode, ScanError};
use structure_lint_core::model::UnresolvedImport;

const GO_MANIFEST_SKIP_DIRS: &[&str] = &[
    "third_party",
    "vendor",
    "testdata",
    "node_modules",
    "target",
    "dist",
];

/// Inside an active Go module, match Go's `go list ./...` walk rules plus `third_party/`:
/// skip only `.`/`_`-prefixed dirs, `testdata`, `vendor`, and `third_party`.
/// Directories like `internal/target` are valid Go packages and must never be pruned.
const GO_MODULE_SKIP_DIRS: &[&str] = &["third_party", "vendor", "testdata"];

#[derive(Debug, Clone)]
pub struct LoadedGoFile {
    pub rel_path: String,
    pub abs_path: PathBuf,
    pub workspace_id: usize,
    pub module_idx: usize,
    pub pkg_import_path: String,
    pub pkg_rel_dir: String,
    pub facts: GoFileFacts,
}

#[derive(Debug, Clone)]
pub struct LoadedGoPackage {
    pub workspace_id: usize,
    pub import_path: String,
    pub rel_dir: String,
    pub module_idx: usize,
    pub package_name: String,
    pub file_indices: Vec<usize>,
}

#[derive(Debug, Clone)]
pub struct ScopedReplace {
    pub base_dir: PathBuf,
    pub rule: ReplaceRule,
    pub from_workspace: bool,
}

#[derive(Debug, Clone)]
pub enum ModIgnore {
    Relative(String),
    Any(String),
}

#[derive(Debug, Clone)]
pub struct LoadedGoModule {
    pub workspace_id: usize,
    pub module_path: String,
    pub dir: PathBuf,
    pub rel_dir: String,
    pub requires: Vec<RequireRule>,
    pub replaces: Vec<ScopedReplace>,
    pub ignores: Vec<ModIgnore>,
    pub nested_module_paths: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct ResolvedGoEdge {
    pub from_file_idx: usize,
    pub to_pkg_idx: usize,
    pub line: u32,
}

#[derive(Debug, Clone)]
pub struct LoadedGoWorkspace {
    pub modules: Vec<LoadedGoModule>,
    pub packages: Vec<LoadedGoPackage>,
    pub files: Vec<LoadedGoFile>,
    pub edges: Vec<ResolvedGoEdge>,
    pub unresolved: Vec<UnresolvedImport>,
    pub resolved_imports: Vec<Vec<(String, usize)>>,
    pub external_import_aliases: Vec<FxHashSet<String>>,
}

type WorkspaceReplaces = FxHashMap<usize, Vec<ScopedReplace>>;

struct DiscoveredWorkspaces {
    seeds: Vec<ModuleSeed>,
    replaces: WorkspaceReplaces,
}

struct ModuleSeed {
    workspace_id: usize,
    dir: PathBuf,
    modfile: GoModFile,
}

struct CandidateFile {
    rel_path: String,
    abs_path: PathBuf,
    workspace_id: usize,
    module_idx: usize,
    pkg_import_path: String,
    pkg_rel_dir: String,
    source: String,
}

pub fn owns_go_project(root: &Path, entry: &str) -> bool {
    let target = root.join(entry);
    if target.is_file() {
        let name = target.file_name().and_then(|n| n.to_str());
        return matches!(name, Some("go.mod" | "go.work"));
    }
    if target.is_dir() {
        return target.join("go.mod").is_file() || target.join("go.work").is_file();
    }
    entry.ends_with("go.mod") || entry.ends_with("go.work")
}

pub fn load_go_workspace(
    root: &Path,
    config: &Config,
    mode: CollectMode,
) -> Result<LoadedGoWorkspace, ScanError> {
    let target = GoTarget::from_config(config.go_target.as_deref(), &config.go_build_tags)
        .map_err(ScanError::Setup)?;
    let filter = IgnoreFilter::build_for_root(root, &config.ignore)
        .map_err(|e| ScanError::Setup(e.to_string()))?;

    let discovered = discover_module_seeds(root, config, &filter)?;
    let (seeds, mut workspace_replaces) = (discovered.seeds, discovered.replaces);
    if seeds.is_empty() {
        return Ok(LoadedGoWorkspace {
            modules: Vec::new(),
            packages: Vec::new(),
            files: Vec::new(),
            edges: Vec::new(),
            unresolved: Vec::new(),
            resolved_imports: Vec::new(),
            external_import_aliases: Vec::new(),
        });
    }

    // Collect every member module's replaces into its workspace so sibling workspace members
    // see each other's replacements while keeping each declaring manifest's base directory.
    // Validate that no two member go.mod files declare conflicting replacements unless go.work overrides them.
    for seed in &seeds {
        let ws_entry = workspace_replaces.entry(seed.workspace_id).or_default();
        for rule in &seed.modfile.replaces {
            ws_entry.push(ScopedReplace {
                base_dir: seed.dir.clone(),
                rule: rule.clone(),
                from_workspace: false,
            });
        }
    }
    validate_workspace_replaces(&workspace_replaces)?;

    let mut modules: Vec<LoadedGoModule> = Vec::with_capacity(seeds.len());
    for seed in seeds {
        let rel_dir = normalize_rel_path(root, &seed.dir)
            .map_err(|e| ScanError::Setup(e.to_string()))?
            .unwrap_or_else(|| ".".to_string());
        let replaces = workspace_replaces
            .get(&seed.workspace_id)
            .cloned()
            .unwrap_or_default();
        let ignores: Vec<ModIgnore> = seed
            .modfile
            .ignores
            .iter()
            .map(|entry| parse_mod_ignore(entry))
            .collect();
        modules.push(LoadedGoModule {
            workspace_id: seed.workspace_id,
            module_path: seed.modfile.module_path,
            dir: seed.dir,
            rel_dir,
            requires: seed.modfile.requires,
            replaces,
            ignores,
            nested_module_paths: Vec::new(),
        });
    }

    let mut candidates: Vec<CandidateFile> = Vec::new();
    for (mod_idx, module) in modules.iter_mut().enumerate() {
        let mut nested_mods = Vec::new();
        let ctx = ModuleWalkCtx {
            root,
            mod_root: &module.dir,
            module_path: &module.module_path,
            workspace_id: module.workspace_id,
            module_idx: mod_idx,
            mod_ignores: &module.ignores,
            target: &target,
            filter: &filter,
        };
        collect_module_candidates(&ctx, &module.dir, &mut nested_mods, &mut candidates)?;
        module.nested_module_paths = nested_mods;
    }

    candidates.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));

    // Collect results in sorted `rel_path` order so the first parse error is deterministic across thread counts.
    let parsed_results: Vec<Result<LoadedGoFile, ScanError>> = candidates
        .into_par_iter()
        .map(|cand| {
            let facts =
                extract_go_file(&cand.source, &cand.rel_path, mode).map_err(ScanError::Setup)?;
            Ok(LoadedGoFile {
                rel_path: cand.rel_path,
                abs_path: cand.abs_path,
                workspace_id: cand.workspace_id,
                module_idx: cand.module_idx,
                pkg_import_path: cand.pkg_import_path,
                pkg_rel_dir: cand.pkg_rel_dir,
                facts,
            })
        })
        .collect();

    let mut files = Vec::with_capacity(parsed_results.len());
    for res in parsed_results {
        let file = res?;
        if file.facts.package_name != "documentation" {
            files.push(file);
        }
    }

    let built = build_packages(&files);
    let resolved = resolve_workspace_imports(root, &modules, &built, &files, &target);

    Ok(LoadedGoWorkspace {
        modules,
        packages: built.packages,
        files,
        edges: resolved.edges,
        unresolved: resolved.unresolved,
        resolved_imports: resolved.resolved_imports,
        external_import_aliases: resolved.external_import_aliases,
    })
}

fn parse_mod_ignore(raw: &str) -> ModIgnore {
    // Matches Go's `cmd/go/internal/search.NewIgnorePatterns` verbatim:
    // only a literal `./` prefix anchors to the module root; patterns are normalized
    // solely by ensuring leading and trailing `/` without lexical cleaning (so `""` -> `/`).
    if let Some(rest) = raw.strip_prefix("./") {
        return ModIgnore::Relative(normalize_ignore_pattern(rest));
    }
    ModIgnore::Any(normalize_ignore_pattern(raw))
}

fn normalize_ignore_pattern(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 2);
    if !raw.starts_with('/') {
        out.push('/');
    }
    out.push_str(raw);
    if !out.ends_with('/') {
        out.push('/');
    }
    out
}

#[derive(PartialEq, Eq)]
enum NormalizedReplaceTarget {
    Local(PathBuf),
    Remote(String, Option<String>),
}

fn validate_workspace_replaces(ws_replaces: &WorkspaceReplaces) -> Result<(), ScanError> {
    for replaces in ws_replaces.values() {
        validate_single_workspace_replaces(replaces)?;
    }
    Ok(())
}

fn validate_single_workspace_replaces(replaces: &[ScopedReplace]) -> Result<(), ScanError> {
    // Matches `cmd/go/internal/modload/init.go`: skip member conflict checks by module path
    // whenever `go.work` declares any replacement for that module path; version matching still
    // applies during replacement resolution.
    let overridden_paths: FxHashSet<&str> = replaces
        .iter()
        .filter(|r| r.from_workspace)
        .map(|r| r.rule.old_path.as_str())
        .collect();

    let mut seen: FxHashMap<(&str, Option<&str>), NormalizedReplaceTarget> = FxHashMap::default();
    for rep in replaces.iter().filter(|r| !r.from_workspace) {
        record_member_replace(rep, &overridden_paths, &mut seen)?;
    }
    Ok(())
}

fn record_member_replace<'a>(
    rep: &'a ScopedReplace,
    overridden_paths: &FxHashSet<&str>,
    seen: &mut FxHashMap<(&'a str, Option<&'a str>), NormalizedReplaceTarget>,
) -> Result<(), ScanError> {
    let key = (rep.rule.old_path.as_str(), rep.rule.old_version.as_deref());
    if overridden_paths.contains(key.0) {
        return Ok(());
    }
    let target = normalize_replace_target(rep);
    let Some(prev) = seen.get(&key) else {
        seen.insert(key, target);
        return Ok(());
    };
    if *prev != target {
        return Err(ScanError::Setup(format!(
            "conflicting workspace replacements for \"{}\"",
            rep.rule.old_path
        )));
    }
    Ok(())
}

fn normalize_replace_target(rep: &ScopedReplace) -> NormalizedReplaceTarget {
    if rep.rule.is_local {
        let resolved = resolve_lexical_dir(&rep.base_dir, &rep.rule.new_path);
        let canonical = resolved.canonicalize().unwrap_or(resolved);
        return NormalizedReplaceTarget::Local(canonical);
    }
    NormalizedReplaceTarget::Remote(rep.rule.new_path.clone(), rep.rule.new_version.clone())
}

fn discover_module_seeds(
    root: &Path,
    config: &Config,
    filter: &IgnoreFilter,
) -> Result<DiscoveredWorkspaces, ScanError> {
    let mut next_ws_id = 0usize;
    if let Some(entries) = &config.projects {
        return load_explicit_projects(root, entries, filter, &mut next_ws_id);
    }

    let root_work = root.join("go.work");
    if root_work.is_file() && !filter.is_ignored_path(Path::new("go.work")) {
        let ws_id = alloc_ws_id(&mut next_ws_id);
        let (seeds, replaces) = load_go_work_file(root, &root_work, filter, ws_id)?;
        let mut ws_map = FxHashMap::default();
        ws_map.insert(ws_id, replaces);
        return Ok(DiscoveredWorkspaces {
            seeds,
            replaces: ws_map,
        });
    }

    let root_mod = root.join("go.mod");
    if root_mod.is_file() && !filter.is_ignored_path(Path::new("go.mod")) {
        let ws_id = alloc_ws_id(&mut next_ws_id);
        let seed = load_single_go_mod(root, &root_mod, ws_id)?;
        return Ok(DiscoveredWorkspaces {
            seeds: vec![seed],
            replaces: FxHashMap::default(),
        });
    }

    let mut seeds = Vec::new();
    let mut ws_replaces = FxHashMap::default();
    let mut seen_dirs: FxHashSet<PathBuf> = FxHashSet::default();
    walk_for_manifests(
        root,
        root,
        filter,
        &mut next_ws_id,
        &mut seen_dirs,
        &mut seeds,
        &mut ws_replaces,
    )?;
    seeds.sort_by(|a, b| a.dir.cmp(&b.dir));
    Ok(DiscoveredWorkspaces {
        seeds,
        replaces: ws_replaces,
    })
}

fn alloc_ws_id(next_ws_id: &mut usize) -> usize {
    let id = *next_ws_id;
    *next_ws_id += 1;
    id
}

fn load_explicit_projects(
    root: &Path,
    entries: &[String],
    filter: &IgnoreFilter,
    next_ws_id: &mut usize,
) -> Result<DiscoveredWorkspaces, ScanError> {
    let mut seeds = Vec::new();
    let mut ws_replaces: WorkspaceReplaces = FxHashMap::default();
    let mut seen_dirs: FxHashSet<PathBuf> = FxHashSet::default();

    for entry in entries {
        let target = root.join(entry);
        let canonical = target.canonicalize().map_err(|err| {
            ScanError::Setup(format!("explicit Go project \"{entry}\" not found: {err}"))
        })?;
        if !canonical.starts_with(root) {
            return Err(ScanError::Setup(format!(
                "explicit Go project \"{entry}\" escapes scan root"
            )));
        }
        if is_third_party_or_excluded_path(root, &canonical, filter) {
            continue;
        }
        let is_work = canonical.file_name().and_then(|n| n.to_str()) == Some("go.work")
            || (canonical.is_dir() && canonical.join("go.work").is_file());
        if is_work {
            let work_path = if canonical.is_dir() {
                canonical.join("go.work")
            } else {
                canonical
            };
            let ws_id = alloc_ws_id(next_ws_id);
            let (work_seeds, work_replaces) = load_go_work_file(root, &work_path, filter, ws_id)?;
            push_unique_seeds(work_seeds, &mut seen_dirs, &mut seeds);
            ws_replaces.insert(ws_id, work_replaces);
            continue;
        }
        let mod_path = if canonical.is_dir() {
            canonical.join("go.mod")
        } else {
            canonical
        };
        if !mod_path.is_file() {
            return Err(ScanError::Setup(format!(
                "explicit Go project \"{entry}\" does not contain go.mod"
            )));
        }
        let ws_id = alloc_ws_id(next_ws_id);
        let seed = load_single_go_mod(root, &mod_path, ws_id)?;
        if seen_dirs.insert(seed.dir.clone()) {
            seeds.push(seed);
        }
    }
    seeds.sort_by(|a, b| a.dir.cmp(&b.dir));
    Ok(DiscoveredWorkspaces {
        seeds,
        replaces: ws_replaces,
    })
}

fn push_unique_seeds(
    incoming: Vec<ModuleSeed>,
    seen_dirs: &mut FxHashSet<PathBuf>,
    seeds: &mut Vec<ModuleSeed>,
) {
    for seed in incoming {
        if seen_dirs.insert(seed.dir.clone()) {
            seeds.push(seed);
        }
    }
}

fn load_go_work_file(
    root: &Path,
    work_path: &Path,
    filter: &IgnoreFilter,
    workspace_id: usize,
) -> Result<(Vec<ModuleSeed>, Vec<ScopedReplace>), ScanError> {
    let raw = fs::read_to_string(work_path)
        .map_err(|err| ScanError::Setup(format!("cannot read {}: {err}", work_path.display())))?;
    let label = work_path.display().to_string();
    let parsed = parse_go_work(&raw, &label).map_err(ScanError::Setup)?;
    let work_dir = work_path.parent().unwrap_or(root).to_path_buf();

    let mut seeds = Vec::new();
    let mut seen_dirs: FxHashSet<PathBuf> = FxHashSet::default();
    for use_entry in parsed.uses {
        let use_dir = work_dir.join(&use_entry).canonicalize().map_err(|err| {
            ScanError::Setup(format!(
                "{label}: go.work use directory \"{use_entry}\" not found: {err}"
            ))
        })?;
        if is_third_party_or_excluded_path(root, &use_dir, filter) {
            continue;
        }
        let mod_path = use_dir.join("go.mod");
        if !mod_path.is_file() {
            return Err(ScanError::Setup(format!(
                "{label}: go.work use directory \"{use_entry}\" has no go.mod"
            )));
        }
        if seen_dirs.insert(use_dir) {
            seeds.push(load_single_go_mod(root, &mod_path, workspace_id)?);
        }
    }
    seeds.sort_by(|a, b| a.dir.cmp(&b.dir));
    let scoped_replaces = parsed
        .replaces
        .into_iter()
        .map(|rule| ScopedReplace {
            base_dir: work_dir.clone(),
            rule,
            from_workspace: true,
        })
        .collect();
    Ok((seeds, scoped_replaces))
}

fn load_single_go_mod(
    root: &Path,
    mod_path: &Path,
    workspace_id: usize,
) -> Result<ModuleSeed, ScanError> {
    let raw = fs::read_to_string(mod_path)
        .map_err(|err| ScanError::Setup(format!("cannot read {}: {err}", mod_path.display())))?;
    let label = normalize_rel_path(root, mod_path)
        .map_err(|e| ScanError::Setup(e.to_string()))?
        .unwrap_or_else(|| mod_path.display().to_string());
    let modfile = parse_go_mod(&raw, &label).map_err(ScanError::Setup)?;
    let dir = mod_path
        .parent()
        .unwrap_or(root)
        .canonicalize()
        .unwrap_or_else(|_| mod_path.parent().unwrap_or(root).to_path_buf());
    Ok(ModuleSeed {
        workspace_id,
        dir,
        modfile,
    })
}

fn walk_for_manifests(
    root: &Path,
    dir: &Path,
    filter: &IgnoreFilter,
    next_ws_id: &mut usize,
    seen_dirs: &mut FxHashSet<PathBuf>,
    seeds: &mut Vec<ModuleSeed>,
    ws_replaces: &mut WorkspaceReplaces,
) -> Result<(), ScanError> {
    let mut entries = read_sorted_dir_entries(dir)?;
    let mut has_go_work = false;
    let mut has_go_mod = false;
    for entry in &entries {
        let name = entry.file_name();
        if name == "go.work" {
            has_go_work = true;
        } else if name == "go.mod" {
            has_go_mod = true;
        }
    }

    if has_go_work {
        let work_path = dir.join("go.work");
        let ws_id = alloc_ws_id(next_ws_id);
        let (work_seeds, work_replaces) = load_go_work_file(root, &work_path, filter, ws_id)?;
        for seed in work_seeds {
            if seen_dirs.insert(seed.dir.clone()) {
                seeds.push(seed);
            }
        }
        ws_replaces.insert(ws_id, work_replaces);
        return Ok(());
    }
    if has_go_mod {
        let mod_path = dir.join("go.mod");
        let canonical = dir.canonicalize().unwrap_or_else(|_| dir.to_path_buf());
        if seen_dirs.insert(canonical) {
            let ws_id = alloc_ws_id(next_ws_id);
            seeds.push(load_single_go_mod(root, &mod_path, ws_id)?);
        }
        return Ok(());
    }

    for entry in entries.drain(..) {
        let path = entry.path();
        if !is_real_dir(&path) {
            continue;
        }
        let Some(name_str) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if should_skip_manifest_dir_name(&name_str) {
            continue;
        }
        if is_ignored_dir(root, &path, filter) {
            continue;
        }
        walk_for_manifests(
            root,
            &path,
            filter,
            next_ws_id,
            seen_dirs,
            seeds,
            ws_replaces,
        )?;
    }
    Ok(())
}

struct ModuleWalkCtx<'a> {
    root: &'a Path,
    mod_root: &'a Path,
    module_path: &'a str,
    workspace_id: usize,
    module_idx: usize,
    mod_ignores: &'a [ModIgnore],
    target: &'a GoTarget,
    filter: &'a IgnoreFilter,
}

fn collect_module_candidates(
    ctx: &ModuleWalkCtx<'_>,
    dir: &Path,
    nested_mods: &mut Vec<String>,
    out: &mut Vec<CandidateFile>,
) -> Result<(), ScanError> {
    if dir != ctx.mod_root && dir.join("go.mod").is_file() {
        record_nested_mod_path(dir, nested_mods);
        return Ok(());
    }
    if is_mod_ignored_dir(ctx.mod_root, dir, ctx.mod_ignores) {
        return Ok(());
    }

    let entries = read_sorted_dir_entries(dir)?;
    let mut subdirs = Vec::new();
    for entry in entries {
        process_module_dir_entry(ctx, entry, &mut subdirs, out)?;
    }

    for sub in subdirs {
        collect_module_candidates(ctx, &sub, nested_mods, out)?;
    }
    Ok(())
}

fn record_nested_mod_path(dir: &Path, nested_mods: &mut Vec<String>) {
    if let Ok(raw) = fs::read_to_string(dir.join("go.mod"))
        && let Ok(parsed) = parse_go_mod(&raw, "go.mod")
    {
        nested_mods.push(parsed.module_path);
    }
}

fn process_module_dir_entry(
    ctx: &ModuleWalkCtx<'_>,
    entry: fs::DirEntry,
    subdirs: &mut Vec<PathBuf>,
    out: &mut Vec<CandidateFile>,
) -> Result<(), ScanError> {
    let path = entry.path();
    let raw_name = entry.file_name();
    let Some(name_str) = raw_name.to_str() else {
        return handle_non_utf8_entry(ctx, &path);
    };
    if is_real_dir(&path) {
        if !should_skip_module_dir_name(name_str) && !is_ignored_dir(ctx.root, &path, ctx.filter) {
            subdirs.push(path);
        }
        return Ok(());
    }
    if !path.is_file() {
        return Ok(());
    }
    maybe_admit_go_file(ctx, &path, name_str, out)
}

fn handle_non_utf8_entry(ctx: &ModuleWalkCtx<'_>, path: &Path) -> Result<(), ScanError> {
    if let Ok(rel) = path.strip_prefix(ctx.root)
        && ctx.filter.is_ignored_path_with_kind(rel, is_real_dir(path))
    {
        return Ok(());
    }
    Err(ScanError::Setup(format!(
        "non-UTF-8 path cannot be represented in model: {}",
        path.display()
    )))
}

fn is_mod_ignored_dir(mod_root: &Path, dir: &Path, mod_ignores: &[ModIgnore]) -> bool {
    if mod_ignores.is_empty() {
        return false;
    }
    if matches_mod_ignore("/./", mod_ignores) {
        return true;
    }
    let Ok(rel) = dir.strip_prefix(mod_root) else {
        return false;
    };
    let rel_parts: Vec<&str> = rel
        .components()
        .filter_map(|c| c.as_os_str().to_str())
        .collect();
    if rel_parts.is_empty() {
        return false;
    }
    let norm = format!("/{}/", rel_parts.join("/"));
    matches_mod_ignore(&norm, mod_ignores)
}

fn matches_mod_ignore(norm_dir: &str, mod_ignores: &[ModIgnore]) -> bool {
    mod_ignores.iter().any(|rule| match rule {
        ModIgnore::Relative(pat) => norm_dir.starts_with(pat.as_str()),
        ModIgnore::Any(pat) => norm_dir.contains(pat.as_str()),
    })
}

fn maybe_admit_go_file(
    ctx: &ModuleWalkCtx<'_>,
    path: &Path,
    file_name: &str,
    out: &mut Vec<CandidateFile>,
) -> Result<(), ScanError> {
    if !file_name.ends_with(".go")
        || file_name.ends_with("_test.go")
        || file_name.starts_with('.')
        || file_name.starts_with('_')
    {
        return Ok(());
    }
    let rel_path = normalize_rel_path(ctx.root, path)
        .map_err(|e| ScanError::Setup(e.to_string()))?
        .ok_or_else(|| ScanError::Setup(format!("path escapes root: {}", path.display())))?;
    if ctx.filter.is_ignored(&rel_path) {
        return Ok(());
    }
    if !good_os_arch_file(file_name, ctx.target) {
        return Ok(());
    }
    let source = fs::read_to_string(path)
        .map_err(|err| ScanError::Setup(format!("cannot read {rel_path}: {err}")))?;
    let admitted = should_build(&source, ctx.target)
        .map_err(|err| ScanError::Setup(format!("{rel_path}: {err}")))?;
    if !admitted {
        return Ok(());
    }

    let pkg_dir = path.parent().unwrap_or(ctx.mod_root);
    let pkg_rel_dir = normalize_rel_path(ctx.root, pkg_dir)
        .map_err(|e| ScanError::Setup(e.to_string()))?
        .unwrap_or_else(|| ".".to_string());
    let pkg_sub =
        normalize_rel_path(ctx.mod_root, pkg_dir).map_err(|e| ScanError::Setup(e.to_string()))?;
    let pkg_import_path = match pkg_sub {
        Some(sub) => format!("{}/{sub}", ctx.module_path),
        None => ctx.module_path.to_string(),
    };

    out.push(CandidateFile {
        rel_path,
        abs_path: path.to_path_buf(),
        workspace_id: ctx.workspace_id,
        module_idx: ctx.module_idx,
        pkg_import_path,
        pkg_rel_dir,
        source,
    });
    Ok(())
}

struct BuiltPackages {
    packages: Vec<LoadedGoPackage>,
    by_ws_import: FxHashMap<(usize, String), usize>,
    by_mod_import: FxHashMap<(usize, String), usize>,
}

fn build_packages(files: &[LoadedGoFile]) -> BuiltPackages {
    let mut by_key: BTreeMap<(usize, usize, String, String), Vec<usize>> = BTreeMap::new();
    for (idx, file) in files.iter().enumerate() {
        by_key
            .entry((
                file.workspace_id,
                file.module_idx,
                file.pkg_import_path.clone(),
                file.pkg_rel_dir.clone(),
            ))
            .or_default()
            .push(idx);
    }

    let mut packages = Vec::with_capacity(by_key.len());
    let mut by_ws_import = FxHashMap::default();
    let mut by_mod_import = FxHashMap::default();
    for ((workspace_id, module_idx, import_path, rel_dir), file_indices) in by_key {
        let first = &files[file_indices[0]];
        let pkg_idx = packages.len();
        by_ws_import.insert((workspace_id, import_path.clone()), pkg_idx);
        by_mod_import.insert((module_idx, import_path.clone()), pkg_idx);
        packages.push(LoadedGoPackage {
            workspace_id,
            import_path,
            rel_dir,
            module_idx,
            package_name: first.facts.package_name.clone(),
            file_indices,
        });
    }
    BuiltPackages {
        packages,
        by_ws_import,
        by_mod_import,
    }
}

struct ResolvedImportsOut {
    edges: Vec<ResolvedGoEdge>,
    unresolved: Vec<UnresolvedImport>,
    resolved_imports: Vec<Vec<(String, usize)>>,
    external_import_aliases: Vec<FxHashSet<String>>,
}

struct ImportResolveCtx<'a> {
    root: &'a Path,
    target: &'a GoTarget,
    modules: &'a [LoadedGoModule],
    module_by_canonical_dir: &'a FxHashMap<PathBuf, usize>,
    pkg_by_ws_import: &'a FxHashMap<(usize, String), usize>,
    pkg_by_mod_import: &'a FxHashMap<(usize, String), usize>,
    ws_selected_ver: &'a FxHashMap<usize, FxHashMap<String, String>>,
}

fn resolve_workspace_imports(
    root: &Path,
    modules: &[LoadedGoModule],
    built: &BuiltPackages,
    files: &[LoadedGoFile],
    target: &GoTarget,
) -> ResolvedImportsOut {
    let mut edges = Vec::new();
    let mut unresolved = Vec::new();
    let mut resolved_imports = Vec::with_capacity(files.len());
    let mut external_import_aliases = Vec::with_capacity(files.len());

    let module_by_canonical_dir: FxHashMap<PathBuf, usize> = modules
        .iter()
        .enumerate()
        .map(|(i, m)| (m.dir.clone(), i))
        .collect();

    let ws_selected_ver = select_workspace_versions(modules);

    let ctx = ImportResolveCtx {
        root,
        target,
        modules,
        module_by_canonical_dir: &module_by_canonical_dir,
        pkg_by_ws_import: &built.by_ws_import,
        pkg_by_mod_import: &built.by_mod_import,
        ws_selected_ver: &ws_selected_ver,
    };

    for (file_idx, file) in files.iter().enumerate() {
        let module = &modules[file.module_idx];
        let (file_resolved, file_ext_aliases) = resolve_file_imports(
            &ctx,
            module,
            &built.packages,
            file_idx,
            file,
            &mut edges,
            &mut unresolved,
        );
        resolved_imports.push(file_resolved);
        external_import_aliases.push(file_ext_aliases);
    }

    ResolvedImportsOut {
        edges,
        unresolved,
        resolved_imports,
        external_import_aliases,
    }
}

fn select_workspace_versions(
    modules: &[LoadedGoModule],
) -> FxHashMap<usize, FxHashMap<String, String>> {
    let mut by_ws: BTreeMap<usize, Vec<&LoadedGoModule>> = BTreeMap::new();
    for m in modules {
        by_ws.entry(m.workspace_id).or_default().push(m);
    }
    let mut out = FxHashMap::default();
    for (ws_id, ws_mods) in by_ws {
        out.insert(ws_id, select_single_workspace_versions(&ws_mods));
    }
    out
}

fn select_single_workspace_versions(ws_mods: &[&LoadedGoModule]) -> FxHashMap<String, String> {
    let replaces: &[ScopedReplace] = ws_mods.first().map_or(&[], |m| m.replaces.as_slice());
    let mut selected: FxHashMap<String, String> = FxHashMap::default();
    let mut visited: FxHashSet<(String, String)> = FxHashSet::default();
    let mut queue: VecDeque<(String, String)> = VecDeque::new();
    let mut local_mod_cache: FxHashMap<PathBuf, Option<Vec<RequireRule>>> = FxHashMap::default();

    for m in ws_mods {
        enqueue_requires(&m.requires, &mut visited, &mut queue, &mut selected);
    }

    while let Some((path, ver)) = queue.pop_front() {
        let Some(rep) = find_winning_replace(replaces, &path, &ver) else {
            continue;
        };
        if !rep.rule.is_local {
            continue;
        }
        let target_dir = resolve_lexical_dir(&rep.base_dir, &rep.rule.new_path);
        let canonical = target_dir.canonicalize().unwrap_or(target_dir);
        let reqs = local_mod_cache
            .entry(canonical.clone())
            .or_insert_with(|| read_local_mod_requires(&canonical));
        if let Some(reqs) = reqs {
            enqueue_requires(reqs, &mut visited, &mut queue, &mut selected);
        }
    }
    selected
}

fn enqueue_requires(
    reqs: &[RequireRule],
    visited: &mut FxHashSet<(String, String)>,
    queue: &mut VecDeque<(String, String)>,
    selected: &mut FxHashMap<String, String>,
) {
    for req in reqs {
        record_selected_version(&req.path, &req.version, selected);
        if visited.insert((req.path.clone(), req.version.clone())) {
            queue.push_back((req.path.clone(), req.version.clone()));
        }
    }
}

fn record_selected_version(path: &str, ver: &str, selected: &mut FxHashMap<String, String>) {
    match selected.get_mut(path) {
        Some(cur) if compare_go_semver(ver, cur) == Ordering::Greater => {
            *cur = ver.to_string();
        }
        Some(_) => {}
        None => {
            selected.insert(path.to_string(), ver.to_string());
        }
    }
}

fn find_winning_replace<'a>(
    replaces: &'a [ScopedReplace],
    mod_path: &str,
    ver: &str,
) -> Option<&'a ScopedReplace> {
    replaces
        .iter()
        .filter(|r| r.rule.old_path == mod_path)
        .filter(|r| r.rule.old_version.as_deref().is_none_or(|v| v == ver))
        .max_by_key(|r| (r.from_workspace, r.rule.old_version.is_some()))
}

fn read_local_mod_requires(dir: &Path) -> Option<Vec<RequireRule>> {
    let raw = fs::read_to_string(dir.join("go.mod")).ok()?;
    let parsed = parse_go_mod(&raw, "go.mod").ok()?;
    Some(parsed.requires)
}

struct FileImportAcc<'a> {
    seen_targets: FxHashSet<usize>,
    file_resolved: Vec<(String, usize)>,
    file_ext_aliases: FxHashSet<String>,
    edges: &'a mut Vec<ResolvedGoEdge>,
    unresolved: &'a mut Vec<UnresolvedImport>,
}

fn resolve_file_imports(
    ctx: &ImportResolveCtx<'_>,
    module: &LoadedGoModule,
    packages: &[LoadedGoPackage],
    file_idx: usize,
    file: &LoadedGoFile,
    edges: &mut Vec<ResolvedGoEdge>,
    unresolved: &mut Vec<UnresolvedImport>,
) -> (Vec<(String, usize)>, FxHashSet<String>) {
    let mut acc = FileImportAcc {
        seen_targets: FxHashSet::default(),
        file_resolved: Vec::new(),
        file_ext_aliases: FxHashSet::default(),
        edges,
        unresolved,
    };

    for imp in &file.facts.imports {
        apply_resolved_import(ctx, module, packages, file_idx, file, imp, &mut acc);
    }

    (acc.file_resolved, acc.file_ext_aliases)
}

fn apply_resolved_import(
    ctx: &ImportResolveCtx<'_>,
    module: &LoadedGoModule,
    packages: &[LoadedGoPackage],
    file_idx: usize,
    file: &LoadedGoFile,
    imp: &crate::extract::GoImport,
    acc: &mut FileImportAcc<'_>,
) {
    let named = !imp.is_blank && !imp.is_dot;
    match resolve_single_import(ctx, module, &imp.path) {
        ImportResolution::Internal(pkg_idx) => {
            record_internal_import(packages, file_idx, file, imp, named, pkg_idx, acc);
        }
        ImportResolution::External if named => {
            acc.file_ext_aliases.insert(imp.local_name.clone());
        }
        ImportResolution::External => {}
        ImportResolution::Broken(reason) => {
            acc.unresolved.push(UnresolvedImport {
                file: file.rel_path.clone(),
                line: imp.line,
                specifier: imp.path.clone(),
                reason,
            });
        }
    }
}

fn record_internal_import(
    packages: &[LoadedGoPackage],
    file_idx: usize,
    file: &LoadedGoFile,
    imp: &crate::extract::GoImport,
    named: bool,
    pkg_idx: usize,
    acc: &mut FileImportAcc<'_>,
) {
    if named {
        let effective = imp
            .explicit_alias
            .clone()
            .unwrap_or_else(|| packages[pkg_idx].package_name.clone());
        acc.file_resolved.push((effective, pkg_idx));
    }
    if packages[pkg_idx].rel_dir != file.pkg_rel_dir && acc.seen_targets.insert(pkg_idx) {
        acc.edges.push(ResolvedGoEdge {
            from_file_idx: file_idx,
            to_pkg_idx: pkg_idx,
            line: imp.line,
        });
    }
}

enum ImportResolution {
    Internal(usize),
    External,
    Broken(String),
}

fn resolve_single_import(
    ctx: &ImportResolveCtx<'_>,
    current_mod: &LoadedGoModule,
    spec: &str,
) -> ImportResolution {
    if spec == "C" {
        return ImportResolution::External;
    }
    if spec.starts_with("./") || spec.starts_with("../") || spec == "." || spec == ".." {
        return ImportResolution::Broken(
            "relative Go imports are not allowed in module mode".to_string(),
        );
    }

    let ws_id = current_mod.workspace_id;
    let direct_ws_pkg = ctx
        .pkg_by_ws_import
        .get(&(ws_id, spec.to_string()))
        .copied();

    if let Some(res) = resolve_via_replace(ctx, current_mod, direct_ws_pkg, spec) {
        return res;
    }

    let matched_workspace = longest_matching_module_in_workspace(ctx.modules, ws_id, spec);
    if let Some(mod_idx) = matched_workspace {
        let target_mod = &ctx.modules[mod_idx];
        let ws_len = target_mod.module_path.len();
        if has_longer_external_prefix(current_mod, spec, ws_len) && direct_ws_pkg.is_none() {
            return ImportResolution::External;
        }
        if let Some(pkg_idx) = direct_ws_pkg {
            return ImportResolution::Internal(pkg_idx);
        }
        if is_valid_ignored_module_package(target_mod, spec, ctx.target) {
            return ImportResolution::External;
        }
        return ImportResolution::Broken(format!(
            "internal Go package \"{spec}\" not found in active build profile"
        ));
    }

    ImportResolution::External
}

fn resolve_via_replace(
    ctx: &ImportResolveCtx<'_>,
    current_mod: &LoadedGoModule,
    direct_ws_pkg: Option<usize>,
    spec: &str,
) -> Option<ImportResolution> {
    let ws_selected = ctx.ws_selected_ver.get(&current_mod.workspace_id);
    let best = current_mod
        .replaces
        .iter()
        .filter(|r| path_has_prefix(spec, &r.rule.old_path))
        .filter(|r| replace_version_applies(r, ws_selected))
        .max_by_key(|r| {
            (
                r.rule.old_path.len(),
                r.from_workspace,
                r.rule.old_version.is_some(),
            )
        })?;

    if !best.rule.is_local {
        if let Some(pkg_idx) = direct_ws_pkg {
            return Some(ImportResolution::Internal(pkg_idx));
        }
        return Some(ImportResolution::External);
    }

    let target_dir = resolve_lexical_dir(&best.base_dir, &best.rule.new_path);
    let suffix = spec[best.rule.old_path.len()..].trim_start_matches('/');
    if is_path_under_excluded_vendor(ctx.root, &target_dir) {
        let pkg_dir = if suffix.is_empty() {
            target_dir.clone()
        } else {
            target_dir.join(suffix)
        };
        if direct_ws_pkg.is_some() && !dir_has_go_files(&pkg_dir) {
            return None;
        }
        return Some(ImportResolution::External);
    }

    let canonical = target_dir.canonicalize().unwrap_or(target_dir);
    let Some(&target_mod_idx) = ctx.module_by_canonical_dir.get(&canonical) else {
        if direct_ws_pkg.is_some() {
            return None;
        }
        return Some(ImportResolution::External);
    };
    let target_mod = &ctx.modules[target_mod_idx];
    let rewritten = if suffix.is_empty() {
        target_mod.module_path.clone()
    } else {
        format!("{}/{suffix}", target_mod.module_path)
    };
    if let Some(&pkg_idx) = ctx
        .pkg_by_mod_import
        .get(&(target_mod_idx, rewritten.clone()))
    {
        return Some(ImportResolution::Internal(pkg_idx));
    }
    if let Some(pkg_idx) = direct_ws_pkg {
        return Some(ImportResolution::Internal(pkg_idx));
    }
    if is_valid_ignored_module_package(target_mod, &rewritten, ctx.target) {
        return Some(ImportResolution::External);
    }
    Some(ImportResolution::Broken(format!(
        "replaced Go package \"{spec}\" (\"{rewritten}\") not found in active build profile"
    )))
}

fn replace_version_applies(
    rep: &ScopedReplace,
    ws_selected: Option<&FxHashMap<String, String>>,
) -> bool {
    let Some(ver) = rep.rule.old_version.as_deref() else {
        return true;
    };
    ws_selected
        .and_then(|sel| sel.get(&rep.rule.old_path))
        .is_some_and(|selected| selected == ver)
}

fn is_valid_ignored_module_package(module: &LoadedGoModule, spec: &str, target: &GoTarget) -> bool {
    let rel_sub = spec[module.module_path.len()..].trim_start_matches('/');
    if !rel_sub.is_empty()
        && rel_sub
            .split('/')
            .any(|seg| seg.is_empty() || seg == "." || seg == "..")
    {
        return false;
    }
    let pkg_dir = if rel_sub.is_empty() {
        module.dir.clone()
    } else {
        module.dir.join(rel_sub)
    };
    if !is_mod_ignored_dir(&module.dir, &pkg_dir, &module.ignores) {
        return false;
    }
    if crosses_nested_go_mod(&module.dir, &pkg_dir) {
        return false;
    }
    dir_has_active_go_files(&pkg_dir, target)
}

fn crosses_nested_go_mod(mod_root: &Path, pkg_dir: &Path) -> bool {
    let Ok(rel) = pkg_dir.strip_prefix(mod_root) else {
        return true;
    };
    let mut cur = mod_root.to_path_buf();
    for comp in rel.components() {
        cur.push(comp);
        if cur.join("go.mod").is_file() {
            return true;
        }
    }
    false
}

enum IgnoredGoFile {
    Skip,
    Invalid,
    Package(String),
}

fn dir_has_active_go_files(dir: &Path, target: &GoTarget) -> bool {
    let Ok(rd) = fs::read_dir(dir) else {
        return false;
    };
    let mut seen_pkg: Option<String> = None;
    for entry in rd.flatten() {
        if !record_ignored_dir_entry(&entry, target, &mut seen_pkg) {
            return false;
        }
    }
    seen_pkg.is_some()
}

fn record_ignored_dir_entry(
    entry: &fs::DirEntry,
    target: &GoTarget,
    seen_pkg: &mut Option<String>,
) -> bool {
    let path = entry.path();
    if !path.is_file() {
        return true;
    }
    let Some(name) = entry.file_name().to_str().map(str::to_string) else {
        return true;
    };
    match inspect_ignored_go_file(&path, &name, target) {
        IgnoredGoFile::Skip => true,
        IgnoredGoFile::Invalid => false,
        IgnoredGoFile::Package(pkg) => match seen_pkg {
            Some(existing) => *existing == pkg,
            None => {
                *seen_pkg = Some(pkg);
                true
            }
        },
    }
}

fn inspect_ignored_go_file(path: &Path, file_name: &str, target: &GoTarget) -> IgnoredGoFile {
    if !file_name.ends_with(".go")
        || file_name.ends_with("_test.go")
        || file_name.starts_with('.')
        || file_name.starts_with('_')
        || !good_os_arch_file(file_name, target)
    {
        return IgnoredGoFile::Skip;
    }
    let Ok(source) = fs::read_to_string(path) else {
        return IgnoredGoFile::Invalid;
    };
    let Ok(admitted) = should_build(&source, target) else {
        return IgnoredGoFile::Invalid;
    };
    if !admitted {
        return IgnoredGoFile::Skip;
    }
    let Ok(facts) = extract_go_file(&source, file_name, CollectMode::GraphOnly) else {
        return IgnoredGoFile::Invalid;
    };
    if facts.package_name == "documentation" {
        return IgnoredGoFile::Skip;
    }
    IgnoredGoFile::Package(facts.package_name)
}

/// Compares two Go module semver strings (`vMAJOR.MINOR.PATCH[-pre][+build]`) per `golang.org/x/mod/semver`.
fn compare_go_semver(a: &str, b: &str) -> Ordering {
    let pa = parse_go_semver(a);
    let pb = parse_go_semver(b);
    match (pa, pb) {
        (Some(va), Some(vb)) => va
            .major
            .cmp(&vb.major)
            .then_with(|| va.minor.cmp(&vb.minor))
            .then_with(|| va.patch.cmp(&vb.patch))
            .then_with(|| compare_prerelease(va.pre, vb.pre)),
        _ => a.cmp(b),
    }
}

struct SemverParts<'a> {
    major: u64,
    minor: u64,
    patch: u64,
    pre: Option<&'a str>,
}

fn parse_go_semver(raw: &str) -> Option<SemverParts<'_>> {
    let rest = raw.strip_prefix('v')?;
    let no_build = rest.split('+').next().unwrap_or(rest);
    let (core, pre) = match no_build.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (no_build, None),
    };
    let mut nums = core.split('.');
    let major = nums.next()?.parse::<u64>().ok()?;
    let minor = nums.next().unwrap_or("0").parse::<u64>().ok()?;
    let patch = nums.next().unwrap_or("0").parse::<u64>().ok()?;
    Some(SemverParts {
        major,
        minor,
        patch,
        pre,
    })
}

fn compare_prerelease(a: Option<&str>, b: Option<&str>) -> Ordering {
    let (Some(pa), Some(pb)) = (a, b) else {
        return match (a, b) {
            (None, None) => Ordering::Equal,
            (None, Some(_)) => Ordering::Greater,
            (Some(_), None) => Ordering::Less,
            _ => unreachable!(),
        };
    };
    let mut ia = pa.split('.');
    let mut ib = pb.split('.');
    loop {
        let ord = match (ia.next(), ib.next()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(sa), Some(sb)) => compare_pre_ident(sa, sb),
        };
        if ord != Ordering::Equal {
            return ord;
        }
    }
}

fn compare_pre_ident(a: &str, b: &str) -> Ordering {
    let na = a.parse::<u64>().ok();
    let nb = b.parse::<u64>().ok();
    match (na, nb) {
        (Some(x), Some(y)) => x.cmp(&y),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => a.cmp(b),
    }
}

fn dir_has_go_files(dir: &Path) -> bool {
    let Ok(rd) = fs::read_dir(dir) else {
        return false;
    };
    for entry in rd.flatten() {
        let name = entry.file_name();
        if let Some(s) = name.to_str()
            && s.ends_with(".go")
            && !s.ends_with("_test.go")
        {
            return true;
        }
    }
    false
}

fn longest_matching_module_in_workspace(
    modules: &[LoadedGoModule],
    workspace_id: usize,
    spec: &str,
) -> Option<usize> {
    modules
        .iter()
        .enumerate()
        .filter(|(_, m)| m.workspace_id == workspace_id && path_has_prefix(spec, &m.module_path))
        .max_by_key(|(_, m)| m.module_path.len())
        .map(|(idx, _)| idx)
}

fn has_longer_external_prefix(current_mod: &LoadedGoModule, spec: &str, ws_len: usize) -> bool {
    current_mod
        .requires
        .iter()
        .map(|r| r.path.as_str())
        .chain(current_mod.nested_module_paths.iter().map(String::as_str))
        .any(|ext| ext.len() > ws_len && path_has_prefix(spec, ext))
}

fn path_has_prefix(spec: &str, prefix: &str) -> bool {
    if spec == prefix {
        return true;
    }
    spec.strip_prefix(prefix)
        .is_some_and(|rest| rest.starts_with('/'))
}

fn resolve_lexical_dir(base: &Path, rel: &str) -> PathBuf {
    let raw = if Path::new(rel).is_absolute() {
        PathBuf::from(rel)
    } else {
        base.join(rel)
    };
    let mut out = PathBuf::new();
    for comp in raw.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn is_path_under_excluded_vendor(root: &Path, path: &Path) -> bool {
    let Ok(rel) = path.strip_prefix(root) else {
        return true;
    };
    rel.components().any(|comp| {
        comp.as_os_str()
            .to_str()
            .is_some_and(should_skip_module_dir_name)
    })
}

fn is_third_party_or_excluded_path(root: &Path, path: &Path, filter: &IgnoreFilter) -> bool {
    if is_path_under_excluded_vendor(root, path) {
        return true;
    }
    is_ignored_dir(root, path, filter)
}

fn is_ignored_dir(root: &Path, path: &Path, filter: &IgnoreFilter) -> bool {
    path.strip_prefix(root)
        .is_ok_and(|rel| filter.is_ignored_path_with_kind(rel, true))
}

fn should_skip_manifest_dir_name(name: &str) -> bool {
    name.starts_with('.') || name.starts_with('_') || GO_MANIFEST_SKIP_DIRS.contains(&name)
}

fn should_skip_module_dir_name(name: &str) -> bool {
    name.starts_with('.') || name.starts_with('_') || GO_MODULE_SKIP_DIRS.contains(&name)
}

fn is_real_dir(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_dir())
}

fn read_sorted_dir_entries(dir: &Path) -> Result<Vec<fs::DirEntry>, ScanError> {
    let rd = fs::read_dir(dir).map_err(|err| {
        ScanError::Setup(format!("cannot read directory {}: {err}", dir.display()))
    })?;
    let mut entries = Vec::new();
    for entry in rd {
        entries.push(entry.map_err(|err| {
            ScanError::Setup(format!("error reading directory {}: {err}", dir.display()))
        })?);
    }
    entries.sort_by_key(|e| e.file_name());
    Ok(entries)
}
