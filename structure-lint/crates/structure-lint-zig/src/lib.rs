pub mod extract;
pub mod loader;
pub mod rules;

use crate::loader::{load_zig_workspace, owns_zig_project};
use crate::rules::run_zig_rules;
use rustc_hash::FxHashMap;
use std::path::Path;
use structure_lint_core::config::Config;
use structure_lint_core::engine::{CollectMode, LanguageFrontend, ScanError};
use structure_lint_core::model::{EdgeKind, FileId, ImportEdge, Model, NodeId, PackageId, dir_of};
use structure_lint_core::rules::Language;

pub struct ZigFrontend;

impl LanguageFrontend for ZigFrontend {
    fn language(&self) -> Language {
        Language::Zig
    }

    fn owns_project(&self, root: &Path, entry: &str) -> bool {
        owns_zig_project(root, entry)
    }

    fn collect(
        &self,
        root: &Path,
        config: &Config,
        model: &mut Model,
        mode: CollectMode,
    ) -> Result<(), ScanError> {
        let ws = load_zig_workspace(root, config, mode)?;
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
        let mut dir_nodes: FxHashMap<String, NodeId> = FxHashMap::default();
        let mut file_nodes: Vec<NodeId> = Vec::with_capacity(ws.files.len());

        for file in &ws.files {
            let pkg_id = PackageId(pkg_offset + u32::try_from(file.pkg_idx).expect("fits"));
            let fid = model.add_file(
                file.rel_path.clone(),
                Language::Zig,
                pkg_id,
                file.facts.code_lines,
            );
            file_ids.push(fid);

            let dir = dir_of(&file.rel_path).to_string();
            let nid = *dir_nodes
                .entry(dir.clone())
                .or_insert_with(|| model.add_node(dir, Language::Zig, None));
            file_nodes.push(nid);
        }

        for edge in &ws.edges {
            model.add_edge(ImportEdge {
                from_file: file_ids[edge.from_file_idx],
                to_file: file_ids[edge.to_file_idx],
                from_node: file_nodes[edge.from_file_idx],
                to_node: file_nodes[edge.to_file_idx],
                kind: EdgeKind::Runtime,
                line: edge.line,
            });
        }

        model.unresolved_imports.extend(ws.unresolved.clone());
        model.external_unresolved = model
            .external_unresolved
            .saturating_add(ws.external_unresolved);
        model.opaque_includes = model.opaque_includes.saturating_add(ws.opaque_includes);

        if mode == CollectMode::Full {
            model.language_findings.extend(run_zig_rules(&ws, config));
        }

        Ok(())
    }
}
