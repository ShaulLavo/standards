use crate::engine::missing_required_languages;
use crate::model::{EdgeKind, Finding, Model, UnresolvedImport};
use crate::rules::Language;
use crate::{SCHEMA_VERSION, TOOL_NAME, TOOL_VERSION};
use serde::Serialize;
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutputFormat {
    Text,
    Json,
}

#[derive(Debug, Clone, Serialize)]
pub struct ToolIdentity {
    pub name: &'static str,
    pub version: &'static str,
}

#[derive(Debug, Clone, Serialize)]
pub struct GraphFile {
    pub path: String,
    pub language: Language,
    pub code_lines: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub struct GraphEdge {
    pub from: String,
    pub to: String,
    pub from_module: String,
    pub to_module: String,
    pub kind: &'static str,
    pub line: u32,
}

#[derive(Debug, Clone, Serialize)]
pub struct GraphReport {
    pub schema_version: u32,
    pub tool: ToolIdentity,
    pub complete: bool,
    pub files: Vec<GraphFile>,
    pub edges: Vec<GraphEdge>,
    pub unresolved_internal: usize,
    pub unresolved_imports: Vec<UnresolvedImport>,
    pub external_unresolved: u32,
    pub opaque_includes: u32,
}

fn edge_kind_label(kind: EdgeKind) -> &'static str {
    match kind {
        EdgeKind::Runtime => "runtime",
        EdgeKind::TypeOnly => "type-only",
        EdgeKind::ReExport => "re-export",
        EdgeKind::SideEffect => "side-effect",
        EdgeKind::ModDecl => "mod-decl",
    }
}

pub fn build_graph_report(model: &Model, required_languages: &[Language]) -> GraphReport {
    let mut files: Vec<GraphFile> = model
        .files
        .iter()
        .map(|f| GraphFile {
            path: f.rel_path.clone(),
            language: f.language,
            code_lines: f.code_lines,
        })
        .collect();
    files.sort_by(|a, b| a.path.cmp(&b.path));

    let mut edges: Vec<GraphEdge> = model
        .edges
        .iter()
        .map(|e| GraphEdge {
            from: model.file(e.from_file).rel_path.clone(),
            to: model.file(e.to_file).rel_path.clone(),
            from_module: model.node(e.from_node).key.clone(),
            to_module: model.node(e.to_node).key.clone(),
            kind: edge_kind_label(e.kind),
            line: e.line,
        })
        .collect();
    edges.sort();
    edges.dedup();

    let mut unresolved_imports = model.unresolved_imports.clone();
    unresolved_imports.sort();
    unresolved_imports.dedup();
    let unresolved_internal = unresolved_imports.len();
    let missing_langs = missing_required_languages(&model.language_counts(), required_languages);
    let complete = !files.is_empty() && unresolved_internal == 0 && missing_langs.is_empty();

    GraphReport {
        schema_version: SCHEMA_VERSION,
        tool: ToolIdentity {
            name: TOOL_NAME,
            version: TOOL_VERSION,
        },
        complete,
        files,
        edges,
        unresolved_internal,
        unresolved_imports,
        external_unresolved: model.external_unresolved,
        opaque_includes: model.opaque_includes,
    }
}

pub fn render_graph_json(graph: &GraphReport) -> String {
    serde_json::to_string_pretty(graph).expect("GraphReport serialization is infallible")
}

pub fn format_incomplete_diagnostics(
    files: usize,
    unresolved: &[UnresolvedImport],
    missing_languages: &[Language],
) -> String {
    let mut lines = Vec::new();
    for item in unresolved {
        lines.push(format!(
            "error[unresolved-import]: {}:{} cannot resolve \"{}\" ({})",
            item.file, item.line, item.specifier, item.reason
        ));
    }
    if !missing_languages.is_empty() {
        let names = missing_languages
            .iter()
            .map(|l| l.as_str())
            .collect::<Vec<_>>()
            .join(", ");
        lines.push(format!(
            "error[missing-language]: requested language(s) scanned zero files: {names}"
        ));
    }
    if files == 0 {
        lines.push(format!("{TOOL_NAME}: no in-scope source files found"));
    } else if !missing_languages.is_empty() && unresolved.is_empty() {
        lines.push(format!(
            "{TOOL_NAME}: incomplete scan ({files} files, missing requested language coverage)"
        ));
    } else {
        lines.push(format!(
            "{TOOL_NAME}: incomplete scan ({files} files, {} unresolved internal imports)",
            unresolved.len()
        ));
    }
    lines.join("\n")
}

#[derive(Debug, Clone, Serialize)]
pub struct JsonReport {
    pub schema_version: u32,
    pub tool: ToolIdentity,
    pub complete: bool,
    pub files: usize,
    pub languages: BTreeMap<Language, usize>,
    pub unresolved_internal: usize,
    pub unresolved_imports: Vec<UnresolvedImport>,
    pub external_unresolved: u32,
    pub opaque_includes: u32,
    pub findings: Vec<Finding>,
}

impl JsonReport {
    pub fn from_outcome(
        complete: bool,
        files: usize,
        languages: BTreeMap<Language, usize>,
        mut unresolved_imports: Vec<UnresolvedImport>,
        external_unresolved: u32,
        opaque_includes: u32,
        mut findings: Vec<Finding>,
    ) -> Self {
        unresolved_imports.sort();
        unresolved_imports.dedup();
        findings.sort_by(|a, b| a.sort_key().cmp(&b.sort_key()));
        let unresolved_internal = unresolved_imports.len();
        Self {
            schema_version: SCHEMA_VERSION,
            tool: ToolIdentity {
                name: TOOL_NAME,
                version: TOOL_VERSION,
            },
            complete,
            files,
            languages,
            unresolved_internal,
            unresolved_imports,
            external_unresolved,
            opaque_includes,
            findings,
        }
    }
}

pub fn render_json(report: &JsonReport) -> String {
    serde_json::to_string_pretty(report).expect("JsonReport serialization is infallible")
}

pub fn render_text(report: &JsonReport, missing_languages: &[Language]) -> String {
    let mut blocks = Vec::new();
    for finding in &report.findings {
        let mut lines = vec![
            format!("error[{}]: {}", finding.rule, finding.title),
            format!("  --> {}", finding.at),
        ];
        for note in &finding.notes {
            lines.push(format!("  = note: {note}"));
        }
        for line in &finding.body {
            lines.push(format!("    {line}"));
        }
        blocks.push(lines.join("\n"));
    }

    for item in &report.unresolved_imports {
        blocks.push(format!(
            "error[unresolved-import]: {}:{} cannot resolve \"{}\" ({})",
            item.file, item.line, item.specifier, item.reason
        ));
    }

    if !missing_languages.is_empty() {
        let names = missing_languages
            .iter()
            .map(|l| l.as_str())
            .collect::<Vec<_>>()
            .join(", ");
        blocks.push(format!(
            "error[missing-language]: requested language(s) scanned zero files: {names}"
        ));
    }

    let status = if !report.complete {
        if !missing_languages.is_empty() && report.unresolved_internal == 0 {
            format!(
                "{TOOL_NAME}: incomplete scan ({} files, missing requested language coverage)",
                report.files
            )
        } else {
            format!(
                "{TOOL_NAME}: incomplete scan ({} files, {} unresolved internal imports)",
                report.files, report.unresolved_internal
            )
        }
    } else {
        format!(
            "{TOOL_NAME}: {} files, {} findings",
            report.files,
            report.findings.len()
        )
    };
    blocks.push(status);
    blocks.join("\n\n")
}
