use rustc_hash::{FxHashMap, FxHashSet};
use syn::parse::Parser;
use syn::punctuated::Punctuated;
use syn::{Attribute, Expr, ExprLit, Lit, Meta, Token};

pub const DEFAULT_RUST_TARGET: &str = "x86_64-unknown-linux-gnu";

#[derive(Debug, Clone)]
pub struct TargetProfile {
    flags: FxHashSet<String>,
    values: FxHashMap<String, FxHashSet<String>>,
}

impl TargetProfile {
    /// Builds one concrete production target profile from a target triple, crate/config features,
    /// and optional `--rust-cfg key[=val]` overrides. `test` is always false in production scans.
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

    fn from_triple(triple: &str) -> Result<Self, String> {
        let parts: Vec<&str> = triple.split('-').collect();
        if parts.len() < 2 {
            return Err(format!(
                "invalid Rust target triple \"{triple}\" (expected <arch>-<vendor>-<os>[-<env>])"
            ));
        }
        let arch = parts[0];
        let (vendor, os, env) = match parts.as_slice() {
            [_, "wasip1"] => ("unknown", "wasi", "p1"),
            [_, "wasip2"] => ("unknown", "wasi", "p2"),
            [_, os_part] => ("unknown", *os_part, ""),
            [_, v, os_part] => (*v, *os_part, ""),
            [_, v, os_part, env_part, ..] => (*v, *os_part, *env_part),
            _ => unreachable!(),
        };

        let mut profile = Self {
            flags: FxHashSet::default(),
            values: FxHashMap::default(),
        };
        profile.insert_value("target_arch", normalize_arch(arch));
        profile.insert_value("target_vendor", vendor);
        profile.insert_value("target_os", normalize_os(os));
        profile.insert_value("target_env", normalize_env(os, env));
        profile.insert_value("target_endian", "little");
        profile.insert_value("target_pointer_width", pointer_width(arch));
        profile.apply_families(arch, os);
        Ok(profile)
    }

    fn apply_families(&mut self, arch: &str, os: &str) {
        if matches!(
            os,
            "linux" | "darwin" | "macos" | "ios" | "freebsd" | "netbsd" | "openbsd" | "android"
        ) {
            self.flags.insert("unix".to_string());
            self.insert_value("target_family", "unix");
        }
        if os == "windows" {
            self.flags.insert("windows".to_string());
            self.insert_value("target_family", "windows");
        }
        if arch.starts_with("wasm") || os.starts_with("wasi") {
            self.flags.insert("wasm".to_string());
            self.insert_value("target_family", "wasm");
        }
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
            self.insert_value(k, v);
            return Ok(());
        }
        self.flags.insert(trimmed.to_string());
        Ok(())
    }

    fn insert_value(&mut self, key: &str, value: &str) {
        self.values
            .entry(key.to_string())
            .or_default()
            .insert(value.to_string());
    }

    /// Returns true when all `#[cfg(...)]` attributes on an item pass and the item is not `#[test]`.
    pub fn is_item_active(&self, attrs: &[Attribute]) -> bool {
        for attr in attrs {
            if is_test_attribute(attr) {
                return false;
            }
            if attr.path().is_ident("cfg") && !self.eval_cfg_attr(attr) {
                return false;
            }
        }
        true
    }

    /// Evaluates a single `#[cfg(...)]` attribute. Unknown predicates fail conservatively to false.
    pub fn eval_cfg_attr(&self, attr: &Attribute) -> bool {
        let Ok(meta) = attr.parse_args::<Meta>() else {
            return false;
        };
        self.eval_meta(&meta)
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

    /// Extracts an active `#[path = "..."]` or `#[cfg_attr(cond, path = "...")]` literal if present.
    pub fn active_path_attr(&self, attrs: &[Attribute]) -> Option<String> {
        for attr in attrs {
            if let Some(path) = extract_direct_path_attr(attr) {
                return Some(path);
            }
            if let Some(path) = self.extract_cfg_attr_path(attr) {
                return Some(path);
            }
        }
        None
    }

    /// Returns active derive trait names from `#[derive(...)]` and matching `#[cfg_attr(cond, derive(...))]`.
    pub fn active_derives(&self, attrs: &[Attribute]) -> Vec<String> {
        let mut out = Vec::new();
        for attr in attrs {
            if attr.path().is_ident("derive") {
                collect_derive_names(attr, &mut out);
                continue;
            }
            if attr.path().is_ident("cfg_attr") {
                self.collect_cfg_attr_derives(attr, &mut out);
            }
        }
        out
    }

    fn extract_cfg_attr_path(&self, attr: &Attribute) -> Option<String> {
        if !attr.path().is_ident("cfg_attr") {
            return None;
        }
        let args = parse_meta_list(attr)?;
        let (cond, rest) = args.split_first()?;
        if !self.eval_meta(cond) {
            return None;
        }
        for nested in rest {
            if let Some(path) = extract_path_from_meta(nested) {
                return Some(path);
            }
        }
        None
    }

    fn collect_cfg_attr_derives(&self, attr: &Attribute, out: &mut Vec<String>) {
        let Some(args) = parse_meta_list(attr) else {
            return;
        };
        let Some((cond, rest)) = args.split_first() else {
            return;
        };
        if !self.eval_meta(cond) {
            return;
        }
        for nested in rest {
            if let Meta::List(list) = nested
                && list.path.is_ident("derive")
            {
                collect_derive_tokens(&list.tokens, out);
            }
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

pub fn is_test_attribute(attr: &Attribute) -> bool {
    let path = attr.path();
    if path.is_ident("test") || path.is_ident("bench") {
        return true;
    }
    path.segments
        .last()
        .is_some_and(|seg| seg.ident == "test" || seg.ident == "bench")
}

pub fn has_repr_c(attrs: &[Attribute]) -> bool {
    for attr in attrs {
        if !attr.path().is_ident("repr") {
            continue;
        }
        let Some(items) = parse_meta_list(attr) else {
            continue;
        };
        if items.iter().any(is_repr_c_meta) {
            return true;
        }
    }
    false
}

fn is_repr_c_meta(meta: &Meta) -> bool {
    matches!(meta, Meta::Path(p) if p.is_ident("C") || p.is_ident("transparent"))
}

fn parse_meta_list(attr: &Attribute) -> Option<Vec<Meta>> {
    let Meta::List(list) = &attr.meta else {
        return None;
    };
    let parsed = Punctuated::<Meta, Token![,]>::parse_terminated
        .parse2(list.tokens.clone())
        .ok()?;
    Some(parsed.into_iter().collect())
}

fn extract_direct_path_attr(attr: &Attribute) -> Option<String> {
    extract_path_from_meta(&attr.meta)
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

fn collect_derive_names(attr: &Attribute, out: &mut Vec<String>) {
    let Meta::List(list) = &attr.meta else {
        return;
    };
    collect_derive_tokens(&list.tokens, out);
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

fn normalize_arch(arch: &str) -> &str {
    match arch {
        "amd64" => "x86_64",
        "arm64" => "aarch64",
        "i686" | "i586" | "i386" => "x86",
        other => other,
    }
}

fn normalize_os(os: &str) -> &str {
    match os {
        "darwin" => "macos",
        "wasip1" | "wasip2" => "wasi",
        other => other,
    }
}

fn normalize_env<'a>(os: &'a str, env: &'a str) -> &'a str {
    if !env.is_empty() {
        return env;
    }
    match os {
        "wasip1" => "p1",
        "wasip2" => "p2",
        _ => "",
    }
}

fn pointer_width(arch: &str) -> &str {
    if matches!(arch, "wasm32" | "x86" | "i686" | "i586" | "i386" | "arm") {
        return "32";
    }
    "64"
}
