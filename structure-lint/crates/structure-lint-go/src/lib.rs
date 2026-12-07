pub mod buildtags;
pub mod extract;
pub mod loader;
pub mod modfile;
pub mod rules;
pub mod syslist;

use crate::loader::{load_go_workspace, owns_go_project};
use crate::rules::run_go_rules;
use std::path::Path;
use structure_lint_core::config::Config;
use structure_lint_core::engine::{CollectMode, LanguageFrontend, ScanError};
use structure_lint_core::model::{EdgeKind, FileId, ImportEdge, Model, NodeId, PackageId};
use structure_lint_core::rules::Language;

pub struct GoFrontend;

impl LanguageFrontend for GoFrontend {
    fn language(&self) -> Language {
        Language::Go
    }

    fn owns_project(&self, root: &Path, entry: &str) -> bool {
        owns_go_project(root, entry)
    }

    fn collect(
        &self,
        root: &Path,
        config: &Config,
        model: &mut Model,
        mode: CollectMode,
    ) -> Result<(), ScanError> {
        let ws = load_go_workspace(root, config, mode)?;
        if ws.files.is_empty() {
            return Ok(());
        }

        let pkg_offset = model
            .files
            .iter()
            .map(|f| f.package.0)
            .max()
            .map_or(0, |m| m + 1);

        let mut file_ids: Vec<FileId> = Vec::with_capacity(ws.files.len());
        for file in &ws.files {
            let pkg_id = PackageId(pkg_offset + u32::try_from(file.module_idx).expect("fits"));
            let fid = model.add_file(
                file.rel_path.clone(),
                Language::Go,
                pkg_id,
                file.facts.code_lines,
            );
            file_ids.push(fid);
        }

        let mut pkg_nodes: Vec<NodeId> = Vec::with_capacity(ws.packages.len());
        let mut file_nodes: Vec<NodeId> = vec![NodeId(0); ws.files.len()];
        for pkg in &ws.packages {
            let rep_file = file_ids[pkg.file_indices[0]];
            let nid = model.add_node(pkg.rel_dir.clone(), Language::Go, Some(rep_file));
            pkg_nodes.push(nid);
            for &fidx in &pkg.file_indices {
                file_nodes[fidx] = nid;
            }
        }

        for edge in &ws.edges {
            let to_pkg = &ws.packages[edge.to_pkg_idx];
            let to_file = file_ids[to_pkg.file_indices[0]];
            model.add_edge(ImportEdge {
                from_file: file_ids[edge.from_file_idx],
                to_file,
                from_node: file_nodes[edge.from_file_idx],
                to_node: pkg_nodes[edge.to_pkg_idx],
                kind: EdgeKind::Runtime,
                line: edge.line,
            });
        }

        model.unresolved_imports.extend(ws.unresolved.clone());
        model.external_unresolved = model.external_unresolved.saturating_add(0);

        if mode == CollectMode::Full {
            model.language_findings.extend(run_go_rules(&ws, config));
        }

        Ok(())
    }
}
