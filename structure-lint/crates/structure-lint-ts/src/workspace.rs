use crate::sfc::is_sfc_path;
use rustc_hash::{FxHashMap, FxHashSet};
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use structure_lint_core::discover::{IgnoreFilter, SKIP_DIRS};

const TS_ENDS: &[&str] = &[
    ".ts",
    ".tsx",
    ".mts",
    ".cts",
    "/index.ts",
    "/index.tsx",
    "/index.mts",
    "/index.cts",
];
const JS_ENDS: &[&str] = &[
    ".js",
    ".jsx",
    ".mjs",
    ".cjs",
    "/index.js",
    "/index.jsx",
    "/index.mjs",
    "/index.cjs",
];
const BUILT_DIRS: &[&str] = &["dist", "build", "lib", "out", "esm", "cjs", "es", "types"];
const ALWAYS_BUILT_DIRS: &[&str] = &["dist", "out", ".build"];
const RUNTIME_CONDITIONS: &[&str] = &["source", "development", "import", "default", "require"];
const TYPE_CONDITIONS: &[&str] = &["types"];

#[derive(Debug, Clone)]
struct PackageManifest {
    dir: PathBuf,
    name: String,
    exports: Option<Value>,
    source: Option<Value>,
    types: Option<Value>,
    typings: Option<Value>,
    module: Option<Value>,
    main: Option<Value>,
    local_links: FxHashMap<String, PathBuf>,
    local_dep_names: FxHashSet<String>,
    committed_build_dirs: FxHashSet<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkspaceResolve {
    Resolved(PathBuf),
    /// Package manifest at this canonical directory explicitly blocks or does not export this entrypoint.
    Blocked(PathBuf),
    /// Not a workspace package or no source file found.
    NotFound,
}

#[derive(Debug, Clone)]
pub struct Workspace {
    root: PathBuf,
    by_name: FxHashMap<String, usize>,
    by_dir: FxHashMap<PathBuf, usize>,
    packages: Vec<PackageManifest>,
}

impl Workspace {
    pub fn discover(root: &Path, filter: &IgnoreFilter) -> Self {
        let mut manifests = Vec::new();
        walk_manifests(root, root, filter, &mut manifests);
        manifests.sort_by(|a, b| {
            let da = a.dir.components().count();
            let db = b.dir.components().count();
            da.cmp(&db).then_with(|| a.dir.cmp(&b.dir))
        });

        let mut by_name = FxHashMap::default();
        let mut by_dir = FxHashMap::default();
        for (idx, pkg) in manifests.iter().enumerate() {
            if !pkg.name.is_empty() {
                by_name.entry(pkg.name.clone()).or_insert(idx);
            }
            by_dir.insert(pkg.dir.clone(), idx);
        }

        Self {
            root: root.to_path_buf(),
            by_name,
            by_dir,
            packages: manifests,
        }
    }

    pub fn is_local_or_workspace_dep(&self, spec: &str, from_file: &Path) -> bool {
        let pkg_name = package_name_of(spec);
        if self.by_name.contains_key(pkg_name) {
            return true;
        }
        let mut cur = from_file.parent();
        while let Some(dir) = cur {
            if let Some(&idx) = self.by_dir.get(dir)
                && self.packages[idx].local_dep_names.contains(pkg_name)
            {
                return true;
            }
            if dir == self.root {
                break;
            }
            cur = dir.parent();
        }
        false
    }

    /// True if `abs_file` is a compiled output file sitting under a workspace package's build
    /// output directory (never true for real `.ts`/`.tsx`/SFC sources or undeclared `lib/` sources).
    pub fn is_built_output_path(&self, abs_file: &Path) -> bool {
        let mut cur = abs_file.parent();
        while let Some(dir) = cur {
            if let Some(&idx) = self.by_dir.get(dir) {
                return is_pkg_built_output_file(&self.packages[idx], abs_file);
            }
            if dir == self.root {
                break;
            }
            cur = dir.parent();
        }
        false
    }

    /// Returns the relative directory of the nearest enclosing `package.json` for `file`.
    pub fn package_rel_dir(&self, file: &Path) -> String {
        let mut cur = file.parent();
        while let Some(dir) = cur {
            if self.by_dir.contains_key(dir) {
                return dir
                    .strip_prefix(&self.root)
                    .ok()
                    .map(|p| {
                        let s = p.to_string_lossy().replace('\\', "/");
                        if s.is_empty() { ".".to_string() } else { s }
                    })
                    .unwrap_or_else(|| ".".to_string());
            }
            if dir == self.root {
                break;
            }
            cur = dir.parent();
        }
        ".".to_string()
    }

    /// True if `file` lives inside a committed build-output folder (e.g. `lib/`) of a package
    /// whose `package.json` has `"source": "./src/..."`.
    pub fn is_committed_build_output(&self, file: &Path) -> bool {
        let mut cur = file.parent();
        while let Some(dir) = cur {
            if let Some(&idx) = self.by_dir.get(dir) {
                let pkg = &self.packages[idx];
                if pkg.committed_build_dirs.is_empty() {
                    return false;
                }
                let Ok(rel) = file.strip_prefix(&pkg.dir) else {
                    return false;
                };
                let first = rel
                    .components()
                    .next()
                    .map(|c| c.as_os_str().to_string_lossy().into_owned())
                    .unwrap_or_default();
                return first != "src" && pkg.committed_build_dirs.contains(&first);
            }
            if dir == self.root {
                break;
            }
            cur = dir.parent();
        }
        false
    }

    /// Resolves a workspace package specifier (or `file:`/`link:`/`portal:` local dependency)
    /// directly to its source file without requiring a prior build or `node_modules`.
    pub fn resolve(&self, spec: &str, from_file: &Path) -> WorkspaceResolve {
        if spec.starts_with('.') {
            return WorkspaceResolve::NotFound;
        }
        let pkg_name = package_name_of(spec);
        let sub = spec
            .strip_prefix(pkg_name)
            .and_then(|rest| rest.strip_prefix('/'))
            .unwrap_or("");
        if let Some(&idx) = self.by_name.get(pkg_name) {
            return resolve_entry(&self.packages[idx], sub);
        }
        let mut cur = from_file.parent();
        while let Some(dir) = cur {
            if let Some(&idx) = self.by_dir.get(dir)
                && let Some(target_dir) = self.packages[idx].local_links.get(pkg_name)
                && let Some(&target_idx) = self.by_dir.get(target_dir)
            {
                return resolve_entry(&self.packages[target_idx], sub);
            }
            if dir == self.root {
                break;
            }
            cur = dir.parent();
        }
        WorkspaceResolve::NotFound
    }

    /// Resolves a relative import that targets an unbuilt workspace package output
    /// (for example `../../../dist/index.js`) back to its first-party source file.
    pub fn resolve_relative_built_output(&self, spec: &str, from_file: &Path) -> Option<PathBuf> {
        if !spec.starts_with('.') {
            return None;
        }
        let lexical = normalize_lexical(&from_file.parent()?.join(spec));
        let mut cur = lexical.parent();
        while let Some(dir) = cur {
            if let Some(&idx) = self.by_dir.get(dir) {
                let pkg = &self.packages[idx];
                let rel = lexical.strip_prefix(&pkg.dir).ok()?;
                let rel_str = rel.to_string_lossy().replace('\\', "/");
                let first = rel_str.split('/').next().unwrap_or("");
                if BUILT_DIRS.contains(&first) {
                    if let Some(hit) =
                        pick_source_file(&pkg.dir, std::slice::from_ref(&rel_str), false)
                        && !self.is_built_output_path(&hit)
                    {
                        return Some(hit);
                    }
                    return resolve_declared_source_for_built_entry(pkg, &rel_str);
                }
                return None;
            }
            if dir == self.root {
                break;
            }
            cur = dir.parent();
        }
        None
    }
}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            std::path::Component::ParentDir => {
                out.pop();
            }
            std::path::Component::CurDir => {}
            other => out.push(other),
        }
    }
    out
}

pub fn package_name_of(spec: &str) -> &str {
    if spec.starts_with('@') {
        let mut parts = spec.splitn(3, '/');
        if let (Some(scope), Some(name)) = (parts.next(), parts.next()) {
            let len = scope.len() + 1 + name.len();
            return &spec[..len];
        }
    }
    spec.split('/').next().unwrap_or(spec)
}

fn walk_manifests(root: &Path, dir: &Path, filter: &IgnoreFilter, out: &mut Vec<PackageManifest>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut dirs = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        if path.is_dir() {
            if SKIP_DIRS.contains(&name.as_str()) || name.starts_with('.') {
                continue;
            }
            if let Ok(rel_path) = path.strip_prefix(root)
                && filter.is_ignored_path_with_kind(rel_path, true)
            {
                continue;
            }
            dirs.push(path);
            continue;
        }
        if name == "package.json" {
            if let Ok(rel_path) = path.strip_prefix(root)
                && filter.is_ignored_path_with_kind(rel_path, false)
            {
                continue;
            }
            if let Some(manifest) = parse_manifest(dir, &path) {
                out.push(manifest);
            }
        }
    }
    dirs.sort();
    for sub in dirs {
        walk_manifests(root, &sub, filter, out);
    }
}

fn parse_manifest(dir: &Path, path: &Path) -> Option<PackageManifest> {
    let raw = fs::read_to_string(path).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    let obj = val.as_object()?;
    let name = obj
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();

    let mut local_links = FxHashMap::default();
    let mut local_dep_names = FxHashSet::default();
    for field in [
        "dependencies",
        "devDependencies",
        "peerDependencies",
        "optionalDependencies",
    ] {
        let Some(deps) = obj.get(field).and_then(Value::as_object) else {
            continue;
        };
        for (dep_name, range_val) in deps {
            let Some(range) = range_val.as_str() else {
                continue;
            };
            if range.starts_with("workspace:") {
                local_dep_names.insert(dep_name.clone());
                continue;
            }
            let local = range
                .strip_prefix("file:")
                .or_else(|| range.strip_prefix("link:"))
                .or_else(|| range.strip_prefix("portal:"));
            if let Some(rel) = local {
                local_dep_names.insert(dep_name.clone());
                if let Ok(canon) = dir.join(rel).canonicalize() {
                    local_links.insert(dep_name.clone(), canon);
                }
            }
        }
    }

    let committed_build_dirs = detect_committed_build_dirs(dir, obj);
    Some(PackageManifest {
        dir: dir.canonicalize().unwrap_or_else(|_| dir.to_path_buf()),
        name,
        exports: obj.get("exports").cloned(),
        source: obj.get("source").cloned(),
        types: obj.get("types").cloned(),
        typings: obj.get("typings").cloned(),
        module: obj.get("module").cloned(),
        main: obj.get("main").cloned(),
        local_links,
        local_dep_names,
        committed_build_dirs,
    })
}

fn is_compiled_output_ext(path: &Path) -> bool {
    let s = path.to_string_lossy();
    s.ends_with(".js")
        || s.ends_with(".jsx")
        || s.ends_with(".mjs")
        || s.ends_with(".cjs")
        || s.ends_with(".d.ts")
        || s.ends_with(".d.mts")
        || s.ends_with(".d.cts")
}

fn is_pkg_built_output_file(pkg: &PackageManifest, abs_file: &Path) -> bool {
    if !is_compiled_output_ext(abs_file) {
        return false;
    }
    let Ok(rel) = abs_file.strip_prefix(&pkg.dir) else {
        return false;
    };
    let first = rel
        .components()
        .next()
        .and_then(|c| c.as_os_str().to_str())
        .unwrap_or("");
    ALWAYS_BUILT_DIRS.contains(&first) || pkg.committed_build_dirs.contains(first)
}

fn detect_committed_build_dirs(
    dir: &Path,
    obj: &serde_json::Map<String, Value>,
) -> FxHashSet<String> {
    let mut out = FxHashSet::default();
    let Some(source) = obj.get("source").and_then(Value::as_str) else {
        return out;
    };
    if !source.starts_with("src/") && !source.starts_with("./src/") {
        return out;
    }
    let source_clean = source.trim_start_matches("./");
    let source_exists = dir.join(source_clean).is_file();
    let mut targets = Vec::new();
    for field in ["exports", "main", "module", "types", "typings"] {
        if let Some(v) = obj.get(field) {
            collect_leaves(v, &mut targets);
        }
    }
    for target in targets {
        let clean = target.trim_start_matches("./");
        let parts: Vec<&str> = clean.split('/').collect();
        if parts.len() < 2 || parts[0] == "src" || parts[0] == ".." {
            continue;
        }
        let file_name = parts.last().copied().unwrap_or("");
        let stem = strip_js_ts_ext(file_name);
        let has_src = source_exists
            || [".ts", ".tsx", ".js", ".jsx", ".mts"]
                .iter()
                .any(|ext| dir.join("src").join(format!("{stem}{ext}")).is_file());
        if has_src {
            out.insert(parts[0].to_string());
        }
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ExportMatch {
    Target(String),
    Blocked,
    NoMatch,
}

fn select_export_target(val: &Value) -> ExportMatch {
    match select_export_target_with(val, RUNTIME_CONDITIONS) {
        ExportMatch::NoMatch => select_export_target_with(val, TYPE_CONDITIONS),
        other => other,
    }
}

fn select_export_target_with(val: &Value, conditions: &[&str]) -> ExportMatch {
    match val {
        Value::Null => ExportMatch::Blocked,
        Value::String(s) => ExportMatch::Target(s.clone()),
        Value::Array(arr) => {
            // Node.js export arrays try subsequent entries after `null` or inactive entries.
            for item in arr {
                if let ExportMatch::Target(t) = select_export_target_with(item, conditions) {
                    return ExportMatch::Target(t);
                }
            }
            ExportMatch::NoMatch
        }
        Value::Object(map) => {
            // Evaluate keys in manifest order (`serde_json` `preserve_order`), stopping at the
            // first active condition that yields either a target or an explicit `null` block.
            for (k, inner) in map {
                if !conditions.contains(&k.as_str()) {
                    continue;
                }
                match select_export_target_with(inner, conditions) {
                    ExportMatch::NoMatch => continue,
                    other => return other,
                }
            }
            ExportMatch::NoMatch
        }
        _ => ExportMatch::NoMatch,
    }
}

fn select_root_export_target(exp: &Value) -> ExportMatch {
    let Some(map) = exp.as_object() else {
        return select_export_target(exp);
    };
    let keyed = map.keys().any(|k| k.starts_with('.'));
    if !keyed {
        return select_export_target(exp);
    }
    let Some(root_exp) = map.get(".") else {
        return ExportMatch::NoMatch;
    };
    select_export_target(root_exp)
}

fn resolve_declared_source_for_built_entry(
    pkg: &PackageManifest,
    rel_built: &str,
) -> Option<PathBuf> {
    let src_val = pkg.source.as_ref()?;
    if !is_declared_root_built_entry(pkg, rel_built) {
        return None;
    }
    let mut src_targets = Vec::new();
    collect_leaves(src_val, &mut src_targets);
    pick_source_file(&pkg.dir, &src_targets, true)
}

fn is_declared_root_built_entry(pkg: &PackageManifest, rel_built: &str) -> bool {
    let wanted = rel_built.trim_start_matches("./");
    let mut declared = Vec::new();
    if let Some(exp) = &pkg.exports
        && let ExportMatch::Target(t) = select_root_export_target(exp)
    {
        declared.push(t);
    }
    for field in [&pkg.types, &pkg.typings, &pkg.module, &pkg.main]
        .into_iter()
        .flatten()
    {
        collect_leaves(field, &mut declared);
    }
    declared
        .iter()
        .any(|t| t.trim_start_matches("./") == wanted)
}

fn resolve_entry(pkg: &PackageManifest, sub: &str) -> WorkspaceResolve {
    if sub.is_empty() {
        return resolve_root_entry(pkg);
    }
    resolve_subpath_entry(pkg, sub)
}

fn resolve_root_entry(pkg: &PackageManifest) -> WorkspaceResolve {
    if let Some(exp) = &pkg.exports {
        let ExportMatch::Target(selected) = select_root_export_target(exp) else {
            return WorkspaceResolve::Blocked(pkg.dir.clone());
        };
        if let Some(hit) = pick_source_file(&pkg.dir, std::slice::from_ref(&selected), true)
            && !is_pkg_built_output_file(pkg, &hit)
        {
            return WorkspaceResolve::Resolved(hit);
        }
        if let Some(src_val) = &pkg.source {
            let mut src_targets = Vec::new();
            collect_leaves(src_val, &mut src_targets);
            if let Some(hit) = pick_source_file(&pkg.dir, &src_targets, true) {
                return WorkspaceResolve::Resolved(hit);
            }
        }
        return WorkspaceResolve::Blocked(pkg.dir.clone());
    }
    let mut targets = Vec::new();
    for field in [
        &pkg.source,
        &pkg.types,
        &pkg.typings,
        &pkg.module,
        &pkg.main,
    ]
    .into_iter()
    .flatten()
    {
        collect_leaves(field, &mut targets);
    }
    targets.push("index".to_string());
    targets.push("src/index".to_string());
    match pick_source_file(&pkg.dir, &targets, true) {
        Some(hit) => WorkspaceResolve::Resolved(hit),
        None => WorkspaceResolve::NotFound,
    }
}

fn resolve_subpath_entry(pkg: &PackageManifest, sub: &str) -> WorkspaceResolve {
    let Some(exp) = &pkg.exports else {
        let targets = vec![sub.to_string(), format!("src/{sub}")];
        return match pick_source_file(&pkg.dir, &targets, false) {
            Some(hit) => WorkspaceResolve::Resolved(hit),
            None => WorkspaceResolve::NotFound,
        };
    };
    let Some(map) = exp.as_object() else {
        // Single-entry `exports` string/array does not expose arbitrary subpaths.
        return WorkspaceResolve::Blocked(pkg.dir.clone());
    };
    if !map.keys().any(|k| k.starts_with('.')) {
        // Single-entry `exports` conditions object does not expose arbitrary subpaths.
        return WorkspaceResolve::Blocked(pkg.dir.clone());
    }
    let wanted = format!("./{sub}");
    let ExportMatch::Target(selected) = match_export_subpath(map, &wanted) else {
        return WorkspaceResolve::Blocked(pkg.dir.clone());
    };
    let Some(hit) = pick_source_file(&pkg.dir, std::slice::from_ref(&selected), false) else {
        return WorkspaceResolve::Blocked(pkg.dir.clone());
    };
    if is_pkg_built_output_file(pkg, &hit) {
        return WorkspaceResolve::Blocked(pkg.dir.clone());
    }
    WorkspaceResolve::Resolved(hit)
}

fn match_export_subpath(map: &serde_json::Map<String, Value>, wanted: &str) -> ExportMatch {
    if let Some(exact) = map.get(wanted) {
        return select_export_target(exact);
    }
    let mut wildcards: Vec<(usize, usize, &str, &str, &Value)> = Vec::new();
    for (pattern, val) in map {
        let Some((prefix, suffix)) = pattern.split_once('*') else {
            continue;
        };
        if wanted.starts_with(prefix)
            && wanted.ends_with(suffix)
            && wanted.len() >= prefix.len() + suffix.len()
        {
            wildcards.push((prefix.len(), suffix.len(), prefix, suffix, val));
        }
    }
    // Node.js PATTERN_KEY_COMPARE: longer prefix wins; ties break by longer suffix.
    // The single winning pattern is authoritative (a `null` or inactive match does not fall through).
    wildcards.sort_by_key(|&(prefix_len, suffix_len, _, _, _)| {
        (std::cmp::Reverse(prefix_len), std::cmp::Reverse(suffix_len))
    });
    let Some((_, _, prefix, suffix, val)) = wildcards.first().copied() else {
        return ExportMatch::NoMatch;
    };
    match select_export_target(val) {
        ExportMatch::Target(t) => {
            let middle = &wanted[prefix.len()..wanted.len() - suffix.len()];
            ExportMatch::Target(t.replace('*', middle))
        }
        other => other,
    }
}

fn collect_leaves(val: &Value, out: &mut Vec<String>) {
    match val {
        Value::String(s) => out.push(s.clone()),
        Value::Array(arr) => {
            for item in arr {
                collect_leaves(item, out);
            }
        }
        Value::Object(map) => {
            // Preserve manifest key order for active export conditions (matching Node.js / Oxc).
            for (k, inner) in map {
                if RUNTIME_CONDITIONS.contains(&k.as_str()) || TYPE_CONDITIONS.contains(&k.as_str())
                {
                    collect_leaves(inner, out);
                }
            }
        }
        _ => {}
    }
}

fn pick_source_file(dir: &Path, targets: &[String], is_entry: bool) -> Option<PathBuf> {
    for target in targets {
        let clean = target.trim_start_matches("./");
        if is_sfc_path(clean) && dir.join(clean).is_file() {
            return dir.join(clean).canonicalize().ok();
        }
        let Some((literal, moved)) = candidate_bases(target, is_entry) else {
            continue;
        };
        for base in std::iter::once(&literal).chain(moved.iter()) {
            if let Some(hit) = pick_with_ends(dir, base, TS_ENDS) {
                return Some(hit);
            }
        }
        for base in moved.iter().chain(std::iter::once(&literal)) {
            if let Some(hit) = pick_with_ends(dir, base, JS_ENDS) {
                return Some(hit);
            }
        }
    }
    None
}

fn candidate_bases(target: &str, is_entry: bool) -> Option<(String, Vec<String>)> {
    let stripped = target
        .trim_start_matches("./")
        .trim_end_matches('/')
        .to_string();
    let literal = strip_js_ts_ext(&stripped).to_string();
    if literal.is_empty() || literal.contains('?') || literal.contains('#') {
        return None;
    }
    let parts: Vec<&str> = literal.split('/').collect();
    let built = BUILT_DIRS.contains(&parts[0]) && (is_entry || parts.len() > 1);
    let moved = if built {
        let tail = parts[1..].join("/");
        let mut list = Vec::new();
        if tail.is_empty() {
            list.push("src".to_string());
        } else {
            list.push(format!("src/{tail}"));
            list.push(tail);
        }
        list
    } else {
        Vec::new()
    };
    Some((literal, moved))
}

fn strip_js_ts_ext(path: &str) -> &str {
    for ext in [
        ".d.ts", ".d.mts", ".d.cts", ".tsx", ".ts", ".mts", ".cts", ".jsx", ".js", ".mjs", ".cjs",
    ] {
        if let Some(stripped) = path.strip_suffix(ext) {
            return stripped;
        }
    }
    path
}

fn pick_with_ends(dir: &Path, base: &str, ends: &[&str]) -> Option<PathBuf> {
    for end in ends {
        if base.is_empty() && !end.starts_with('/') {
            continue;
        }
        let inner = format!("{base}{end}");
        let trimmed = inner.trim_start_matches('/');
        let full = dir.join(trimmed);
        if full.is_file() {
            return full.canonicalize().ok();
        }
    }
    None
}
