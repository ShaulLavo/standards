use serde::{Deserialize, Serialize};
use std::fmt;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Language {
    Ts,
    Rust,
    Go,
    Zig,
}

impl Language {
    pub const ALL: [Language; 4] = [Language::Ts, Language::Rust, Language::Go, Language::Zig];

    pub fn as_str(self) -> &'static str {
        match self {
            Language::Ts => "ts",
            Language::Rust => "rust",
            Language::Go => "go",
            Language::Zig => "zig",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "ts" => Some(Language::Ts),
            "rust" => Some(Language::Rust),
            "go" => Some(Language::Go),
            "zig" => Some(Language::Zig),
            _ => None,
        }
    }
}

impl fmt::Display for Language {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RuleOptionSpec {
    pub name: &'static str,
    pub default_value: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RuleSpec {
    pub id: &'static str,
    pub unit: &'static str,
    pub languages: &'static [Language],
    pub options: &'static [RuleOptionSpec],
    pub summary: &'static str,
    pub fix: &'static str,
}

impl RuleSpec {
    pub fn supports(&self, language: Language) -> bool {
        self.languages.contains(&language)
    }

    pub fn default_option(&self, name: &str) -> Option<u32> {
        self.options
            .iter()
            .find(|opt| opt.name == name)
            .map(|opt| opt.default_value)
    }
}

const TS_RUST_ZIG: &[Language] = &[Language::Ts, Language::Rust, Language::Zig];
const RUST_ZIG: &[Language] = &[Language::Rust, Language::Zig];
const ALL_LANGS: &[Language] = &[Language::Ts, Language::Rust, Language::Go, Language::Zig];

/// Rules implemented and runnable in the current build.
/// Frontend-specific rules are added alongside their owning language slice.
pub const RULES: &[RuleSpec] = &[
    RuleSpec {
        id: "module-cycle",
        unit: "edges",
        languages: TS_RUST_ZIG,
        options: &[],
        summary: "Modules depend on each other in a cycle. Measure counts distinct cross-module file pairs inside the cycle.",
        fix: "Pick the lower layer, move shared pieces down or invert the upward call, and remove the named upward imports.",
    },
    RuleSpec {
        id: "import-cycle",
        unit: "files",
        languages: RUST_ZIG,
        options: &[],
        summary: "Files import each other in a loop no module cycle explains.",
        fix: "Extract the shared responsibility into a lower file, or merge the two files if they form one concept.",
    },
    RuleSpec {
        id: "wide-directory",
        unit: "entries",
        languages: ALL_LANGS,
        options: &[RuleOptionSpec {
            name: "max",
            default_value: 40,
        }],
        summary: "A directory holds too many source files and subdirectories (for Go, child sub-packages).",
        fix: "Group related files into cohesive subdirectories with narrow entry points.",
    },
    RuleSpec {
        id: "long-file",
        unit: "lines",
        languages: ALL_LANGS,
        options: &[RuleOptionSpec {
            name: "max",
            default_value: 1500,
        }],
        summary: "A source file exceeds the maximum count of non-data, non-test code lines.",
        fix: "Extract distinct concepts behind small interfaces rather than splitting at arbitrary line numbers.",
    },
];

pub fn find_rule(id: &str) -> Option<&'static RuleSpec> {
    RULES.iter().find(|rule| rule.id == id)
}

pub fn format_rule_list() -> String {
    let mut lines = Vec::with_capacity(RULES.len());
    for rule in RULES {
        let langs = rule
            .languages
            .iter()
            .map(|l| l.as_str())
            .collect::<Vec<_>>()
            .join(",");
        lines.push(format!(
            "{:<20} {:<18} {:<14} {}",
            rule.id, langs, rule.unit, rule.summary
        ));
    }
    lines.join("\n")
}

pub fn format_rule_explanation(rule: &RuleSpec) -> String {
    let langs = rule
        .languages
        .iter()
        .map(|l| l.as_str())
        .collect::<Vec<_>>()
        .join(", ");
    let mut out = format!(
        "{} ({})\nMeasure: {}\n\n{}\n\nFix: {}",
        rule.id, langs, rule.unit, rule.summary, rule.fix
    );
    if !rule.options.is_empty() {
        let defaults = rule
            .options
            .iter()
            .map(|opt| format!("{}={}", opt.name, opt.default_value))
            .collect::<Vec<_>>()
            .join(", ");
        out.push_str(&format!("\nDefaults: {defaults}"));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn rule_ids_are_unique_and_lookup_succeeds() {
        let mut seen = HashSet::new();
        for rule in RULES {
            assert!(seen.insert(rule.id), "duplicate rule id {}", rule.id);
            assert_eq!(find_rule(rule.id), Some(rule));
            assert!(!rule.unit.is_empty());
            assert!(!rule.languages.is_empty());
        }
        assert!(find_rule("unknown-rule").is_none());
        assert!(find_rule("tangle").is_none());
    }

    #[test]
    fn ts_does_not_enable_import_cycle() {
        let import_cycle = find_rule("import-cycle").expect("import-cycle exists");
        assert!(!import_cycle.supports(Language::Ts));
        assert!(import_cycle.supports(Language::Rust));
        assert!(import_cycle.supports(Language::Zig));
    }
}
