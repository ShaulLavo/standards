use crate::extract::{ZigFileFacts, ZigImport, extract_zig_file};
use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use structure_lint_core::config::Config;
use structure_lint_core::discover::{
    IgnoreFilter, has_generated_header, is_excluded_rel_path, normalize_rel_path,
    walk_product_files_matching,
};
use structure_lint_core::engine::{CollectMode, ScanError};
use structure_lint_core::model::UnresolvedImport;

const ZIG_SKIP_DIRS: &[&str] = &[
    ".zig-cache",
    "zig-out",
    "node_modules",
    "target",
    "vendor",
    "third_party",
    "third-party",
    "testdata",
    ".git",
];

#[derive(Debug, Clone)]
pub struct LoadedZigFile {
    pub rel_path: String,
    pub abs_path: PathBuf,
    pub pkg_idx: usize,
    pub pkg_label: String,
    pub facts: ZigFileFacts,
}

#[derive(Debug, Clone)]
pub struct ResolvedZigEdge {
    pub from_file_idx: usize,
    pub to_file_idx: usize,
    pub line: u32,
}

#[derive(Debug, Clone, Default)]
pub struct FileBindings {
    pub module_bindings: FxHashMap<String, usize>,
    pub member_bindings: FxHashMap<String, (usize, String)>,
    pub external_bindings: FxHashSet<String>,
}

#[derive(Debug, Clone)]
pub struct LoadedZigWorkspace {
    pub files: Vec<LoadedZigFile>,
    pub edges: Vec<ResolvedZigEdge>,
    pub bindings: Vec<FileBindings>,
    pub unresolved: Vec<UnresolvedImport>,
    pub external_unresolved: u32,
    pub opaque_includes: u32,
}

pub fn owns_zig_project(root: &Path, entry: &str) -> bool {
    let target = root.join(entry);
    if target.is_file() {
        let name = target.file_name().and_then(|n| n.to_str()).unwrap_or("");
        return name.ends_with(".zig") || name == "build.zig.zon";
    }
    if target.is_dir() {
        return dir_contains_zig(&target);
    }
    entry.ends_with(".zig") || entry.ends_with("build.zig.zon")
}

fn dir_contains_zig(dir: &Path) -> bool {
    if dir.join("build.zig").is_file() || dir.join("build.zig.zon").is_file() {
        return true;
    }
    let mut stack = vec![dir.to_path_buf()];
    while let Some(cur) = stack.pop() {
        if scan_dir_for_zig(&cur, &mut stack) {
            return true;
        }
    }
    false
}

fn scan_dir_for_zig(dir: &Path, stack: &mut Vec<PathBuf>) -> bool {
    let Ok(rd) = fs::read_dir(dir) else {
        return false;
    };
    for entry in rd.flatten() {
        let path = entry.path();
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if path.is_file() && name.ends_with(".zig") {
            return true;
        }
        if is_real_dir(&path) && !should_skip_zig_dir(&name) {
            stack.push(path);
        }
    }
    false
}

pub fn load_zig_workspace(
    root: &Path,
    config: &Config,
    mode: CollectMode,
) -> Result<LoadedZigWorkspace, ScanError> {
    let root = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    let root = root.as_path();
    let filter = IgnoreFilter::build_for_root(root, &config.ignore)
        .map_err(|e| ScanError::Setup(e.to_string()))?;

    let seed_files = discover_seed_files(root, config, &filter)?;
    if seed_files.is_empty() {
        return Ok(LoadedZigWorkspace {
            files: Vec::new(),
            edges: Vec::new(),
            bindings: Vec::new(),
            unresolved: Vec::new(),
            external_unresolved: 0,
            opaque_includes: 0,
        });
    }

    let mut parsed_by_rel: BTreeMap<String, (PathBuf, ZigFileFacts)> = BTreeMap::new();
    let mut pending: BTreeMap<String, PathBuf> = seed_files.into_iter().collect();

    while !pending.is_empty() {
        let batch: Vec<(String, PathBuf)> = std::mem::take(&mut pending).into_iter().collect();
        let extracted = extract_batch_parallel(batch, mode)?;
        for (rel_path, abs_path, facts) in extracted {
            enqueue_closure_targets(
                root,
                &abs_path,
                &facts,
                &filter,
                &parsed_by_rel,
                &mut pending,
            );
            parsed_by_rel.insert(rel_path, (abs_path, facts));
        }
    }

    build_loaded_workspace(root, parsed_by_rel, &filter)
}

fn discover_seed_files(
    root: &Path,
    config: &Config,
    filter: &IgnoreFilter,
) -> Result<Vec<(String, PathBuf)>, ScanError> {
    if let Some(entries) = &config.projects {
        return discover_explicit_projects(root, entries, filter);
    }
    walk_product_files_matching(root, filter, |rel| rel.ends_with(".zig"))
        .map_err(|e| ScanError::Setup(e.to_string()))
}

fn discover_explicit_projects(
    root: &Path,
    entries: &[String],
    filter: &IgnoreFilter,
) -> Result<Vec<(String, PathBuf)>, ScanError> {
    let mut found: BTreeMap<String, PathBuf> = BTreeMap::new();
    for entry in entries {
        let mut entry_files: BTreeMap<String, PathBuf> = BTreeMap::new();
        collect_explicit_entry(root, entry, filter, &mut entry_files)?;
        if entry_files.is_empty() {
            return Err(ScanError::Setup(format!(
                "explicit Zig project \"{entry}\" matched zero production Zig files"
            )));
        }
        found.extend(entry_files);
    }
    Ok(found.into_iter().collect())
}

fn collect_explicit_entry(
    root: &Path,
    entry: &str,
    filter: &IgnoreFilter,
    out: &mut BTreeMap<String, PathBuf>,
) -> Result<(), ScanError> {
    let target = root.join(entry);
    let canonical = target.canonicalize().map_err(|err| {
        ScanError::Setup(format!("explicit Zig project \"{entry}\" not found: {err}"))
    })?;
    if !canonical.starts_with(root) {
        return Err(ScanError::Setup(format!(
            "explicit Zig project \"{entry}\" escapes scan root"
        )));
    }
    if canonical.is_file() {
        return collect_explicit_file(root, entry, &canonical, filter, out);
    }
    walk_explicit_zig_dir(root, &canonical, filter, out)
}

fn collect_explicit_file(
    root: &Path,
    entry: &str,
    canonical: &Path,
    filter: &IgnoreFilter,
    out: &mut BTreeMap<String, PathBuf>,
) -> Result<(), ScanError> {
    let name = canonical.file_name().and_then(|n| n.to_str()).unwrap_or("");
    if name == "build.zig.zon" {
        let dir = canonical.parent().unwrap_or(root);
        return walk_explicit_zig_dir(root, dir, filter, out);
    }
    if !name.ends_with(".zig") {
        return Err(ScanError::Setup(format!(
            "explicit Zig project \"{entry}\" is not a .zig file or directory"
        )));
    }
    let empty_filter = IgnoreFilter::build(&[]).expect("empty globset");
    let rel = normalize_rel_path(root, canonical)
        .map_err(|e| ScanError::Setup(e.to_string()))?
        .ok_or_else(|| {
            ScanError::Setup(format!("explicit Zig project \"{entry}\" escapes root"))
        })?;
    if !is_admittable_zig_name(name)
        || is_excluded_rel_path(name, &empty_filter)
        || filter.is_ignored(&rel)
        || has_generated_header(canonical)
    {
        return Ok(());
    }
    out.insert(rel, canonical.to_path_buf());
    Ok(())
}

fn walk_explicit_zig_dir(
    root: &Path,
    start_dir: &Path,
    filter: &IgnoreFilter,
    out: &mut BTreeMap<String, PathBuf>,
) -> Result<(), ScanError> {
    let mut stack = vec![start_dir.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let entries = read_sorted_dir_entries(&dir)?;
        for entry in entries {
            process_explicit_dir_entry(root, start_dir, entry, filter, &mut stack, out)?;
        }
    }
    Ok(())
}

fn process_explicit_dir_entry(
    root: &Path,
    project_root: &Path,
    entry: fs::DirEntry,
    filter: &IgnoreFilter,
    stack: &mut Vec<PathBuf>,
    out: &mut BTreeMap<String, PathBuf>,
) -> Result<(), ScanError> {
    let path = entry.path();
    let raw_name = entry.file_name();
    let Some(name) = raw_name.to_str() else {
        return check_non_utf8_ignored(root, &path, filter);
    };
    if is_real_dir(&path) {
        if !should_skip_zig_dir(name) && !is_ignored_dir(root, &path, filter) {
            stack.push(path);
        }
        return Ok(());
    }
    if !path.is_file() || !is_admittable_zig_name(name) {
        return Ok(());
    }
    let empty_filter = IgnoreFilter::build(&[]).expect("empty globset");
    let rel = normalize_rel_path(root, &path)
        .map_err(|e| ScanError::Setup(e.to_string()))?
        .ok_or_else(|| ScanError::Setup(format!("path escapes root: {}", path.display())))?;
    let rel_in_project = normalize_rel_path(project_root, &path)
        .map_err(|e| ScanError::Setup(e.to_string()))?
        .unwrap_or_else(|| name.to_string());
    if filter.is_ignored(&rel)
        || is_excluded_rel_path(&rel_in_project, &empty_filter)
        || has_generated_header(&path)
    {
        return Ok(());
    }
    out.insert(rel, path);
    Ok(())
}

fn check_non_utf8_ignored(
    root: &Path,
    path: &Path,
    filter: &IgnoreFilter,
) -> Result<(), ScanError> {
    if let Ok(rel) = path.strip_prefix(root)
        && filter.is_ignored_path_with_kind(rel, is_real_dir(path))
    {
        return Ok(());
    }
    Err(ScanError::Setup(format!(
        "non-UTF-8 path cannot be represented in model: {}",
        path.display()
    )))
}

fn extract_batch_parallel(
    batch: Vec<(String, PathBuf)>,
    mode: CollectMode,
) -> Result<Vec<(String, PathBuf, ZigFileFacts)>, ScanError> {
    // Results keep sorted `rel_path` order so the first parse error is deterministic across thread counts.
    let results: Vec<Result<(String, PathBuf, ZigFileFacts), ScanError>> = batch
        .into_par_iter()
        .map(|(rel_path, abs_path)| {
            let source = fs::read_to_string(&abs_path)
                .map_err(|err| ScanError::Setup(format!("cannot read {rel_path}: {err}")))?;
            let facts = extract_zig_file(&source, &rel_path, mode).map_err(ScanError::Setup)?;
            Ok((rel_path, abs_path, facts))
        })
        .collect();

    let mut out = Vec::with_capacity(results.len());
    for res in results {
        out.push(res?);
    }
    Ok(out)
}

fn enqueue_closure_targets(
    root: &Path,
    from_abs: &Path,
    facts: &ZigFileFacts,
    filter: &IgnoreFilter,
    parsed: &BTreeMap<String, (PathBuf, ZigFileFacts)>,
    pending: &mut BTreeMap<String, PathBuf>,
) {
    let from_dir = from_abs.parent().unwrap_or(root);
    for imp in &facts.imports {
        if !is_relative_zig_specifier(&imp.specifier) || imp.specifier.is_empty() {
            continue;
        }
        let target = resolve_lexical_path(from_dir, &imp.specifier);
        let Ok(canonical) = target.canonicalize() else {
            continue;
        };
        if !canonical.is_file() || !canonical.starts_with(root) {
            continue;
        }
        let Ok(Some(rel)) = normalize_rel_path(root, &canonical) else {
            continue;
        };
        if parsed.contains_key(&rel) || pending.contains_key(&rel) {
            continue;
        }
        if is_excluded_zig_target(root, &canonical, &rel, filter) {
            continue;
        }
        pending.insert(rel, canonical);
    }
}

fn build_loaded_workspace(
    root: &Path,
    parsed_by_rel: BTreeMap<String, (PathBuf, ZigFileFacts)>,
    filter: &IgnoreFilter,
) -> Result<LoadedZigWorkspace, ScanError> {
    let mut pkg_map: BTreeMap<String, usize> = BTreeMap::new();
    let mut files = Vec::with_capacity(parsed_by_rel.len());
    let mut file_by_rel: FxHashMap<String, usize> = FxHashMap::default();
    let mut file_by_canonical: FxHashMap<PathBuf, usize> = FxHashMap::default();
    let mut opaque_includes = 0u32;
    let mut external_unresolved = 0u32;

    for (rel_path, (abs_path, facts)) in parsed_by_rel {
        opaque_includes = opaque_includes.saturating_add(facts.opaque_imports);
        external_unresolved = external_unresolved.saturating_add(facts.c_imports);
        let pkg_label = find_zig_package_root(root, &abs_path);
        let next_pkg = pkg_map.len();
        let pkg_idx = *pkg_map.entry(pkg_label.clone()).or_insert(next_pkg);
        let idx = files.len();
        let canonical = abs_path.canonicalize().unwrap_or_else(|_| abs_path.clone());
        file_by_rel.insert(rel_path.clone(), idx);
        file_by_canonical.insert(canonical, idx);
        files.push(LoadedZigFile {
            rel_path,
            abs_path,
            pkg_idx,
            pkg_label,
            facts,
        });
    }

    let mut edges = Vec::new();
    let mut bindings = Vec::with_capacity(files.len());
    let mut unresolved = Vec::new();
    let resolve_ctx = ResolveCtx {
        root,
        filter,
        file_by_rel: &file_by_rel,
        file_by_canonical: &file_by_canonical,
    };

    for (from_idx, file) in files.iter().enumerate() {
        let file_bindings = resolve_file_imports(
            &resolve_ctx,
            from_idx,
            file,
            &mut edges,
            &mut unresolved,
            &mut external_unresolved,
        );
        bindings.push(file_bindings);
    }

    Ok(LoadedZigWorkspace {
        files,
        edges,
        bindings,
        unresolved,
        external_unresolved,
        opaque_includes,
    })
}

struct ResolveCtx<'a> {
    root: &'a Path,
    filter: &'a IgnoreFilter,
    file_by_rel: &'a FxHashMap<String, usize>,
    file_by_canonical: &'a FxHashMap<PathBuf, usize>,
}

enum ZigImportTarget {
    Internal(usize),
    Builtin,
    External,
    Broken(String),
}

struct ZigImportAcc<'a> {
    bindings: FileBindings,
    seen_targets: FxHashSet<usize>,
    edges: &'a mut Vec<ResolvedZigEdge>,
    unresolved: &'a mut Vec<UnresolvedImport>,
    external_unresolved: &'a mut u32,
}

fn resolve_file_imports(
    ctx: &ResolveCtx<'_>,
    from_idx: usize,
    file: &LoadedZigFile,
    edges: &mut Vec<ResolvedZigEdge>,
    unresolved: &mut Vec<UnresolvedImport>,
    external_unresolved: &mut u32,
) -> FileBindings {
    let mut acc = ZigImportAcc {
        bindings: FileBindings::default(),
        seen_targets: FxHashSet::default(),
        edges,
        unresolved,
        external_unresolved,
    };

    for imp in &file.facts.imports {
        apply_zig_import(ctx, from_idx, file, imp, &mut acc);
    }
    acc.bindings
}

fn apply_zig_import(
    ctx: &ResolveCtx<'_>,
    from_idx: usize,
    file: &LoadedZigFile,
    imp: &ZigImport,
    acc: &mut ZigImportAcc<'_>,
) {
    match resolve_single_zig_import(ctx, file, &imp.specifier) {
        ZigImportTarget::Internal(target_idx) => {
            record_internal_edge(from_idx, imp, target_idx, acc);
        }
        ZigImportTarget::Builtin => record_external_binding(imp, acc, false),
        ZigImportTarget::External => record_external_binding(imp, acc, true),
        ZigImportTarget::Broken(reason) => {
            acc.unresolved.push(UnresolvedImport {
                file: file.rel_path.clone(),
                line: imp.line,
                specifier: imp.specifier.clone(),
                reason,
            });
        }
    }
}

fn record_internal_edge(
    from_idx: usize,
    imp: &ZigImport,
    target_idx: usize,
    acc: &mut ZigImportAcc<'_>,
) {
    record_internal_binding(imp, target_idx, &mut acc.bindings);
    if target_idx != from_idx && acc.seen_targets.insert(target_idx) {
        acc.edges.push(ResolvedZigEdge {
            from_file_idx: from_idx,
            to_file_idx: target_idx,
            line: imp.line,
        });
    }
}

fn record_external_binding(imp: &ZigImport, acc: &mut ZigImportAcc<'_>, count_external: bool) {
    if count_external {
        *acc.external_unresolved = acc.external_unresolved.saturating_add(1);
    }
    if let Some(binding) = &imp.binding {
        acc.bindings.external_bindings.insert(binding.clone());
    }
}

fn record_internal_binding(imp: &ZigImport, target_idx: usize, bindings: &mut FileBindings) {
    let Some(binding) = &imp.binding else {
        return;
    };
    match &imp.member {
        Some(member) => {
            bindings
                .member_bindings
                .insert(binding.clone(), (target_idx, member.clone()));
        }
        None => {
            bindings.module_bindings.insert(binding.clone(), target_idx);
        }
    }
}

fn resolve_single_zig_import(
    ctx: &ResolveCtx<'_>,
    file: &LoadedZigFile,
    spec: &str,
) -> ZigImportTarget {
    if matches!(spec, "std" | "builtin" | "root") {
        return ZigImportTarget::Builtin;
    }
    if spec.is_empty() {
        return ZigImportTarget::Broken("empty Zig @import specifier".to_string());
    }
    if !is_relative_zig_specifier(spec) {
        return ZigImportTarget::External;
    }
    let from_dir = file.abs_path.parent().unwrap_or(ctx.root);
    let target = resolve_lexical_path(from_dir, spec);
    if !target.is_file() {
        return ZigImportTarget::Broken(format!(
            "relative Zig import \"{spec}\" not found on disk"
        ));
    }
    let Ok(canonical) = target.canonicalize() else {
        return ZigImportTarget::Broken(format!(
            "relative Zig import \"{spec}\" cannot be resolved"
        ));
    };
    if let Some(&idx) = ctx.file_by_canonical.get(&canonical) {
        return ZigImportTarget::Internal(idx);
    }
    if !canonical.starts_with(ctx.root) {
        return ZigImportTarget::Broken(format!(
            "relative Zig import \"{spec}\" escapes scan root"
        ));
    }
    let Ok(Some(rel)) = normalize_rel_path(ctx.root, &canonical) else {
        return ZigImportTarget::Broken(format!(
            "relative Zig import \"{spec}\" escapes scan root"
        ));
    };
    if let Some(&idx) = ctx.file_by_rel.get(&rel) {
        return ZigImportTarget::Internal(idx);
    }
    if is_excluded_zig_target(ctx.root, &canonical, &rel, ctx.filter) {
        return ZigImportTarget::External;
    }
    ZigImportTarget::Broken(format!(
        "relative Zig import \"{spec}\" resolved to \"{rel}\" outside admitted files"
    ))
}

fn is_relative_zig_specifier(spec: &str) -> bool {
    spec.ends_with(".zig")
        || spec == "."
        || spec == ".."
        || spec.starts_with("./")
        || spec.starts_with("../")
        || spec.contains('/')
        || spec.contains('\\')
}

fn is_excluded_zig_target(
    root: &Path,
    abs_path: &Path,
    rel_path: &str,
    filter: &IgnoreFilter,
) -> bool {
    if is_excluded_rel_path(rel_path, filter) {
        return true;
    }
    let name = abs_path.file_name().and_then(|n| n.to_str()).unwrap_or("");
    if !is_admittable_zig_name(name) || has_generated_header(abs_path) {
        return true;
    }
    let Ok(rel) = abs_path.strip_prefix(root) else {
        return false;
    };
    rel.components()
        .any(|comp| comp.as_os_str().to_str().is_some_and(should_skip_zig_dir))
}

fn is_admittable_zig_name(name: &str) -> bool {
    if !name.ends_with(".zig") || name.starts_with('.') {
        return false;
    }
    !name.ends_with(".test.zig") && !name.ends_with("_test.zig")
}

fn should_skip_zig_dir(name: &str) -> bool {
    name.starts_with('.') || ZIG_SKIP_DIRS.contains(&name)
}

fn is_ignored_dir(root: &Path, dir: &Path, filter: &IgnoreFilter) -> bool {
    let Ok(rel) = dir.strip_prefix(root) else {
        return false;
    };
    filter.is_ignored_path_with_kind(rel, true)
}

fn is_real_dir(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_dir())
}

fn find_zig_package_root(root: &Path, file_abs: &Path) -> String {
    let mut cur = file_abs.parent();
    while let Some(dir) = cur {
        if !dir.starts_with(root) {
            break;
        }
        if has_zig_package_manifest(dir) {
            return normalize_rel_path(root, dir)
                .ok()
                .flatten()
                .unwrap_or_else(|| ".".to_string());
        }
        if dir == root {
            break;
        }
        cur = dir.parent();
    }
    ".".to_string()
}

fn has_zig_package_manifest(dir: &Path) -> bool {
    dir.join("build.zig").is_file() || dir.join("build.zig.zon").is_file()
}

fn read_sorted_dir_entries(dir: &Path) -> Result<Vec<fs::DirEntry>, ScanError> {
    let mut entries: Vec<fs::DirEntry> = fs::read_dir(dir)
        .map_err(|err| ScanError::Setup(format!("cannot read {}: {err}", dir.display())))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| ScanError::Setup(format!("cannot read {}: {err}", dir.display())))?;
    entries.sort_by_key(|e| e.file_name());
    Ok(entries)
}

fn resolve_lexical_path(base: &Path, rel: &str) -> PathBuf {
    let joined = base.join(rel);
    let mut out = PathBuf::new();
    for comp in joined.components() {
        apply_path_component(comp, &mut out);
    }
    out
}

fn apply_path_component(comp: Component<'_>, out: &mut PathBuf) {
    match comp {
        Component::CurDir => {}
        Component::ParentDir => {
            out.pop();
        }
        other => out.push(other.as_os_str()),
    }
}
