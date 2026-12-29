use crate::rules::{COMPONENT_FILES, Language, find_rule};
use rustc_hash::FxHashMap;
use std::fs;
use std::io::ErrorKind;
use std::path::Path;
use thiserror::Error;
use toml::Value;

pub const CONFIG_FILE: &str = "structure-lint.toml";
pub const LEGACY_CONFIG_FILE: &str = ".unknot.json";
pub const EXEMPTION_FILE: &str = ".unknot.allow";

#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("cannot read {path}: {source}")]
    Read {
        path: String,
        #[source]
        source: std::io::Error,
    },
    #[error("invalid TOML in {path}: {source}")]
    Parse {
        path: String,
        #[source]
        source: toml::de::Error,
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
    pub rust_cfgs: Vec<String>,
    pub go_target: Option<String>,
    pub go_build_tags: Vec<String>,
    pub rules: FxHashMap<String, RuleSetting>,
    /// Set by `--config-root`: the scan root relative to the config root. `ignore` globs are then
    /// config-root-relative and `*` stays within one path segment.
    pub ignore_base: Option<String>,
}

impl Config {
    pub fn load(root: &Path) -> Result<Self, ConfigError> {
        let Some(raw) = read_optional_config(root)? else {
            return Ok(Self::default());
        };
        let path = root.join(CONFIG_FILE);
        Self::parse_toml(&raw, &path.display().to_string())
    }

    /// Loads `structure-lint.toml` under managed gate policy: rejects `.unknot.allow` and
    /// `.unknot.json`, and allows only scope keys (`projects` non-empty, `ignore`) and `rules`
    /// tables that enable checks or lower tunable options.
    pub fn load_managed(root: &Path) -> Result<Self, ConfigError> {
        reject_managed_disallowed_files(root)?;
        let Some(raw) = read_optional_config(root)? else {
            return Ok(Self::default());
        };
        let path = root.join(CONFIG_FILE);
        Self::parse_managed_toml(&raw, &path.display().to_string())
    }

    /// Loads an explicit managed config file (`--config`) instead of `<root>/structure-lint.toml`,
    /// under the same policy as [`Config::load_managed`]. The file must exist.
    pub fn load_managed_file(root: &Path, file: &Path) -> Result<Self, ConfigError> {
        reject_managed_disallowed_files(root)?;
        let raw = fs::read_to_string(file).map_err(|source| ConfigError::Read {
            path: file.display().to_string(),
            source,
        })?;
        Self::parse_managed_toml(&raw, &file.display().to_string())
    }

    /// Parses `structure-lint.toml` strictly; TOML rejects duplicate keys natively.
    pub fn parse_toml(raw: &str, path_label: &str) -> Result<Self, ConfigError> {
        Self::parse_toml_with_policy(raw, path_label, false)
    }

    pub fn parse_managed_toml(raw: &str, path_label: &str) -> Result<Self, ConfigError> {
        Self::parse_toml_with_policy(raw, path_label, true)
    }

    fn parse_toml_with_policy(
        raw: &str,
        path_label: &str,
        managed: bool,
    ) -> Result<Self, ConfigError> {
        let table: toml::Table = toml::from_str(raw).map_err(|source| ConfigError::Parse {
            path: path_label.to_string(),
            source,
        })?;

        let mut cfg = Self::default();
        for (key, val) in table {
            match key.as_str() {
                "projects" => {
                    let list = parse_string_list(&key, &val)?;
                    if managed && list.is_empty() {
                        return Err(ConfigError::Invalid(format!(
                            "{CONFIG_FILE} \"projects\" must not be empty"
                        )));
                    }
                    cfg.projects = Some(list);
                }
                "ignore" => cfg.ignore = parse_string_list(&key, &val)?,
                "rules" if managed => cfg.rules = parse_managed_rules(&val)?,
                other if managed => {
                    return Err(ConfigError::Invalid(format!(
                        "{CONFIG_FILE} sets \"{other}\". It may only select scope (\"projects\", \"ignore\") and enable rules or lower tunable options (\"rules\")."
                    )));
                }
                "languages" => cfg.languages = Some(parse_languages(&val)?),
                "rust_target" => cfg.rust_target = Some(parse_non_empty_string(&key, &val)?),
                "rust_features" => cfg.rust_features = parse_string_list(&key, &val)?,
                "go_target" => cfg.go_target = Some(parse_non_empty_string(&key, &val)?),
                "go_build_tags" => cfg.go_build_tags = parse_string_list(&key, &val)?,
                "rules" => cfg.rules = parse_rules(&val)?,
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
        match self.rules.get(rule_id) {
            Some(RuleSetting::Disabled) => false,
            Some(RuleSetting::Options(_)) => true,
            None => rule_id != COMPONENT_FILES,
        }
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

fn read_optional_config(root: &Path) -> Result<Option<String>, ConfigError> {
    let path = root.join(CONFIG_FILE);
    match fs::symlink_metadata(&path) {
        Ok(_) => {}
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(source) => {
            return Err(ConfigError::Read {
                path: path.display().to_string(),
                source,
            });
        }
    }
    fs::read_to_string(&path)
        .map(Some)
        .map_err(|source| ConfigError::Read {
            path: path.display().to_string(),
            source,
        })
}

fn reject_managed_disallowed_files(root: &Path) -> Result<(), ConfigError> {
    reject_managed_disallowed_file(
        root,
        EXEMPTION_FILE,
        ".unknot.allow is an exemption file. Managed mode requires zero findings or a shrink-only baseline; fix them instead.",
    )?;
    reject_managed_disallowed_file(
        root,
        LEGACY_CONFIG_FILE,
        ".unknot.json is no longer read by structure-lint. Migrate scope settings (\"projects\", \"ignore\") to structure-lint.toml and remove .unknot.json.",
    )
}

fn reject_managed_disallowed_file(
    root: &Path,
    name: &str,
    message: &str,
) -> Result<(), ConfigError> {
    let path = root.join(name);
    match fs::symlink_metadata(&path) {
        Ok(_) => Err(ConfigError::Invalid(message.to_string())),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(()),
        Err(source) => Err(ConfigError::Read {
            path: path.display().to_string(),
            source,
        }),
    }
}

fn parse_non_empty_string(key: &str, val: &Value) -> Result<String, ConfigError> {
    let text = val
        .as_str()
        .ok_or_else(|| ConfigError::Invalid(format!("\"{key}\" must be a string")))?;
    if text.trim().is_empty() {
        return Err(ConfigError::Invalid(format!("\"{key}\" must not be empty")));
    }
    Ok(text.to_string())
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
    let table = val
        .as_table()
        .ok_or_else(|| ConfigError::Invalid("\"rules\" must be a table".to_string()))?;
    let mut out = FxHashMap::default();
    for (rule_id, setting) in table {
        let spec = find_rule(rule_id)
            .ok_or_else(|| ConfigError::Invalid(format!("unknown rule \"{rule_id}\" in config")))?;
        if let Some(flag) = setting.as_bool() {
            let setting = if flag {
                RuleSetting::Options(FxHashMap::default())
            } else {
                RuleSetting::Disabled
            };
            out.insert(rule_id.clone(), setting);
            continue;
        }
        let opts_table = setting.as_table().ok_or_else(|| {
            ConfigError::Invalid(format!(
                "rule \"{rule_id}\" setting must be false, true, or an options table"
            ))
        })?;
        let mut parsed_opts = FxHashMap::default();
        for (opt_name, opt_val) in opts_table {
            if spec.default_option(opt_name).is_none() {
                return Err(ConfigError::Invalid(format!(
                    "unknown option \"{opt_name}\" for rule \"{rule_id}\""
                )));
            }
            let num = opt_val
                .as_integer()
                .filter(|&n| n > 0)
                .and_then(|n| u32::try_from(n).ok())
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

/// Managed rules: every entry is an options table, and every option is tunable and no looser
/// than its default. Disabling a rule or raising a limit stays a baseline decision.
fn parse_managed_rules(val: &Value) -> Result<FxHashMap<String, RuleSetting>, ConfigError> {
    let rules = parse_rules(val)?;
    for (rule_id, setting) in &rules {
        let RuleSetting::Options(opts) = setting else {
            return Err(ConfigError::Invalid(format!(
                "{CONFIG_FILE} disables rule \"{rule_id}\". Managed mode does not allow disabling rules."
            )));
        };
        let spec = find_rule(rule_id).expect("parse_rules accepts only registered rules");
        for (name, &value) in opts {
            let option = spec
                .option(name)
                .expect("parse_rules accepts only known options");
            if !option.tunable {
                return Err(ConfigError::Invalid(format!(
                    "{CONFIG_FILE} sets \"{name}\" for rule \"{rule_id}\", which managed mode keeps at its default."
                )));
            }
            if value > option.default_value {
                return Err(ConfigError::Invalid(format!(
                    "{CONFIG_FILE} raises \"{name}\" for rule \"{rule_id}\" to {value}. Managed mode allows at most the default, {}.",
                    option.default_value
                )));
            }
        }
    }
    Ok(rules)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn parses_valid_scope_and_rule_options() {
        let cfg = Config::parse_toml(
            r#"
            projects = ["src/tsconfig.json"]
            ignore = ["dist/**"]
            languages = ["ts", "rust"]
            rust_target = "wasm32-wasip1"
            rust_features = ["simd", "extra"]
            go_target = "darwin/arm64"
            go_build_tags = ["custom", "extra"]

            [rules]
            wide-directory = false

            [rules.long-file]
            max = 900
            "#,
            "structure-lint.toml",
        )
        .expect("valid config");
        assert_eq!(
            cfg.projects.as_deref(),
            Some(&["src/tsconfig.json".into()][..])
        );
        assert_eq!(cfg.languages, Some(vec![Language::Ts, Language::Rust]));
        assert_eq!(cfg.rust_target.as_deref(), Some("wasm32-wasip1"));
        assert_eq!(cfg.rust_features, vec!["simd", "extra"]);
        assert_eq!(cfg.go_target.as_deref(), Some("darwin/arm64"));
        assert_eq!(cfg.go_build_tags, vec!["custom", "extra"]);
        assert_eq!(cfg.rule_limit("long-file", "max"), 900);
        assert_eq!(cfg.rule_limit("wide-directory", "max"), 40);
        assert!(!cfg.is_rule_enabled("wide-directory"));
        assert!(cfg.is_rule_enabled("long-file"));
    }

    #[test]
    fn rejects_unknown_keys_rules_options_and_duplicate_keys() {
        assert!(Config::parse_toml("bogus = true\n", "structure-lint.toml").is_err());
        assert!(Config::parse_toml("[rules]\nnope = false\n", "structure-lint.toml").is_err());
        assert!(
            Config::parse_toml("[rules.long-file]\nlimit = 100\n", "structure-lint.toml").is_err()
        );
        assert!(Config::parse_toml("[rules.long-file]\nmax = 0\n", "structure-lint.toml").is_err());
        assert!(Config::parse_toml("languages = [\"python\"]\n", "structure-lint.toml").is_err());

        let dup_top = Config::parse_toml(
            "[rules]\nunknown = false\n[rules]\nlong-file = { max = 500 }\n",
            "structure-lint.toml",
        );
        assert!(dup_top.is_err());

        let dup_nested = Config::parse_toml(
            "[rules.long-file]\nmax = 100\nmax = 200\n",
            "structure-lint.toml",
        );
        assert!(dup_nested.is_err());
    }

    #[test]
    fn managed_rules_only_lower_tunable_options() {
        let cfg = Config::parse_managed_toml(
            "[rules.long-boolean-chain]\nmax = 6\n",
            "structure-lint.toml",
        )
        .expect("lowering a tunable option is allowed");
        assert_eq!(cfg.rule_limit("long-boolean-chain", "max"), 6);
        assert_eq!(
            Config::parse_managed_toml("", "structure-lint.toml")
                .unwrap()
                .rule_limit("long-boolean-chain", "max"),
            10
        );
        for (raw, message) in [
            ("[rules.long-boolean-chain]\nmax = 11\n", "raises"),
            ("[rules]\nlong-boolean-chain = false\n", "disables"),
            ("[rules.long-file]\nmax = 900\n", "keeps at its default"),
            ("[rules.long-boolean-chain]\nmax = 0\n", "positive integer"),
        ] {
            let err = Config::parse_managed_toml(raw, "structure-lint.toml")
                .expect_err(raw)
                .to_string();
            assert!(err.contains(message), "{raw}: {err}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn rejects_dangling_config_symlink() {
        use std::os::unix::fs::symlink;
        let dir = tempdir().unwrap();
        symlink(
            dir.path().join("does-not-exist.toml"),
            dir.path().join(CONFIG_FILE),
        )
        .unwrap();
        let err = Config::load(dir.path()).expect_err("dangling symlink must fail");
        assert!(matches!(err, ConfigError::Read { .. }));
    }
}
