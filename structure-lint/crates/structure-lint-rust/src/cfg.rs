use rustc_hash::{FxHashMap, FxHashSet};
use syn::parse::Parser;
use syn::punctuated::Punctuated;
use syn::{Attribute, Expr, ExprLit, Lit, Meta, Token};

pub const DEFAULT_RUST_TARGET: &str = "x86_64-unknown-linux-gnu";

struct TargetSpec {
    triple: &'static str,
    arch: &'static str,
    vendor: &'static str,
    os: &'static str,
    env: &'static str,
    abi: &'static str,
    pointer_width: &'static str,
    endian: &'static str,
    panic: &'static str,
    families: &'static [&'static str],
    features: &'static [&'static str],
    atomics: &'static [&'static str],
    atomic_prim_align: &'static [&'static str],
}

const ATOMICS_32: &[&str] = &["8", "16", "32", "ptr"];
const ATOMICS_64: &[&str] = &["8", "16", "32", "64", "ptr"];
const ATOMICS_64_128: &[&str] = &["8", "16", "32", "64", "128", "ptr"];

const FEAT_X86_BASE: &[&str] = &["fxsr", "sse", "sse2"];
const FEAT_X86_MUSL: &[&str] = &["crt-static", "fxsr", "sse", "sse2"];
const FEAT_X86_WIN: &[&str] = &["cmpxchg16b", "fxsr", "sse", "sse2", "sse3"];
const FEAT_X86_DARWIN: &[&str] = &[
    "cmpxchg16b",
    "fxsr",
    "sse",
    "sse2",
    "sse3",
    "sse4.1",
    "ssse3",
];
const FEAT_X86_ANDROID: &[&str] = &[
    "fxsr", "popcnt", "sse", "sse2", "sse3", "sse4.1", "sse4.2", "ssse3",
];
const FEAT_AARCH64_BASE: &[&str] = &["neon"];
const FEAT_AARCH64_MUSL: &[&str] = &["crt-static", "neon"];
const FEAT_AARCH64_IOS: &[&str] = &["aes", "neon", "pmuv3", "sha2"];
const FEAT_AARCH64_IOS_SIM: &[&str] = &[
    "aes", "crc", "dpb", "fcma", "fp16", "jsconv", "lor", "lse", "neon", "paca", "pacg", "pan",
    "pmuv3", "ras", "rcpc", "rdm", "sha2", "vh",
];
const FEAT_AARCH64_DARWIN: &[&str] = &[
    "aes", "crc", "dit", "dotprod", "dpb", "dpb2", "fcma", "fhm", "flagm", "fp16", "frintts",
    "jsconv", "lor", "lse", "neon", "paca", "pacg", "pan", "pmuv3", "ras", "rcpc", "rcpc2", "rdm",
    "sb", "sha2", "sha3", "ssbs", "vh",
];
const FEAT_WASM_UNKNOWN: &[&str] = &[
    "bulk-memory",
    "multivalue",
    "mutable-globals",
    "nontrapping-fptoint",
    "reference-types",
    "sign-ext",
];
const FEAT_WASM_WASI: &[&str] = &[
    "bulk-memory",
    "crt-static",
    "multivalue",
    "mutable-globals",
    "nontrapping-fptoint",
    "reference-types",
    "sign-ext",
];

const KNOWN_TARGETS: &[TargetSpec] = &[
    TargetSpec {
        triple: "x86_64-unknown-linux-gnu",
        arch: "x86_64",
        vendor: "unknown",
        os: "linux",
        env: "gnu",
        abi: "",
        pointer_width: "64",
        endian: "little",
        panic: "unwind",
        families: &["unix"],
        features: FEAT_X86_BASE,
        atomics: ATOMICS_64,
        atomic_prim_align: ATOMICS_64,
    },
    TargetSpec {
        triple: "x86_64-unknown-linux-musl",
        arch: "x86_64",
        vendor: "unknown",
        os: "linux",
        env: "musl",
        abi: "",
        pointer_width: "64",
        endian: "little",
        panic: "unwind",
        families: &["unix"],
        features: FEAT_X86_MUSL,
        atomics: ATOMICS_64,
        atomic_prim_align: ATOMICS_64,
    },
    TargetSpec {
        triple: "aarch64-unknown-linux-gnu",
        arch: "aarch64",
        vendor: "unknown",
        os: "linux",
        env: "gnu",
        abi: "",
        pointer_width: "64",
        endian: "little",
        panic: "unwind",
        families: &["unix"],
        features: FEAT_AARCH64_BASE,
        atomics: ATOMICS_64_128,
        atomic_prim_align: ATOMICS_64_128,
    },
    TargetSpec {
        triple: "aarch64-unknown-linux-musl",
        arch: "aarch64",
        vendor: "unknown",
        os: "linux",
        env: "musl",
        abi: "",
        pointer_width: "64",
        endian: "little",
        panic: "unwind",
        families: &["unix"],
        features: FEAT_AARCH64_MUSL,
        atomics: ATOMICS_64_128,
        atomic_prim_align: ATOMICS_64_128,
    },
    TargetSpec {
        triple: "i686-unknown-linux-gnu",
        arch: "x86",
        vendor: "unknown",
        os: "linux",
        env: "gnu",
        abi: "",
        pointer_width: "32",
        endian: "little",
        panic: "unwind",
        families: &["unix"],
        features: FEAT_X86_BASE,
        atomics: ATOMICS_64,
        atomic_prim_align: ATOMICS_32,
    },
    TargetSpec {
        triple: "i686-unknown-linux-musl",
        arch: "x86",
        vendor: "unknown",
        os: "linux",
        env: "musl",
        abi: "",
        pointer_width: "32",
        endian: "little",
        panic: "unwind",
        families: &["unix"],
        features: FEAT_X86_MUSL,
        atomics: ATOMICS_64,
        atomic_prim_align: ATOMICS_32,
    },
    TargetSpec {
        triple: "x86_64-apple-darwin",
        arch: "x86_64",
        vendor: "apple",
        os: "macos",
        env: "",
        abi: "",
        pointer_width: "64",
        endian: "little",
        panic: "unwind",
        families: &["unix"],
        features: FEAT_X86_DARWIN,
        atomics: ATOMICS_64_128,
        atomic_prim_align: ATOMICS_64_128,
    },
    TargetSpec {
        triple: "aarch64-apple-darwin",
        arch: "aarch64",
        vendor: "apple",
        os: "macos",
        env: "",
        abi: "",
        pointer_width: "64",
        endian: "little",
        panic: "unwind",
        families: &["unix"],
        features: FEAT_AARCH64_DARWIN,
        atomics: ATOMICS_64_128,
        atomic_prim_align: ATOMICS_64_128,
    },
    TargetSpec {
        triple: "aarch64-apple-ios",
        arch: "aarch64",
        vendor: "apple",
        os: "ios",
        env: "",
        abi: "",
        pointer_width: "64",
        endian: "little",
        panic: "unwind",
        families: &["unix"],
        features: FEAT_AARCH64_IOS,
        atomics: ATOMICS_64_128,
        atomic_prim_align: ATOMICS_64_128,
    },
    TargetSpec {
        triple: "aarch64-apple-ios-sim",
        arch: "aarch64",
        vendor: "apple",
        os: "ios",
        env: "sim",
        abi: "sim",
        pointer_width: "64",
        endian: "little",
        panic: "unwind",
        families: &["unix"],
        features: FEAT_AARCH64_IOS_SIM,
        atomics: ATOMICS_64_128,
        atomic_prim_align: ATOMICS_64_128,
    },
    TargetSpec {
        triple: "x86_64-pc-windows-msvc",
        arch: "x86_64",
        vendor: "pc",
        os: "windows",
        env: "msvc",
        abi: "",
        pointer_width: "64",
        endian: "little",
        panic: "unwind",
        families: &["windows"],
        features: FEAT_X86_WIN,
        atomics: ATOMICS_64_128,
        atomic_prim_align: ATOMICS_64_128,
    },
    TargetSpec {
        triple: "x86_64-pc-windows-gnu",
        arch: "x86_64",
        vendor: "pc",
        os: "windows",
        env: "gnu",
        abi: "",
        pointer_width: "64",
        endian: "little",
        panic: "unwind",
        families: &["windows"],
        features: FEAT_X86_WIN,
        atomics: ATOMICS_64_128,
        atomic_prim_align: ATOMICS_64_128,
    },
    TargetSpec {
        triple: "aarch64-pc-windows-msvc",
        arch: "aarch64",
        vendor: "pc",
        os: "windows",
        env: "msvc",
        abi: "",
        pointer_width: "64",
        endian: "little",
        panic: "unwind",
        families: &["windows"],
        features: FEAT_AARCH64_BASE,
        atomics: ATOMICS_64_128,
        atomic_prim_align: ATOMICS_64_128,
    },
    TargetSpec {
        triple: "i686-pc-windows-msvc",
        arch: "x86",
        vendor: "pc",
        os: "windows",
        env: "msvc",
        abi: "",
        pointer_width: "32",
        endian: "little",
        panic: "unwind",
        families: &["windows"],
        features: FEAT_X86_BASE,
        atomics: ATOMICS_64,
        atomic_prim_align: ATOMICS_64,
    },
    TargetSpec {
        triple: "i686-pc-windows-gnu",
        arch: "x86",
        vendor: "pc",
        os: "windows",
        env: "gnu",
        abi: "",
        pointer_width: "32",
        endian: "little",
        panic: "unwind",
        families: &["windows"],
        features: FEAT_X86_BASE,
        atomics: ATOMICS_64,
        atomic_prim_align: ATOMICS_64,
    },
    TargetSpec {
        triple: "wasm32-unknown-unknown",
        arch: "wasm32",
        vendor: "unknown",
        os: "unknown",
        env: "",
        abi: "",
        pointer_width: "32",
        endian: "little",
        panic: "abort",
        families: &["wasm"],
        features: FEAT_WASM_UNKNOWN,
        atomics: ATOMICS_64,
        atomic_prim_align: ATOMICS_64,
    },
    TargetSpec {
        triple: "wasm32-wasip1",
        arch: "wasm32",
        vendor: "unknown",
        os: "wasi",
        env: "p1",
        abi: "",
        pointer_width: "32",
        endian: "little",
        panic: "abort",
        families: &["wasm"],
        features: FEAT_WASM_WASI,
        atomics: ATOMICS_64,
        atomic_prim_align: ATOMICS_64,
    },
    TargetSpec {
        triple: "wasm32-wasip2",
        arch: "wasm32",
        vendor: "unknown",
        os: "wasi",
        env: "p2",
        abi: "",
        pointer_width: "32",
        endian: "little",
        panic: "abort",
        families: &["wasm"],
        features: FEAT_WASM_WASI,
        atomics: ATOMICS_64,
        atomic_prim_align: ATOMICS_64,
    },
    TargetSpec {
        triple: "x86_64-unknown-freebsd",
        arch: "x86_64",
        vendor: "unknown",
        os: "freebsd",
        env: "",
        abi: "",
        pointer_width: "64",
        endian: "little",
        panic: "unwind",
        families: &["unix"],
        features: FEAT_X86_BASE,
        atomics: ATOMICS_64,
        atomic_prim_align: ATOMICS_64,
    },
    TargetSpec {
        triple: "x86_64-unknown-openbsd",
        arch: "x86_64",
        vendor: "unknown",
        os: "openbsd",
        env: "",
        abi: "",
        pointer_width: "64",
        endian: "little",
        panic: "unwind",
        families: &["unix"],
        features: FEAT_X86_BASE,
        atomics: ATOMICS_64,
        atomic_prim_align: ATOMICS_64,
    },
    TargetSpec {
        triple: "x86_64-unknown-netbsd",
        arch: "x86_64",
        vendor: "unknown",
        os: "netbsd",
        env: "",
        abi: "",
        pointer_width: "64",
        endian: "little",
        panic: "unwind",
        families: &["unix"],
        features: FEAT_X86_BASE,
        atomics: ATOMICS_64,
        atomic_prim_align: ATOMICS_64,
    },
    TargetSpec {
        triple: "aarch64-linux-android",
        arch: "aarch64",
        vendor: "unknown",
        os: "android",
        env: "",
        abi: "",
        pointer_width: "64",
        endian: "little",
        panic: "unwind",
        families: &["unix"],
        features: FEAT_AARCH64_BASE,
        atomics: ATOMICS_64_128,
        atomic_prim_align: ATOMICS_64_128,
    },
    TargetSpec {
        triple: "x86_64-linux-android",
        arch: "x86_64",
        vendor: "unknown",
        os: "android",
        env: "",
        abi: "",
        pointer_width: "64",
        endian: "little",
        panic: "unwind",
        families: &["unix"],
        features: FEAT_X86_ANDROID,
        atomics: ATOMICS_64,
        atomic_prim_align: ATOMICS_64,
    },
];

#[derive(Debug, Default)]
pub struct EffectiveAttrs {
    pub is_active: bool,
    pub path: Option<String>,
    pub derives: Vec<String>,
    pub has_repr_c: bool,
}

#[derive(Debug, Clone)]
pub struct TargetProfile {
    flags: FxHashSet<String>,
    values: FxHashMap<String, FxHashSet<String>>,
}

impl TargetProfile {
    /// Builds one concrete production target profile from a known Rust target triple, configured
    /// features, and optional `--rust-cfg key[=val]` overrides. `test` is always false.
    pub fn build(triple: &str, features: &[String], extra_cfgs: &[String]) -> Result<Self, String> {
        let mut profile = Self::from_triple(triple)?;
        for feature in features {
            profile.insert_value("feature", feature);
        }
        for raw in extra_cfgs {
            profile.apply_cli_cfg(raw)?;
        }
        Ok(profile)
    }

    pub fn with_features(&self, features: &[String]) -> Self {
        let mut cloned = self.clone();
        for feature in features {
            cloned.insert_value("feature", feature);
        }
        cloned
    }

    pub fn configured_features(&self) -> Vec<String> {
        let mut out: Vec<String> = self
            .values
            .get("feature")
            .map(|set| set.iter().cloned().collect())
            .unwrap_or_default();
        out.sort();
        out
    }

    fn from_triple(triple: &str) -> Result<Self, String> {
        let trimmed = triple.trim();
        let Some(spec) = KNOWN_TARGETS.iter().find(|t| t.triple == trimmed) else {
            return Err(format!(
                "unsupported Rust target triple \"{trimmed}\" (expected a standard target triple such as x86_64-unknown-linux-gnu, aarch64-apple-darwin, x86_64-pc-windows-msvc, or wasm32-wasip1)"
            ));
        };

        let mut profile = Self {
            flags: FxHashSet::default(),
            values: FxHashMap::default(),
        };
        profile.insert_value("target_arch", spec.arch);
        profile.insert_value("target_vendor", spec.vendor);
        profile.insert_value("target_os", spec.os);
        profile.insert_value("target_env", spec.env);
        profile.insert_value("target_abi", spec.abi);
        profile.insert_value("target_endian", spec.endian);
        profile.insert_value("target_pointer_width", spec.pointer_width);
        profile.insert_value("panic", spec.panic);
        for &family in spec.families {
            profile.insert_value("target_family", family);
            if family == "unix" || family == "windows" {
                profile.flags.insert(family.to_string());
            }
        }
        for &feat in spec.features {
            profile.insert_value("target_feature", feat);
        }
        for &width in spec.atomics {
            profile.insert_value("target_has_atomic", width);
        }
        for &width in spec.atomic_prim_align {
            profile.insert_value("target_has_atomic_primitive_alignment", width);
        }
        Ok(profile)
    }

    fn apply_cli_cfg(&mut self, raw: &str) -> Result<(), String> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err("--rust-cfg value must not be empty".to_string());
        }
        if let Some((key, val)) = trimmed.split_once('=') {
            let k = key.trim();
            let v = val.trim().trim_matches('"');
            if k.is_empty() {
                return Err(format!("invalid --rust-cfg \"{raw}\""));
            }
            if is_forbidden_production_cfg_key(k) {
                return Err(format!(
                    "--rust-cfg \"{raw}\" contradicts the production scan profile"
                ));
            }
            if is_fixed_target_cfg_key(k) && !self.has_value(k, v) {
                return Err(format!(
                    "--rust-cfg \"{raw}\" contradicts the active --rust-target profile; select the target with --rust-target instead"
                ));
            }
            self.insert_value(k, v);
            return Ok(());
        }
        if is_forbidden_production_cfg_key(trimmed) {
            return Err(format!(
                "--rust-cfg \"{raw}\" cannot enable test or doctest in production scans"
            ));
        }
        if is_fixed_target_cfg_flag(trimmed) && !self.flags.contains(trimmed) {
            return Err(format!(
                "--rust-cfg \"{raw}\" contradicts the active --rust-target profile; select the target with --rust-target instead"
            ));
        }
        self.flags.insert(trimmed.to_string());
        Ok(())
    }

    fn has_value(&self, key: &str, value: &str) -> bool {
        self.values
            .get(key)
            .is_some_and(|vals| vals.contains(value))
    }

    fn insert_value(&mut self, key: &str, value: &str) {
        self.values
            .entry(key.to_string())
            .or_default()
            .insert(value.to_string());
    }

    /// Expands outer/inner attributes including nested `#[cfg_attr(...)]` into effective
    /// production status, `#[path]`, `#[derive]`, and `#[repr(C|transparent)]`.
    pub fn effective_attrs(&self, attrs: &[Attribute]) -> EffectiveAttrs {
        let mut out = EffectiveAttrs {
            is_active: true,
            ..EffectiveAttrs::default()
        };
        for attr in attrs {
            self.apply_effective_meta(&attr.meta, &mut out);
        }
        out
    }

    /// Returns true when all effective `#[cfg(...)]` attributes pass and no effective `#[test]` applies.
    pub fn is_item_active(&self, attrs: &[Attribute]) -> bool {
        self.effective_attrs(attrs).is_active
    }

    /// Evaluates a raw cfg expression string (e.g. Cargo `[target.'cfg(...)'.dependencies]`).
    pub fn eval_cfg_str(&self, raw: &str) -> bool {
        let trimmed = raw.trim();
        let inner = trimmed
            .strip_prefix("cfg(")
            .and_then(|s| s.strip_suffix(')'))
            .unwrap_or(trimmed);
        let Ok(meta) = syn::parse_str::<Meta>(inner) else {
            return false;
        };
        self.eval_meta(&meta)
    }

    fn apply_effective_meta(&self, meta: &Meta, out: &mut EffectiveAttrs) {
        if is_test_meta(meta) {
            out.is_active = false;
            return;
        }
        if let Some(path) = extract_path_from_meta(meta) {
            if out.path.is_none() {
                out.path = Some(path);
            }
            return;
        }
        let Meta::List(list) = meta else {
            return;
        };
        if list.path.is_ident("cfg") {
            let active =
                syn::parse2::<Meta>(list.tokens.clone()).is_ok_and(|inner| self.eval_meta(&inner));
            if !active {
                out.is_active = false;
            }
            return;
        }
        if list.path.is_ident("cfg_attr") {
            self.expand_cfg_attr_list(&list.tokens, out);
            return;
        }
        if list.path.is_ident("derive") {
            collect_derive_tokens(&list.tokens, &mut out.derives);
            return;
        }
        if list.path.is_ident("repr") && repr_tokens_has_c(&list.tokens) {
            out.has_repr_c = true;
        }
    }

    fn expand_cfg_attr_list(&self, tokens: &proc_macro2::TokenStream, out: &mut EffectiveAttrs) {
        let Ok(parsed) = Punctuated::<Meta, Token![,]>::parse_terminated.parse2(tokens.clone())
        else {
            return;
        };
        let items: Vec<Meta> = parsed.into_iter().collect();
        let Some((cond, rest)) = items.split_first() else {
            return;
        };
        if !self.eval_meta(cond) {
            return;
        }
        for nested in rest {
            self.apply_effective_meta(nested, out);
        }
    }

    pub fn eval_meta(&self, meta: &Meta) -> bool {
        match meta {
            Meta::Path(path) => self.eval_flag(path),
            Meta::NameValue(nv) => self.eval_name_value(nv),
            Meta::List(list) => self.eval_list(list),
        }
    }

    fn eval_flag(&self, path: &syn::Path) -> bool {
        let Some(ident) = path.get_ident() else {
            return false;
        };
        let name = ident.to_string();
        if name == "true" {
            return true;
        }
        if name == "false" {
            return false;
        }
        self.flags.contains(&name)
    }

    fn eval_name_value(&self, nv: &syn::MetaNameValue) -> bool {
        let Some(key_ident) = nv.path.get_ident() else {
            return false;
        };
        let Some(val) = expr_string_lit(&nv.value) else {
            return false;
        };
        let key = key_ident.to_string();
        self.values
            .get(&key)
            .is_some_and(|vals| vals.contains(val.as_str()))
    }

    fn eval_list(&self, list: &syn::MetaList) -> bool {
        let Some(kind) = list.path.get_ident().map(ToString::to_string) else {
            return false;
        };
        let Ok(items) = Punctuated::<Meta, Token![,]>::parse_terminated.parse2(list.tokens.clone())
        else {
            return false;
        };
        match kind.as_str() {
            "all" => items.iter().all(|m| self.eval_meta(m)),
            "any" => items.iter().any(|m| self.eval_meta(m)),
            "not" => items.len() == 1 && !self.eval_meta(&items[0]),
            _ => false,
        }
    }
}

fn is_forbidden_production_cfg_key(key: &str) -> bool {
    matches!(key, "test" | "doctest")
}

fn is_fixed_target_cfg_key(key: &str) -> bool {
    matches!(
        key,
        "target_arch"
            | "target_vendor"
            | "target_os"
            | "target_env"
            | "target_abi"
            | "target_endian"
            | "target_pointer_width"
            | "target_family"
            | "target_has_atomic"
            | "target_has_atomic_primitive_alignment"
            | "target_has_atomic_load_store"
            | "target_has_atomic_equal_alignment"
            | "panic"
    )
}

fn is_fixed_target_cfg_flag(flag: &str) -> bool {
    matches!(flag, "unix" | "windows")
}

fn is_test_meta(meta: &Meta) -> bool {
    let path = meta.path();
    if path.is_ident("test") || path.is_ident("bench") {
        return true;
    }
    path.segments
        .last()
        .is_some_and(|seg| seg.ident == "test" || seg.ident == "bench")
}

fn repr_tokens_has_c(tokens: &proc_macro2::TokenStream) -> bool {
    let Ok(items) = Punctuated::<Meta, Token![,]>::parse_terminated.parse2(tokens.clone()) else {
        return false;
    };
    items
        .iter()
        .any(|m| matches!(m, Meta::Path(p) if p.is_ident("C") || p.is_ident("transparent")))
}

fn extract_path_from_meta(meta: &Meta) -> Option<String> {
    let Meta::NameValue(nv) = meta else {
        return None;
    };
    if !nv.path.is_ident("path") {
        return None;
    }
    expr_string_lit(&nv.value)
}

fn collect_derive_tokens(tokens: &proc_macro2::TokenStream, out: &mut Vec<String>) {
    let Ok(paths) = Punctuated::<syn::Path, Token![,]>::parse_terminated.parse2(tokens.clone())
    else {
        return;
    };
    for path in paths {
        if let Some(seg) = path.segments.last() {
            out.push(seg.ident.to_string());
        }
    }
}

fn expr_string_lit(expr: &Expr) -> Option<String> {
    let Expr::Lit(ExprLit {
        lit: Lit::Str(lit), ..
    }) = expr
    else {
        return None;
    };
    Some(lit.value())
}
