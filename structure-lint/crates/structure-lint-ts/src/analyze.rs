use crate::boolean_chains::BooleanChainSite;
use crate::extract::{extract_boolean_chains, extract_file};
use crate::facts::*;
use crate::magic_numbers::{
    AtomicsSiteKind, ByteWidthContext, Intrinsic, IntrinsicRef, LocalIntrinsicAlias,
};
use crate::projects::{ProjectPlan, accept_project_file};
use crate::sfc::is_admittable_ts_file;
use crate::workspace::{Workspace, WorkspaceResolve};
use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use structure_lint_core::config::Config;
use structure_lint_core::discover::{IgnoreFilter, normalize_rel_path, walk_test_files_matching};
use structure_lint_core::engine::{CollectMode, ScanError};
use structure_lint_core::model::{
    EdgeKind, Finding, ImportEdge, Model, NodeId, PackageId, UnresolvedImport, dir_of,
    escape_key_atom, plural, scoped_key,
};
use structure_lint_core::rules::{COMPONENT_FILES, Language};

const ASSET_EXTS: &[&str] = &[
    ".css", ".scss", ".sass", ".less", ".styl", ".pcss", ".svg", ".png", ".jpg", ".jpeg", ".gif",
    ".webp", ".avif", ".ico", ".bmp", ".json", ".json5", ".md", ".mdx", ".txt", ".html", ".htm",
    ".xml", ".csv", ".woff", ".woff2", ".ttf", ".otf", ".eot", ".mp3", ".mp4", ".webm", ".wav",
    ".ogg", ".glsl", ".vert", ".frag", ".wasm", ".yaml", ".yml", ".toml", ".graphql", ".gql",
    ".pdf", ".zip",
];

const NODE_BUILTINS: &[&str] = &[
    "assert",
    "async_hooks",
    "buffer",
    "child_process",
    "cluster",
    "console",
    "constants",
    "crypto",
    "dgram",
    "diagnostics_channel",
    "dns",
    "domain",
    "events",
    "fs",
    "http",
    "http2",
    "https",
    "inspector",
    "module",
    "net",
    "os",
    "path",
    "perf_hooks",
    "process",
    "punycode",
    "querystring",
    "readline",
    "repl",
    "sqlite",
    "stream",
    "string_decoder",
    "sys",
    "timers",
    "tls",
    "trace_events",
    "tty",
    "url",
    "util",
    "v8",
    "vm",
    "wasi",
    "worker_threads",
    "zlib",
    "bun",
];

const STDLIB_TYPES: &[&str] = &[
    "string",
    "number",
    "boolean",
    "bigint",
    "symbol",
    "void",
    "never",
    "unknown",
    "any",
    "object",
    "null",
    "undefined",
    "Array",
    "ReadonlyArray",
    "Map",
    "Set",
    "WeakMap",
    "WeakSet",
    "Date",
    "RegExp",
    "Promise",
    "URL",
    "URLSearchParams",
    "Error",
    "Buffer",
    "Uint8Array",
    "Int32Array",
    "ArrayBuffer",
    "Record",
    "Partial",
    "Required",
    "Readonly",
    "Pick",
    "Omit",
    "Function",
    "AbortSignal",
    "AbortController",
    "ReadableStream",
    "WritableStream",
    "Headers",
    "Request",
    "Response",
    "HTMLElement",
    "Window",
    "Document",
];

#[derive(Debug, Clone)]
struct ResolvedImport {
    spec_idx: usize,
    target_file: usize,
}

pub fn collect_ts(
    root: &Path,
    config: &Config,
    model: &mut Model,
    mode: CollectMode,
) -> Result<(), ScanError> {
    let filter = IgnoreFilter::build_for_config(root, config)
        .map_err(|err| ScanError::Setup(err.to_string()))?;
    let workspace = Workspace::discover(root, &filter);
    let mut plan = ProjectPlan::build(root, config, &filter, &workspace)?;
    let is_explicit = config.projects.is_some();

    let component_files = mode == CollectMode::Full && config.is_rule_enabled(COMPONENT_FILES);
    let (facts, resolved_imports) = extract_with_closure(
        root,
        &mut plan,
        &workspace,
        &filter,
        is_explicit,
        model,
        component_files,
    )?;

    if facts.is_empty() {
        return Ok(());
    }

    let sym_index = SymbolIndex::build(&facts, &resolved_imports);
    populate_model_files_and_edges(&facts, &resolved_imports, &plan, &sym_index, model);

    if mode == CollectMode::GraphOnly {
        return Ok(());
    }

    let mut lang_findings = Vec::new();
    lang_findings.extend(rule_tangles(&facts, &sym_index));
    lang_findings.extend(rule_field_leaks(&facts, &sym_index, config));
    lang_findings.extend(rule_shared_state(&facts, &sym_index, config));
    lang_findings.extend(rule_shallow_modules(&facts, &sym_index, config));
    lang_findings.extend(rule_wide_injections(&facts, &sym_index, config));
    lang_findings.extend(rule_forward_refs(&facts, &sym_index));
    lang_findings.extend(rule_prop_drilling(&facts, &sym_index, config));
    lang_findings.extend(rule_wide_components(&facts, config));
    lang_findings.extend(rule_duplicate_types(&facts, config));
    lang_findings.extend(rule_scattered_string_domains(&facts));
    lang_findings.extend(rule_magic_atomic_literals(&facts, &sym_index));
    lang_findings.extend(rule_magic_byte_widths(&facts, &sym_index));
    lang_findings.extend(rule_magic_numeric_branches(&facts));
    if config.is_rule_enabled(LONG_BOOLEAN_CHAIN) {
        let product = facts
            .iter()
            .map(|file| (file.rel_path.as_str(), file.boolean_chains.as_slice()));
        let tests =
            extract_test_boolean_chains(root, &filter, &workspace, &plan, is_explicit, &facts)?;
        let tested = tests
            .iter()
            .map(|(rel, chains)| (rel.as_str(), chains.as_slice()));
        let max = config.rule_limit(LONG_BOOLEAN_CHAIN, "max");
        lang_findings.extend(rule_long_boolean_chains(product.chain(tested), max));
    }

    model.language_findings.extend(lang_findings);
    Ok(())
}

const LONG_BOOLEAN_CHAIN: &str = "long-boolean-chain";

/// Boolean chains of the test files the product scan leaves out: under `root`, under a listed
/// project's directory when `projects` is explicit, outside committed build output, and not
/// already read as product files. A test file that doesn't parse is skipped.
fn extract_test_boolean_chains(
    root: &Path,
    filter: &IgnoreFilter,
    workspace: &Workspace,
    plan: &ProjectPlan,
    is_explicit: bool,
    product: &[FileFacts],
) -> Result<Vec<(String, Vec<BooleanChainSite>)>, ScanError> {
    let read: FxHashSet<&Path> = product.iter().map(|f| f.abs_path.as_path()).collect();
    let project_dirs: Option<Vec<&Path>> =
        is_explicit.then(|| plan.projects.iter().map(|p| p.dir.as_path()).collect());
    let walked = walk_test_files_matching(root, filter, is_admittable_ts_file)
        .map_err(|err| ScanError::Setup(err.to_string()))?;
    let mut files = Vec::with_capacity(walked.len());
    for (rel, abs) in walked {
        let canon = abs.canonicalize().unwrap_or(abs);
        if read.contains(canon.as_path()) || workspace.is_committed_build_output(&canon) {
            continue;
        }
        if let Some(dirs) = &project_dirs
            && !dirs.iter().any(|dir| canon.starts_with(dir))
        {
            continue;
        }
        files.push((rel, canon));
    }
    let extracted: Result<Vec<_>, ScanError> = files
        .par_iter()
        .map(|(rel, abs)| Ok(extract_boolean_chains(abs, rel)?.map(|chains| (rel.clone(), chains))))
        .collect();
    Ok(extracted?.into_iter().flatten().collect())
}

/// One finding per file with a chain of more than `max` operands; the measure counts those chains.
fn rule_long_boolean_chains<'f>(
    files: impl Iterator<Item = (&'f str, &'f [BooleanChainSite])>,
    max: u32,
) -> Vec<Finding> {
    const MAX_NOTES: usize = 8;
    let mut out = Vec::new();
    for (rel_path, chains) in files {
        let long: Vec<&BooleanChainSite> = chains.iter().filter(|c| c.operands > max).collect();
        let Some(first) = long.first() else {
            continue;
        };
        let longest = long
            .iter()
            .map(|c| c.operands)
            .max()
            .unwrap_or(first.operands);
        let notes = long
            .iter()
            .take(MAX_NOTES)
            .map(|c| format!("{rel_path}:{}: {} operands", c.line, c.operands))
            .collect();
        let mut body = Vec::new();
        if long.len() > MAX_NOTES {
            body.push(format!("and {} more chains", long.len() - MAX_NOTES));
        }
        out.push(Finding {
            rule: LONG_BOOLEAN_CHAIN.to_string(),
            language: Language::Ts,
            key: scoped_key(Language::Ts, "", rel_path.to_string()),
            measure: u32::try_from(long.len()).expect("chain count fits in u32"),
            unit: "chains".to_string(),
            title: format!(
                "`{rel_path}` has {} over {max} operands (longest {longest})",
                plural(long.len(), "boolean chain", "boolean chains")
            ),
            at: format!("{rel_path}:{}", first.line),
            notes,
            body,
        });
    }
    out
}

fn extract_with_closure(
    root: &Path,
    plan: &mut ProjectPlan,
    workspace: &Workspace,
    filter: &IgnoreFilter,
    is_explicit: bool,
    model: &mut Model,
    component_files: bool,
) -> Result<(Vec<FileFacts>, Vec<Vec<ResolvedImport>>), ScanError> {
    let mut facts_by_path: BTreeMap<PathBuf, FileFacts> = BTreeMap::new();
    let mut pending: Vec<PathBuf> = plan.seeds.clone();
    let mut visited: FxHashSet<PathBuf> = FxHashSet::default();

    while !pending.is_empty() {
        let mut wave: Vec<(PathBuf, String, String)> = Vec::new();
        for abs in pending.drain(..) {
            if !visited.insert(abs.clone()) {
                continue;
            }
            let Some(rel) =
                normalize_rel_path(root, &abs).map_err(|e| ScanError::Setup(e.to_string()))?
            else {
                continue;
            };
            plan.ensure_file_context(&abs, filter)?;
            let pkg = workspace.package_rel_dir(&abs);
            wave.push((abs, rel, pkg));
        }
        if wave.is_empty() {
            break;
        }

        let extracted: Result<Vec<FileFacts>, ScanError> = wave
            .par_iter()
            .map(|(abs, rel, pkg)| extract_file(abs, rel, pkg, component_files))
            .collect();
        let extracted = extracted?;

        let mut next_wave: BTreeSet<PathBuf> = BTreeSet::new();
        for mut f in extracted {
            if let Some(finding) = f.component_file.take() {
                model.language_findings.push(*finding);
            }
            for imp in &f.imports {
                if let Some(target) =
                    resolve_specifier(&f.abs_path, &imp.specifier, plan, workspace)?
                    && !visited.contains(&target)
                    && accept_project_file(&target, root, is_explicit, filter, workspace)?
                {
                    next_wave.insert(target);
                }
            }
            facts_by_path.insert(f.abs_path.clone(), f);
        }
        pending.extend(next_wave);
    }

    let facts: Vec<FileFacts> = facts_by_path.into_values().collect();
    let path_to_idx: FxHashMap<PathBuf, usize> = facts
        .iter()
        .enumerate()
        .map(|(idx, f)| (f.abs_path.clone(), idx))
        .collect();

    let mut resolved_imports: Vec<Vec<ResolvedImport>> = vec![Vec::new(); facts.len()];
    for (idx, f) in facts.iter().enumerate() {
        for (spec_idx, imp) in f.imports.iter().enumerate() {
            if let Some(target_abs) =
                resolve_specifier(&f.abs_path, &imp.specifier, plan, workspace)?
            {
                if let Some(&target_idx) = path_to_idx.get(&target_abs) {
                    resolved_imports[idx].push(ResolvedImport {
                        spec_idx,
                        target_file: target_idx,
                    });
                }
                continue;
            }
            if is_external_or_asset(&imp.specifier, &f.abs_path, plan, workspace) {
                model.external_unresolved += 1;
            } else {
                model.unresolved_imports.push(UnresolvedImport {
                    file: f.rel_path.clone(),
                    line: imp.line,
                    specifier: imp.specifier.clone(),
                    reason: "internal TS/JS import did not resolve".to_string(),
                });
            }
        }
    }

    Ok((facts, resolved_imports))
}

fn map_resolver_result(
    res: Result<oxc_resolver::Resolution, oxc_resolver::ResolveError>,
) -> Result<Option<PathBuf>, ScanError> {
    match res {
        Ok(hit) => Ok(hit.path().canonicalize().ok()),
        Err(
            err @ (oxc_resolver::ResolveError::TsconfigNotFound(_)
            | oxc_resolver::ResolveError::TsconfigSelfReference(_)
            | oxc_resolver::ResolveError::TsconfigCircularExtend(_)
            | oxc_resolver::ResolveError::TsconfigLoadFailed { .. }),
        ) => Err(ScanError::Setup(err.to_string())),
        Err(_) => Ok(None),
    }
}

fn resolve_specifier(
    from_file: &Path,
    spec: &str,
    plan: &ProjectPlan,
    workspace: &Workspace,
) -> Result<Option<PathBuf>, ScanError> {
    if spec.contains('?') || is_asset_specifier(spec) || is_node_builtin(spec) {
        return Ok(None);
    }

    let primary_hit =
        map_resolver_result(plan.resolver_for(from_file).resolve_file(from_file, spec))?;

    if spec.starts_with('.') {
        let hit_is_built = primary_hit
            .as_ref()
            .is_some_and(|p| workspace.is_built_output_path(p));
        if primary_hit.is_none() || hit_is_built {
            let redirect = workspace.resolve_relative_built_output(spec, from_file);
            if redirect.is_some() || hit_is_built {
                return Ok(redirect);
            }
        }
        return Ok(primary_hit);
    }

    // Prefer workspace source redirect over compiled JS / node_modules output, and honor
    // explicit `exports` blocks when resolution falls through into that blocked package
    // (while preserving explicit tsconfig `paths` aliases targeting files outside that package).
    let primary_is_ts = primary_hit
        .as_ref()
        .is_some_and(|p| !is_in_node_modules(p) && is_ts_file_path(p));
    let mut blocked_pkg_dir: Option<PathBuf> = None;
    match workspace.resolve(spec, from_file) {
        WorkspaceResolve::Blocked(pkg_dir) => {
            blocked_pkg_dir = Some(pkg_dir);
        }
        WorkspaceResolve::Resolved(ws_hit) if !primary_is_ts => return Ok(Some(ws_hit)),
        WorkspaceResolve::Resolved(_) | WorkspaceResolve::NotFound => {}
    }

    if let Some(hit) = primary_hit {
        if blocked_pkg_dir
            .as_ref()
            .is_some_and(|pkg_dir| hit.starts_with(pkg_dir))
            || workspace.is_built_output_path(&hit)
        {
            return Ok(None);
        }
        return Ok(Some(hit));
    }

    // Borrowed aliases from co-listing or ancestor alias-bearing tsconfigs.
    for borrowed in plan.borrowed_resolvers_for(from_file) {
        if let Some(canon) = map_resolver_result(borrowed.resolve_file(from_file, spec))?
            && !is_in_node_modules(&canon)
            && blocked_pkg_dir
                .as_ref()
                .is_none_or(|pkg_dir| !canon.starts_with(pkg_dir))
            && is_admittable_ts_file(&canon.to_string_lossy())
        {
            return Ok(Some(canon));
        }
    }
    Ok(None)
}

fn is_in_node_modules(path: &Path) -> bool {
    path.components()
        .any(|c| c.as_os_str().to_str() == Some("node_modules"))
}

fn is_ts_file_path(path: &Path) -> bool {
    let s = path.to_string_lossy();
    !s.ends_with(".d.ts")
        && (s.ends_with(".ts") || s.ends_with(".tsx") || s.ends_with(".mts") || s.ends_with(".cts"))
}

fn is_asset_specifier(spec: &str) -> bool {
    let lower = spec.to_ascii_lowercase();
    ASSET_EXTS.iter().any(|ext| lower.ends_with(ext))
}

fn is_node_builtin(spec: &str) -> bool {
    if spec.starts_with("node:") || spec.starts_with("bun:") {
        return true;
    }
    let root = spec.split('/').next().unwrap_or(spec);
    NODE_BUILTINS.contains(&root)
}

fn is_external_or_asset(
    spec: &str,
    from_file: &Path,
    plan: &ProjectPlan,
    workspace: &Workspace,
) -> bool {
    if spec.contains('?') || is_asset_specifier(spec) || is_node_builtin(spec) {
        return true;
    }
    if spec.starts_with('.') || spec.starts_with('/') {
        return false;
    }
    if workspace.is_local_or_workspace_dep(spec, from_file) || plan.is_known_alias(spec) {
        return false;
    }
    if spec.starts_with('#')
        || spec.starts_with("@/")
        || spec.starts_with("~/")
        || spec.starts_with("$lib/")
        || spec.starts_with("src/")
    {
        return false;
    }
    true
}

fn populate_model_files_and_edges(
    facts: &[FileFacts],
    resolved_imports: &[Vec<ResolvedImport>],
    plan: &ProjectPlan,
    sym_index: &SymbolIndex<'_>,
    model: &mut Model,
) {
    let mut pkg_ids: FxHashMap<&str, PackageId> = FxHashMap::default();
    let mut node_ids: FxHashMap<String, NodeId> = FxHashMap::default();
    let mut file_ids = Vec::with_capacity(facts.len());

    for f in facts {
        let next_pkg = PackageId(u32::try_from(pkg_ids.len()).unwrap_or(0));
        let pkg_id = *pkg_ids.entry(f.package_dir.as_str()).or_insert(next_pkg);
        let fid = model.add_file(f.rel_path.clone(), Language::Ts, pkg_id, f.code_lines);
        file_ids.push(fid);

        let dir = dir_of(&f.rel_path).to_string();
        node_ids
            .entry(dir.clone())
            .or_insert_with(|| model.add_node(dir, Language::Ts, None));
    }

    for (from_idx, f) in facts.iter().enumerate() {
        let emit = plan.emit_flags_for(&f.abs_path);
        let keeps_imports = emit.verbatim_module_syntax || f.is_sfc || f.is_js;
        let keeps_const_enums = emit.isolated_modules || emit.preserve_const_enums || keeps_imports;
        let from_dir = dir_of(&f.rel_path);
        let from_node = node_ids[from_dir];

        for res in &resolved_imports[from_idx] {
            if res.target_file == from_idx {
                continue;
            }
            let imp = &f.imports[res.spec_idx];
            let kind = classify_edge_kind(
                from_idx,
                res.target_file,
                imp,
                emit.verbatim_module_syntax,
                keeps_imports,
                keeps_const_enums,
                emit.emit_decorator_metadata,
                f.has_angular_import,
                sym_index,
            );
            let to_dir = dir_of(&facts[res.target_file].rel_path);
            let to_node = node_ids[to_dir];
            model.add_edge(ImportEdge {
                from_file: file_ids[from_idx],
                to_file: file_ids[res.target_file],
                from_node,
                to_node,
                kind,
                line: imp.line,
            });
        }
    }
}

#[allow(
    clippy::too_many_arguments,
    reason = "edge kind classification mirrors TS emit rules"
)]
fn classify_edge_kind(
    from_idx: usize,
    target_idx: usize,
    imp: &ImportSpec,
    verbatim_module_syntax: bool,
    keeps_imports: bool,
    keeps_const_enums: bool,
    emit_decorator_metadata: bool,
    has_angular: bool,
    sym_index: &SymbolIndex<'_>,
) -> EdgeKind {
    if imp.is_type_only {
        return EdgeKind::TypeOnly;
    }
    let is_runtime = is_runtime_import_edge(
        from_idx,
        target_idx,
        imp,
        verbatim_module_syntax,
        keeps_imports,
        keeps_const_enums,
        emit_decorator_metadata,
        has_angular,
        sym_index,
    );
    if !is_runtime {
        return EdgeKind::TypeOnly;
    }
    if imp.is_reexport {
        return EdgeKind::ReExport;
    }
    if imp.is_side_effect_only && !imp.is_dynamic_require {
        return EdgeKind::SideEffect;
    }
    EdgeKind::Runtime
}

#[allow(
    clippy::too_many_arguments,
    reason = "runtime import edge check mirrors TS emit rules"
)]
fn is_runtime_import_edge(
    _from_idx: usize,
    target_idx: usize,
    imp: &ImportSpec,
    verbatim_module_syntax: bool,
    keeps_imports: bool,
    keeps_const_enums: bool,
    emit_decorator_metadata: bool,
    has_angular: bool,
    sym_index: &SymbolIndex<'_>,
) -> bool {
    if !imp.bindings.is_empty() && imp.bindings.iter().all(|b| b.is_type_only) {
        return verbatim_module_syntax && !imp.is_reexport;
    }
    if imp.is_side_effect_only || imp.is_dynamic_require || imp.is_export_all || keeps_imports {
        return true;
    }
    for binding in &imp.bindings {
        if binding.is_type_only {
            continue;
        }
        let target_decl = sym_index.resolve_export(target_idx, &binding.imported);
        let target_is_type_only_export = sym_index.facts[target_idx]
            .type_only_local_exports
            .contains(&binding.imported);
        let emits_value = if target_is_type_only_export {
            false
        } else {
            match &target_decl {
                Some((decl_file, decl_name)) => sym_index
                    .decl_kind(*decl_file, decl_name)
                    .is_none_or(|k| k.is_runtime_value(keeps_const_enums)),
                None => true,
            }
        };
        if imp.is_reexport {
            if emits_value {
                return true;
            }
            continue;
        }
        if binding.used_as_value && emits_value {
            return true;
        }
        if (emit_decorator_metadata || has_angular)
            && binding.used_in_decorator_metadata
            && let Some((decl_file, decl_name)) = target_decl
            && sym_index.decl_kind(decl_file, &decl_name) == Some(DeclKind::Class)
        {
            return true;
        }
    }
    false
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum TypeBinding {
    Internal(usize, String),
    InlineMembers(FxHashSet<String>),
    ExternalOrUnavailable,
    Unbound,
}

#[derive(Debug, Clone)]
struct BindingEdge {
    target_file: usize,
    imported_name: String,
    kind: BindingKind,
    is_type_only: bool,
}

struct SymbolIndex<'a> {
    facts: &'a [FileFacts],
    /// file_idx -> local_ident -> resolved import binding edge
    import_map: Vec<FxHashMap<String, BindingEdge>>,
    /// file_idx -> exported_name -> resolved named re-export binding edge
    reexport_map: Vec<FxHashMap<String, BindingEdge>>,
    /// file_idx -> list of `export * from` target file indices
    export_all_map: Vec<Vec<usize>>,
    /// file_idx -> local import names whose source did not resolve to an internal file
    external_import_locals: Vec<FxHashSet<String>>,
    /// file_idx -> explicit re-exported names whose source did not resolve to an internal file
    external_reexport_names: Vec<FxHashSet<String>>,
    /// file_idx -> whether the file contains `export * from '<external>'`
    has_external_export_all: Vec<bool>,
}

impl<'a> SymbolIndex<'a> {
    fn build(facts: &'a [FileFacts], resolved: &[Vec<ResolvedImport>]) -> Self {
        let n = facts.len();
        let mut import_map = vec![FxHashMap::default(); n];
        let mut reexport_map = vec![FxHashMap::default(); n];
        let mut export_all_map = vec![Vec::new(); n];
        let mut external_import_locals = vec![FxHashSet::default(); n];
        let mut external_reexport_names = vec![FxHashSet::default(); n];
        let mut has_external_export_all = vec![false; n];

        for (file_idx, list) in resolved.iter().enumerate() {
            let mut resolved_specs = FxHashSet::default();
            for res in list {
                resolved_specs.insert(res.spec_idx);
                record_resolved_import(
                    &facts[file_idx].imports[res.spec_idx],
                    res.target_file,
                    &mut import_map[file_idx],
                    &mut reexport_map[file_idx],
                    &mut export_all_map[file_idx],
                );
            }
            record_external_imports(
                &facts[file_idx].imports,
                &resolved_specs,
                &mut external_import_locals[file_idx],
                &mut external_reexport_names[file_idx],
                &mut has_external_export_all[file_idx],
            );
        }

        Self {
            facts,
            import_map,
            reexport_map,
            export_all_map,
            external_import_locals,
            external_reexport_names,
            has_external_export_all,
        }
    }

    fn resolve_local(&self, file_idx: usize, local_name: &str) -> Option<(usize, String)> {
        if self.facts[file_idx].local_decls.contains_key(local_name) {
            return Some((file_idx, local_name.to_string()));
        }
        let edge = self.import_map[file_idx].get(local_name)?;
        if edge.imported_name == "*" {
            return Some((edge.target_file, "*".to_string()));
        }
        self.resolve_export(edge.target_file, &edge.imported_name)
    }

    fn resolve_local_type(&self, file_idx: usize, local_name: &str) -> TypeBinding {
        if self.facts[file_idx].local_type_decls.contains(local_name) {
            return TypeBinding::Internal(file_idx, local_name.to_string());
        }
        if let Some(edge) = self.import_map[file_idx].get(local_name) {
            if edge.imported_name == "*" {
                return TypeBinding::Unbound;
            }
            return self.resolve_export_type(edge.target_file, &edge.imported_name);
        }
        if self.external_import_locals[file_idx].contains(local_name) {
            return TypeBinding::ExternalOrUnavailable;
        }
        TypeBinding::Unbound
    }

    fn resolve_intrinsic(&self, file_idx: usize, callee: &IntrinsicRef) -> Option<Intrinsic> {
        let mut visited: FxHashSet<(usize, bool, String)> = FxHashSet::default();
        match callee {
            IntrinsicRef::Direct(intrinsic) => Some(*intrinsic),
            IntrinsicRef::RootIdent(name) => {
                self.resolve_intrinsic_local(file_idx, name, &mut visited)
            }
            IntrinsicRef::NamespaceMember { local_ns, member } => {
                self.resolve_intrinsic_namespace_member(file_idx, local_ns, member, &mut visited)
            }
        }
    }

    fn resolve_intrinsic_local(
        &self,
        file_idx: usize,
        local_name: &str,
        visited: &mut FxHashSet<(usize, bool, String)>,
    ) -> Option<Intrinsic> {
        if !visited.insert((file_idx, false, local_name.to_string())) {
            return None;
        }
        if let Some(alias) = self.facts[file_idx]
            .magic_numbers
            .root_aliases
            .get(local_name)
        {
            return match alias {
                LocalIntrinsicAlias::Direct(intrinsic) => Some(*intrinsic),
                LocalIntrinsicAlias::RootIdent(rhs) => {
                    self.resolve_intrinsic_local(file_idx, rhs, visited)
                }
                LocalIntrinsicAlias::NamespaceMember { local_ns, member } => {
                    self.resolve_intrinsic_namespace_member(file_idx, local_ns, member, visited)
                }
            };
        }
        let edge = self.import_map[file_idx].get(local_name)?;
        if edge.is_type_only || edge.kind != BindingKind::Named || edge.imported_name == "default" {
            return None;
        }
        self.resolve_intrinsic_named_export(edge.target_file, &edge.imported_name, visited)
    }

    fn resolve_intrinsic_namespace_member(
        &self,
        file_idx: usize,
        local_ns: &str,
        member: &str,
        visited: &mut FxHashSet<(usize, bool, String)>,
    ) -> Option<Intrinsic> {
        let edge = self.import_map[file_idx].get(local_ns)?;
        if edge.is_type_only || edge.kind != BindingKind::Namespace {
            return None;
        }
        self.resolve_intrinsic_named_export(edge.target_file, member, visited)
    }

    fn resolve_intrinsic_named_export(
        &self,
        file_idx: usize,
        export_name: &str,
        visited: &mut FxHashSet<(usize, bool, String)>,
    ) -> Option<Intrinsic> {
        if export_name == "default" {
            return None;
        }
        if !visited.insert((file_idx, true, export_name.to_string())) {
            return None;
        }
        let f = &self.facts[file_idx];
        if f.type_only_local_exports.contains(export_name) {
            return None;
        }
        if let Some(local) = f.local_exports.get(export_name) {
            return self.resolve_intrinsic_local(file_idx, local, visited);
        }
        let edge = self.reexport_map[file_idx].get(export_name)?;
        if edge.is_type_only || edge.kind != BindingKind::Named || edge.imported_name == "default" {
            return None;
        }
        self.resolve_intrinsic_named_export(edge.target_file, &edge.imported_name, visited)
    }

    fn resolve_export(&self, file_idx: usize, export_name: &str) -> Option<(usize, String)> {
        let mut visited = FxHashSet::default();
        self.resolve_export_inner(file_idx, export_name, &mut visited)
    }

    fn resolve_export_type(&self, file_idx: usize, export_name: &str) -> TypeBinding {
        let mut visited = FxHashSet::default();
        self.resolve_export_type_inner(file_idx, export_name, &mut visited)
    }

    fn resolve_export_inner(
        &self,
        file_idx: usize,
        export_name: &str,
        visited: &mut FxHashSet<(usize, String)>,
    ) -> Option<(usize, String)> {
        if !visited.insert((file_idx, export_name.to_string())) {
            return None;
        }
        let f = &self.facts[file_idx];
        if export_name == "default"
            && let Some(hit) = self.resolve_default_export(file_idx, visited)
        {
            return Some(hit);
        }
        if let Some(local) = f.local_exports.get(export_name) {
            return self.resolve_exported_local(file_idx, local, visited);
        }
        if let Some(edge) = self.reexport_map[file_idx].get(export_name) {
            return self.resolve_export_inner(edge.target_file, &edge.imported_name, visited);
        }
        if export_name == "default" {
            return None;
        }
        for &star_target in &self.export_all_map[file_idx] {
            if let Some(hit) = self.resolve_export_inner(star_target, export_name, visited) {
                return Some(hit);
            }
        }
        None
    }

    fn resolve_default_export(
        &self,
        file_idx: usize,
        visited: &mut FxHashSet<(usize, String)>,
    ) -> Option<(usize, String)> {
        let f = &self.facts[file_idx];
        if let Some(local) = &f.default_export_local
            && let Some(hit) = self.resolve_exported_local(file_idx, local, visited)
        {
            return Some(hit);
        }
        if f.components.iter().any(|c| c.id == "default") {
            return Some((file_idx, "default".to_string()));
        }
        None
    }

    fn resolve_exported_local(
        &self,
        file_idx: usize,
        local: &str,
        visited: &mut FxHashSet<(usize, String)>,
    ) -> Option<(usize, String)> {
        if self.facts[file_idx].local_decls.contains_key(local) {
            return Some((file_idx, local.to_string()));
        }
        let edge = self.import_map[file_idx].get(local)?;
        self.resolve_export_inner(edge.target_file, &edge.imported_name, visited)
    }

    fn resolve_export_type_inner(
        &self,
        file_idx: usize,
        export_name: &str,
        visited: &mut FxHashSet<(usize, String)>,
    ) -> TypeBinding {
        if !visited.insert((file_idx, export_name.to_string())) {
            return TypeBinding::Unbound;
        }
        let f = &self.facts[file_idx];
        if export_name == "default"
            && let Some(default_exp) = &f.default_type_export
        {
            return self.resolve_default_type_export(file_idx, default_exp, visited);
        }
        if let Some(local) = f.local_exports.get(export_name) {
            return self.resolve_exported_local_type(file_idx, local, visited);
        }
        if let Some(edge) = self.reexport_map[file_idx].get(export_name) {
            if edge.imported_name == "*" {
                return TypeBinding::Unbound;
            }
            return self.resolve_export_type_inner(edge.target_file, &edge.imported_name, visited);
        }
        if self.external_reexport_names[file_idx].contains(export_name) {
            return TypeBinding::ExternalOrUnavailable;
        }
        if export_name == "default" {
            return TypeBinding::Unbound;
        }
        self.resolve_export_all_type(file_idx, export_name, visited)
    }

    fn resolve_default_type_export(
        &self,
        file_idx: usize,
        default_exp: &crate::facts::DefaultTypeExport,
        visited: &mut FxHashSet<(usize, String)>,
    ) -> TypeBinding {
        match default_exp {
            crate::facts::DefaultTypeExport::Local(local) => {
                self.resolve_exported_local_type(file_idx, local, visited)
            }
            crate::facts::DefaultTypeExport::AnonymousClass(members) => {
                TypeBinding::InlineMembers(members.clone())
            }
        }
    }

    fn resolve_exported_local_type(
        &self,
        file_idx: usize,
        local: &str,
        visited: &mut FxHashSet<(usize, String)>,
    ) -> TypeBinding {
        if self.facts[file_idx].local_type_decls.contains(local) {
            return TypeBinding::Internal(file_idx, local.to_string());
        }
        if let Some(edge) = self.import_map[file_idx].get(local) {
            if edge.imported_name == "*" {
                return TypeBinding::Unbound;
            }
            return self.resolve_export_type_inner(edge.target_file, &edge.imported_name, visited);
        }
        if self.external_import_locals[file_idx].contains(local) {
            return TypeBinding::ExternalOrUnavailable;
        }
        TypeBinding::Unbound
    }

    fn resolve_export_all_type(
        &self,
        file_idx: usize,
        export_name: &str,
        visited: &mut FxHashSet<(usize, String)>,
    ) -> TypeBinding {
        let mut saw_external = self.has_external_export_all[file_idx];
        for &star_target in &self.export_all_map[file_idx] {
            match self.resolve_export_type_inner(star_target, export_name, visited) {
                TypeBinding::Internal(df, dn) => return TypeBinding::Internal(df, dn),
                TypeBinding::InlineMembers(members) => return TypeBinding::InlineMembers(members),
                TypeBinding::ExternalOrUnavailable => saw_external = true,
                TypeBinding::Unbound => (),
            }
        }
        if saw_external {
            return TypeBinding::ExternalOrUnavailable;
        }
        TypeBinding::Unbound
    }

    fn decl_kind(&self, file_idx: usize, name: &str) -> Option<DeclKind> {
        self.facts[file_idx].local_decls.get(name).map(|d| d.kind)
    }

    fn find_class(&self, file_idx: usize, name: &str) -> Option<&ClassDeclInfo> {
        self.facts[file_idx].classes.iter().find(|c| c.name == name)
    }

    fn is_callback_interface(&self, file_idx: usize, name: &str) -> bool {
        let Some((df, dn)) = self.resolve_local(file_idx, name) else {
            return false;
        };
        self.facts[df]
            .interfaces
            .get(&dn)
            .is_some_and(|i| i.is_callback_only)
    }

    fn contract_members(&self, file_idx: usize, class: &ClassDeclInfo) -> FxHashSet<String> {
        let mut members = FxHashSet::default();
        let mut visited = FxHashSet::default();
        for name in class.implements.iter().chain(class.extends.iter()) {
            self.collect_contract_members(file_idx, name, &mut members, &mut visited);
        }
        members
    }

    fn collect_contract_members(
        &self,
        file_idx: usize,
        name: &str,
        out: &mut FxHashSet<String>,
        visited: &mut FxHashSet<(usize, String)>,
    ) {
        match self.resolve_local_type(file_idx, name) {
            TypeBinding::Internal(df, dn) => {
                self.collect_resolved_contract_members(df, &dn, out, visited);
            }
            TypeBinding::InlineMembers(members) => out.extend(members),
            TypeBinding::ExternalOrUnavailable | TypeBinding::Unbound => {}
        }
    }

    fn collect_resolved_contract_members(
        &self,
        df: usize,
        dn: &str,
        out: &mut FxHashSet<String>,
        visited: &mut FxHashSet<(usize, String)>,
    ) {
        if !visited.insert((df, dn.to_string())) {
            return;
        }
        if let Some(iface) = self.facts[df].interfaces.get(dn) {
            out.extend(iface.members.iter().cloned());
            for parent in &iface.extends {
                self.collect_contract_members(df, parent, out, visited);
            }
            for util in &iface.utilities {
                self.collect_utility_contract(df, util, out, visited);
            }
        }
        if let Some(cls) = self.find_class(df, dn) {
            collect_class_contract_members(cls, out);
        }
    }

    fn collect_utility_contract(
        &self,
        df: usize,
        util: &UtilityContractBranch,
        out: &mut FxHashSet<String>,
        visited: &mut FxHashSet<(usize, String)>,
    ) {
        match self.resolve_local_type(df, &util.name) {
            TypeBinding::Internal(target_file, target_name) => {
                self.collect_resolved_contract_members(target_file, &target_name, out, visited);
                return;
            }
            TypeBinding::InlineMembers(members) => {
                out.extend(members);
                return;
            }
            TypeBinding::ExternalOrUnavailable => return,
            TypeBinding::Unbound => {}
        }
        out.extend(util.members.iter().cloned());
        for parent in &util.extends {
            self.collect_contract_members(df, parent, out, visited);
        }
        for nested in &util.utilities {
            self.collect_utility_contract(df, nested, out, visited);
        }
    }
}

fn collect_class_contract_members(cls: &ClassDeclInfo, out: &mut FxHashSet<String>) {
    out.extend(cls.public_mutable_fields.iter().map(|f| f.name.clone()));
    out.extend(
        cls.method_forwards
            .iter()
            .filter_map(|m| m.method_name.clone()),
    );
}

fn record_resolved_import(
    imp: &crate::facts::ImportSpec,
    target_file: usize,
    import_map: &mut FxHashMap<String, BindingEdge>,
    reexport_map: &mut FxHashMap<String, BindingEdge>,
    export_all: &mut Vec<usize>,
) {
    if imp.is_export_all {
        export_all.push(target_file);
        return;
    }
    for b in &imp.bindings {
        let edge = BindingEdge {
            target_file,
            imported_name: b.imported.clone(),
            kind: b.kind,
            is_type_only: imp.is_type_only || b.is_type_only,
        };
        if imp.is_reexport {
            reexport_map.insert(b.local.clone(), edge);
        } else {
            import_map.insert(b.local.clone(), edge);
        }
    }
}

fn record_external_imports(
    imports: &[crate::facts::ImportSpec],
    resolved_specs: &FxHashSet<usize>,
    external_import_locals: &mut FxHashSet<String>,
    external_reexport_names: &mut FxHashSet<String>,
    has_external_export_all: &mut bool,
) {
    for (spec_idx, imp) in imports.iter().enumerate() {
        if resolved_specs.contains(&spec_idx) {
            continue;
        }
        if imp.is_export_all {
            *has_external_export_all = true;
            continue;
        }
        let target = if imp.is_reexport {
            &mut *external_reexport_names
        } else {
            &mut *external_import_locals
        };
        target.extend(
            imp.bindings
                .iter()
                .filter(|b| b.imported != "*")
                .map(|b| b.local.clone()),
        );
    }
}

type ClassKey = (usize, String);
type TangleRefMap = BTreeMap<ClassKey, BTreeMap<ClassKey, (u32, bool)>>;
type PropKey = (ClassKey, String);
type PropPassList = Vec<(ClassKey, String, u32)>;
type DrilledMap = FxHashMap<PropKey, PropPassList>;
type DupTypeGroupKey = (String, String, String);
type DupTypeGroups = BTreeMap<DupTypeGroupKey, BTreeMap<String, (u32, u32)>>;

fn rule_tangles(facts: &[FileFacts], sym: &SymbolIndex<'_>) -> Vec<Finding> {
    // `(from_file, from_class) -> (to_file, to_class) -> (first_line, has_non_wiring_ref)`
    let mut refs: TangleRefMap = BTreeMap::new();

    for (file_idx, f) in facts.iter().enumerate() {
        for site in &f.class_refs {
            let Some((to_file, to_name)) = sym.resolve_local(file_idx, &site.target_ident) else {
                continue;
            };
            if to_file == file_idx || sym.find_class(to_file, &to_name).is_none() {
                continue;
            }
            let from_key = (file_idx, site.from_class.clone());
            let to_key = (to_file, to_name);
            let entry = refs
                .entry(from_key)
                .or_default()
                .entry(to_key)
                .or_insert((site.line, false));
            if site.line < entry.0 {
                entry.0 = site.line;
            }
            if site.kind == ClassRefKind::Value {
                entry.1 = true;
            }
        }
    }

    let is_inert = |file_idx: usize, name: &str| {
        sym.find_class(file_idx, name)
            .is_some_and(|c| c.is_data || c.methods == 0)
    };

    let mut seen: FxHashSet<String> = FxHashSet::default();
    let mut out = Vec::new();

    for (a, targets) in &refs {
        for (b, &(line_a, non_wiring_a)) in targets {
            let Some(&(line_b, non_wiring_b)) = refs.get(b).and_then(|m| m.get(a)) else {
                continue;
            };
            if is_inert(a.0, &a.1) && is_inert(b.0, &b.1) {
                continue;
            }
            // Exclude unidirectional static construction/registration wiring.
            if !non_wiring_a || !non_wiring_b {
                continue;
            }
            let id_a = format!("{}#{}", facts[a.0].rel_path, a.1);
            let id_b = format!("{}#{}", facts[b.0].rel_path, b.1);
            let mut pair = [id_a.clone(), id_b.clone()];
            pair.sort();
            let key = format!("{} ~ {}", pair[0], pair[1]);
            if !seen.insert(key.clone()) {
                continue;
            }
            out.push(Finding {
                rule: "tangle".to_string(),
                language: Language::Ts,
                key,
                measure: 1,
                unit: "pair".to_string(),
                title: format!("`{}` and `{}` know each other", a.1, b.1),
                at: format!("{}:{line_a}", facts[a.0].rel_path),
                notes: vec![
                    format!("{}:{line_a}: {} uses {}", facts[a.0].rel_path, a.1, b.1),
                    format!("{}:{line_b}: {} uses {}", facts[b.0].rel_path, b.1, a.1),
                ],
                body: vec![format!(
                    "{} ({}) ◀━━▶ {} ({})",
                    a.1, facts[a.0].rel_path, b.1, facts[b.0].rel_path
                )],
            });
        }
    }
    out
}

fn rule_field_leaks(facts: &[FileFacts], sym: &SymbolIndex<'_>, config: &Config) -> Vec<Finding> {
    let min_users = usize::try_from(config.rule_limit("field-leak", "minUsers")).unwrap_or(1);
    // (owner_file, class_name, field_name) -> (writer_rel_path -> min_line)
    let mut writes: BTreeMap<(usize, String, String), BTreeMap<String, u32>> = BTreeMap::new();

    for (file_idx, f) in facts.iter().enumerate() {
        for site in &f.field_mutations {
            let resolved_owner = match &site.receiver {
                ReceiverHint::Type(ty) => sym.resolve_local(file_idx, ty),
                ReceiverHint::Factory(fn_ident) => {
                    sym.resolve_local(file_idx, fn_ident)
                        .and_then(|(fn_file, fn_name)| {
                            let ret_ty = facts[fn_file].fn_return_types.get(&fn_name)?;
                            sym.resolve_local(fn_file, ret_ty)
                        })
                }
            };
            let Some((owner_file, owner_class)) = resolved_owner else {
                continue;
            };
            if owner_file == file_idx {
                continue;
            }
            let Some(cls) = sym.find_class(owner_file, &owner_class) else {
                continue;
            };
            if cls.methods == 0 {
                continue;
            }
            let Some(field) = cls
                .public_mutable_fields
                .iter()
                .find(|fld| fld.name == site.field_name)
            else {
                continue;
            };
            if field.is_callable_type {
                continue;
            }
            if let Some(ty) = &field.type_name
                && sym.is_callback_interface(owner_file, ty)
            {
                continue;
            }
            if site.via_collection_mutator && !field.is_collection_type {
                continue;
            }
            let contracts = sym.contract_members(owner_file, cls);
            if contracts.contains(&field.name) {
                continue;
            }
            let entry = writes
                .entry((owner_file, owner_class, field.name.clone()))
                .or_default()
                .entry(f.rel_path.clone())
                .or_insert(site.line);
            if site.line < *entry {
                *entry = site.line;
            }
        }
    }

    let mut out = Vec::new();
    for ((owner_file, class_name, field_name), users) in writes {
        if users.len() < min_users {
            continue;
        }
        let Some(cls) = sym.find_class(owner_file, &class_name) else {
            continue;
        };
        let field_line = cls
            .public_mutable_fields
            .iter()
            .find(|f| f.name == field_name)
            .map(|f| f.line)
            .unwrap_or(cls.line);
        let modules: BTreeSet<&str> = users.keys().map(|p| dir_of(p)).collect();
        let owner_rel = &facts[owner_file].rel_path;

        out.push(Finding {
            rule: "field-leak".to_string(),
            language: Language::Ts,
            key: format!("{owner_rel}#{class_name}.{field_name}"),
            measure: u32::try_from(users.len()).unwrap_or(1),
            unit: "files".to_string(),
            title: format!(
                "`{class_name}.{field_name}` is changed outside `{class_name}`: {} in {}",
                plural(users.len(), "file", "files"),
                plural(modules.len(), "module", "modules")
            ),
            at: format!("{owner_rel}:{field_line}"),
            notes: users
                .iter()
                .take(8)
                .map(|(f, line)| format!("{f}:{line}"))
                .collect(),
            body: vec![format!(
                "{class_name}.{field_name} ◀━ {}",
                modules.into_iter().collect::<Vec<_>>().join(", ")
            )],
        });
    }
    out
}

fn rule_shared_state(facts: &[FileFacts], sym: &SymbolIndex<'_>, config: &Config) -> Vec<Finding> {
    let min_writers = usize::try_from(config.rule_limit("shared-state", "minWriters")).unwrap_or(2);
    let mut writers: BTreeMap<(usize, String), BTreeMap<String, u32>> = BTreeMap::new();

    for (file_idx, f) in facts.iter().enumerate() {
        for site in &f.state_mutations {
            let Some((decl_file, decl_name)) = sym.resolve_local(file_idx, &site.state_ident)
            else {
                continue;
            };
            if decl_file == file_idx || !facts[decl_file].is_module {
                continue;
            }
            let Some(state) = facts[decl_file].module_states.get(&decl_name) else {
                continue;
            };
            if site.via_collection_mutator && !state.is_collection {
                continue;
            }
            let entry = writers
                .entry((decl_file, decl_name))
                .or_default()
                .entry(f.rel_path.clone())
                .or_insert(site.line);
            if site.line < *entry {
                *entry = site.line;
            }
        }
    }

    let mut out = Vec::new();
    for ((decl_file, name), file_writers) in writers {
        if file_writers.len() < min_writers {
            continue;
        }
        let decl = &facts[decl_file].module_states[&name];
        let decl_rel = &facts[decl_file].rel_path;
        let mut body = Vec::new();
        if file_writers.len() > 8 {
            body.push(format!("and {} more writers", file_writers.len() - 8));
        }
        out.push(Finding {
            rule: "shared-state".to_string(),
            language: Language::Ts,
            key: format!("{decl_rel}#{name}"),
            measure: u32::try_from(file_writers.len()).unwrap_or(1),
            unit: "files".to_string(),
            title: format!(
                "`{name}` is module state that {}",
                plural(
                    file_writers.len(),
                    "other file changes",
                    "other files change"
                )
            ),
            at: format!("{decl_rel}:{}", decl.line),
            notes: file_writers
                .iter()
                .take(8)
                .map(|(file, line)| format!("{file}:{line}: writes to {name}"))
                .collect(),
            body,
        });
    }
    out
}

fn rule_shallow_modules(
    facts: &[FileFacts],
    sym: &SymbolIndex<'_>,
    config: &Config,
) -> Vec<Finding> {
    let min_forwards =
        usize::try_from(config.rule_limit("shallow-module", "minForwards")).unwrap_or(3);
    let mut out = Vec::new();

    for (file_idx, f) in facts.iter().enumerate() {
        let mut accepted: Vec<(String, u32, String)> = Vec::new();

        // Top-level functions: report when at least half pass through.
        let passing_top: Vec<(String, u32, String)> = f
            .top_level_forwards
            .iter()
            .filter(|fwd| !fwd.is_framework_entry)
            .filter_map(|fwd| {
                let target_rel = resolve_forward_home(file_idx, fwd, None, sym, facts)?;
                Some((
                    fwd.name.clone(),
                    fwd.line,
                    format!("{} ({target_rel})", fwd.callee_text),
                ))
            })
            .collect();
        if passing_top.len() * 2 >= f.top_level_fn_count as usize {
            accepted.extend(passing_top);
        }

        // Class methods: exclude contract methods; require >=50%, or 100% if self-made via `new`.
        for cls in &f.classes {
            let contracts = sym.contract_members(file_idx, cls);
            let passing_cls: Vec<(&ForwardCandidate, String)> = cls
                .method_forwards
                .iter()
                .filter(|fwd| {
                    !fwd.is_framework_entry
                        && fwd
                            .method_name
                            .as_ref()
                            .is_none_or(|m| !contracts.contains(m))
                })
                .filter_map(|fwd| {
                    let target_rel = resolve_forward_home(file_idx, fwd, Some(cls), sym, facts)?;
                    Some((fwd, target_rel))
                })
                .collect();
            let any_self_made = passing_cls.iter().any(|(fwd, _)| fwd.self_made_new);
            let qualifies = if any_self_made {
                passing_cls.len() == cls.open_method_count as usize
            } else {
                passing_cls.len() * 2 >= cls.open_method_count as usize
            };
            if qualifies {
                for (fwd, target_rel) in passing_cls {
                    accepted.push((
                        fwd.name.clone(),
                        fwd.line,
                        format!("{} ({target_rel})", fwd.callee_text),
                    ));
                }
            }
        }

        if accepted.len() < min_forwards {
            continue;
        }
        let first_line = accepted[0].1;
        out.push(Finding {
            rule: "shallow-module".to_string(),
            language: Language::Ts,
            key: f.rel_path.clone(),
            measure: u32::try_from(accepted.len()).unwrap_or(1),
            unit: "forwards".to_string(),
            title: format!(
                "`{}` has {} that only pass their arguments on",
                f.rel_path,
                plural(accepted.len(), "function", "functions")
            ),
            at: format!("{}:{first_line}", f.rel_path),
            notes: accepted
                .iter()
                .take(8)
                .map(|(name, line, target)| format!("{}:{line}: {name} ━▶ {target}", f.rel_path))
                .collect(),
            body: vec!["each one adds a name to learn and hides nothing".to_string()],
        });
    }
    out
}

fn resolve_forward_home(
    file_idx: usize,
    fwd: &ForwardCandidate,
    cls: Option<&ClassDeclInfo>,
    sym: &SymbolIndex<'_>,
    facts: &[FileFacts],
) -> Option<String> {
    if let Some(field) = &fwd.this_field {
        let ty = cls?.field_types.get(field)?;
        let (target_file, _) = sym.resolve_local(file_idx, ty)?;
        if target_file == file_idx {
            return None;
        }
        return Some(facts[target_file].rel_path.clone());
    }
    let (target_file, _) = sym.resolve_local(file_idx, &fwd.callee_root)?;
    if target_file == file_idx {
        return None;
    }
    Some(facts[target_file].rel_path.clone())
}

fn rule_wide_injections(
    facts: &[FileFacts],
    sym: &SymbolIndex<'_>,
    config: &Config,
) -> Vec<Finding> {
    let max = usize::try_from(config.rule_limit("wide-injection", "max")).unwrap_or(9);
    let mut out = Vec::new();

    for (file_idx, f) in facts.iter().enumerate() {
        for cls in &f.classes {
            let mut deps: Vec<String> = Vec::new();
            for p in &cls.ctor_params {
                if is_collaborator_param(file_idx, p, cls.is_injected_class, sym) {
                    deps.push(p.type_name.clone().unwrap_or_else(|| p.name.clone()));
                }
            }
            for ic in &cls.inject_calls {
                if is_collaborator_inject(file_idx, ic, sym) {
                    deps.push(ic.display.clone());
                }
            }
            if deps.len() <= max {
                continue;
            }
            let line = cls.ctor_line.unwrap_or(cls.line);
            out.push(Finding {
                rule: "wide-injection".to_string(),
                language: Language::Ts,
                key: format!("{}#{}", f.rel_path, cls.name),
                measure: u32::try_from(deps.len()).unwrap_or(1),
                unit: "collaborators".to_string(),
                title: format!(
                    "`{}` depends on {} collaborators, more than {max}",
                    cls.name,
                    deps.len()
                ),
                at: format!("{}:{line}", f.rel_path),
                notes: Vec::new(),
                body: vec![format!("{} ━▶ {}", cls.name, deps.join(", "))],
            });
        }
    }
    out
}

fn is_collaborator_param(
    file_idx: usize,
    p: &CtorParamInfo,
    injected: bool,
    sym: &SymbolIndex<'_>,
) -> bool {
    let Some(ty) = &p.type_name else {
        return injected && (p.is_decorated || p.is_object_type_literal);
    };
    if STDLIB_TYPES.contains(&ty.as_str()) {
        return false;
    }
    if let Some((df, dn)) = sym.resolve_local(file_idx, ty) {
        if let Some(target_cls) = sym.find_class(df, &dn) {
            return injected || target_cls.methods > 0;
        }
        return injected
            && matches!(
                sym.decl_kind(df, &dn),
                Some(DeclKind::Interface | DeclKind::TypeAlias)
            );
    }
    injected
}

fn is_collaborator_inject(file_idx: usize, ic: &InjectCallInfo, sym: &SymbolIndex<'_>) -> bool {
    let Some(tok) = &ic.token_name else {
        return false;
    };
    if let Some((df, dn)) = sym.resolve_local(file_idx, tok) {
        return sym.find_class(df, &dn).is_some();
    }
    // Unknown PascalCase token (e.g. external service without installed deps).
    let mut chars = tok.chars();
    chars.next().is_some_and(|c| c.is_ascii_uppercase())
        && chars.next().is_some_and(|c| c.is_ascii_lowercase())
}

fn rule_forward_refs(facts: &[FileFacts], sym: &SymbolIndex<'_>) -> Vec<Finding> {
    let mut seen: FxHashSet<String> = FxHashSet::default();
    let mut out = Vec::new();
    for (file_idx, f) in facts.iter().enumerate() {
        for site in &f.forward_refs {
            if let Some(ident) = &site.target_ident
                && let Some((df, _)) = sym.resolve_local(file_idx, ident)
                && df == file_idx
            {
                continue;
            }
            let key = format!("{}#{}->{}", f.rel_path, site.owner, site.target_name);
            if !seen.insert(key.clone()) {
                continue;
            }
            out.push(Finding {
                rule: "forward-ref".to_string(),
                language: Language::Ts,
                key,
                measure: 1,
                unit: "occurrences".to_string(),
                title: format!(
                    "`{}` reaches `{}` through forwardRef: the reference is deferred because the two cannot be loaded in order",
                    site.owner, site.target_name
                ),
                at: format!("{}:{}", f.rel_path, site.line),
                notes: Vec::new(),
                body: vec![format!("{} ◀━━▶ {}", site.owner, site.target_name)],
            });
        }
    }
    out
}

fn rule_prop_drilling(facts: &[FileFacts], sym: &SymbolIndex<'_>, config: &Config) -> Vec<Finding> {
    let min_hops =
        usize::try_from(config.rule_limit("prop-drilling", "minComponents")).unwrap_or(3);
    // Component key = (file_idx, comp_id)
    let mut comp_map: BTreeMap<(usize, String), &ComponentDeclInfo> = BTreeMap::new();
    for (file_idx, f) in facts.iter().enumerate() {
        for comp in &f.components {
            comp_map.insert((file_idx, comp.id.clone()), comp);
        }
    }

    let resolve_child = |file_idx: usize, tag: &str| -> Option<(usize, String)> {
        if let Some(local) = facts[file_idx].component_wrappers.get(tag)
            && comp_map.contains_key(&(file_idx, local.clone()))
        {
            return Some((file_idx, local.clone()));
        }
        if comp_map.contains_key(&(file_idx, tag.to_string())) {
            return Some((file_idx, tag.to_string()));
        }
        let (df, dn) = sym.resolve_local(file_idx, tag)?;
        if comp_map.contains_key(&(df, dn.clone())) {
            return Some((df, dn));
        }
        if let Some(inner) = facts[df].component_wrappers.get(&dn)
            && comp_map.contains_key(&(df, inner.clone()))
        {
            return Some((df, inner.clone()));
        }
        None
    };

    // Build resolved pass-through edges for drilled props (`!used && !passes.is_empty()`).
    let mut drilled: DrilledMap = FxHashMap::default();
    let mut continued: FxHashSet<PropKey> = FxHashSet::default();

    for (&(file_idx, ref comp_id), comp) in &comp_map {
        for (prop, usage) in &comp.props {
            if usage.used || usage.passes.is_empty() {
                continue;
            }
            let mut resolved_passes = Vec::new();
            for p in &usage.passes {
                if let Some(child_key) = resolve_child(file_idx, &p.child_tag) {
                    resolved_passes.push((child_key, p.attr.clone(), p.line));
                }
            }
            if !resolved_passes.is_empty() {
                drilled.insert(((file_idx, comp_id.clone()), prop.clone()), resolved_passes);
            }
        }
    }

    for passes in drilled.values() {
        for (child, attr, _) in passes {
            if drilled.contains_key(&(child.clone(), attr.clone())) {
                continued.insert((child.clone(), attr.clone()));
            }
        }
    }

    #[derive(Clone)]
    struct Hop {
        comp: (usize, String),
        prop: String,
        line: u32,
        to: (usize, String),
    }

    fn longest_cross_file_chain(
        comp: &ClassKey,
        prop: &str,
        start_file: usize,
        has_crossed: bool,
        drilled: &DrilledMap,
        seen: &mut FxHashSet<PropKey>,
    ) -> Option<Vec<Hop>> {
        let key = (comp.clone(), prop.to_string());
        let Some(passes) = drilled.get(&key) else {
            return has_crossed.then(Vec::new);
        };
        if !seen.insert(key.clone()) {
            return has_crossed.then(Vec::new);
        }
        let mut best: Option<Vec<Hop>> = None;
        for p in passes {
            let next_crossed = has_crossed || p.0.0 != start_file;
            let Some(rest) =
                longest_cross_file_chain(&p.0, &p.1, start_file, next_crossed, drilled, seen)
            else {
                continue;
            };
            let candidate_len = 1 + rest.len();
            if best.as_ref().is_none_or(|b| candidate_len > b.len()) {
                let mut chain = Vec::with_capacity(candidate_len);
                chain.push(Hop {
                    comp: comp.clone(),
                    prop: prop.to_string(),
                    line: p.2,
                    to: p.0.clone(),
                });
                chain.extend(rest);
                best = Some(chain);
            }
        }
        seen.remove(&key);
        best
    }

    let mut out = Vec::new();
    let mut path_groups: BTreeMap<String, Vec<usize>> = BTreeMap::new();

    for (&(file_idx, ref comp_id), comp) in &comp_map {
        let mut prop_names: Vec<&String> = comp.props.keys().collect();
        prop_names.sort();
        for prop in prop_names {
            let start_key = ((file_idx, comp_id.clone()), prop.clone());
            if !drilled.contains_key(&start_key) || continued.contains(&start_key) {
                continue;
            }
            let mut seen = FxHashSet::default();
            let Some(chain) = longest_cross_file_chain(
                &(file_idx, comp_id.clone()),
                prop,
                file_idx,
                false,
                &drilled,
                &mut seen,
            ) else {
                continue;
            };
            if chain.len() < min_hops {
                continue;
            }
            let end = &chain.last().expect("non-empty chain").to;

            let mut names: Vec<String> = chain
                .iter()
                .map(|h| comp_map[&h.comp].name.clone())
                .collect();
            names.push(
                comp_map
                    .get(end)
                    .map(|c| c.name.clone())
                    .unwrap_or_else(|| end.1.clone()),
            );

            let mut folders: BTreeSet<&str> = chain
                .iter()
                .map(|h| dir_of(&facts[h.comp.0].rel_path))
                .collect();
            folders.insert(dir_of(&facts[end.0].rel_path));

            let mut body = vec![names.join(" ━▶ ")];
            if folders.len() > 1 {
                body.push(format!(
                    "crosses {} folders: {}",
                    folders.len(),
                    folders.into_iter().collect::<Vec<_>>().join(", ")
                ));
            }

            let idx = out.len();
            let path_sig = format!(
                "{} -> {}#{}",
                chain
                    .iter()
                    .map(|h| format!("{}#{}", facts[h.comp.0].rel_path, h.comp.1))
                    .collect::<Vec<_>>()
                    .join(" "),
                facts[end.0].rel_path,
                end.1
            );
            path_groups.entry(path_sig).or_default().push(idx);

            out.push(Finding {
                rule: "prop-drilling".to_string(),
                language: Language::Ts,
                key: format!("{}#{}.{}", facts[file_idx].rel_path, comp_id, prop),
                measure: u32::try_from(chain.len()).unwrap_or(1),
                unit: "hops".to_string(),
                title: format!(
                    "`{prop}` passes through {} that never use it",
                    plural(chain.len(), "component", "components")
                ),
                at: format!("{}:{}", facts[file_idx].rel_path, chain[0].line),
                notes: chain
                    .iter()
                    .map(|h| {
                        format!(
                            "{}:{}: {} only hands `{}` down",
                            facts[h.comp.0].rel_path, h.line, comp_map[&h.comp].name, h.prop
                        )
                    })
                    .collect(),
                body,
            });
        }
    }

    for indices in path_groups.values() {
        if indices.len() < 2 {
            continue;
        }
        let msg = format!(
            "{} take this path: one fix removes all of them",
            plural(indices.len(), "prop", "props")
        );
        for &idx in indices {
            out[idx].body.push(msg.clone());
        }
    }
    out
}

fn rule_wide_components(facts: &[FileFacts], config: &Config) -> Vec<Finding> {
    let max = config.rule_limit("wide-component", "max");
    let mut seen: FxHashSet<String> = FxHashSet::default();
    let mut out = Vec::new();
    for f in facts {
        for h in &f.hooks {
            let total = h.state + h.effects;
            if total <= max {
                continue;
            }
            let key = format!("{}#{}", f.rel_path, h.name);
            if !seen.insert(key.clone()) {
                continue;
            }
            out.push(Finding {
                rule: "wide-component".to_string(),
                language: Language::Ts,
                key,
                measure: total,
                unit: "hooks".to_string(),
                title: format!(
                    "`{}` holds {} of state and {}, more than {max} together",
                    h.name,
                    plural(h.state as usize, "piece", "pieces"),
                    plural(h.effects as usize, "effect", "effects")
                ),
                at: format!("{}:{}", f.rel_path, h.line),
                notes: Vec::new(),
                body: Vec::new(),
            });
        }
    }
    out
}

fn rule_duplicate_types(facts: &[FileFacts], config: &Config) -> Vec<Finding> {
    let min_members = config.rule_limit("duplicate-type", "minMembers");
    // `(pkg, name, shape) -> (rel_path -> line)`
    let mut groups: DupTypeGroups = BTreeMap::new();

    for f in facts {
        let wrapped = format!("/{}", f.rel_path);
        if wrapped.contains("/migration/") || wrapped.contains("/migrations/") {
            continue;
        }
        for ts in &f.type_shapes {
            if ts.member_count < min_members {
                continue;
            }
            groups
                .entry((f.package_dir.clone(), ts.name.clone(), ts.shape.clone()))
                .or_default()
                .entry(f.rel_path.clone())
                .or_insert((ts.line, ts.member_count));
        }
    }

    let mut out = Vec::new();
    let mut used_keys: FxHashSet<String> = FxHashSet::default();
    for ((pkg, name, shape), copies) in groups {
        let unversioned: FxHashSet<String> = copies
            .keys()
            .map(|rel| normalize_version_folder(rel))
            .collect();
        if unversioned.len() < 2 {
            continue;
        }
        let first_file = copies.keys().next().expect("at least 2 copies");
        let (first_line, member_count) = copies[first_file];
        let hash = fnv1a_64_hex(&shape);
        let base_key = format!("{pkg}#{name}#{hash}");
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
            language: Language::Ts,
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

fn normalize_version_folder(rel: &str) -> String {
    rel.split('/')
        .map(|seg| {
            let is_ver = seg
                .strip_prefix('v')
                .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()));
            if is_ver { "v" } else { seg }
        })
        .collect::<Vec<_>>()
        .join("/")
}

fn rule_scattered_string_domains(facts: &[FileFacts]) -> Vec<Finding> {
    type PerFileStats<'a> = BTreeMap<&'a str, (u32, u32)>;
    let mut pkg_evidenced: BTreeMap<&str, FxHashSet<&str>> = BTreeMap::new();
    let mut pkg_literals: BTreeMap<&str, BTreeMap<&str, PerFileStats<'_>>> = BTreeMap::new();

    for file in facts {
        let pkg = file.package_dir.as_str();
        let ev = pkg_evidenced.entry(pkg).or_default();
        for lit in &file.string_domains.cluster_evidenced {
            ev.insert(lit.as_str());
        }
        let by_lit = pkg_literals.entry(pkg).or_default();
        for disc in &file.string_domains.discriminators {
            let entry = by_lit
                .entry(disc.value.as_str())
                .or_default()
                .entry(file.rel_path.as_str())
                .or_insert((disc.line, 0));
            if disc.line < entry.0 {
                entry.0 = disc.line;
            }
            entry.1 += 1;
        }
    }

    let mut out = Vec::new();
    for (pkg, by_lit) in pkg_literals {
        let Some(evidenced) = pkg_evidenced.get(pkg) else {
            continue;
        };
        for (val, per_file) in by_lit {
            if !evidenced.contains(val) || per_file.len() < 2 {
                continue;
            }
            let total_sites: u32 = per_file.values().map(|(_, count)| *count).sum();
            let first_file = per_file.keys().next().expect("at least 2 files");
            let (first_line, _) = per_file[first_file];
            let mut body = Vec::new();
            if per_file.len() > 8 {
                body.push(format!("and {} more files", per_file.len() - 8));
            }
            let raw_key = format!("{}::{}", escape_key_atom(pkg), escape_key_atom(val));
            out.push(Finding {
                rule: "scattered-string-domain".to_string(),
                language: Language::Ts,
                key: scoped_key(Language::Ts, "", raw_key),
                measure: total_sites,
                unit: "sites".to_string(),
                title: format!(
                    "`\"{val}\"` is compared across {} in `{pkg}` ({})",
                    plural(per_file.len(), "file", "files"),
                    plural(total_sites as usize, "site", "sites")
                ),
                at: format!("{first_file}:{first_line}"),
                notes: per_file
                    .iter()
                    .take(8)
                    .map(|(file, (line, count))| {
                        format!(
                            "{file}:{line}: compares \"{val}\" ({})",
                            plural(*count as usize, "site", "sites")
                        )
                    })
                    .collect(),
                body,
            });
        }
    }
    out
}

fn rule_magic_atomic_literals(facts: &[FileFacts], sym_index: &SymbolIndex<'_>) -> Vec<Finding> {
    let mut out = Vec::new();
    for (file_idx, file) in facts.iter().enumerate() {
        let mut by_span: SitesBySpan = BTreeMap::new();
        for cand in &file.magic_numbers.atomic_candidates {
            let Some(Intrinsic::Atomics(method)) =
                sym_index.resolve_intrinsic(file_idx, &cand.callee)
            else {
                continue;
            };
            let eligible = match cand.kind {
                AtomicsSiteKind::SlotIndex => true,
                AtomicsSiteKind::ValueArg(arg_idx) => {
                    method.value_arg_positions().contains(&arg_idx)
                }
                AtomicsSiteKind::ReturnCompare => method.is_return_cmp_eligible(),
            };
            if !eligible {
                continue;
            }
            let detail = match cand.kind {
                AtomicsSiteKind::SlotIndex => {
                    format!("Atomics.{} index {}", method.as_str(), cand.raw)
                }
                AtomicsSiteKind::ValueArg(_) => {
                    format!("Atomics.{} value {}", method.as_str(), cand.raw)
                }
                AtomicsSiteKind::ReturnCompare => {
                    format!("Atomics.{} compared to {}", method.as_str(), cand.raw)
                }
            };
            by_span.entry(cand.span).or_insert((cand.line, detail));
        }
        out.extend(per_file_sites_finding(
            "magic-atomic-literal",
            &file.rel_path,
            &by_span,
            "uses raw numeric literals in Atomics operations",
        ));
    }
    out
}

/// A literal site's line and note detail, keyed by its span so a literal reached from two
/// contexts counts once.
type SitesBySpan = BTreeMap<(u32, u32), (u32, String)>;

fn per_file_sites_finding(
    rule: &str,
    rel_path: &str,
    by_span: &SitesBySpan,
    what: &str,
) -> Option<Finding> {
    const MAX_NOTES: usize = 8;
    if by_span.is_empty() {
        return None;
    }
    let total = u32::try_from(by_span.len()).expect("site count fits in u32");
    let mut sorted: Vec<(u32, &str)> = by_span.values().map(|(l, d)| (*l, d.as_str())).collect();
    sorted.sort_by_key(|(l, _)| *l);
    let first_line = sorted.first().map_or(1, |(l, _)| *l);
    let notes: Vec<String> = sorted
        .iter()
        .take(MAX_NOTES)
        .map(|(line, detail)| format!("{rel_path}:{line}: raw literal in {detail}"))
        .collect();
    let mut body = Vec::new();
    if sorted.len() > MAX_NOTES {
        body.push(format!("and {} more sites", sorted.len() - MAX_NOTES));
    }
    Some(Finding {
        rule: rule.to_string(),
        language: Language::Ts,
        key: scoped_key(Language::Ts, "", rel_path.to_string()),
        measure: total,
        unit: "sites".to_string(),
        title: format!(
            "`{rel_path}` {what} ({})",
            plural(by_span.len(), "site", "sites")
        ),
        at: format!("{rel_path}:{first_line}"),
        notes,
        body,
    })
}

fn rule_magic_byte_widths(facts: &[FileFacts], sym_index: &SymbolIndex<'_>) -> Vec<Finding> {
    let mut out = Vec::new();
    for (file_idx, file) in facts.iter().enumerate() {
        let mut by_span: SitesBySpan = BTreeMap::new();
        for cand in &file.magic_numbers.byte_width_candidates {
            let Some(context) = byte_width_context_detail(file_idx, &cand.context, sym_index)
            else {
                continue;
            };
            by_span
                .entry(cand.span)
                .or_insert((cand.line, format!("{context}: {}", cand.raw)));
        }
        out.extend(per_file_sites_finding(
            "magic-byte-width",
            &file.rel_path,
            &by_span,
            "hard-codes element byte widths in shared-memory index or size math",
        ));
    }
    out
}

fn byte_width_context_detail(
    file_idx: usize,
    context: &ByteWidthContext,
    sym_index: &SymbolIndex<'_>,
) -> Option<String> {
    match context {
        ByteWidthContext::WidthSelect => Some("width selection".to_string()),
        ByteWidthContext::AtomicsIndex(callee) => {
            let Some(Intrinsic::Atomics(method)) = sym_index.resolve_intrinsic(file_idx, callee)
            else {
                return None;
            };
            Some(format!("Atomics.{} index", method.as_str()))
        }
        ByteWidthContext::ConstructorArg { callee, arg_index } => {
            let Some(Intrinsic::Buffer(ctor)) = sym_index.resolve_intrinsic(file_idx, callee)
            else {
                return None;
            };
            ctor.byte_arg_label(*arg_index).map(str::to_string)
        }
    }
}

fn rule_magic_numeric_branches(facts: &[FileFacts]) -> Vec<Finding> {
    const MAX_NOTES: usize = 8;
    let mut out = Vec::new();
    for file in facts {
        let sites = &file.magic_numbers.branch_sites;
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
            language: Language::Ts,
            key: scoped_key(Language::Ts, "", file.rel_path.clone()),
            measure: total,
            unit: "sites".to_string(),
            title: format!(
                "`{}` branches on raw numeric literals ({})",
                file.rel_path,
                plural(sites.len(), "site", "sites")
            ),
            at: format!("{}:{first_line}", file.rel_path),
            notes,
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
