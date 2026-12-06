use crate::cfg::TargetProfile;
use globset::{Glob, GlobSet, GlobSetBuilder};
use rustc_hash::FxHashSet;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use structure_lint_core::config::Config;
use structure_lint_core::discover::{
    IgnoreFilter, is_excluded_rel_path, is_skip_dir_name, normalize_rel_path,
};
use structure_lint_core::engine::ScanError;
use toml::Value;

#[derive(Debug, Clone)]
pub struct CrateTarget {
    /// Scoped target identifier unique across a workspace, e.g. `shell_engine:lib` or
    /// `shell_engine:bin:shell-runtime`.
    pub target_id: String,
    pub root_file: PathBuf,
}

#[derive(Debug, Clone)]
pub struct CrateSpec {
    pub package_index: u32,
    pub crate_name: String,
    pub default_features: Vec<String>,
    pub external_crates: FxHashSet<String>,
    pub targets: Vec<CrateTarget>,
}

pub fn discover_crates(
    root: &Path,
    config: &Config,
    filter: &IgnoreFilter,
    base_profile: &TargetProfile,
) -> Result<Vec<CrateSpec>, ScanError> {
    let manifest_paths = if let Some(explicit) = &config.projects {
        resolve_explicit_manifests(root, explicit)?
    } else {
        auto_discover_manifests(root, filter)?
    };

    let mut specs = Vec::new();
    for (idx, manifest_path) in manifest_paths.into_iter().enumerate() {
        let Some(spec) = load_crate_spec(
            u32::try_from(idx).expect("crate count fits in u32"),
            &manifest_path,
            base_profile,
        )?
        else {
            continue;
        };
        specs.push(spec);
    }
    Ok(specs)
}

fn resolve_explicit_manifests(root: &Path, projects: &[String]) -> Result<Vec<PathBuf>, ScanError> {
    if projects.is_empty() {
        return Err(ScanError::Setup(
            "explicit Rust projects list in structure-lint.toml must not be empty".to_string(),
        ));
    }
    let mut manifests = BTreeSet::new();
    for entry in projects {
        let candidate = root.join(entry);
        let manifest_path = if candidate.is_dir() {
            candidate.join("Cargo.toml")
        } else {
            candidate
        };
        if !manifest_path.is_file() {
            return Err(ScanError::Setup(format!(
                "explicit Rust project \"{entry}\" not found at {}",
                manifest_path.display()
            )));
        }
        let canon = manifest_path.canonicalize().map_err(|err| {
            ScanError::Setup(format!("cannot resolve {}: {err}", manifest_path.display()))
        })?;
        expand_manifest_entry(&canon, None, true, &mut manifests)?;
    }
    Ok(manifests.into_iter().collect())
}

fn auto_discover_manifests(root: &Path, filter: &IgnoreFilter) -> Result<Vec<PathBuf>, ScanError> {
    let mut candidates = BTreeSet::new();
    let mut ws_excludes: Vec<(PathBuf, GlobSet)> = Vec::new();
    walk_cargo_manifests(root, root, filter, &mut candidates, &mut ws_excludes)?;
    let mut resolved = BTreeSet::new();
    for manifest in candidates {
        if is_excluded_by_workspace(&manifest, &ws_excludes) {
            continue;
        }
        expand_manifest_entry(&manifest, Some((root, filter)), false, &mut resolved)?;
    }
    Ok(resolved.into_iter().collect())
}

fn is_excluded_by_workspace(manifest: &Path, ws_excludes: &[(PathBuf, GlobSet)]) -> bool {
    let Some(dir) = manifest.parent() else {
        return false;
    };
    ws_excludes.iter().any(|(ws_dir, excludes)| {
        let Ok(rel) = dir.strip_prefix(ws_dir) else {
            return false;
        };
        if rel.as_os_str().is_empty() {
            return false;
        }
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        excludes.is_match(&rel_str)
    })
}

fn walk_cargo_manifests(
    root: &Path,
    dir: &Path,
    filter: &IgnoreFilter,
    out: &mut BTreeSet<PathBuf>,
    ws_excludes: &mut Vec<(PathBuf, GlobSet)>,
) -> Result<(), ScanError> {
    if let Some(canon) = discover_dir_manifest(root, dir, filter)? {
        let is_package_only = inspect_manifest_kind(&canon, ws_excludes)?;
        out.insert(canon);
        if is_package_only {
            return Ok(());
        }
    }

    let Ok(entries) = fs::read_dir(dir) else {
        return Ok(());
    };
    let mut subdirs = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        if should_skip_manifest_dir(root, &path, &entry.file_name(), filter)? {
            continue;
        }
        subdirs.push(path);
    }
    subdirs.sort();
    for sub in subdirs {
        walk_cargo_manifests(root, &sub, filter, out, ws_excludes)?;
    }
    Ok(())
}

fn discover_dir_manifest(
    root: &Path,
    dir: &Path,
    filter: &IgnoreFilter,
) -> Result<Option<PathBuf>, ScanError> {
    let manifest = dir.join("Cargo.toml");
    if manifest.symlink_metadata().is_err() {
        return Ok(None);
    }
    let is_ignored = normalize_rel_path(root, &manifest)
        .map_err(|err| ScanError::Setup(err.to_string()))?
        .is_some_and(|rel| filter.is_ignored(&rel));
    if is_ignored {
        return Ok(None);
    }
    if !manifest.is_file() {
        return Err(ScanError::Setup(format!(
            "cannot read Cargo manifest at {} (not a regular file or broken symlink)",
            manifest.display()
        )));
    }
    let canon = manifest.canonicalize().map_err(|err| {
        ScanError::Setup(format!("cannot canonicalize {}: {err}", manifest.display()))
    })?;
    Ok(Some(canon))
}

fn inspect_manifest_kind(
    manifest_path: &Path,
    ws_excludes: &mut Vec<(PathBuf, GlobSet)>,
) -> Result<bool, ScanError> {
    let table = parse_cargo_toml(manifest_path)?;
    let has_package = table.get("package").is_some();
    let Some(workspace) = table.get("workspace").and_then(Value::as_table) else {
        return Ok(has_package);
    };
    let patterns = string_array(workspace.get("exclude"));
    if !patterns.is_empty() {
        let ws_dir = manifest_path
            .parent()
            .expect("manifest has parent dir")
            .to_path_buf();
        ws_excludes.push((ws_dir, build_glob_set(patterns)?));
    }
    Ok(has_package)
}

fn should_skip_manifest_dir(
    root: &Path,
    path: &Path,
    file_name: &std::ffi::OsStr,
    filter: &IgnoreFilter,
) -> Result<bool, ScanError> {
    let Some(name) = file_name.to_str() else {
        return Ok(true);
    };
    if is_skip_dir_name(name) {
        return Ok(true);
    }
    let Ok(rel_path) = path.strip_prefix(root) else {
        return Ok(true);
    };
    if filter.is_ignored_path_with_kind(rel_path, true) {
        return Ok(true);
    }
    let Some(rel) =
        normalize_rel_path(root, path).map_err(|err| ScanError::Setup(err.to_string()))?
    else {
        return Ok(false);
    };
    // Probe a synthetic `.rs` child so shared product-dir exclusions (`tests/`, `examples/`, `vendor/`,
    // `third_party/`, `benches/`, etc.) skip non-product Rust crates consistently.
    Ok(is_excluded_rel_path(&format!("{rel}/lib.rs"), filter))
}

fn expand_manifest_entry(
    manifest_path: &Path,
    filter_ctx: Option<(&Path, &IgnoreFilter)>,
    explicit: bool,
    out: &mut BTreeSet<PathBuf>,
) -> Result<(), ScanError> {
    let table = parse_cargo_toml(manifest_path)?;
    if table.get("package").is_some() {
        out.insert(manifest_path.to_path_buf());
    }
    let Some(workspace) = table.get("workspace").and_then(Value::as_table) else {
        return Ok(());
    };
    let ws_dir = manifest_path.parent().expect("manifest has parent dir");
    let excludes = build_glob_set(string_array(workspace.get("exclude")))?;
    let members = string_array(workspace.get("members"));
    for member_pat in members {
        expand_workspace_member(ws_dir, &member_pat, &excludes, filter_ctx, explicit, out)?;
    }
    Ok(())
}

fn expand_workspace_member(
    ws_dir: &Path,
    pattern: &str,
    excludes: &GlobSet,
    filter_ctx: Option<(&Path, &IgnoreFilter)>,
    explicit: bool,
    out: &mut BTreeSet<PathBuf>,
) -> Result<(), ScanError> {
    let matched_dirs = resolve_member_dirs(ws_dir, pattern)?;
    if matched_dirs.is_empty() && !has_glob_meta(pattern) {
        return Err(ScanError::Setup(format!(
            "Cargo workspace member \"{pattern}\" under {} does not exist",
            ws_dir.display()
        )));
    }
    for dir in matched_dirs {
        if let Some(canon) =
            resolve_member_manifest(ws_dir, &dir, pattern, excludes, filter_ctx, explicit)?
        {
            out.insert(canon);
        }
    }
    Ok(())
}

fn resolve_member_manifest(
    ws_dir: &Path,
    dir: &Path,
    pattern: &str,
    excludes: &GlobSet,
    filter_ctx: Option<(&Path, &IgnoreFilter)>,
    explicit: bool,
) -> Result<Option<PathBuf>, ScanError> {
    let rel_to_ws = dir.strip_prefix(ws_dir).unwrap_or(dir);
    let rel_str = rel_to_ws.to_string_lossy().replace('\\', "/");
    if excludes.is_match(&rel_str) {
        return Ok(None);
    }
    let member_manifest = dir.join("Cargo.toml");
    if !member_manifest.is_file() {
        if !has_glob_meta(pattern) {
            return Err(ScanError::Setup(format!(
                "Cargo workspace member \"{pattern}\" missing Cargo.toml at {}",
                member_manifest.display()
            )));
        }
        return Ok(None);
    }
    if !explicit && is_manifest_filtered(&member_manifest, filter_ctx)? {
        return Ok(None);
    }
    let canon = member_manifest.canonicalize().map_err(|err| {
        ScanError::Setup(format!(
            "cannot canonicalize {}: {err}",
            member_manifest.display()
        ))
    })?;
    Ok(Some(canon))
}

fn is_manifest_filtered(
    manifest: &Path,
    filter_ctx: Option<(&Path, &IgnoreFilter)>,
) -> Result<bool, ScanError> {
    let Some((root, filter)) = filter_ctx else {
        return Ok(false);
    };
    let Some(rel) =
        normalize_rel_path(root, manifest).map_err(|err| ScanError::Setup(err.to_string()))?
    else {
        return Ok(false);
    };
    Ok(is_excluded_rel_path(&rel, filter))
}

fn resolve_member_dirs(ws_dir: &Path, pattern: &str) -> Result<Vec<PathBuf>, ScanError> {
    let trimmed = pattern.trim_end_matches('/');
    if !has_glob_meta(trimmed) {
        let direct = ws_dir.join(trimmed);
        return Ok(if direct.is_dir() {
            vec![direct]
        } else {
            Vec::new()
        });
    }
    let glob = Glob::new(trimmed)
        .map_err(|err| {
            ScanError::Setup(format!("invalid Cargo workspace glob \"{pattern}\": {err}"))
        })?
        .compile_matcher();
    let max_depth = trimmed.split('/').count();
    let mut matched = Vec::new();
    collect_glob_dirs(ws_dir, ws_dir, 0, max_depth, &glob, &mut matched);
    matched.sort();
    Ok(matched)
}

fn collect_glob_dirs(
    ws_dir: &Path,
    dir: &Path,
    depth: usize,
    max_depth: usize,
    matcher: &globset::GlobMatcher,
    out: &mut Vec<PathBuf>,
) {
    if depth >= max_depth {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let rel = path.strip_prefix(ws_dir).unwrap_or(&path);
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        if matcher.is_match(&rel_str) {
            out.push(path.clone());
        }
        collect_glob_dirs(ws_dir, &path, depth + 1, max_depth, matcher, out);
    }
}

fn load_crate_spec(
    package_index: u32,
    manifest_path: &Path,
    base_profile: &TargetProfile,
) -> Result<Option<CrateSpec>, ScanError> {
    let table = parse_cargo_toml(manifest_path)?;
    let Some(pkg) = table.get("package").and_then(Value::as_table) else {
        return Ok(None);
    };
    let raw_name = pkg.get("name").and_then(Value::as_str).ok_or_else(|| {
        ScanError::Setup(format!(
            "{}: [package] missing \"name\"",
            manifest_path.display()
        ))
    })?;
    let crate_name = normalize_crate_ident(raw_name);
    let manifest_dir = manifest_path
        .parent()
        .expect("manifest has parent dir")
        .to_path_buf();

    let default_features =
        resolve_default_features(table.get("features").and_then(Value::as_table));
    let crate_profile = base_profile.with_features(&default_features);
    let mut external_crates = collect_external_crates(&table, &crate_profile);
    external_crates.insert(crate_name.clone());
    if let Some(lib_name) = table
        .get("lib")
        .and_then(Value::as_table)
        .and_then(|lib| lib.get("name"))
        .and_then(Value::as_str)
    {
        external_crates.insert(normalize_crate_ident(lib_name));
    }
    let targets = discover_targets(&manifest_dir, manifest_path, &crate_name, pkg, &table)?;
    if targets.is_empty() {
        return Ok(None);
    }

    Ok(Some(CrateSpec {
        package_index,
        crate_name,
        default_features,
        external_crates,
        targets,
    }))
}

fn discover_targets(
    manifest_dir: &Path,
    manifest_path: &Path,
    crate_name: &str,
    pkg: &toml::Table,
    table: &toml::Table,
) -> Result<Vec<CrateTarget>, ScanError> {
    let mut targets = Vec::new();
    let mut seen_roots = FxHashSet::default();

    if let Some(lib_target) =
        resolve_lib_target(manifest_dir, manifest_path, crate_name, pkg, table)?
    {
        seen_roots.insert(lib_target.root_file.clone());
        targets.push(lib_target);
    }

    if let Some(bins) = table.get("bin").and_then(Value::as_array) {
        append_explicit_bins(
            manifest_dir,
            manifest_path,
            crate_name,
            bins,
            &mut seen_roots,
            &mut targets,
        )?;
    }

    let autobins = pkg.get("autobins").and_then(Value::as_bool).unwrap_or(true);
    if autobins {
        discover_auto_bins(manifest_dir, crate_name, pkg, &mut seen_roots, &mut targets)?;
    }

    targets.sort_by(|a, b| a.target_id.cmp(&b.target_id));
    Ok(targets)
}

fn append_explicit_bins(
    manifest_dir: &Path,
    manifest_path: &Path,
    crate_name: &str,
    bins: &[Value],
    seen_roots: &mut FxHashSet<PathBuf>,
    targets: &mut Vec<CrateTarget>,
) -> Result<(), ScanError> {
    for bin in bins {
        let Some(target) = resolve_explicit_bin(manifest_dir, manifest_path, crate_name, bin)?
        else {
            continue;
        };
        seen_roots.insert(target.root_file.clone());
        targets.push(target);
    }
    Ok(())
}

fn resolve_lib_target(
    manifest_dir: &Path,
    manifest_path: &Path,
    crate_name: &str,
    pkg: &toml::Table,
    table: &toml::Table,
) -> Result<Option<CrateTarget>, ScanError> {
    if let Some(lib) = table.get("lib").and_then(Value::as_table) {
        let rel = lib
            .get("path")
            .and_then(Value::as_str)
            .unwrap_or("src/lib.rs");
        let path = manifest_dir.join(rel);
        if !path.is_file() {
            return Err(ScanError::Setup(format!(
                "{}: [lib] path \"{rel}\" does not exist",
                manifest_path.display()
            )));
        }
        let canon = path.canonicalize().map_err(|err| {
            ScanError::Setup(format!("cannot canonicalize {}: {err}", path.display()))
        })?;
        return Ok(Some(CrateTarget {
            target_id: format!("{crate_name}:lib"),
            root_file: canon,
        }));
    }

    let autolib = pkg.get("autolib").and_then(Value::as_bool).unwrap_or(true);
    if !autolib {
        return Ok(None);
    }
    let default_lib = manifest_dir.join("src/lib.rs");
    if !default_lib.is_file() {
        return Ok(None);
    }
    let canon = default_lib.canonicalize().map_err(|err| {
        ScanError::Setup(format!(
            "cannot canonicalize {}: {err}",
            default_lib.display()
        ))
    })?;
    Ok(Some(CrateTarget {
        target_id: format!("{crate_name}:lib"),
        root_file: canon,
    }))
}

fn resolve_explicit_bin(
    manifest_dir: &Path,
    manifest_path: &Path,
    crate_name: &str,
    bin: &Value,
) -> Result<Option<CrateTarget>, ScanError> {
    let Some(tbl) = bin.as_table() else {
        return Ok(None);
    };
    let name = tbl.get("name").and_then(Value::as_str).ok_or_else(|| {
        ScanError::Setup(format!(
            "{}: [[bin]] missing \"name\"",
            manifest_path.display()
        ))
    })?;
    let rel = if let Some(explicit_path) = tbl.get("path").and_then(Value::as_str) {
        explicit_path.to_string()
    } else if manifest_dir.join(format!("src/bin/{name}.rs")).is_file() {
        format!("src/bin/{name}.rs")
    } else if manifest_dir
        .join(format!("src/bin/{name}/main.rs"))
        .is_file()
    {
        format!("src/bin/{name}/main.rs")
    } else {
        "src/main.rs".to_string()
    };
    let path = manifest_dir.join(&rel);
    if !path.is_file() {
        return Err(ScanError::Setup(format!(
            "{}: [[bin]] \"{name}\" path \"{rel}\" does not exist",
            manifest_path.display()
        )));
    }
    let canon = path.canonicalize().map_err(|err| {
        ScanError::Setup(format!("cannot canonicalize {}: {err}", path.display()))
    })?;
    Ok(Some(CrateTarget {
        target_id: format!("{crate_name}:bin:{name}"),
        root_file: canon,
    }))
}

fn discover_auto_bins(
    manifest_dir: &Path,
    crate_name: &str,
    pkg: &toml::Table,
    seen_roots: &mut FxHashSet<PathBuf>,
    targets: &mut Vec<CrateTarget>,
) -> Result<(), ScanError> {
    let main_rs = manifest_dir.join("src/main.rs");
    if main_rs.is_file() {
        let canon = main_rs.canonicalize().map_err(|err| {
            ScanError::Setup(format!("cannot canonicalize {}: {err}", main_rs.display()))
        })?;
        if seen_roots.insert(canon.clone()) {
            let bin_name = pkg
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or(crate_name);
            targets.push(CrateTarget {
                target_id: format!("{crate_name}:bin:{bin_name}"),
                root_file: canon,
            });
        }
    }

    let bin_dir = manifest_dir.join("src/bin");
    let Ok(entries) = fs::read_dir(&bin_dir) else {
        return Ok(());
    };
    let mut paths: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
    paths.sort();
    for entry_path in paths {
        let Some((name, root_file)) = classify_bin_dir_entry(entry_path) else {
            continue;
        };
        let canon = root_file.canonicalize().map_err(|err| {
            ScanError::Setup(format!(
                "cannot canonicalize {}: {err}",
                root_file.display()
            ))
        })?;
        if seen_roots.insert(canon.clone()) {
            targets.push(CrateTarget {
                target_id: format!("{crate_name}:bin:{name}"),
                root_file: canon,
            });
        }
    }
    Ok(())
}

fn classify_bin_dir_entry(entry_path: PathBuf) -> Option<(String, PathBuf)> {
    if entry_path.is_file() && entry_path.extension().and_then(|e| e.to_str()) == Some("rs") {
        let stem = entry_path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("bin")
            .to_string();
        return Some((stem, entry_path));
    }
    if entry_path.is_dir() && entry_path.join("main.rs").is_file() {
        let dir_name = entry_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("bin")
            .to_string();
        return Some((dir_name, entry_path.join("main.rs")));
    }
    None
}

fn resolve_default_features(features_table: Option<&toml::Table>) -> Vec<String> {
    let Some(tbl) = features_table else {
        return Vec::new();
    };
    let mut map: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for (name, val) in tbl {
        map.insert(name.clone(), string_array(Some(val)));
    }
    let mut active = BTreeSet::new();
    let mut stack: Vec<String> = map.get("default").cloned().unwrap_or_default();
    if tbl.contains_key("default") {
        active.insert("default".to_string());
    }
    while let Some(feat) = stack.pop() {
        if feat.starts_with("dep:") || feat.contains('/') {
            continue;
        }
        if !active.insert(feat.clone()) {
            continue;
        }
        if let Some(children) = map.get(&feat) {
            stack.extend(children.iter().cloned());
        }
    }
    active.into_iter().collect()
}

fn collect_external_crates(table: &toml::Table, profile: &TargetProfile) -> FxHashSet<String> {
    let mut deps = FxHashSet::default();
    for builtin in ["std", "core", "alloc", "proc_macro", "test"] {
        deps.insert(builtin.to_string());
    }
    collect_dep_table(
        table.get("dependencies").and_then(Value::as_table),
        &mut deps,
    );
    let Some(targets) = table.get("target").and_then(Value::as_table) else {
        return deps;
    };
    for (cfg_expr, target_val) in targets {
        if !profile.eval_cfg_str(cfg_expr) {
            continue;
        }
        let Some(target_tbl) = target_val.as_table() else {
            continue;
        };
        collect_dep_table(
            target_tbl.get("dependencies").and_then(Value::as_table),
            &mut deps,
        );
    }
    deps
}

fn collect_dep_table(tbl: Option<&toml::Table>, out: &mut FxHashSet<String>) {
    let Some(deps) = tbl else {
        return;
    };
    for name in deps.keys() {
        out.insert(normalize_crate_ident(name));
    }
}

fn parse_cargo_toml(path: &Path) -> Result<toml::Table, ScanError> {
    let raw = fs::read_to_string(path)
        .map_err(|err| ScanError::Setup(format!("cannot read {}: {err}", path.display())))?;
    toml::from_str::<toml::Table>(&raw)
        .map_err(|err| ScanError::Setup(format!("invalid TOML in {}: {err}", path.display())))
}

fn string_array(val: Option<&Value>) -> Vec<String> {
    let Some(arr) = val.and_then(Value::as_array) else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(Value::as_str)
        .map(ToString::to_string)
        .collect()
}

fn build_glob_set(patterns: Vec<String>) -> Result<GlobSet, ScanError> {
    let mut builder = GlobSetBuilder::new();
    for pat in patterns {
        let trimmed = pat.trim_end_matches('/');
        let glob = Glob::new(trimmed)
            .map_err(|err| ScanError::Setup(format!("invalid Cargo glob \"{pat}\": {err}")))?;
        builder.add(glob);
    }
    builder
        .build()
        .map_err(|err| ScanError::Setup(format!("invalid Cargo globset: {err}")))
}

fn has_glob_meta(pattern: &str) -> bool {
    pattern.contains('*') || pattern.contains('?') || pattern.contains('[')
}

pub fn normalize_crate_ident(name: &str) -> String {
    name.replace('-', "_")
}
