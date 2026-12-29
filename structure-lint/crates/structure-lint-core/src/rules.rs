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
    /// A managed config may lower this option from its default, never raise it.
    pub tunable: bool,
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
        self.option(name).map(|opt| opt.default_value)
    }

    pub fn option(&self, name: &str) -> Option<&'static RuleOptionSpec> {
        self.options.iter().find(|opt| opt.name == name)
    }
}

pub const COMPONENT_FILES: &str = "component-files";

const TS_ONLY: &[Language] = &[Language::Ts];
const RUST_ONLY: &[Language] = &[Language::Rust];
const GO_ONLY: &[Language] = &[Language::Go];
const TS_GO: &[Language] = &[Language::Ts, Language::Go];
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
        id: "tangle",
        unit: "pair",
        languages: ALL_LANGS,
        options: &[],
        summary: "Two classes or types in separate files reference each other at runtime or call methods on each other.",
        fix: "Move the shared protocol to an interface, trait, or third coordinator, or invert one direction into a callback.",
    },
    RuleSpec {
        id: "field-leak",
        unit: "files",
        languages: ALL_LANGS,
        options: &[RuleOptionSpec {
            name: "minUsers",
            default_value: 1,
            tunable: false,
        }],
        summary: "Other files mutate a class or behavior struct's public fields directly instead of calling a method.",
        fix: "Make the field private or readonly and expose domain methods on the owning type.",
    },
    RuleSpec {
        id: "shared-state",
        unit: "files",
        languages: ALL_LANGS,
        options: &[RuleOptionSpec {
            name: "minWriters",
            default_value: 2,
            tunable: false,
        }],
        summary: "Module-level mutable state is written directly from multiple other files.",
        fix: "Encapsulate the state behind functions in the declaring module so invariants stay in one place.",
    },
    RuleSpec {
        id: "shallow-module",
        unit: "forwards",
        languages: ALL_LANGS,
        options: &[RuleOptionSpec {
            name: "minForwards",
            default_value: 3,
            tunable: false,
        }],
        summary: "A file, module, or type mostly forwards its arguments directly to another module without adding behavior.",
        fix: "Remove the pass-through layer and call the target directly, or give the wrapper a real abstraction.",
    },
    RuleSpec {
        id: "wide-injection",
        unit: "collaborators",
        languages: ALL_LANGS,
        options: &[RuleOptionSpec {
            name: "max",
            default_value: 9,
            tunable: false,
        }],
        summary: "A class or struct injects too many collaborators through its constructor, inject() calls, or fields.",
        fix: "Split the type along the distinct jobs its collaborators serve.",
    },
    RuleSpec {
        id: "forward-ref",
        unit: "occurrences",
        languages: TS_ONLY,
        options: &[],
        summary: "A DI container uses forwardRef() to paper over a circular dependency.",
        fix: "Break the underlying dependency cycle instead of deferring token resolution.",
    },
    RuleSpec {
        id: "prop-drilling",
        unit: "hops",
        languages: TS_ONLY,
        options: &[RuleOptionSpec {
            name: "minComponents",
            default_value: 3,
            tunable: false,
        }],
        summary: "A prop passes unchanged through several intermediate components that never read it.",
        fix: "Compose children directly or provide the shared state closer to the consumer.",
    },
    RuleSpec {
        id: "wide-component",
        unit: "hooks",
        languages: TS_ONLY,
        options: &[RuleOptionSpec {
            name: "max",
            default_value: 15,
            tunable: false,
        }],
        summary: "A component or custom hook declares too many state hooks and effects.",
        fix: "Extract cohesive groups of state and effects into focused hooks or child components.",
    },
    RuleSpec {
        id: "duplicate-type",
        unit: "copies",
        languages: ALL_LANGS,
        options: &[RuleOptionSpec {
            name: "minMembers",
            default_value: 4,
            tunable: false,
        }],
        summary: "An identical interface, struct, object type, union, or enum shape is declared in multiple files of the same package or crate.",
        fix: "Keep one canonical type definition and import it from the other files.",
    },
    RuleSpec {
        id: "rust/arc-mutex-leak",
        unit: "sites",
        languages: RUST_ONLY,
        options: &[],
        summary: "Public struct fields or public function signatures expose Arc<Mutex<T>>, Arc<RwLock<T>>, or Rc<RefCell<T>> across module boundaries.",
        fix: "Keep synchronization primitives private to the owning type and expose domain methods instead.",
    },
    RuleSpec {
        id: "go/wide-package",
        unit: "files",
        languages: GO_ONLY,
        options: &[RuleOptionSpec {
            name: "max",
            default_value: 80,
            tunable: false,
        }],
        summary: "A Go package holds too many non-test source files in the active build profile.",
        fix: "Split cohesive responsibilities into separate Go packages with narrow exported APIs.",
    },
    RuleSpec {
        id: "scattered-string-domain",
        unit: "sites",
        languages: TS_GO,
        options: &[],
        summary: "An identifier-like string literal participating in a multi-value comparison or switch is scattered across multiple files of the same package.",
        fix: "Define the domain values once in a typed constant object or enum (TypeScript `as const` object or `enum`; Go typed `const` / `iota` enum) in the owning package and reference those constants instead of raw string literals.",
    },
    RuleSpec {
        id: "magic-atomic-literal",
        unit: "sites",
        languages: TS_ONLY,
        options: &[],
        summary: "A raw integer or BigInt literal is used as a state, sentinel, bitmask, non-zero slot index (including a `+` or `-` offset such as the `1` in `base + 1`), or return-value equality check in an Atomics operation.",
        fix: "Define SharedArrayBuffer states, sentinels, bitmasks, and word offsets once in an `as const` object or named `const` and reference that symbol in Atomics calls and comparisons.",
    },
    RuleSpec {
        id: "magic-byte-width",
        unit: "sites",
        languages: TS_ONLY,
        options: &[],
        summary: "A raw 2, 4 or 8 converts between bytes and elements (`*`, `/`, or a shift of 1 to 3) in an Atomics index, a typed-array or DataView byte offset or length, or an ArrayBuffer or SharedArrayBuffer size, or a conditional selects between raw widths 4 and 8.",
        fix: "Use `T.BYTES_PER_ELEMENT` or the layout's named word stride or offset.",
    },
    RuleSpec {
        id: "magic-numeric-branch",
        unit: "sites",
        languages: TS_GO,
        options: &[],
        summary: "A switch, if/else-if chain, or logical equality chain branches on three or more distinct raw integer or BigInt literals for the same target.",
        fix: "Define discrete numeric states, opcodes, errnos, and protocol codes once in named constants or enums (TypeScript `as const` object or `enum`; Go typed `const` / `iota`) and branch on those symbols instead of raw numbers.",
    },
    RuleSpec {
        id: COMPONENT_FILES,
        unit: "declarations",
        languages: TS_ONLY,
        options: &[],
        summary: "Opt in with [rules] component-files = true. Count extra components, hooks and utilities per file. A list may keep its item and a component may keep private helper components of at most 15 lines.",
        fix: "Give each component and hook its own file. Move other top-level functions to a nearby utils file.",
    },
    RuleSpec {
        id: "long-boolean-chain",
        unit: "chains",
        languages: TS_ONLY,
        options: &[RuleOptionSpec {
            name: "max",
            default_value: 10,
            tunable: true,
        }],
        summary: "A single `&&`/`||` expression has more operands than the maximum. Parentheses and mixed `&&`/`||` stay one chain; `??`, conditionals, calls and nested functions end it. Test files are checked too.",
        fix: "Name the conditions: pull groups into named `const`s or small predicate functions, or use early returns.",
    },
    RuleSpec {
        id: "wide-directory",
        unit: "entries",
        languages: ALL_LANGS,
        options: &[RuleOptionSpec {
            name: "max",
            default_value: 40,
            tunable: false,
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
            tunable: false,
        }],
        summary: "A source file exceeds the maximum count of non-data, non-test code lines.",
        fix: "Extract distinct concepts behind small interfaces rather than splitting at arbitrary line numbers.",
    },
];

pub fn find_rule(id: &str) -> Option<&'static RuleSpec> {
    RULES.iter().find(|rule| rule.id == id)
}

/// Shared eligibility predicate for `scattered-string-domain` literals across language frontends:
/// ASCII identifier-like tokens of length 2..=48 (`^[a-zA-Z][a-zA-Z0-9_-]{1,47}$`).
pub fn is_domain_ident_token(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.len() < 2 || bytes.len() > 48 {
        return false;
    }
    if !bytes[0].is_ascii_alphabetic() {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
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
        assert!(find_rule("tangle").is_some());
        assert!(find_rule("duplicate-type").is_some());
    }

    #[test]
    fn ts_does_not_enable_import_cycle() {
        let import_cycle = find_rule("import-cycle").expect("import-cycle exists");
        assert!(!import_cycle.supports(Language::Ts));
        assert!(import_cycle.supports(Language::Rust));
        assert!(import_cycle.supports(Language::Zig));
    }
}
