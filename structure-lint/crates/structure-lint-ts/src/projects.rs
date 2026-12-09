use crate::sfc::is_admittable_ts_file;
use crate::workspace::Workspace;
use globset::{Glob, GlobSet, GlobSetBuilder};
use oxc_resolver::{
    ResolveOptions, Resolver, TsconfigDiscovery, TsconfigOptions, TsconfigReferences,
};
use rustc_hash::{FxHashMap, FxHashSet};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use structure_lint_core::config::Config;
use structure_lint_core::discover::{
    IgnoreFilter, SKIP_DIRS, has_generated_header, is_excluded_rel_dir, is_excluded_rel_path,
    normalize_rel_path, walk_product_files_matching,
};
use structure_lint_core::engine::ScanError;

const TSCONFIG: &str = "tsconfig.json";
const JSCONFIG: &str = "jsconfig.json";

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub enum PathPattern {
    Exact(String),
    Wildcard { prefix: String, suffix: String },
}

impl PathPattern {
    pub fn parse(key: &str) -> Option<Self> {
        if key.is_empty() || key == "*" {
            return None;
        }
        if let Some((prefix, suffix)) = key.split_once('*') {
            if suffix.contains('*') {
                return None;
            }
            Some(Self::Wildcard {
                prefix: prefix.to_string(),
                suffix: suffix.to_string(),
            })
        } else {
            Some(Self::Exact(key.to_string()))
        }
    }

    pub fn matches(&self, spec: &str) -> bool {
        match self {
            Self::Exact(exact) => spec == exact,
            Self::Wildcard { prefix, suffix } => {
                spec.len() >= prefix.len() + suffix.len()
                    && spec.starts_with(prefix)
                    && spec.ends_with(suffix)
            }
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct EmitFlags {
    pub verbatim_module_syntax: bool,
    pub emit_decorator_metadata: bool,
    pub isolated_modules: bool,
    pub preserve_const_enums: bool,
}

#[derive(Debug, Clone)]
pub struct TsProject {
    pub config_path: PathBuf,
    pub dir: PathBuf,
    pub is_jsconfig: bool,
    pub emit: EmitFlags,
    pub path_patterns: Vec<PathPattern>,
    pub has_paths: bool,
    pub listed_files: Vec<PathBuf>,
}

struct ExtraConfigContext {
    dir: PathBuf,
    emit: EmitFlags,
    has_paths: bool,
    resolver: Resolver,
    borrowed_resolver: Resolver,
}

pub struct ProjectPlan {
    pub projects: Vec<TsProject>,
    project_by_config: FxHashMap<PathBuf, usize>,
    /// Canonical file path -> owning project index (None for loose/unlisted files).
    pub owner: FxHashMap<PathBuf, usize>,
    /// Canonical file path -> all projects listing the file.
    pub listings: FxHashMap<PathBuf, Vec<usize>>,
    /// Seed files to parse (canonical absolute paths), sorted deterministically.
    pub seeds: Vec<PathBuf>,
    /// All known `compilerOptions.paths` patterns across projects and enclosing configs.
    pub path_patterns: Vec<PathPattern>,
    /// Cached per-project resolvers, borrowed resolvers without references, and a configless fallback.
    manual_resolvers: Vec<Resolver>,
    borrowed_project_resolvers: Vec<Resolver>,
    configless_resolver: Resolver,
    /// Validated enclosing / solution configs available for loose files and ancestor alias borrowing.
    extra_contexts: Vec<ExtraConfigContext>,
    extra_by_config: FxHashMap<PathBuf, usize>,
    file_extra_context: FxHashMap<PathBuf, usize>,
    enclosing_configs_by_dir: FxHashMap<PathBuf, Vec<PathBuf>>,
}

impl ProjectPlan {
    pub fn build(
        root: &Path,
        config: &Config,
        filter: &IgnoreFilter,
        workspace: &Workspace,
    ) -> Result<Self, ScanError> {
        let explicit = config.projects.as_ref();
        let config_paths = match explicit {
            Some(list) => {
                let mut paths = Vec::with_capacity(list.len());
                for item in list {
                    let resolved = resolve_config_entry(&root.join(item))?;
                    paths.push(resolved);
                }
                paths
            }
            None => discover_tsconfigs(root, filter)?,
        };

        let mut projects = Vec::new();
        let mut solution_alias_configs: Vec<(PathBuf, PathBuf, EmitFlags, Vec<PathPattern>)> =
            Vec::new();
        let mut seen_configs: FxHashSet<PathBuf> = FxHashSet::default();
        let mut ref_stack: Vec<PathBuf> = Vec::new();
        for cfg_path in &config_paths {
            expand_project(
                cfg_path,
                root,
                explicit.is_some(),
                filter,
                workspace,
                &mut seen_configs,
                &mut ref_stack,
                &mut projects,
                &mut solution_alias_configs,
            )?;
        }

        if explicit.is_some() && projects.is_empty() {
            return Err(ScanError::Setup(
                "configured \"projects\" resolved to no TypeScript/JavaScript projects".to_string(),
            ));
        }

        let mut owner: FxHashMap<PathBuf, usize> = FxHashMap::default();
        let mut listings: FxHashMap<PathBuf, Vec<usize>> = FxHashMap::default();
        let mut seed_set: BTreeSet<PathBuf> = BTreeSet::new();

        for (idx, proj) in projects.iter().enumerate() {
            for file in &proj.listed_files {
                listings.entry(file.clone()).or_default().push(idx);
                seed_set.insert(file.clone());
                let claim = match owner.get(file) {
                    None => true,
                    Some(&held) => {
                        proj_specificity(proj, file) > proj_specificity(&projects[held], file)
                    }
                };
                if claim {
                    owner.insert(file.clone(), idx);
                }
            }
        }

        // Filtered loose-source seed pass when `projects` is absent: admits configless roots
        // (e.g. scanning `packages/hotkeys/src`) and uncovered subtrees in partially configured repos.
        if explicit.is_none() {
            let covered_dirs: Vec<&Path> = projects
                .iter()
                .filter(|p| !p.listed_files.is_empty() && !p.is_jsconfig)
                .map(|p| p.dir.as_path())
                .collect();
            let walked = walk_product_files_matching(root, filter, is_admittable_ts_file)
                .map_err(|err| ScanError::Setup(err.to_string()))?;
            for (rel, abs) in walked {
                let Ok(canon) = abs.canonicalize() else {
                    continue;
                };
                if owner.contains_key(&canon) || workspace.is_committed_build_output(&canon) {
                    continue;
                }
                if !projects.is_empty()
                    && (is_config_file(&rel)
                        || is_served_js(&rel)
                        || has_ts_sibling(&canon)
                        || covered_dirs.iter().any(|dir| canon.starts_with(dir)))
                {
                    continue;
                }
                seed_set.insert(canon);
            }
        }

        let mut pattern_set: BTreeSet<PathPattern> = BTreeSet::new();
        let mut project_by_config: FxHashMap<PathBuf, usize> = FxHashMap::default();
        for (idx, proj) in projects.iter().enumerate() {
            project_by_config.insert(proj.config_path.clone(), idx);
            for pat in &proj.path_patterns {
                pattern_set.insert(pat.clone());
            }
        }

        let mut extra_contexts = Vec::new();
        let mut extra_by_config: FxHashMap<PathBuf, usize> = FxHashMap::default();
        for (cfg_path, dir, emit, pats) in solution_alias_configs {
            for pat in &pats {
                pattern_set.insert(pat.clone());
            }
            let ctx_idx = extra_contexts.len();
            extra_contexts.push(ExtraConfigContext {
                dir,
                emit,
                has_paths: true,
                resolver: build_resolver(Some(cfg_path.clone()), true),
                borrowed_resolver: build_resolver(Some(cfg_path.clone()), false),
            });
            extra_by_config.insert(cfg_path, ctx_idx);
        }

        let manual_resolvers: Vec<Resolver> = projects
            .iter()
            .map(|proj| build_resolver(Some(proj.config_path.clone()), true))
            .collect();
        let borrowed_project_resolvers: Vec<Resolver> = projects
            .iter()
            .map(|proj| build_resolver(Some(proj.config_path.clone()), false))
            .collect();
        let configless_resolver = build_resolver(None, false);

        Ok(Self {
            projects,
            project_by_config,
            owner,
            listings,
            seeds: seed_set.into_iter().collect(),
            path_patterns: pattern_set.into_iter().collect(),
            manual_resolvers,
            borrowed_project_resolvers,
            configless_resolver,
            extra_contexts,
            extra_by_config,
            file_extra_context: FxHashMap::default(),
            enclosing_configs_by_dir: FxHashMap::default(),
        })
    }

    /// Validates and binds enclosing `tsconfig.json` / `jsconfig.json` contexts for every admitted
    /// file: unowned files fail closed on their nearest enclosing config, and all ancestor configs
    /// above any file are indexed for alias borrowing independently of seed ownership.
    pub fn ensure_file_context(
        &mut self,
        abs_file: &Path,
        filter: &IgnoreFilter,
    ) -> Result<(), ScanError> {
        let Some(dir) = abs_file.parent() else {
            return Ok(());
        };
        let enclosing = self.find_enclosing_configs(dir, filter)?;
        if enclosing.is_empty() {
            return Ok(());
        }

        let needs_primary =
            !self.owner.contains_key(abs_file) && !self.file_extra_context.contains_key(abs_file);
        if needs_primary {
            let primary_cfg = &enclosing[0];
            if let Some(&proj_idx) = self.project_by_config.get(primary_cfg) {
                self.owner.insert(abs_file.to_path_buf(), proj_idx);
            } else {
                let ctx_idx = self.load_extra_config(primary_cfg)?;
                self.file_extra_context
                    .insert(abs_file.to_path_buf(), ctx_idx);
            }
        }

        for ancestor_cfg in enclosing {
            if self.project_by_config.contains_key(&ancestor_cfg)
                || self.extra_by_config.contains_key(&ancestor_cfg)
            {
                continue;
            }
            // Load valid ancestor configs (including outside scan root) for alias borrowing.
            let _ = self.load_extra_config(&ancestor_cfg);
        }
        Ok(())
    }

    fn load_extra_config(&mut self, cfg_path: &Path) -> Result<usize, ScanError> {
        if let Some(&ctx_idx) = self.extra_by_config.get(cfg_path) {
            return Ok(ctx_idx);
        }
        let mut extends_stack = Vec::new();
        let merged = load_merged_tsconfig(cfg_path, &mut extends_stack)?;
        let mut ref_stack = vec![cfg_path.to_path_buf()];
        let mut seen = FxHashSet::default();
        validate_reference_cycles(&merged.references, &mut seen, &mut ref_stack)?;

        for pat in &merged.path_patterns {
            if !self.path_patterns.contains(pat) {
                self.path_patterns.push(pat.clone());
            }
        }
        let ctx_dir = cfg_path
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .to_path_buf();
        let ctx_idx = self.extra_contexts.len();
        self.extra_contexts.push(ExtraConfigContext {
            dir: ctx_dir,
            emit: merged.emit.into_emit_flags(),
            has_paths: merged.has_paths,
            resolver: build_resolver(Some(cfg_path.to_path_buf()), true),
            borrowed_resolver: build_resolver(Some(cfg_path.to_path_buf()), false),
        });
        self.extra_by_config.insert(cfg_path.to_path_buf(), ctx_idx);
        Ok(ctx_idx)
    }

    fn find_enclosing_configs(
        &mut self,
        start_dir: &Path,
        filter: &IgnoreFilter,
    ) -> Result<Vec<PathBuf>, ScanError> {
        if let Some(cached) = self.enclosing_configs_by_dir.get(start_dir) {
            return Ok(cached.clone());
        }
        let glob_root = filter.configured_glob_root();
        let mut found: Vec<PathBuf> = Vec::new();
        let mut cur = Some(start_dir);
        while let Some(dir) = cur {
            if let Some(cached) = self.enclosing_configs_by_dir.get(dir) {
                found.extend(cached.iter().cloned());
                break;
            }
            if let Some(cfg) = read_dir_tsconfig(dir, filter)? {
                found.push(cfg);
            }
            let at_boundary = match glob_root {
                Some(root) => dir == root,
                None => dir.join(".git").exists(),
            };
            if at_boundary {
                break;
            }
            cur = dir.parent();
        }
        self.enclosing_configs_by_dir
            .insert(start_dir.to_path_buf(), found.clone());
        Ok(found)
    }

    pub fn emit_flags_for(&self, file: &Path) -> EmitFlags {
        if let Some(&idx) = self.owner.get(file) {
            return self.projects[idx].emit.clone();
        }
        if let Some(&idx) = self.file_extra_context.get(file) {
            return self.extra_contexts[idx].emit.clone();
        }
        EmitFlags::default()
    }

    pub fn resolver_for(&self, file: &Path) -> &Resolver {
        if let Some(&idx) = self.owner.get(file) {
            return &self.manual_resolvers[idx];
        }
        if let Some(&idx) = self.file_extra_context.get(file) {
            return &self.extra_contexts[idx].resolver;
        }
        &self.configless_resolver
    }

    /// Borrowed resolvers for alias fallback: co-listing projects plus alias-bearing ancestor configs.
    pub fn borrowed_resolvers_for(&self, file: &Path) -> Vec<&Resolver> {
        let own = self.owner.get(file).copied();
        let own_extra = self.file_extra_context.get(file).copied();
        let mut seen = FxHashSet::default();
        let mut seen_extra = FxHashSet::default();
        if let Some(o) = own {
            seen.insert(o);
        }
        if let Some(oe) = own_extra {
            seen_extra.insert(oe);
        }
        let mut out = Vec::new();
        if let Some(co) = self.listings.get(file) {
            for &idx in co {
                if self.projects[idx].has_paths && seen.insert(idx) {
                    out.push(&self.borrowed_project_resolvers[idx]);
                }
            }
        }
        let mut cur = file.parent();
        while let Some(dir) = cur {
            for (idx, proj) in self.projects.iter().enumerate() {
                if proj.has_paths && proj.dir == dir && seen.insert(idx) {
                    out.push(&self.borrowed_project_resolvers[idx]);
                }
            }
            for (idx, ctx) in self.extra_contexts.iter().enumerate() {
                if ctx.has_paths && ctx.dir == dir && seen_extra.insert(idx) {
                    out.push(&ctx.borrowed_resolver);
                }
            }
            cur = dir.parent();
        }
        out
    }

    pub fn is_known_alias(&self, spec: &str) -> bool {
        self.path_patterns.iter().any(|p| p.matches(spec))
    }
}

fn proj_specificity(proj: &TsProject, file: &Path) -> usize {
    if file.starts_with(&proj.dir) {
        proj.dir.as_os_str().len()
    } else {
        0
    }
}

fn build_resolver(manual_tsconfig: Option<PathBuf>, allow_references: bool) -> Resolver {
    let references = if allow_references {
        TsconfigReferences::Auto
    } else {
        TsconfigReferences::Disabled
    };
    // Only use configs selected by ProjectPlan, so the resolver can't rediscover an ignored one.
    let tsconfig = manual_tsconfig.map(|config_file| {
        TsconfigDiscovery::Manual(TsconfigOptions {
            config_file,
            references,
        })
    });
    Resolver::new(ResolveOptions {
        extensions: vec![
            ".ts".into(),
            ".tsx".into(),
            ".mts".into(),
            ".cts".into(),
            ".js".into(),
            ".jsx".into(),
            ".mjs".into(),
            ".cjs".into(),
            ".vue".into(),
            ".svelte".into(),
            ".astro".into(),
            ".json".into(),
        ],
        extension_alias: vec![
            (
                ".js".into(),
                vec![".ts".into(), ".tsx".into(), ".js".into()],
            ),
            (".jsx".into(), vec![".tsx".into(), ".jsx".into()]),
            (".mjs".into(), vec![".mts".into(), ".mjs".into()]),
            (".cjs".into(), vec![".cts".into(), ".cjs".into()]),
        ],
        condition_names: vec![
            "source".into(),
            "development".into(),
            "types".into(),
            "import".into(),
            "default".into(),
            "require".into(),
        ],
        main_fields: vec![
            "source".into(),
            "types".into(),
            "typings".into(),
            "module".into(),
            "main".into(),
        ],
        tsconfig,
        ..ResolveOptions::default()
    })
}

/// Returns true when an explicit `structure-lint.toml` `projects` entry belongs to the TS/JS frontend.
pub fn owns_explicit_project(root: &Path, entry: &str) -> bool {
    let candidate = root.join(entry);
    if candidate.is_dir() {
        return dir_has_ts_config(&candidate);
    }
    let file_name = Path::new(entry).file_name().and_then(|n| n.to_str());
    if file_name == Some("Cargo.toml") {
        return false;
    }
    if file_name.is_some_and(|n| n.ends_with(".json") || n.ends_with(".jsonc")) {
        return true;
    }
    candidate.is_file() && is_jsonc_object_file(&candidate)
}

fn dir_has_ts_config(dir: &Path) -> bool {
    dir.join(TSCONFIG).symlink_metadata().is_ok() || dir.join(JSCONFIG).symlink_metadata().is_ok()
}

fn is_jsonc_object_file(path: &Path) -> bool {
    let Ok(mut raw) = fs::read_to_string(path) else {
        return false;
    };
    if json_strip_comments::strip(&mut raw).is_err() {
        return false;
    }
    serde_json::from_str::<Value>(&raw).is_ok_and(|val| val.is_object())
}

fn resolve_config_entry(path: &Path) -> Result<PathBuf, ScanError> {
    let target = if path.is_dir() {
        resolve_dir_config_target(path)
    } else {
        path.to_path_buf()
    };
    target.canonicalize().map_err(|err| {
        ScanError::Setup(format!(
            "cannot resolve configured project {}: {err}",
            path.display()
        ))
    })
}

fn resolve_dir_config_target(dir: &Path) -> PathBuf {
    let ts = dir.join(TSCONFIG);
    if ts.symlink_metadata().is_ok() {
        return ts;
    }
    let js = dir.join(JSCONFIG);
    if js.symlink_metadata().is_ok() {
        return js;
    }
    ts
}

fn discover_tsconfigs(root: &Path, filter: &IgnoreFilter) -> Result<Vec<PathBuf>, ScanError> {
    let mut found = Vec::new();
    walk_tsconfigs(root, root, filter, &mut found)?;
    found.sort();
    Ok(found)
}

fn read_dir_tsconfig(dir: &Path, filter: &IgnoreFilter) -> Result<Option<PathBuf>, ScanError> {
    for candidate in [TSCONFIG, JSCONFIG] {
        let p = dir.join(candidate);
        if p.symlink_metadata().is_err() || filter.is_ignored_absolute_path(&p) {
            continue;
        }
        let canon = p.canonicalize().map_err(|err| {
            ScanError::Setup(format!("cannot read tsconfig {}: {err}", p.display()))
        })?;
        if (canon == p || !filter.is_ignored_absolute_path(&canon)) && canon.is_file() {
            return Ok(Some(canon));
        }
    }
    Ok(None)
}

fn walk_tsconfigs(
    root: &Path,
    dir: &Path,
    filter: &IgnoreFilter,
    out: &mut Vec<PathBuf>,
) -> Result<(), ScanError> {
    if let Some(canon) = read_dir_tsconfig(dir, filter)? {
        out.push(canon);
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
        let name = entry.file_name().to_string_lossy().into_owned();
        if SKIP_DIRS.contains(&name.as_str()) || name.starts_with('.') {
            continue;
        }
        if let Ok(rel_path) = path.strip_prefix(root)
            && filter.is_ignored_path_with_kind(rel_path, true)
        {
            continue;
        }
        if let Ok(Some(rel)) = normalize_rel_path(root, &path)
            && is_excluded_rel_dir(&rel)
        {
            continue;
        }
        subdirs.push(path);
    }
    subdirs.sort();
    for sub in subdirs {
        walk_tsconfigs(root, &sub, filter, out)?;
    }
    Ok(())
}

fn validate_reference_cycles(
    refs: &[PathBuf],
    seen: &mut FxHashSet<PathBuf>,
    ref_stack: &mut Vec<PathBuf>,
) -> Result<(), ScanError> {
    for ref_path in refs {
        let canon = resolve_config_entry(ref_path)?;
        if ref_stack.contains(&canon) {
            return Err(ScanError::Setup(format!(
                "cyclic tsconfig references involving {}",
                canon.display()
            )));
        }
        if !seen.insert(canon.clone()) {
            continue;
        }
        let mut extends_stack = Vec::new();
        let merged = load_merged_tsconfig(&canon, &mut extends_stack)?;
        ref_stack.push(canon);
        validate_reference_cycles(&merged.references, seen, ref_stack)?;
        ref_stack.pop();
    }
    Ok(())
}

#[derive(Debug, Default)]
struct MergedEmitFlags {
    verbatim_module_syntax: Option<bool>,
    emit_decorator_metadata: Option<bool>,
    isolated_modules: Option<bool>,
    preserve_const_enums: Option<bool>,
}

impl MergedEmitFlags {
    fn into_emit_flags(self) -> EmitFlags {
        EmitFlags {
            verbatim_module_syntax: self.verbatim_module_syntax.unwrap_or(false),
            emit_decorator_metadata: self.emit_decorator_metadata.unwrap_or(false),
            isolated_modules: self.isolated_modules.unwrap_or(false),
            preserve_const_enums: self.preserve_const_enums.unwrap_or(false),
        }
    }
}

#[derive(Debug, Default)]
struct MergedTsconfig {
    emit: MergedEmitFlags,
    allow_js: Option<bool>,
    has_paths: bool,
    path_patterns: Vec<PathPattern>,
    files: Option<(PathBuf, Vec<String>)>,
    include: Option<(PathBuf, Vec<String>)>,
    exclude: Option<(PathBuf, Vec<String>)>,
    references: Vec<PathBuf>,
}

#[allow(
    clippy::too_many_arguments,
    reason = "recursive tsconfig project expansion threads shared discovery state"
)]
fn expand_project(
    config_path: &Path,
    root: &Path,
    is_explicit: bool,
    filter: &IgnoreFilter,
    workspace: &Workspace,
    seen: &mut FxHashSet<PathBuf>,
    ref_stack: &mut Vec<PathBuf>,
    out: &mut Vec<TsProject>,
    solution_alias_configs: &mut Vec<(PathBuf, PathBuf, EmitFlags, Vec<PathPattern>)>,
) -> Result<(), ScanError> {
    let canon = config_path.canonicalize().map_err(|err| {
        ScanError::Setup(format!(
            "cannot read tsconfig {}: {err}",
            config_path.display()
        ))
    })?;
    if ref_stack.contains(&canon) {
        return Err(ScanError::Setup(format!(
            "cyclic tsconfig references involving {}",
            canon.display()
        )));
    }
    if !seen.insert(canon.clone()) {
        return Ok(());
    }

    let mut extends_stack = Vec::new();
    let merged = load_merged_tsconfig(&canon, &mut extends_stack)?;
    let dir = canon.parent().unwrap_or(root).to_path_buf();
    let is_jsconfig = canon
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n == JSCONFIG);

    let explicit_empty_files = merged
        .files
        .as_ref()
        .is_some_and(|(_, list)| list.is_empty())
        && merged
            .include
            .as_ref()
            .is_none_or(|(_, list)| list.is_empty());
    let is_solution = explicit_empty_files && !merged.references.is_empty();

    let listed_files = if is_solution {
        Vec::new()
    } else {
        collect_project_files(
            &dir,
            root,
            &merged,
            merged.allow_js.unwrap_or(false) || is_jsconfig,
            is_explicit,
            filter,
            workspace,
        )?
    };

    if is_explicit && !is_solution && listed_files.is_empty() {
        return Err(ScanError::Setup(format!(
            "explicit project {} admitted zero source files",
            canon.display()
        )));
    }

    if is_solution {
        if merged.has_paths {
            solution_alias_configs.push((
                canon.clone(),
                dir,
                merged.emit.into_emit_flags(),
                merged.path_patterns,
            ));
        }
    } else {
        out.push(TsProject {
            config_path: canon.clone(),
            dir,
            is_jsconfig,
            emit: merged.emit.into_emit_flags(),
            path_patterns: merged.path_patterns,
            has_paths: merged.has_paths,
            listed_files,
        });
    }

    ref_stack.push(canon.clone());
    for ref_path in merged.references {
        let resolved = resolve_config_entry(&ref_path)?;
        expand_project(
            &resolved,
            root,
            is_explicit,
            filter,
            workspace,
            seen,
            ref_stack,
            out,
            solution_alias_configs,
        )?;
    }
    ref_stack.pop();
    Ok(())
}

fn load_merged_tsconfig(
    config_path: &Path,
    extends_stack: &mut Vec<PathBuf>,
) -> Result<MergedTsconfig, ScanError> {
    let canon = config_path.canonicalize().map_err(|err| {
        ScanError::Setup(format!(
            "cannot read tsconfig {}: {err}",
            config_path.display()
        ))
    })?;
    if extends_stack.contains(&canon) {
        return Err(ScanError::Setup(format!(
            "cyclic tsconfig \"extends\" involving {}",
            canon.display()
        )));
    }

    let mut raw = fs::read_to_string(&canon)
        .map_err(|err| ScanError::Setup(format!("cannot read {}: {err}", canon.display())))?;
    json_strip_comments::strip(&mut raw)
        .map_err(|err| ScanError::Setup(format!("invalid JSONC in {}: {err}", canon.display())))?;
    let val: Value = serde_json::from_str(&raw)
        .map_err(|err| ScanError::Setup(format!("invalid JSON in {}: {err}", canon.display())))?;
    let obj = val.as_object().ok_or_else(|| {
        ScanError::Setup(format!("{}: tsconfig must be an object", canon.display()))
    })?;
    let dir = canon
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .to_path_buf();

    let mut merged = MergedTsconfig::default();
    if let Some(ext) = obj.get("extends") {
        let ext_list: Vec<&str> = match ext {
            Value::String(s) => vec![s.as_str()],
            Value::Array(arr) => arr
                .iter()
                .map(|v| {
                    v.as_str().ok_or_else(|| {
                        ScanError::Setup(format!(
                            "{}: \"extends\" entries must be strings",
                            canon.display()
                        ))
                    })
                })
                .collect::<Result<Vec<_>, _>>()?,
            _ => {
                return Err(ScanError::Setup(format!(
                    "{}: \"extends\" must be a string or array of strings",
                    canon.display()
                )));
            }
        };
        extends_stack.push(canon.clone());
        for spec in ext_list {
            let parent_path = resolve_extends_spec(&dir, spec)?;
            let parent = load_merged_tsconfig(&parent_path, extends_stack)?;
            apply_parent(&mut merged, parent);
        }
        extends_stack.pop();
    }

    if let Some(opts_val) = obj.get("compilerOptions") {
        let opts = opts_val.as_object().ok_or_else(|| {
            ScanError::Setup(format!(
                "{}: \"compilerOptions\" must be an object",
                canon.display()
            ))
        })?;
        if let Some(v) = opts.get("verbatimModuleSyntax").and_then(Value::as_bool) {
            merged.emit.verbatim_module_syntax = Some(v);
        }
        if let Some(v) = opts.get("emitDecoratorMetadata").and_then(Value::as_bool) {
            merged.emit.emit_decorator_metadata = Some(v);
        }
        if let Some(v) = opts.get("isolatedModules").and_then(Value::as_bool) {
            merged.emit.isolated_modules = Some(v);
        }
        if let Some(v) = opts.get("preserveConstEnums").and_then(Value::as_bool) {
            merged.emit.preserve_const_enums = Some(v);
        }
        if let Some(v) = opts.get("allowJs").and_then(Value::as_bool) {
            merged.allow_js = Some(v);
        }
        if let Some(paths_val) = opts.get("paths") {
            let paths = paths_val.as_object().ok_or_else(|| {
                ScanError::Setup(format!(
                    "{}: \"compilerOptions.paths\" must be an object",
                    canon.display()
                ))
            })?;
            merged.has_paths = true;
            merged.path_patterns.clear();
            for key in paths.keys() {
                if let Some(pat) = PathPattern::parse(key)
                    && !merged.path_patterns.contains(&pat)
                {
                    merged.path_patterns.push(pat);
                }
            }
        }
    }

    if let Some(files) = obj.get("files") {
        merged.files = Some((dir.clone(), json_str_array(files, &canon, "files")?));
    }
    if let Some(include) = obj.get("include") {
        merged.include = Some((dir.clone(), json_str_array(include, &canon, "include")?));
    }
    if let Some(exclude) = obj.get("exclude") {
        merged.exclude = Some((dir.clone(), json_str_array(exclude, &canon, "exclude")?));
    }
    if let Some(refs_val) = obj.get("references") {
        let refs = refs_val.as_array().ok_or_else(|| {
            ScanError::Setup(format!(
                "{}: \"references\" must be an array",
                canon.display()
            ))
        })?;
        merged.references.clear();
        for item in refs {
            let path_str = item
                .as_object()
                .and_then(|m| m.get("path"))
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    ScanError::Setup(format!(
                        "{}: every entry in \"references\" must have a string \"path\"",
                        canon.display()
                    ))
                })?;
            merged.references.push(dir.join(path_str));
        }
    }

    Ok(merged)
}

fn apply_parent(dst: &mut MergedTsconfig, parent: MergedTsconfig) {
    if parent.emit.verbatim_module_syntax.is_some() {
        dst.emit.verbatim_module_syntax = parent.emit.verbatim_module_syntax;
    }
    if parent.emit.emit_decorator_metadata.is_some() {
        dst.emit.emit_decorator_metadata = parent.emit.emit_decorator_metadata;
    }
    if parent.emit.isolated_modules.is_some() {
        dst.emit.isolated_modules = parent.emit.isolated_modules;
    }
    if parent.emit.preserve_const_enums.is_some() {
        dst.emit.preserve_const_enums = parent.emit.preserve_const_enums;
    }
    if parent.allow_js.is_some() {
        dst.allow_js = parent.allow_js;
    }
    if parent.has_paths {
        dst.has_paths = true;
        dst.path_patterns = parent.path_patterns;
    }
    if parent.files.is_some() {
        dst.files = parent.files;
    }
    if parent.include.is_some() {
        dst.include = parent.include;
    }
    if parent.exclude.is_some() {
        dst.exclude = parent.exclude;
    }
}

fn resolve_extends_spec(dir: &Path, spec: &str) -> Result<PathBuf, ScanError> {
    if spec.starts_with('.') || spec.starts_with('/') {
        let base = dir.join(spec);
        let mut candidates = vec![base.clone()];
        if !spec.ends_with(".json") {
            candidates.push(dir.join(format!("{spec}.json")));
        }
        candidates.push(base.join(TSCONFIG));
        for candidate in candidates {
            if candidate.is_file() {
                return candidate.canonicalize().map_err(|err| {
                    ScanError::Setup(format!("cannot resolve extends \"{spec}\": {err}"))
                });
            }
        }
        return Err(ScanError::Setup(format!(
            "tsconfig extends target \"{spec}\" not found from {}",
            dir.display()
        )));
    }

    let resolver = Resolver::new(ResolveOptions {
        extensions: vec![".json".into()],
        main_files: vec!["tsconfig".into(), "index".into()],
        ..ResolveOptions::default()
    });
    match resolver.resolve(dir, spec) {
        Ok(res) => res
            .path()
            .canonicalize()
            .map_err(|err| ScanError::Setup(format!("cannot resolve extends \"{spec}\": {err}"))),
        Err(first_err) => {
            if !spec.ends_with(".json")
                && let Ok(res) = resolver.resolve(dir, &format!("{spec}.json"))
            {
                return res.path().canonicalize().map_err(|err| {
                    ScanError::Setup(format!("cannot resolve extends \"{spec}\": {err}"))
                });
            }
            Err(ScanError::Setup(format!(
                "tsconfig extends target \"{spec}\" could not be resolved from {}: {first_err}",
                dir.display()
            )))
        }
    }
}

fn json_str_array(val: &Value, file: &Path, field: &str) -> Result<Vec<String>, ScanError> {
    let arr = val.as_array().ok_or_else(|| {
        ScanError::Setup(format!(
            "{}: \"{field}\" must be an array of strings",
            file.display()
        ))
    })?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let s = item.as_str().ok_or_else(|| {
            ScanError::Setup(format!(
                "{}: \"{field}\" entries must be strings",
                file.display()
            ))
        })?;
        out.push(s.to_string());
    }
    Ok(out)
}

#[allow(
    clippy::too_many_arguments,
    reason = "project file collection takes merged config, scope, and workspace filters"
)]
fn collect_project_files(
    dir: &Path,
    root: &Path,
    merged: &MergedTsconfig,
    allow_js: bool,
    is_explicit: bool,
    filter: &IgnoreFilter,
    workspace: &Workspace,
) -> Result<Vec<PathBuf>, ScanError> {
    let mut out: BTreeSet<PathBuf> = BTreeSet::new();

    if let Some((base_dir, files)) = &merged.files {
        for rel_file in files {
            let candidate = base_dir.join(rel_file);
            let canon = candidate.canonicalize().map_err(|err| {
                ScanError::Setup(format!(
                    "missing explicit \"files\" entry \"{rel_file}\" in {}: {err}",
                    base_dir.display()
                ))
            })?;
            if accept_project_file(&canon, root, is_explicit, filter, workspace)? {
                out.insert(canon);
            }
        }
    }

    let should_glob = merged.include.is_some() || merged.files.is_none();
    if should_glob {
        let (inc_base, inc_patterns) = match &merged.include {
            Some((b, p)) => (b.as_path(), p.clone()),
            None => (dir, vec!["**/*".to_string()]),
        };
        let grouped = group_include_patterns_by_base(inc_base, &inc_patterns);
        let exclude_set = match &merged.exclude {
            Some((_, ex)) => Some(build_ts_globset(ex)?),
            None => None,
        };
        let exc_base = merged
            .exclude
            .as_ref()
            .map(|(b, _)| b.as_path())
            .unwrap_or(dir);

        for (walk_base, patterns) in grouped {
            let include_set = build_ts_globset(&patterns)?;
            walk_tsconfig_candidates(
                &walk_base,
                &walk_base,
                exc_base,
                root,
                &include_set,
                exclude_set.as_ref(),
                allow_js,
                is_explicit,
                filter,
                workspace,
                &mut out,
            )?;
        }
    }

    Ok(out.into_iter().collect())
}

fn group_include_patterns_by_base(
    inc_base: &Path,
    patterns: &[String],
) -> BTreeMap<PathBuf, Vec<String>> {
    let mut grouped: BTreeMap<PathBuf, Vec<String>> = BTreeMap::new();
    for raw in patterns {
        let mut base = inc_base.to_path_buf();
        let mut pat = raw.trim().trim_start_matches("./");
        while let Some(rest) = pat.strip_prefix("../") {
            let Some(parent) = base.parent() else {
                break;
            };
            base = parent.to_path_buf();
            pat = rest;
        }
        grouped.entry(base).or_default().push(pat.to_string());
    }
    grouped
}

#[allow(
    clippy::too_many_arguments,
    reason = "recursive tsconfig include/exclude walker"
)]
fn walk_tsconfig_candidates(
    base: &Path,
    cur: &Path,
    exc_base: &Path,
    root: &Path,
    include_set: &GlobSet,
    exclude_set: Option<&GlobSet>,
    allow_js: bool,
    is_explicit: bool,
    filter: &IgnoreFilter,
    workspace: &Workspace,
    out: &mut BTreeSet<PathBuf>,
) -> Result<(), ScanError> {
    let Ok(entries) = fs::read_dir(cur) else {
        return Ok(());
    };
    let mut dirs = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let is_dir = path.is_dir();
        if let Ok(rel_root) = path.strip_prefix(root)
            && filter.is_ignored_path_with_kind(rel_root, is_dir)
        {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if is_dir {
            if (SKIP_DIRS.contains(&name.as_str()) && name != "build") || name.starts_with('.') {
                continue;
            }
            if let Some(ex) = exclude_set
                && let Ok(rel_ex) = path.strip_prefix(exc_base)
                && ex.is_match(rel_ex)
            {
                continue;
            }
            dirs.push(path);
            continue;
        }
        if !is_admittable_ts_file(&name) || (!allow_js && is_js_source_name(&name)) {
            continue;
        }
        let Ok(rel_inc) = path.strip_prefix(base) else {
            continue;
        };
        if !include_set.is_match(rel_inc) {
            continue;
        }
        if let Some(ex) = exclude_set
            && let Ok(rel_ex) = path.strip_prefix(exc_base)
            && ex.is_match(rel_ex)
        {
            continue;
        }
        if let Ok(canon) = path.canonicalize()
            && accept_project_file(&canon, root, is_explicit, filter, workspace)?
        {
            out.insert(canon);
        }
    }
    dirs.sort();
    for sub in dirs {
        walk_tsconfig_candidates(
            base,
            &sub,
            exc_base,
            root,
            include_set,
            exclude_set,
            allow_js,
            is_explicit,
            filter,
            workspace,
            out,
        )?;
    }
    Ok(())
}

fn is_js_source_name(name: &str) -> bool {
    name.ends_with(".js")
        || name.ends_with(".jsx")
        || name.ends_with(".mjs")
        || name.ends_with(".cjs")
}

pub fn accept_project_file(
    canon: &Path,
    root: &Path,
    is_explicit: bool,
    filter: &IgnoreFilter,
    workspace: &Workspace,
) -> Result<bool, ScanError> {
    let Ok(rel_path) = canon.strip_prefix(root) else {
        return Ok(false);
    };
    if filter.is_ignored_path(rel_path) {
        return Ok(false);
    }
    let Some(rel) = normalize_rel_path(root, canon).map_err(|e| ScanError::Setup(e.to_string()))?
    else {
        return Ok(false);
    };
    if !is_admittable_ts_file(&rel) {
        return Ok(false);
    }
    if filter.is_ignored(&rel) || workspace.is_committed_build_output(canon) {
        return Ok(false);
    }
    // Under explicit `projects` (e.g. Ghostty's `demo/tsconfig.json`), allow beside-product
    // directories like `demo/`, while still rejecting tests, generated files, and `node_modules`.
    if !is_explicit && is_excluded_rel_path(&rel, filter) {
        return Ok(false);
    }
    if is_explicit && is_always_excluded_even_explicit(&rel) {
        return Ok(false);
    }
    Ok(!has_generated_header(canon))
}

fn is_always_excluded_even_explicit(rel: &str) -> bool {
    let parts: Vec<&str> = rel.split('/').collect();
    let Some((&file_name, dirs)) = parts.split_last() else {
        return true;
    };
    for &dir in dirs {
        if SKIP_DIRS.contains(&dir)
            || matches!(
                dir,
                "test"
                    | "tests"
                    | "testing"
                    | "__tests__"
                    | "__mocks__"
                    | "__snapshots__"
                    | "__fixtures__"
                    | "mocks"
                    | "fixtures"
                    | "e2e"
                    | "generated"
                    | "__generated__"
                    | "auto-generated"
                    | "autogenerated"
                    | "auto_generated"
                    | "vendored"
                    | "third_party"
                    | "third-party"
            )
        {
            return true;
        }
    }
    let dummy = IgnoreFilter::build(&[]).expect("empty globset");
    is_excluded_rel_path(file_name, &dummy)
}

fn build_ts_globset(patterns: &[String]) -> Result<GlobSet, ScanError> {
    let mut builder = GlobSetBuilder::new();
    for raw in patterns {
        let clean = raw.trim_start_matches("./");
        let expanded = if !clean.contains('*') && !clean.contains('.') {
            format!("{}/**/*", clean.trim_end_matches('/'))
        } else {
            clean.to_string()
        };
        for pat in [clean.to_string(), expanded] {
            let glob = Glob::new(&pat).map_err(|err| {
                ScanError::Setup(format!("invalid tsconfig glob \"{pat}\": {err}"))
            })?;
            builder.add(glob);
        }
    }
    builder
        .build()
        .map_err(|err| ScanError::Setup(format!("failed to compile tsconfig globs: {err}")))
}

fn is_config_file(rel: &str) -> bool {
    let name = rel.rsplit('/').next().unwrap_or(rel);
    [
        ".config.ts",
        ".config.mts",
        ".config.cts",
        ".config.js",
        ".config.mjs",
        ".config.cjs",
    ]
    .iter()
    .any(|s| name.ends_with(s))
}

fn is_served_js(rel: &str) -> bool {
    if !rel.ends_with(".js")
        && !rel.ends_with(".jsx")
        && !rel.ends_with(".mjs")
        && !rel.ends_with(".cjs")
    {
        return false;
    }
    rel.split('/')
        .take(rel.matches('/').count())
        .any(|part| part == "public" || part == "static")
}

fn has_ts_sibling(canon: &Path) -> bool {
    let Some(ext) = canon.extension().and_then(|e| e.to_str()) else {
        return false;
    };
    if !matches!(ext, "js" | "jsx" | "mjs" | "cjs") {
        return false;
    }
    ["ts", "tsx", "mts", "cts"]
        .iter()
        .any(|ts_ext| canon.with_extension(ts_ext).is_file())
}
