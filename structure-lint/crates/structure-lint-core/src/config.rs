use crate::rules::{Language, find_rule};
use rustc_hash::FxHashMap;
use serde_json::Value;
use std::fs;
use std::path::Path;
use thiserror::Error;

pub const CONFIG_FILE: &str = ".unknot.json";

#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("cannot read {path}: {source}")]
    Read {
        path: String,
        #[source]
        source: std::io::Error,
    },
    #[error("invalid JSON in {path}: {source}")]
    Parse {
        path: String,
        #[source]
        source: serde_json::Error,
    },
    #[error("{0}")]
    Invalid(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RuleSetting {
    Disabled,
    Options(FxHashMap<String, u32>),
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Config {
    pub projects: Option<Vec<String>>,
    pub ignore: Vec<String>,
    pub languages: Option<Vec<Language>>,
    pub rust_target: Option<String>,
    pub rust_features: Vec<String>,
    pub go_target: Option<String>,
    pub go_build_tags: Vec<String>,
    pub rules: FxHashMap<String, RuleSetting>,
}

impl Config {
    pub fn load(root: &Path) -> Result<Self, ConfigError> {
        let path = root.join(CONFIG_FILE);
        if !path.exists() {
            return Ok(Self::default());
        }
        let raw = fs::read_to_string(&path).map_err(|source| ConfigError::Read {
            path: path.display().to_string(),
            source,
        })?;
        Self::parse_json(&raw, &path.display().to_string())
    }

    pub fn parse_json(raw: &str, path_label: &str) -> Result<Self, ConfigError> {
        let value: Value = serde_json::from_str(raw).map_err(|source| ConfigError::Parse {
            path: path_label.to_string(),
            source,
        })?;
        let obj = value.as_object().ok_or_else(|| {
            ConfigError::Invalid(format!("{path_label}: top-level value must be an object"))
        })?;

        let mut cfg = Self::default();
        for (key, val) in obj {
            match key.as_str() {
                "projects" => cfg.projects = Some(parse_string_list(key, val)?),
                "ignore" => cfg.ignore = parse_string_list(key, val)?,
                "languages" => cfg.languages = Some(parse_languages(val)?),
                "rust_target" => cfg.rust_target = Some(parse_non_empty_string(key, val)?),
                "rust_features" => cfg.rust_features = parse_string_list(key, val)?,
                "go_target" => cfg.go_target = Some(parse_go_target(val)?),
                "go_build_tags" => cfg.go_build_tags = parse_string_list(key, val)?,
                "rules" => cfg.rules = parse_rules(val)?,
                other => {
                    return Err(ConfigError::Invalid(format!(
                        "{path_label}: unknown config key \"{other}\""
                    )));
                }
            }
        }
        Ok(cfg)
    }

    pub fn is_rule_enabled(&self, rule_id: &str) -> bool {
        !matches!(self.rules.get(rule_id), Some(RuleSetting::Disabled))
    }

    pub fn rule_limit(&self, rule_id: &str, option_name: &str) -> u32 {
        if let Some(RuleSetting::Options(opts)) = self.rules.get(rule_id)
            && let Some(&value) = opts.get(option_name)
        {
            return value;
        }
        find_rule(rule_id)
            .and_then(|spec| spec.default_option(option_name))
            .unwrap_or_else(|| panic!("missing default option {option_name} for rule {rule_id}"))
    }
}

fn parse_non_empty_string(key: &str, val: &Value) -> Result<String, ConfigError> {
    let text = val
        .as_str()
        .ok_or_else(|| ConfigError::Invalid(format!("\"{key}\" must be a string")))?;
    if text.trim().is_empty() {
        return Err(ConfigError::Invalid(format!(
            "\"{key}\" must be a non-empty string"
        )));
    }
    Ok(text.to_string())
}

fn parse_go_target(val: &Value) -> Result<String, ConfigError> {
    let target = parse_non_empty_string("go_target", val)?;
    let parts: Vec<&str> = target.split('/').collect();
    if parts.len() != 2 || parts[0].is_empty() || parts[1].is_empty() {
        return Err(ConfigError::Invalid(format!(
            "\"go_target\" must be \"<goos>/<goarch>\", got \"{target}\""
        )));
    }
    Ok(target)
}

fn parse_string_list(key: &str, val: &Value) -> Result<Vec<String>, ConfigError> {
    let arr = val
        .as_array()
        .ok_or_else(|| ConfigError::Invalid(format!("\"{key}\" must be an array of strings")))?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let text = item
            .as_str()
            .ok_or_else(|| ConfigError::Invalid(format!("\"{key}\" entries must be strings")))?;
        out.push(text.to_string());
    }
    Ok(out)
}

fn parse_languages(val: &Value) -> Result<Vec<Language>, ConfigError> {
    let raw = parse_string_list("languages", val)?;
    if raw.is_empty() {
        return Err(ConfigError::Invalid(
            "\"languages\" must not be empty".to_string(),
        ));
    }
    let mut out = Vec::with_capacity(raw.len());
    for item in raw {
        let lang = Language::parse(&item).ok_or_else(|| {
            ConfigError::Invalid(format!(
                "unknown language \"{item}\" in \"languages\" (expected ts, rust, go, zig)"
            ))
        })?;
        if !out.contains(&lang) {
            out.push(lang);
        }
    }
    Ok(out)
}

fn parse_rules(val: &Value) -> Result<FxHashMap<String, RuleSetting>, ConfigError> {
    let obj = val
        .as_object()
        .ok_or_else(|| ConfigError::Invalid("\"rules\" must be an object".to_string()))?;
    let mut out = FxHashMap::default();
    for (rule_id, setting) in obj {
        let spec = find_rule(rule_id)
            .ok_or_else(|| ConfigError::Invalid(format!("unknown rule \"{rule_id}\" in config")))?;
        if let Some(flag) = setting.as_bool() {
            if !flag {
                out.insert(rule_id.clone(), RuleSetting::Disabled);
            }
            continue;
        }
        let opts_obj = setting.as_object().ok_or_else(|| {
            ConfigError::Invalid(format!(
                "rule \"{rule_id}\" setting must be false, true, or an options object"
            ))
        })?;
        let mut parsed_opts = FxHashMap::default();
        for (opt_name, opt_val) in opts_obj {
            if spec.default_option(opt_name).is_none() {
                return Err(ConfigError::Invalid(format!(
                    "unknown option \"{opt_name}\" for rule \"{rule_id}\""
                )));
            }
            let num = opt_val
                .as_u64()
                .and_then(|n| u32::try_from(n).ok())
                .filter(|&n| n > 0)
                .ok_or_else(|| {
                    ConfigError::Invalid(format!(
                        "option \"{opt_name}\" for rule \"{rule_id}\" must be a positive integer"
                    ))
                })?;
            parsed_opts.insert(opt_name.clone(), num);
        }
        out.insert(rule_id.clone(), RuleSetting::Options(parsed_opts));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_scope_and_rule_options() {
        let cfg = Config::parse_json(
            r#"{
                "projects": ["src/tsconfig.json"],
                "ignore": ["dist/**"],
                "languages": ["ts", "rust"],
                "go_target": "linux/amd64",
                "rules": {
                    "long-file": { "max": 900 },
                    "forward-ref": false
                }
            }"#,
            ".unknot.json",
        )
        .expect("valid config");
        assert_eq!(
            cfg.projects.as_deref(),
            Some(&["src/tsconfig.json".into()][..])
        );
        assert_eq!(cfg.languages, Some(vec![Language::Ts, Language::Rust]));
        assert_eq!(cfg.rule_limit("long-file", "max"), 900);
        assert_eq!(cfg.rule_limit("wide-directory", "max"), 40);
        assert!(!cfg.is_rule_enabled("forward-ref"));
        assert!(cfg.is_rule_enabled("long-file"));
    }

    #[test]
    fn rejects_unknown_keys_rules_and_options() {
        assert!(Config::parse_json(r#"{"bogus": true}"#, ".unknot.json").is_err());
        assert!(Config::parse_json(r#"{"rules": {"nope": false}}"#, ".unknot.json").is_err());
        assert!(
            Config::parse_json(
                r#"{"rules": {"long-file": {"limit": 100}}}"#,
                ".unknot.json"
            )
            .is_err()
        );
        assert!(
            Config::parse_json(r#"{"rules": {"long-file": {"max": 0}}}"#, ".unknot.json").is_err()
        );
        assert!(Config::parse_json(r#"{"languages": ["python"]}"#, ".unknot.json").is_err());
        assert!(Config::parse_json(r#"{"go_target": "linux"}"#, ".unknot.json").is_err());
    }
}
