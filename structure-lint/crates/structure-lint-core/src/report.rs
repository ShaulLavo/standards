use crate::model::{Finding, UnresolvedImport};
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

pub fn render_text(report: &JsonReport) -> String {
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

    let status = if !report.complete {
        format!(
            "{TOOL_NAME}: incomplete scan ({} files, {} unresolved internal imports)",
            report.files, report.unresolved_internal
        )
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
