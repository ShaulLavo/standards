use clap::{Parser, ValueEnum};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use structure_lint_core::config::{Config, RuleSetting};
use structure_lint_core::engine::{
    CollectMode, EXIT_CLEAN, EXIT_ERROR, LanguageFrontend, evaluate, missing_required_languages,
};
use structure_lint_core::model::Model;
use structure_lint_core::report::{
    OutputFormat, build_graph_report, format_incomplete_diagnostics, render_graph_json,
    render_json, render_text,
};
use structure_lint_core::rules::{
    COMPONENT_FILES, Language, find_rule, format_rule_explanation, format_rule_list,
};
use structure_lint_core::{TOOL_NAME, TOOL_VERSION};

#[derive(Debug, Clone, Copy, ValueEnum)]
enum CliFormat {
    Text,
    Json,
}

#[derive(Debug, Clone, Copy, ValueEnum)]
enum GraphFormat {
    Json,
}

#[derive(Debug, Parser)]
#[command(
    name = TOOL_NAME,
    version = TOOL_VERSION,
    about = "Fast multi-language architecture linter for TypeScript, Rust, Go, and Zig."
)]
struct Cli {
    /// Directory to scan (defaults to current working directory).
    #[arg(default_value = ".")]
    dir: PathBuf,

    /// Output format.
    #[arg(long, value_enum, default_value_t = CliFormat::Text)]
    format: CliFormat,

    /// Shorthand for --format json.
    #[arg(long)]
    json: bool,

    /// Emit the resolved dependency graph instead of findings.
    #[arg(long, value_enum)]
    graph: Option<GraphFormat>,

    /// Comma-separated languages to scan (ts, rust, go, zig).
    #[arg(long, value_delimiter = ',')]
    lang: Vec<String>,

    /// Rust cfg target triple (default: x86_64-unknown-linux-gnu).
    #[arg(long, value_name = "TRIPLE")]
    rust_target: Option<String>,

    /// Extra Rust cfg atom (`key` or `key=value`, repeatable).
    #[arg(long, value_name = "KEY[=VAL]")]
    rust_cfg: Vec<String>,

    /// Go production build profile (`goos/goarch`, default: linux/amd64).
    #[arg(long, value_name = "GOOS/GOARCH")]
    go_target: Option<String>,

    /// Enforce managed gate policy (explicit --lang, no exemptions or relaxed rules).
    #[arg(long)]
    managed: bool,

    /// Managed config file to read instead of `<dir>/structure-lint.toml` (requires --managed and --config-root).
    #[arg(long, value_name = "FILE", requires = "config_root")]
    config: Option<PathBuf>,

    /// Directory the --config file's paths are relative to; DIR must lie under it.
    #[arg(long, value_name = "DIR", requires = "config")]
    config_root: Option<PathBuf>,

    /// Comma-separated rule IDs to run.
    #[arg(long, value_delimiter = ',')]
    rule: Vec<String>,

    /// List all supported rules and exit.
    #[arg(long)]
    list_rules: bool,

    /// Print explanation and remediation guidance for a rule ID and exit.
    #[arg(long, value_name = "ID")]
    explain: Option<String>,
}

fn main() -> ExitCode {
    let cli = match Cli::try_parse() {
        Ok(parsed) => parsed,
        Err(err) => {
            let code = if err.use_stderr() {
                EXIT_ERROR
            } else {
                EXIT_CLEAN
            };
            let _ = err.print();
            return ExitCode::from(code as u8);
        }
    };

    match run(cli) {
        Ok(code) => ExitCode::from(code as u8),
        Err(message) => {
            eprintln!("{TOOL_NAME}: {message}");
            ExitCode::from(EXIT_ERROR as u8)
        }
    }
}

fn run(cli: Cli) -> Result<i32, String> {
    validate_config_flags(&cli)?;
    if cli.managed {
        validate_managed_cli(&cli)?;
    }
    if cli.list_rules {
        println!("{}", format_rule_list());
        return Ok(EXIT_CLEAN);
    }
    if let Some(rule_id) = cli.explain.as_deref() {
        let spec = find_rule(rule_id)
            .ok_or_else(|| format!("unknown rule \"{rule_id}\": see --list-rules"))?;
        println!("{}", format_rule_explanation(spec));
        return Ok(EXIT_CLEAN);
    }

    for rule_id in &cli.rule {
        if find_rule(rule_id).is_none() {
            return Err(format!("unknown rule \"{rule_id}\": see --list-rules"));
        }
    }

    let requested_langs = parse_cli_languages(&cli.lang)?;
    let root = cli
        .dir
        .canonicalize()
        .map_err(|err| format!("{}: {err}", cli.dir.display()))?;
    if !root.is_dir() {
        return Err(format!("{}: not a directory", root.display()));
    }

    let mut config = load_config(&cli, &root)?;
    // Opt in before collection. Other rules keep their configured extraction policy.
    if cli.rule.iter().any(|id| id == COMPONENT_FILES) {
        config.rules.insert(
            COMPONENT_FILES.to_owned(),
            RuleSetting::Options(Default::default()),
        );
    }
    if let Some(target) = cli.rust_target {
        if target.trim().is_empty() {
            return Err("--rust-target must not be empty".to_string());
        }
        config.rust_target = Some(target);
    }
    config.rust_cfgs.extend(cli.rust_cfg);
    if let Some(target) = cli.go_target {
        if target.trim().is_empty() {
            return Err("--go-target must not be empty".to_string());
        }
        config.go_target = Some(target);
    }
    let effective_langs = requested_langs
        .clone()
        .or_else(|| config.languages.clone())
        .unwrap_or_else(|| Language::ALL.to_vec());

    let frontends: Vec<Box<dyn LanguageFrontend>> = registered_frontends();
    let mut selected: Vec<&dyn LanguageFrontend> = Vec::new();
    for lang in &effective_langs {
        if let Some(frontend) = frontends.iter().find(|f| f.language() == *lang) {
            selected.push(frontend.as_ref());
        } else if cli.lang.iter().any(|raw| raw == lang.as_str())
            || config
                .languages
                .as_ref()
                .is_some_and(|langs| langs.contains(lang))
        {
            return Err(format!(
                "language frontend \"{lang}\" is not enabled in this build"
            ));
        }
    }

    if selected.is_empty() {
        return Err("no language frontends enabled in this build".to_string());
    }

    let mode = if cli.graph.is_some() {
        CollectMode::GraphOnly
    } else {
        CollectMode::Full
    };
    let explicit_lang_selected = !cli.lang.is_empty() || config.languages.is_some();
    let routed_projects = match &config.projects {
        Some(entries) => Some(route_explicit_projects(
            &root,
            entries,
            &frontends,
            &selected,
            explicit_lang_selected,
        )?),
        None => None,
    };

    let mut model = Model::new(root.clone());
    for frontend in selected {
        let Some(fe_config) =
            frontend_config(&config, routed_projects.as_ref(), frontend.language())
        else {
            continue;
        };
        frontend
            .collect(&root, &fe_config, &mut model, mode)
            .map_err(|err| err.to_string())?;
    }

    let required_langs: Vec<Language> = requested_langs
        .clone()
        .or_else(|| config.languages.clone())
        .unwrap_or_default();
    let missing_langs = missing_required_languages(&model.language_counts(), &required_langs);

    if let Some(GraphFormat::Json) = cli.graph {
        let graph = build_graph_report(&model, &required_langs);
        if !graph.complete {
            eprintln!(
                "{}",
                format_incomplete_diagnostics(
                    graph.files.len(),
                    &graph.unresolved_imports,
                    &missing_langs,
                )
            );
            return Ok(EXIT_ERROR);
        }
        println!("{}", render_graph_json(&graph));
        return Ok(EXIT_CLEAN);
    }
    let outcome = evaluate(&model, &config, &cli.rule, &required_langs);
    let format = if cli.json {
        OutputFormat::Json
    } else {
        match cli.format {
            CliFormat::Text => OutputFormat::Text,
            CliFormat::Json => OutputFormat::Json,
        }
    };
    let rendered = match format {
        OutputFormat::Text => render_text(&outcome.report, &missing_langs),
        OutputFormat::Json => render_json(&outcome.report),
    };
    println!("{rendered}");
    Ok(outcome.exit_code)
}

fn load_config(cli: &Cli, root: &Path) -> Result<Config, String> {
    if let (Some(file), Some(config_root)) = (&cli.config, &cli.config_root) {
        return load_rooted_config(root, file, config_root);
    }
    let loaded = if cli.managed {
        Config::load_managed(root)
    } else {
        Config::load(root)
    };
    loaded.map_err(|err| err.to_string())
}

/// `--config` with `--config-root`: `ignore` globs and `projects` are relative to the config root,
/// which must contain the scan root. Projects outside the scan root are out of this run's scope.
fn load_rooted_config(root: &Path, file: &Path, config_root: &Path) -> Result<Config, String> {
    let config_root = config_root
        .canonicalize()
        .map_err(|err| format!("{}: {err}", config_root.display()))?;
    let base = root.strip_prefix(&config_root).map_err(|_| {
        format!(
            "{} is not under --config-root {}",
            root.display(),
            config_root.display()
        )
    })?;
    let base = posix_path(base)?;
    let mut config = Config::load_managed_file(root, file).map_err(|err| err.to_string())?;
    if let Some(entries) = config.projects.take() {
        let mut rebased = Vec::with_capacity(entries.len());
        for entry in &entries {
            rebased.extend(rebase_project(entry, &base)?);
        }
        if rebased.is_empty() {
            return Err(format!(
                "no project in {} lies under {}",
                file.display(),
                root.display()
            ));
        }
        config.projects = Some(rebased);
    }
    config.ignore_base = Some(base);
    Ok(config)
}

fn posix_path(path: &Path) -> Result<String, String> {
    let parts: Option<Vec<&str>> = path
        .components()
        .map(|part| part.as_os_str().to_str())
        .collect();
    parts
        .map(|parts| parts.join("/"))
        .ok_or_else(|| format!("non-UTF-8 path: {}", path.display()))
}

/// A config-root-relative project entry, relative to the scan root, or `None` outside it.
/// Entries are plain relative paths: absolute paths and `..` would name a different file once rebased.
fn rebase_project(entry: &str, base: &str) -> Result<Option<String>, String> {
    let trimmed = entry.trim();
    if trimmed.is_empty() {
        return Err("explicit project entry must not be empty".to_string());
    }
    if trimmed.starts_with('/') {
        return Err(format!(
            "project \"{entry}\" is absolute; --config paths are relative to --config-root"
        ));
    }
    let parts: Vec<&str> = trimmed
        .split('/')
        .filter(|part| !part.is_empty() && *part != ".")
        .collect();
    if parts.contains(&"..") {
        return Err(format!(
            "project \"{entry}\" contains \"..\"; write it relative to --config-root without it"
        ));
    }
    let base_parts: Vec<&str> = base.split('/').filter(|part| !part.is_empty()).collect();
    let Some(rest) = parts.strip_prefix(base_parts.as_slice()) else {
        return Ok(None);
    };
    if rest.is_empty() {
        return Ok(Some(".".to_string()));
    }
    Ok(Some(rest.join("/")))
}

fn parse_cli_languages(raw: &[String]) -> Result<Option<Vec<Language>>, String> {
    if raw.is_empty() {
        return Ok(None);
    }
    let mut out = Vec::with_capacity(raw.len());
    for item in raw {
        let lang = Language::parse(item)
            .ok_or_else(|| format!("unknown language \"{item}\" (expected ts, rust, go, zig)"))?;
        if !out.contains(&lang) {
            out.push(lang);
        }
    }
    Ok(Some(out))
}

fn frontend_config(
    config: &Config,
    routed: Option<&BTreeMap<Language, Vec<String>>>,
    lang: Language,
) -> Option<Config> {
    let Some(routes) = routed else {
        return Some(config.clone());
    };
    let entries = routes.get(&lang)?;
    let mut cloned = config.clone();
    cloned.projects = Some(entries.clone());
    Some(cloned)
}

fn validate_managed_cli(cli: &Cli) -> Result<(), String> {
    if cli.list_rules {
        return Err("--list-rules is not allowed with --managed".to_string());
    }
    if cli.explain.is_some() {
        return Err("--explain is not allowed with --managed".to_string());
    }
    if cli.lang.is_empty() {
        return Err("--managed requires an explicit --lang selection".to_string());
    }
    if !cli.rule.is_empty() {
        return Err("--rule is not allowed with --managed".to_string());
    }
    if cli.rust_target.is_some() {
        return Err("--rust-target is not allowed with --managed".to_string());
    }
    if !cli.rust_cfg.is_empty() {
        return Err("--rust-cfg is not allowed with --managed".to_string());
    }
    if cli.go_target.is_some() {
        return Err("--go-target is not allowed with --managed".to_string());
    }
    if cli.graph.is_some() {
        return Err("--graph is not allowed with --managed".to_string());
    }
    Ok(())
}

fn validate_config_flags(cli: &Cli) -> Result<(), String> {
    if cli.config.is_some() && !cli.managed {
        return Err("--config requires --managed".to_string());
    }
    Ok(())
}

fn route_explicit_projects(
    root: &Path,
    entries: &[String],
    all_frontends: &[Box<dyn LanguageFrontend>],
    selected: &[&dyn LanguageFrontend],
    explicit_lang_selected: bool,
) -> Result<BTreeMap<Language, Vec<String>>, String> {
    if entries.is_empty() {
        return Err("explicit projects list in structure-lint.toml must not be empty".to_string());
    }
    let selected_langs: Vec<Language> = selected.iter().map(|f| f.language()).collect();
    let mut routed: BTreeMap<Language, Vec<String>> = BTreeMap::new();

    for entry in entries {
        let matched = resolve_entry_owners(
            root,
            entry,
            all_frontends,
            &selected_langs,
            explicit_lang_selected,
        )?;
        for lang in matched {
            routed.entry(lang).or_default().push(entry.clone());
        }
    }
    if explicit_lang_selected {
        for lang in &selected_langs {
            if !routed.contains_key(lang) {
                return Err(format!(
                    "explicit projects list has no entries owned by requested language \"{lang}\""
                ));
            }
        }
    }
    Ok(routed)
}

fn resolve_entry_owners(
    root: &Path,
    entry: &str,
    all_frontends: &[Box<dyn LanguageFrontend>],
    selected_langs: &[Language],
    explicit_lang_selected: bool,
) -> Result<Vec<Language>, String> {
    let owners: Vec<Language> = all_frontends
        .iter()
        .filter(|fe| fe.owns_project(root, entry))
        .map(|fe| fe.language())
        .collect();
    if owners.is_empty() {
        return Err(format!(
            "explicit project \"{entry}\" is not owned by any selected language frontend"
        ));
    }
    verify_project_entry_exists_in_root(root, entry)?;
    let matched: Vec<Language> = owners
        .into_iter()
        .filter(|lang| selected_langs.contains(lang))
        .collect();
    if matched.is_empty() {
        if explicit_lang_selected {
            return Ok(Vec::new());
        }
        return Err(format!(
            "explicit project \"{entry}\" is not owned by any selected language frontend"
        ));
    }
    Ok(matched)
}

fn verify_project_entry_exists_in_root(root: &Path, entry: &str) -> Result<(), String> {
    let trimmed = entry.trim();
    if trimmed.is_empty() {
        return Err("explicit project entry must not be empty".to_string());
    }
    let raw = Path::new(trimmed);
    let candidate = if raw.is_absolute() {
        raw.to_path_buf()
    } else {
        root.join(raw)
    };
    let resolved = candidate
        .canonicalize()
        .map_err(|err| format!("explicit project \"{entry}\" cannot be resolved: {err}"))?;
    if !resolved.starts_with(root) {
        return Err(format!(
            "explicit project \"{entry}\" escapes scan root {}",
            root.display()
        ));
    }
    Ok(())
}

fn registered_frontends() -> Vec<Box<dyn LanguageFrontend>> {
    vec![
        Box::new(structure_lint_ts::TsFrontend),
        Box::new(structure_lint_rust::RustFrontend),
        Box::new(structure_lint_go::GoFrontend),
        Box::new(structure_lint_zig::ZigFrontend),
    ]
}
