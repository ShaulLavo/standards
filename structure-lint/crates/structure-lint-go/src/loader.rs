use crate::buildtags::should_build;
use crate::extract::{GoFileFacts, extract_go_file};
use crate::modfile::{GoModFile, ReplaceRule, parse_go_mod, parse_go_work};
use crate::syslist::{GoTarget, good_os_arch_file};
use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::BTreeMap;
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
    pub module_idx: usize,
    pub pkg_import_path: String,
    pub pkg_rel_dir: String,
    pub facts: GoFileFacts,
}

#[derive(Debug, Clone)]
pub struct LoadedGoPackage {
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
pub struct LoadedGoModule {
    pub module_path: String,
    pub dir: PathBuf,
    pub rel_dir: String,
    pub requires: Vec<String>,
    pub replaces: Vec<ScopedReplace>,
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
    pub external_imports: u32,
    pub pkg_by_import: FxHashMap<String, usize>,
}

struct ModuleSeed {
    dir: PathBuf,
    modfile: GoModFile,
}

struct CandidateFile {
    rel_path: String,
    abs_path: PathBuf,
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

    let (seeds, workspace_replaces) = discover_module_seeds(root, config, &filter)?;
    if seeds.is_empty() {
        return Ok(LoadedGoWorkspace {
            modules: Vec::new(),
            packages: Vec::new(),
            files: Vec::new(),
            edges: Vec::new(),
            unresolved: Vec::new(),
            external_imports: 0,
            pkg_by_import: FxHashMap::default(),
        });
    }

    let mut modules: Vec<LoadedGoModule> = Vec::with_capacity(seeds.len());
    for seed in seeds {
        let rel_dir = normalize_rel_path(root, &seed.dir)
            .map_err(|e| ScanError::Setup(e.to_string()))?
            .unwrap_or_else(|| ".".to_string());
        let mut replaces: Vec<ScopedReplace> = seed
            .modfile
            .replaces
            .into_iter()
            .map(|rule| ScopedReplace {
                base_dir: seed.dir.clone(),
                rule,
                from_workspace: false,
            })
            .collect();
        replaces.extend(workspace_replaces.iter().cloned());
        modules.push(LoadedGoModule {
            module_path: seed.modfile.module_path,
            dir: seed.dir,
            rel_dir,
            requires: seed.modfile.requires,
            replaces,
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
            module_idx: mod_idx,
            target: &target,
            filter: &filter,
        };
        collect_module_candidates(&ctx, &module.dir, &mut nested_mods, &mut candidates)?;
        module.nested_module_paths = nested_mods;
    }

    candidates.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));

    let parsed: Result<Vec<LoadedGoFile>, ScanError> = candidates
        .into_par_iter()
        .map(|cand| {
            let facts =
                extract_go_file(&cand.source, &cand.rel_path, mode).map_err(ScanError::Setup)?;
            Ok(LoadedGoFile {
                rel_path: cand.rel_path,
                abs_path: cand.abs_path,
                module_idx: cand.module_idx,
                pkg_import_path: cand.pkg_import_path,
                pkg_rel_dir: cand.pkg_rel_dir,
                facts,
            })
        })
        .collect();

    // `go/build` skips files with `package documentation`.
    let files: Vec<LoadedGoFile> = parsed?
        .into_iter()
        .filter(|f| f.facts.package_name != "documentation")
        .collect();

    let (packages, pkg_by_import) = build_packages(&files);
    let (edges, unresolved, external_imports) =
        resolve_workspace_imports(root, &modules, &packages, &files, &pkg_by_import);

    Ok(LoadedGoWorkspace {
        modules,
        packages,
        files,
        edges,
        unresolved,
        external_imports,
        pkg_by_import,
    })
}

fn discover_module_seeds(
    root: &Path,
    config: &Config,
    filter: &IgnoreFilter,
) -> Result<(Vec<ModuleSeed>, Vec<ScopedReplace>), ScanError> {
    if let Some(entries) = &config.projects {
        return load_explicit_projects(root, entries, filter);
    }

    let root_work = root.join("go.work");
    if root_work.is_file() && !filter.is_ignored_path(Path::new("go.work")) {
        return load_go_work_file(root, &root_work, filter);
    }

    let root_mod = root.join("go.mod");
    if root_mod.is_file() && !filter.is_ignored_path(Path::new("go.mod")) {
        let seed = load_single_go_mod(root, &root_mod)?;
        return Ok((vec![seed], Vec::new()));
    }

    // No root go.work/go.mod: discover top-level Go workspaces/modules under root
    // while skipping third_party/, vendor/, testdata/, and ignored dirs BEFORE discovery.
    let mut seeds = Vec::new();
    let mut workspace_replaces = Vec::new();
    let mut seen_dirs: FxHashSet<PathBuf> = FxHashSet::default();
    walk_for_manifests(
        root,
        root,
        filter,
        &mut seen_dirs,
        &mut seeds,
        &mut workspace_replaces,
    )?;
    seeds.sort_by(|a, b| a.dir.cmp(&b.dir));
    Ok((seeds, workspace_replaces))
}

fn load_explicit_projects(
    root: &Path,
    entries: &[String],
    filter: &IgnoreFilter,
) -> Result<(Vec<ModuleSeed>, Vec<ScopedReplace>), ScanError> {
    let mut seeds = Vec::new();
    let mut replaces = Vec::new();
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
        let is_work = canonical.file_name().and_then(|n| n.to_str()) == Some("go.work")
            || (canonical.is_dir() && canonical.join("go.work").is_file());
        if is_work {
            let work_path = if canonical.is_dir() {
                canonical.join("go.work")
            } else {
                canonical
            };
            let (work_seeds, work_replaces) = load_go_work_file(root, &work_path, filter)?;
            for seed in work_seeds {
                if seen_dirs.insert(seed.dir.clone()) {
                    seeds.push(seed);
                }
            }
            replaces.extend(work_replaces);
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
        let seed = load_single_go_mod(root, &mod_path)?;
        if seen_dirs.insert(seed.dir.clone()) {
            seeds.push(seed);
        }
    }
    seeds.sort_by(|a, b| a.dir.cmp(&b.dir));
    Ok((seeds, replaces))
}

fn load_go_work_file(
    root: &Path,
    work_path: &Path,
    filter: &IgnoreFilter,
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
            seeds.push(load_single_go_mod(root, &mod_path)?);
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

fn load_single_go_mod(root: &Path, mod_path: &Path) -> Result<ModuleSeed, ScanError> {
    let raw = fs::read_to_string(mod_path)
        .map_err(|err| ScanError::Setup(format!("cannot read {}: {err}", mod_path.display())))?;
    let label = normalize_rel_path(root, mod_path)
        .map_err(|e| ScanError::Setup(e.to_string()))?
        .unwrap_or_else(|| mod_path.display().to_string());
    let modfile = parse_go_mod(&raw, &label).map_err(ScanError::Setup)?;
    let dir = mod_path.parent().unwrap_or(root).to_path_buf();
    Ok(ModuleSeed { dir, modfile })
}

fn walk_for_manifests(
    root: &Path,
    dir: &Path,
    filter: &IgnoreFilter,
    seen_dirs: &mut FxHashSet<PathBuf>,
    seeds: &mut Vec<ModuleSeed>,
    workspace_replaces: &mut Vec<ScopedReplace>,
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
        let (work_seeds, work_replaces) = load_go_work_file(root, &work_path, filter)?;
        for seed in work_seeds {
            if seen_dirs.insert(seed.dir.clone()) {
                seeds.push(seed);
            }
        }
        workspace_replaces.extend(work_replaces);
        return Ok(());
    }
    if has_go_mod {
        let mod_path = dir.join("go.mod");
        let canonical = dir.canonicalize().unwrap_or_else(|_| dir.to_path_buf());
        if seen_dirs.insert(canonical) {
            seeds.push(load_single_go_mod(root, &mod_path)?);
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
        walk_for_manifests(root, &path, filter, seen_dirs, seeds, workspace_replaces)?;
    }
    Ok(())
}

struct ModuleWalkCtx<'a> {
    root: &'a Path,
    mod_root: &'a Path,
    module_path: &'a str,
    module_idx: usize,
    target: &'a GoTarget,
    filter: &'a IgnoreFilter,
}

fn collect_module_candidates(
    ctx: &ModuleWalkCtx<'_>,
    dir: &Path,
    nested_mods: &mut Vec<String>,
    out: &mut Vec<CandidateFile>,
) -> Result<(), ScanError> {
    // Nested subdirectories containing their own `go.mod` form separate Go modules and are
    // excluded from this module's package tree (matching `go list ./...`).
    if dir != ctx.mod_root && dir.join("go.mod").is_file() {
        if let Ok(raw) = fs::read_to_string(dir.join("go.mod"))
            && let Ok(parsed) = parse_go_mod(&raw, "go.mod")
        {
            nested_mods.push(parsed.module_path);
        }
        return Ok(());
    }

    let entries = read_sorted_dir_entries(dir)?;
    let mut subdirs = Vec::new();
    for entry in entries {
        let path = entry.path();
        let raw_name = entry.file_name();
        let Some(name_str) = raw_name.to_str() else {
            if let Ok(rel) = path.strip_prefix(ctx.root)
                && ctx
                    .filter
                    .is_ignored_path_with_kind(rel, is_real_dir(&path))
            {
                continue;
            }
            return Err(ScanError::Setup(format!(
                "non-UTF-8 path cannot be represented in model: {}",
                path.display()
            )));
        };
        if is_real_dir(&path) {
            if !should_skip_module_dir_name(name_str)
                && !is_ignored_dir(ctx.root, &path, ctx.filter)
            {
                subdirs.push(path);
            }
            continue;
        }
        if !path.is_file() {
            continue;
        }
        maybe_admit_go_file(ctx, &path, name_str, out)?;
    }

    for sub in subdirs {
        collect_module_candidates(ctx, &sub, nested_mods, out)?;
    }
    Ok(())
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
        module_idx: ctx.module_idx,
        pkg_import_path,
        pkg_rel_dir,
        source,
    });
    Ok(())
}

fn build_packages(files: &[LoadedGoFile]) -> (Vec<LoadedGoPackage>, FxHashMap<String, usize>) {
    let mut by_import: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    for (idx, file) in files.iter().enumerate() {
        by_import
            .entry(file.pkg_import_path.clone())
            .or_default()
            .push(idx);
    }

    let mut packages = Vec::with_capacity(by_import.len());
    let mut pkg_by_import = FxHashMap::default();
    for (import_path, file_indices) in by_import {
        let first = &files[file_indices[0]];
        let pkg_idx = packages.len();
        pkg_by_import.insert(import_path.clone(), pkg_idx);
        packages.push(LoadedGoPackage {
            import_path,
            rel_dir: first.pkg_rel_dir.clone(),
            module_idx: first.module_idx,
            package_name: first.facts.package_name.clone(),
            file_indices,
        });
    }
    (packages, pkg_by_import)
}

fn resolve_workspace_imports(
    root: &Path,
    modules: &[LoadedGoModule],
    packages: &[LoadedGoPackage],
    files: &[LoadedGoFile],
    pkg_by_import: &FxHashMap<String, usize>,
) -> (Vec<ResolvedGoEdge>, Vec<UnresolvedImport>, u32) {
    let mut edges = Vec::new();
    let mut unresolved = Vec::new();
    let mut external_imports: u32 = 0;

    let module_by_dir: FxHashMap<PathBuf, usize> = modules
        .iter()
        .enumerate()
        .map(|(i, m)| (m.dir.clone(), i))
        .collect();

    for (file_idx, file) in files.iter().enumerate() {
        let module = &modules[file.module_idx];
        let mut seen_targets: FxHashSet<usize> = FxHashSet::default();
        for imp in &file.facts.imports {
            match resolve_single_import(
                root,
                module,
                modules,
                &module_by_dir,
                pkg_by_import,
                &imp.path,
            ) {
                ImportResolution::Internal(pkg_idx)
                    if packages[pkg_idx].import_path != file.pkg_import_path
                        && seen_targets.insert(pkg_idx) =>
                {
                    edges.push(ResolvedGoEdge {
                        from_file_idx: file_idx,
                        to_pkg_idx: pkg_idx,
                        line: imp.line,
                    });
                }
                ImportResolution::Internal(_) => {}
                ImportResolution::External => {
                    external_imports = external_imports.saturating_add(1);
                }
                ImportResolution::Broken(reason) => {
                    unresolved.push(UnresolvedImport {
                        file: file.rel_path.clone(),
                        line: imp.line,
                        specifier: imp.path.clone(),
                        reason,
                    });
                }
            }
        }
    }

    (edges, unresolved, external_imports)
}

enum ImportResolution {
    Internal(usize),
    External,
    Broken(String),
}

fn resolve_single_import(
    root: &Path,
    current_mod: &LoadedGoModule,
    modules: &[LoadedGoModule],
    module_by_dir: &FxHashMap<PathBuf, usize>,
    pkg_by_import: &FxHashMap<String, usize>,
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

    if let Some(res) = resolve_via_replace(
        root,
        current_mod,
        modules,
        module_by_dir,
        pkg_by_import,
        spec,
    ) {
        return res;
    }

    let matched_workspace = longest_matching_module(modules, spec);
    if let Some(mod_idx) = matched_workspace {
        let ws_len = modules[mod_idx].module_path.len();
        if has_longer_external_prefix(current_mod, spec, ws_len) {
            return ImportResolution::External;
        }
        return match pkg_by_import.get(spec) {
            Some(&pkg_idx) => ImportResolution::Internal(pkg_idx),
            None => ImportResolution::Broken(format!(
                "internal Go package \"{spec}\" not found in active build profile"
            )),
        };
    }

    ImportResolution::External
}

fn resolve_via_replace(
    root: &Path,
    current_mod: &LoadedGoModule,
    modules: &[LoadedGoModule],
    module_by_dir: &FxHashMap<PathBuf, usize>,
    pkg_by_import: &FxHashMap<String, usize>,
    spec: &str,
) -> Option<ImportResolution> {
    let best = current_mod
        .replaces
        .iter()
        .filter(|r| path_has_prefix(spec, &r.rule.old_path))
        .max_by_key(|r| (r.rule.old_path.len(), r.from_workspace))?;

    if !best.rule.is_local {
        return Some(ImportResolution::External);
    }

    let target_dir = resolve_lexical_dir(&best.base_dir, &best.rule.new_path);
    if is_path_under_excluded_vendor(root, &target_dir) {
        return Some(ImportResolution::External);
    }

    let canonical = target_dir.canonicalize().unwrap_or(target_dir);
    let Some(&target_mod_idx) = module_by_dir.get(&canonical) else {
        return Some(ImportResolution::External);
    };
    let suffix = &spec[best.rule.old_path.len()..];
    let rewritten = format!("{}{suffix}", modules[target_mod_idx].module_path);
    match pkg_by_import.get(&rewritten) {
        Some(&pkg_idx) => Some(ImportResolution::Internal(pkg_idx)),
        None => Some(ImportResolution::Broken(format!(
            "replaced Go package \"{spec}\" (\"{rewritten}\") not found in active build profile"
        ))),
    }
}

fn longest_matching_module(modules: &[LoadedGoModule], spec: &str) -> Option<usize> {
    modules
        .iter()
        .enumerate()
        .filter(|(_, m)| path_has_prefix(spec, &m.module_path))
        .max_by_key(|(_, m)| m.module_path.len())
        .map(|(idx, _)| idx)
}

fn has_longer_external_prefix(current_mod: &LoadedGoModule, spec: &str, ws_len: usize) -> bool {
    current_mod
        .requires
        .iter()
        .chain(current_mod.nested_module_paths.iter())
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
            .is_some_and(|s| matches!(s, "third_party" | "vendor" | "testdata"))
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
