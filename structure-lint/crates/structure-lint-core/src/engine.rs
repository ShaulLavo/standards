use crate::config::Config;
use crate::graph::run_cycle_rules;
use crate::layout::{run_long_files, run_wide_directories};
use crate::model::{Finding, Model};
use crate::report::JsonReport;
use crate::rules::{Language, find_rule};
use std::collections::BTreeSet;
use std::path::Path;
use thiserror::Error;

pub const EXIT_CLEAN: i32 = 0;
pub const EXIT_FINDINGS: i32 = 1;
pub const EXIT_ERROR: i32 = 2;

#[derive(Debug, Error)]
pub enum ScanError {
    #[error("{0}")]
    Setup(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CollectMode {
    Full,
    GraphOnly,
}

pub trait LanguageFrontend: Send + Sync {
    fn language(&self) -> Language;
    /// Returns true when this frontend owns the explicit `projects` entry under `root`.
    fn owns_project(&self, root: &Path, entry: &str) -> bool {
        let _ = (root, entry);
        false
    }
    fn collect(
        &self,
        root: &Path,
        config: &Config,
        model: &mut Model,
        mode: CollectMode,
    ) -> Result<(), ScanError>;
}

#[derive(Debug, Clone)]
pub struct ScanOutcome {
    pub report: JsonReport,
    pub exit_code: i32,
}

/// Returns requested languages that had zero scanned files in `languages`.
pub fn missing_required_languages(
    languages: &std::collections::BTreeMap<Language, usize>,
    required_languages: &[Language],
) -> Vec<Language> {
    required_languages
        .iter()
        .copied()
        .filter(|lang| languages.get(lang).copied().unwrap_or(0) == 0)
        .collect()
}

/// Evaluates all enabled rules on `model` and builds a deterministic report + exit code.
/// When `required_languages` is non-empty, every requested language must have at least one
/// scanned file or the scan fails closed (`complete = false`, exit 2).
pub fn evaluate(
    model: &Model,
    config: &Config,
    rule_filter: &[String],
    required_languages: &[Language],
) -> ScanOutcome {
    let filter_set: BTreeSet<&str> = rule_filter.iter().map(String::as_str).collect();
    let active = |rule_id: &str| {
        if !filter_set.is_empty() {
            return filter_set.contains(rule_id);
        }
        config.is_rule_enabled(rule_id)
    };

    let mut findings: Vec<Finding> = Vec::new();
    findings.extend(run_cycle_rules(
        model,
        active("module-cycle"),
        active("import-cycle"),
    ));
    if active("wide-directory") {
        findings.extend(run_wide_directories(model, config));
    }
    if active("long-file") {
        findings.extend(run_long_files(model, config));
    }
    for finding in &model.language_findings {
        if active(&finding.rule) {
            findings.push(finding.clone());
        }
    }

    // Defensive check: every finding must reference a registered rule, matching canonical unit,
    // positive measure, and globally unique `(rule, key)` baseline identity.
    let mut seen_identities: BTreeSet<(&str, &str)> = BTreeSet::new();
    for finding in &findings {
        let spec = find_rule(&finding.rule)
            .unwrap_or_else(|| panic!("unregistered rule emitted: {}", finding.rule));
        assert_eq!(
            finding.unit, spec.unit,
            "finding unit mismatch for rule {}",
            finding.rule
        );
        assert!(
            spec.supports(finding.language),
            "rule {} does not apply to language {}",
            finding.rule,
            finding.language
        );
        assert!(
            finding.measure > 0,
            "finding measure must be positive for rule {}",
            finding.rule
        );
        assert!(
            seen_identities.insert((finding.rule.as_str(), finding.key.as_str())),
            "duplicate baseline identity emitted: {} {}",
            finding.rule,
            finding.key
        );
    }

    let languages = model.language_counts();
    let files = model.files.len();
    let missing_langs = missing_required_languages(&languages, required_languages);
    let complete = files > 0 && model.unresolved_imports.is_empty() && missing_langs.is_empty();
    let report = JsonReport::from_outcome(
        complete,
        files,
        languages,
        model.unresolved_imports.clone(),
        model.external_unresolved,
        model.opaque_includes,
        findings,
    );

    let exit_code = if !report.complete {
        EXIT_ERROR
    } else if report.findings.is_empty() {
        EXIT_CLEAN
    } else {
        EXIT_FINDINGS
    };

    ScanOutcome { report, exit_code }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{EdgeKind, ImportEdge, PackageId, UnresolvedImport};
    use crate::report::render_json;
    use std::path::PathBuf;

    #[test]
    fn incomplete_scan_with_unresolved_import_exits_2_even_with_zero_findings() {
        let mut model = Model::new(PathBuf::from("/repo"));
        model.add_file("src/a.ts", Language::Ts, PackageId(0), 20);
        model.unresolved_imports.push(UnresolvedImport {
            file: "src/a.ts".to_string(),
            line: 1,
            specifier: "@/missing".to_string(),
            reason: "alias did not resolve".to_string(),
        });

        let outcome = evaluate(&model, &Config::default(), &[], &[]);
        assert_eq!(outcome.exit_code, EXIT_ERROR);
        assert!(!outcome.report.complete);
        assert_eq!(outcome.report.unresolved_internal, 1);
        assert!(outcome.report.findings.is_empty());
    }

    #[test]
    fn zero_files_exits_2_fail_closed() {
        let model = Model::new(PathBuf::from("/repo"));
        let outcome = evaluate(&model, &Config::default(), &[], &[]);
        assert_eq!(outcome.exit_code, EXIT_ERROR);
        assert!(!outcome.report.complete);
        assert_eq!(outcome.report.files, 0);
    }

    #[test]
    fn missing_required_language_exits_2_fail_closed() {
        let mut model = Model::new(PathBuf::from("/repo"));
        model.add_file("main.go", Language::Go, PackageId(0), 10);
        let outcome = evaluate(
            &model,
            &Config::default(),
            &[],
            &[Language::Go, Language::Rust],
        );
        assert_eq!(outcome.exit_code, EXIT_ERROR);
        assert!(!outcome.report.complete);
        assert_eq!(outcome.report.files, 1);
    }

    #[test]
    fn json_output_is_byte_identical_regardless_of_insertion_order() {
        let mut m1 = Model::new(PathBuf::from("/repo"));
        let a1 = m1.add_file("src/a/x.ts", Language::Ts, PackageId(0), 1600);
        let b1 = m1.add_file("src/b/x.ts", Language::Ts, PackageId(0), 1700);
        let na1 = m1.add_node("src/a", Language::Ts, None);
        let nb1 = m1.add_node("src/b", Language::Ts, None);
        m1.add_edge(ImportEdge {
            from_file: a1,
            to_file: b1,
            from_node: na1,
            to_node: nb1,
            kind: EdgeKind::Runtime,
            line: 1,
        });
        m1.add_edge(ImportEdge {
            from_file: b1,
            to_file: a1,
            from_node: nb1,
            to_node: na1,
            kind: EdgeKind::Runtime,
            line: 1,
        });

        let mut m2 = Model::new(PathBuf::from("/repo"));
        let b2 = m2.add_file("src/b/x.ts", Language::Ts, PackageId(0), 1700);
        let a2 = m2.add_file("src/a/x.ts", Language::Ts, PackageId(0), 1600);
        let nb2 = m2.add_node("src/b", Language::Ts, None);
        let na2 = m2.add_node("src/a", Language::Ts, None);
        m2.add_edge(ImportEdge {
            from_file: b2,
            to_file: a2,
            from_node: nb2,
            to_node: na2,
            kind: EdgeKind::Runtime,
            line: 1,
        });
        m2.add_edge(ImportEdge {
            from_file: a2,
            to_file: b2,
            from_node: na2,
            to_node: nb2,
            kind: EdgeKind::Runtime,
            line: 1,
        });

        let j1 = render_json(&evaluate(&m1, &Config::default(), &[], &[]).report);
        let j2 = render_json(&evaluate(&m2, &Config::default(), &[], &[]).report);
        assert_eq!(j1, j2);
    }
}
