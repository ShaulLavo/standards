mod cargo;
mod cfg;
mod extract;
mod loader;
mod resolve;
mod rules;

use crate::cargo::discover_crates;
use crate::cfg::{DEFAULT_RUST_TARGET, TargetProfile};
use crate::loader::{LoadedWorkspace, load_workspace};
use crate::resolve::{ResolvedTarget, resolve_target};
use crate::rules::run_rust_rules;
use rayon::prelude::*;
use rustc_hash::FxHashMap;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use structure_lint_core::config::Config;
use structure_lint_core::discover::IgnoreFilter;
use structure_lint_core::engine::{CollectMode, LanguageFrontend, ScanError};
use structure_lint_core::model::{EdgeKind, FileId, ImportEdge, Model, NodeId, PackageId};
use structure_lint_core::rules::Language;

pub struct RustFrontend;

impl LanguageFrontend for RustFrontend {
    fn language(&self) -> Language {
        Language::Rust
    }

    fn owns_project(&self, root: &Path, entry: &str) -> bool {
        cargo::owns_explicit_project(root, entry)
    }

    fn collect(
        &self,
        root: &Path,
        config: &Config,
        model: &mut Model,
        mode: CollectMode,
    ) -> Result<(), ScanError> {
        let triple = config.rust_target.as_deref().unwrap_or(DEFAULT_RUST_TARGET);
        let base_profile = TargetProfile::build(triple, &config.rust_features, &config.rust_cfgs)
            .map_err(ScanError::Setup)?;
        let filter = IgnoreFilter::build_for_root(root, &config.ignore)
            .map_err(|err| ScanError::Setup(err.to_string()))?;

        let crates = discover_crates(root, config, &filter, &base_profile)?;
        if crates.is_empty() {
            return Ok(());
        }

        let workspace = load_workspace(root, &crates, &base_profile, &filter, mode)?;
        if workspace.targets.is_empty() {
            return Ok(());
        }

        let resolved: Vec<ResolvedTarget> =
            workspace.targets.par_iter().map(resolve_target).collect();

        populate_model(&workspace, &resolved, model);

        if mode == CollectMode::GraphOnly {
            return Ok(());
        }

        let findings = run_rust_rules(&workspace.targets, &resolved, config);
        model.language_findings.extend(findings);
        Ok(())
    }
}

fn populate_model(workspace: &LoadedWorkspace, resolved: &[ResolvedTarget], model: &mut Model) {
    model.opaque_includes = model
        .opaque_includes
        .saturating_add(workspace.opaque_includes);
    model.external_unresolved = model
        .external_unresolved
        .saturating_add(workspace.external_unresolved);
    model
        .unresolved_imports
        .extend(workspace.unresolved.iter().cloned());

    let file_ids = register_unique_files(workspace, model);
    for (target, res) in workspace.targets.iter().zip(resolved.iter()) {
        populate_target_graph(target, res, &file_ids, model);
    }
}

fn register_unique_files(
    workspace: &LoadedWorkspace,
    model: &mut Model,
) -> FxHashMap<PathBuf, FileId> {
    // Register each unique canonical `.rs` file once in deterministic rel_path order so
    // multi-target mounts never double-count `files`, `wide-directory`, or `long-file`.
    let mut file_meta: BTreeMap<String, (PathBuf, PackageId, u32)> = BTreeMap::new();
    for target in &workspace.targets {
        collect_target_file_meta(target, &mut file_meta);
    }

    let mut file_ids: FxHashMap<PathBuf, FileId> = FxHashMap::default();
    for (rel_path, (abs_path, pkg, code_lines)) in file_meta {
        let fid = model.add_file(rel_path, Language::Rust, pkg, code_lines);
        file_ids.insert(abs_path, fid);
    }
    file_ids
}

fn collect_target_file_meta(
    target: &crate::loader::LoadedTarget,
    file_meta: &mut BTreeMap<String, (PathBuf, PackageId, u32)>,
) {
    for module in &target.modules {
        let entry = file_meta.entry(module.file_rel.clone()).or_insert_with(|| {
            (
                module.file_path.clone(),
                PackageId(target.package_index),
                module.code_lines,
            )
        });
        entry.2 = entry.2.max(module.code_lines);
    }
}

fn populate_target_graph(
    target: &crate::loader::LoadedTarget,
    res: &ResolvedTarget,
    file_ids: &FxHashMap<PathBuf, FileId>,
    model: &mut Model,
) {
    model.external_unresolved = model
        .external_unresolved
        .saturating_add(res.external_unresolved);
    model
        .unresolved_imports
        .extend(res.unresolved.iter().cloned());

    let mut mod_nodes: Vec<NodeId> = Vec::with_capacity(target.modules.len());
    let mut mod_files: Vec<FileId> = Vec::with_capacity(target.modules.len());
    for module in &target.modules {
        let fid = file_ids[&module.file_path];
        let nid = model.add_scoped_node(
            target.target_id.clone(),
            module.logical_path.clone(),
            Language::Rust,
            Some(fid),
        );
        mod_nodes.push(nid);
        mod_files.push(fid);
    }

    for module in &target.modules {
        emit_mod_decl_edges(module, &mod_nodes, &mod_files, model);
    }

    for edge in &res.edges {
        model.add_edge(ImportEdge {
            from_file: mod_files[edge.from_mod],
            to_file: mod_files[edge.to_mod],
            from_node: mod_nodes[edge.from_mod],
            to_node: mod_nodes[edge.to_mod],
            kind: edge.kind,
            line: edge.line,
        });
    }
}

fn emit_mod_decl_edges(
    module: &crate::loader::LoadedModule,
    mod_nodes: &[NodeId],
    mod_files: &[FileId],
    model: &mut Model,
) {
    for &(child_idx, line) in &module.mod_decl_edges {
        model.add_edge(ImportEdge {
            from_file: mod_files[module.mod_idx],
            to_file: mod_files[child_idx],
            from_node: mod_nodes[module.mod_idx],
            to_node: mod_nodes[child_idx],
            kind: EdgeKind::ModDecl,
            line,
        });
    }
}
