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
const TS_ONLY: &[Language] = &[Language::Ts];
const RUST_ONLY: &[Language] = &[Language::Rust];
const GO_ONLY: &[Language] = &[Language::Go];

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
        id: "tangle",
        unit: "pair",
        languages: ALL_LANGS,
        options: &[],
        summary: "Two types in different files depend on each other in value or method-call positions.",
        fix: "Let one owner coordinate both types, or invert one side through a callback or trait/interface.",
    },
    RuleSpec {
        id: "field-leak",
        unit: "files",
        languages: ALL_LANGS,
        options: &[RuleOptionSpec {
            name: "minUsers",
            default_value: 1,
        }],
        summary: "Another file mutates a public field or collection owned by a type with behavior.",
        fix: "Expose a method expressing the caller's intent instead of mutating internal fields from outside.",
    },
    RuleSpec {
        id: "shared-state",
        unit: "files",
        languages: ALL_LANGS,
        options: &[RuleOptionSpec {
            name: "minWriters",
            default_value: 2,
        }],
        summary: "Module-level mutable state is modified by two or more other files.",
        fix: "Keep the state private to its owning module and expose narrow operations over it.",
    },
    RuleSpec {
        id: "shallow-module",
        unit: "forwards",
        languages: ALL_LANGS,
        options: &[RuleOptionSpec {
            name: "minForwards",
            default_value: 3,
        }],
        summary: "A file or type consists mostly of pass-through wrappers that forward arguments directly to another module.",
        fix: "Call the underlying target directly, or give the wrapper real abstraction work.",
    },
    RuleSpec {
        id: "wide-injection",
        unit: "collaborators",
        languages: ALL_LANGS,
        options: &[RuleOptionSpec {
            name: "max",
            default_value: 9,
        }],
        summary: "A type depends on too many injected collaborators through its constructor or fields.",
        fix: "Group collaborators by responsibility and split the type along cohesive boundaries.",
    },
    RuleSpec {
        id: "duplicate-type",
        unit: "copies",
        languages: ALL_LANGS,
        options: &[RuleOptionSpec {
            name: "minMembers",
            default_value: 4,
        }],
        summary: "A type with the same name and normalized member shape is declared multiple times in the same package.",
        fix: "Keep one canonical declaration in the owning module and import it everywhere else.",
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
    RuleSpec {
        id: "prop-drilling",
        unit: "hops",
        languages: TS_ONLY,
        options: &[RuleOptionSpec {
            name: "minComponents",
            default_value: 3,
        }],
        summary: "A JSX prop passes untouched through multiple components across files.",
        fix: "Compose via children from the owning component, or read the value from context or a store.",
    },
    RuleSpec {
        id: "wide-component",
        unit: "hooks",
        languages: TS_ONLY,
        options: &[RuleOptionSpec {
            name: "max",
            default_value: 15,
        }],
        summary: "A component or custom hook declares too many state hooks and effects together.",
        fix: "Group related state and effects into focused hooks or child components.",
    },
    RuleSpec {
        id: "forward-ref",
        unit: "occurrences",
        languages: TS_ONLY,
        options: &[],
        summary: "NestJS or Angular forwardRef() defers a cross-file dependency cycle.",
        fix: "Extract shared state into a lower provider or invert one direction with an event.",
    },
    RuleSpec {
        id: "rust/arc-mutex-leak",
        unit: "sites",
        languages: RUST_ONLY,
        options: &[],
        summary: "A public field or public function signature exposes Arc<Mutex<T>>, Arc<RwLock<T>>, or Rc<RefCell<T>> across module boundaries.",
        fix: "Keep synchronization primitives private and expose domain methods on the owning type.",
    },
    RuleSpec {
        id: "go/wide-package",
        unit: "files",
        languages: GO_ONLY,
        options: &[RuleOptionSpec {
            name: "max",
            default_value: 80,
        }],
        summary: "A single Go package holds too many non-test source files in the active build profile.",
        fix: "Split cohesive subsystems into dedicated internal packages with narrow exported APIs.",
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
    }

    #[test]
    fn ts_does_not_enable_import_cycle() {
        let import_cycle = find_rule("import-cycle").expect("import-cycle exists");
        assert!(!import_cycle.supports(Language::Ts));
        assert!(import_cycle.supports(Language::Rust));
        assert!(import_cycle.supports(Language::Zig));
    }
}
