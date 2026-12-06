use clap::{Parser, ValueEnum};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use structure_lint_core::config::Config;
use structure_lint_core::engine::{
    CollectMode, EXIT_CLEAN, EXIT_ERROR, LanguageFrontend, evaluate,
};
use structure_lint_core::model::Model;
use structure_lint_core::report::{
    OutputFormat, build_graph_report, format_incomplete_diagnostics, render_graph_json,
    render_json, render_text,
};
use structure_lint_core::rules::{Language, find_rule, format_rule_explanation, format_rule_list};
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

    let mut config = Config::load(&root).map_err(|err| err.to_string())?;
    if let Some(target) = cli.rust_target {
        if target.trim().is_empty() {
            return Err("--rust-target must not be empty".to_string());
        }
        config.rust_target = Some(target);
    }
    config.rust_cfgs.extend(cli.rust_cfg);
    let effective_langs = requested_langs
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
            &selected,
            explicit_lang_selected,
        )?),
        None => None,
    };

    let mut model = Model::new(root.clone());
    for frontend in selected {
        let fe_config = match &routed_projects {
            Some(routes) => {
                let Some(entries) = routes.get(&frontend.language()) else {
                    continue;
                };
                let mut cloned = config.clone();
                cloned.projects = Some(entries.clone());
                cloned
            }
            None => config.clone(),
        };
        frontend
            .collect(&root, &fe_config, &mut model, mode)
            .map_err(|err| err.to_string())?;
    }

    if let Some(GraphFormat::Json) = cli.graph {
        let graph = build_graph_report(&model);
        if !graph.complete {
            eprintln!(
                "{}",
                format_incomplete_diagnostics(graph.files.len(), &graph.unresolved_imports)
            );
            return Ok(EXIT_ERROR);
        }
        println!("{}", render_graph_json(&graph));
        return Ok(EXIT_CLEAN);
    }
    let outcome = evaluate(&model, &config, &cli.rule);
    let format = if cli.json {
        OutputFormat::Json
    } else {
        match cli.format {
            CliFormat::Text => OutputFormat::Text,
            CliFormat::Json => OutputFormat::Json,
        }
    };
    let rendered = match format {
        OutputFormat::Text => render_text(&outcome.report),
        OutputFormat::Json => render_json(&outcome.report),
    };
    println!("{rendered}");
    Ok(outcome.exit_code)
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

fn route_explicit_projects(
    root: &Path,
    entries: &[String],
    selected: &[&dyn LanguageFrontend],
    explicit_lang_selected: bool,
) -> Result<BTreeMap<Language, Vec<String>>, String> {
    if entries.is_empty() {
        return Err("explicit projects list in structure-lint.toml must not be empty".to_string());
    }
    let selected_langs: Vec<Language> = selected.iter().map(|f| f.language()).collect();
    let mut routed: BTreeMap<Language, Vec<String>> = BTreeMap::new();

    for entry in entries {
        let owners =
            classify_explicit_project(root, entry, &selected_langs, explicit_lang_selected);
        let matched: Vec<Language> = owners
            .into_iter()
            .filter(|lang| selected_langs.contains(lang))
            .collect();
        if matched.is_empty() {
            return Err(format!(
                "explicit project \"{entry}\" is not owned by any selected language frontend"
            ));
        }
        for lang in matched {
            routed.entry(lang).or_default().push(entry.clone());
        }
    }
    Ok(routed)
}

fn classify_explicit_project(
    root: &Path,
    entry: &str,
    selected_langs: &[Language],
    explicit_lang_selected: bool,
) -> Vec<Language> {
    let candidate = root.join(entry);
    let file_name = Path::new(entry).file_name().and_then(|n| n.to_str());
    if file_name == Some("Cargo.toml") {
        return vec![Language::Rust];
    }
    if file_name.is_some_and(|n| n.ends_with(".json") || n.ends_with(".jsonc")) {
        return vec![Language::Ts];
    }
    if candidate.is_dir() {
        return classify_project_dir(&candidate, selected_langs, explicit_lang_selected);
    }
    if explicit_lang_selected && selected_langs.len() == 1 {
        return selected_langs.to_vec();
    }
    Vec::new()
}

fn classify_project_dir(
    dir: &Path,
    selected_langs: &[Language],
    explicit_lang_selected: bool,
) -> Vec<Language> {
    let mut owners = Vec::new();
    let has_cargo = dir.join("Cargo.toml").symlink_metadata().is_ok();
    let has_ts_cfg = dir.join("tsconfig.json").symlink_metadata().is_ok()
        || dir.join("jsconfig.json").symlink_metadata().is_ok();
    if has_ts_cfg {
        owners.push(Language::Ts);
    }
    if has_cargo {
        owners.push(Language::Rust);
    }
    if !owners.is_empty() {
        return owners;
    }
    if explicit_lang_selected && selected_langs.len() == 1 {
        return selected_langs.to_vec();
    }
    if dir_has_ts_sources(dir) {
        owners.push(Language::Ts);
    }
    owners
}

fn dir_has_ts_sources(dir: &Path) -> bool {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return false;
    };
    entries.flatten().any(|entry| {
        let p = entry.path();
        p.extension().and_then(|e| e.to_str()).is_some_and(|ext| {
            matches!(
                ext,
                "ts" | "tsx"
                    | "mts"
                    | "cts"
                    | "js"
                    | "jsx"
                    | "mjs"
                    | "cjs"
                    | "vue"
                    | "svelte"
                    | "astro"
            )
        })
    })
}

fn registered_frontends() -> Vec<Box<dyn LanguageFrontend>> {
    vec![
        Box::new(structure_lint_ts::TsFrontend),
        Box::new(structure_lint_rust::RustFrontend),
    ]
}
