use crate::rules::Language;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct FileId(pub u32);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct NodeId(pub u32);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct PackageId(pub u32);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum EdgeKind {
    Runtime,
    TypeOnly,
    ReExport,
    SideEffect,
    ModDecl,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileInfo {
    pub id: FileId,
    /// Relative POSIX path from scan root (using `/` separators).
    pub rel_path: String,
    pub language: Language,
    pub package: PackageId,
    pub code_lines: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NodeInfo {
    pub id: NodeId,
    /// Target scope for multi-target builds (e.g. `lib` vs `bin:shell-runtime` in Rust; empty otherwise).
    pub target: String,
    /// Canonical logical module key (e.g. folder path for TS/Zig, `crate::mod` for Rust).
    pub key: String,
    pub language: Language,
    pub file: Option<FileId>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImportEdge {
    pub from_file: FileId,
    pub to_file: FileId,
    pub from_node: NodeId,
    pub to_node: NodeId,
    pub kind: EdgeKind,
    pub line: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct UnresolvedImport {
    pub file: String,
    pub line: u32,
    pub specifier: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Finding {
    pub rule: String,
    pub language: Language,
    pub key: String,
    pub measure: u32,
    pub unit: String,
    pub title: String,
    pub at: String,
    pub notes: Vec<String>,
    pub body: Vec<String>,
}

impl Finding {
    pub fn sort_key(&self) -> (&str, &str, &str, Language) {
        (&self.rule, &self.key, &self.at, self.language)
    }
}

#[derive(Debug, Clone)]
pub struct Model {
    pub root: PathBuf,
    pub files: Vec<FileInfo>,
    pub nodes: Vec<NodeInfo>,
    pub edges: Vec<ImportEdge>,
    pub unresolved_imports: Vec<UnresolvedImport>,
    pub external_unresolved: u32,
    pub opaque_includes: u32,
    /// Findings produced directly by language-specific rules before core normalization.
    pub language_findings: Vec<Finding>,
}

impl Model {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            files: Vec::new(),
            nodes: Vec::new(),
            edges: Vec::new(),
            unresolved_imports: Vec::new(),
            external_unresolved: 0,
            opaque_includes: 0,
            language_findings: Vec::new(),
        }
    }

    pub fn add_file(
        &mut self,
        rel_path: impl Into<String>,
        language: Language,
        package: PackageId,
        code_lines: u32,
    ) -> FileId {
        let id = FileId(u32::try_from(self.files.len()).expect("file count fits in u32"));
        self.files.push(FileInfo {
            id,
            rel_path: rel_path.into(),
            language,
            package,
            code_lines,
        });
        id
    }

    pub fn add_node(
        &mut self,
        key: impl Into<String>,
        language: Language,
        file: Option<FileId>,
    ) -> NodeId {
        self.add_scoped_node("", key, language, file)
    }

    pub fn add_scoped_node(
        &mut self,
        target: impl Into<String>,
        key: impl Into<String>,
        language: Language,
        file: Option<FileId>,
    ) -> NodeId {
        let id = NodeId(u32::try_from(self.nodes.len()).expect("node count fits in u32"));
        self.nodes.push(NodeInfo {
            id,
            target: target.into(),
            key: key.into(),
            language,
            file,
        });
        id
    }

    pub fn add_edge(&mut self, edge: ImportEdge) {
        self.edges.push(edge);
    }

    pub fn file(&self, id: FileId) -> &FileInfo {
        &self.files[id.0 as usize]
    }

    pub fn node(&self, id: NodeId) -> &NodeInfo {
        &self.nodes[id.0 as usize]
    }

    pub fn language_counts(&self) -> BTreeMap<Language, usize> {
        let mut counts = BTreeMap::new();
        for file in &self.files {
            *counts.entry(file.language).or_insert(0) += 1;
        }
        counts
    }
}

pub fn dir_of(rel_path: &str) -> &str {
    match rel_path.rfind('/') {
        Some(idx) => &rel_path[..idx],
        None => ".",
    }
}

pub fn plural(count: usize, singular: &str, plural_word: &str) -> String {
    if count == 1 {
        format!("1 {singular}")
    } else {
        format!("{count} {plural_word}")
    }
}

/// Formats an unambiguous finding key across languages and build targets.
/// Unscoped TypeScript keys stay bare (`src/a <-> src/b`) for baseline compatibility;
/// all other languages or non-empty targets include an explicit `[lang]` or `[lang:target]` prefix.
pub fn scoped_key(language: Language, target: &str, raw_key: String) -> String {
    match (language, target.is_empty()) {
        (Language::Ts, true) => raw_key,
        (_, true) => format!("[{}] {raw_key}", language.as_str()),
        (_, false) => format!("[{}:{target}] {raw_key}", language.as_str()),
    }
}
