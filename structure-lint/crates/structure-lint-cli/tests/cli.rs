use std::process::Command;
use tempfile::tempdir;

fn bin() -> Command {
    Command::new(env!("CARGO_BIN_EXE_structure-lint"))
}

#[test]
fn list_rules_and_explain_succeed() {
    let list = bin().arg("--list-rules").output().unwrap();
    assert_eq!(list.status.code(), Some(0));
    let stdout = String::from_utf8_lossy(&list.stdout);
    assert!(stdout.contains("module-cycle"));
    assert!(stdout.contains("long-file"));

    let explain = bin().args(["--explain", "module-cycle"]).output().unwrap();
    assert_eq!(explain.status.code(), Some(0));
    assert!(String::from_utf8_lossy(&explain.stdout).contains("Measure: edges"));
}

#[test]
fn invalid_args_and_config_fail_closed_with_exit_2() {
    let bad_rule = bin()
        .args(["--explain", "does-not-exist"])
        .output()
        .unwrap();
    assert_eq!(bad_rule.status.code(), Some(2));

    let dir = tempdir().unwrap();
    std::fs::write(dir.path().join("structure-lint.toml"), "unknown = 1\n").unwrap();
    let bad_cfg = bin().arg(dir.path()).output().unwrap();
    assert_eq!(bad_cfg.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&bad_cfg.stderr).contains("unknown config key"));

    let unimplemented_rule = bin()
        .args([dir.path().to_str().unwrap(), "--rule", "not-a-real-rule"])
        .output()
        .unwrap();
    assert_eq!(unimplemented_rule.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&unimplemented_rule.stderr).contains("unknown rule"));
}

#[test]
fn requesting_unknown_language_fails_closed_with_exit_2() {
    let dir = tempdir().unwrap();
    let out = bin()
        .args([dir.path().to_str().unwrap(), "--lang", "python"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&out.stderr).contains("unknown language"));
}

#[test]
fn zig_scan_and_graph_json_enforce_exit_code_contract() {
    let dir = tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("a")).unwrap();
    std::fs::create_dir_all(dir.path().join("b")).unwrap();
    std::fs::write(
        dir.path().join("a/a.zig"),
        "const b = @import(\"../b/b.zig\");\npub fn a() u32 { return b.b(); }\n",
    )
    .unwrap();
    std::fs::write(
        dir.path().join("b/b.zig"),
        "const a = @import(\"../a/a.zig\");\npub fn b() u32 { return a.a(); }\n",
    )
    .unwrap();

    let scan = bin()
        .args([dir.path().to_str().unwrap(), "--lang", "zig", "--json"])
        .output()
        .unwrap();
    assert_eq!(scan.status.code(), Some(1));
    let report: serde_json::Value = serde_json::from_slice(&scan.stdout).unwrap();
    assert_eq!(report["complete"], true);
    assert_eq!(report["files"], 2);
    assert_eq!(report["languages"]["zig"], 2);
    assert_eq!(report["findings"][0]["rule"], "module-cycle");

    let graph = bin()
        .args([
            dir.path().to_str().unwrap(),
            "--lang",
            "zig",
            "--graph",
            "json",
        ])
        .output()
        .unwrap();
    assert_eq!(graph.status.code(), Some(0));
    let g: serde_json::Value = serde_json::from_slice(&graph.stdout).unwrap();
    assert_eq!(g["complete"], true);
    assert_eq!(g["files"].as_array().unwrap().len(), 2);
    assert_eq!(g["edges"].as_array().unwrap().len(), 2);
}

#[test]
fn ts_scan_and_graph_json_enforce_exit_code_contract() {
    let dir = tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("src/a")).unwrap();
    std::fs::create_dir_all(dir.path().join("src/b")).unwrap();
    std::fs::write(
        dir.path().join("tsconfig.json"),
        r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
    )
    .unwrap();
    std::fs::write(
        dir.path().join("src/a/index.ts"),
        "import { b } from '../b/index';\nexport const a = b + 1;\n",
    )
    .unwrap();
    std::fs::write(
        dir.path().join("src/b/index.ts"),
        "import { a } from '../a/index';\nexport const b = a + 1;\n",
    )
    .unwrap();

    let scan = bin()
        .args([dir.path().to_str().unwrap(), "--lang", "ts", "--json"])
        .output()
        .unwrap();
    assert_eq!(scan.status.code(), Some(1));
    let report: serde_json::Value = serde_json::from_slice(&scan.stdout).unwrap();
    assert_eq!(report["complete"], true);
    assert_eq!(report["files"], 2);
    assert_eq!(report["findings"][0]["rule"], "module-cycle");

    // `--graph json` exits 0 when complete even when findings exist.
    let graph = bin()
        .args([
            dir.path().to_str().unwrap(),
            "--lang",
            "ts",
            "--graph",
            "json",
        ])
        .output()
        .unwrap();
    assert_eq!(graph.status.code(), Some(0));
    let g: serde_json::Value = serde_json::from_slice(&graph.stdout).unwrap();
    assert_eq!(g["complete"], true);
    assert_eq!(g["files"].as_array().unwrap().len(), 2);
    assert_eq!(g["edges"].as_array().unwrap().len(), 2);

    // Unresolved internal import causes `--graph json` to exit 2, print diagnostics to stderr,
    // and emit no partial graph to stdout.
    std::fs::write(
        dir.path().join("src/b/index.ts"),
        "import { nope } from './missing';\nexport const b = nope;\n",
    )
    .unwrap();
    let broken_graph = bin()
        .args([
            dir.path().to_str().unwrap(),
            "--lang",
            "ts",
            "--graph",
            "json",
        ])
        .output()
        .unwrap();
    assert_eq!(broken_graph.status.code(), Some(2));
    assert!(
        broken_graph.stdout.is_empty(),
        "incomplete --graph json must not emit a partial graph to stdout"
    );
    let stderr = String::from_utf8_lossy(&broken_graph.stderr);
    assert!(stderr.contains("unresolved-import"));
    assert!(stderr.contains("./missing"));
}

#[test]
fn explicit_projects_route_by_language_and_reject_unowned_entries() {
    // 1. TS-only explicit `projects = ["tsconfig.json"]` passes without `--lang`.
    let ts_dir = tempdir().unwrap();
    std::fs::create_dir_all(ts_dir.path().join("src")).unwrap();
    std::fs::write(
        ts_dir.path().join("structure-lint.toml"),
        "projects = [\"tsconfig.json\"]\n",
    )
    .unwrap();
    std::fs::write(
        ts_dir.path().join("tsconfig.json"),
        r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
    )
    .unwrap();
    std::fs::write(ts_dir.path().join("src/index.ts"), "export const ok = 1;\n").unwrap();

    let ts_out = bin()
        .args([ts_dir.path().to_str().unwrap(), "--json"])
        .output()
        .unwrap();
    assert_eq!(ts_out.status.code(), Some(0));
    let ts_json: serde_json::Value = serde_json::from_slice(&ts_out.stdout).unwrap();
    assert_eq!(ts_json["complete"], true);
    assert_eq!(ts_json["languages"]["ts"], 1);

    // 2. Rust-only explicit `projects = ["Cargo.toml"]` passes without `--lang`.
    let rs_dir = tempdir().unwrap();
    std::fs::create_dir_all(rs_dir.path().join("src")).unwrap();
    std::fs::write(
        rs_dir.path().join("structure-lint.toml"),
        "projects = [\"Cargo.toml\"]\n",
    )
    .unwrap();
    std::fs::write(
        rs_dir.path().join("Cargo.toml"),
        "[package]\nname = \"solo\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
    )
    .unwrap();
    std::fs::write(
        rs_dir.path().join("src/lib.rs"),
        "pub fn ok() -> u32 { 1 }\n",
    )
    .unwrap();

    let rs_out = bin()
        .args([rs_dir.path().to_str().unwrap(), "--json"])
        .output()
        .unwrap();
    assert_eq!(rs_out.status.code(), Some(0));
    let rs_json: serde_json::Value = serde_json::from_slice(&rs_out.stdout).unwrap();
    assert_eq!(rs_json["complete"], true);
    assert_eq!(rs_json["languages"]["rust"], 1);

    // 3. Mixed TS + Rust explicit projects scans both languages cleanly without `--lang`.
    let mix_dir = tempdir().unwrap();
    std::fs::create_dir_all(mix_dir.path().join("web/src")).unwrap();
    std::fs::create_dir_all(mix_dir.path().join("core/src")).unwrap();
    std::fs::write(
        mix_dir.path().join("structure-lint.toml"),
        "projects = [\"web/tsconfig.json\", \"core/Cargo.toml\"]\n",
    )
    .unwrap();
    std::fs::write(
        mix_dir.path().join("web/tsconfig.json"),
        r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
    )
    .unwrap();
    std::fs::write(
        mix_dir.path().join("web/src/index.ts"),
        "export const x = 1;\n",
    )
    .unwrap();
    std::fs::write(
        mix_dir.path().join("core/Cargo.toml"),
        "[package]\nname = \"core-crate\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
    )
    .unwrap();
    std::fs::write(
        mix_dir.path().join("core/src/lib.rs"),
        "pub fn y() -> u32 { 2 }\n",
    )
    .unwrap();

    let mix_out = bin()
        .args([mix_dir.path().to_str().unwrap(), "--json"])
        .output()
        .unwrap();
    assert_eq!(mix_out.status.code(), Some(0));
    let mix_json: serde_json::Value = serde_json::from_slice(&mix_out.stdout).unwrap();
    assert_eq!(mix_json["complete"], true);
    assert_eq!(mix_json["languages"]["ts"], 1);
    assert_eq!(mix_json["languages"]["rust"], 1);

    // 4. Non-.json valid TS config (`project.config`) and jsconfig-only directory both route cleanly.
    let custom_ts = tempdir().unwrap();
    std::fs::create_dir_all(custom_ts.path().join("src")).unwrap();
    std::fs::create_dir_all(custom_ts.path().join("jsapp/src")).unwrap();
    std::fs::write(
        custom_ts.path().join("structure-lint.toml"),
        "projects = [\"project.config\", \"jsapp\"]\n",
    )
    .unwrap();
    std::fs::write(
        custom_ts.path().join("project.config"),
        r#"{"include":["src/**/*"],"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
    )
    .unwrap();
    std::fs::write(
        custom_ts.path().join("src/index.ts"),
        "export const ok = 1;\n",
    )
    .unwrap();
    std::fs::write(
        custom_ts.path().join("jsapp/jsconfig.json"),
        r#"{"include":["src/**/*"],"compilerOptions":{"allowJs":true}}"#,
    )
    .unwrap();
    std::fs::write(
        custom_ts.path().join("jsapp/src/app.js"),
        "export const jsOk = 2;\n",
    )
    .unwrap();
    let custom_out = bin()
        .args([custom_ts.path().to_str().unwrap(), "--json"])
        .output()
        .unwrap();
    assert_eq!(
        custom_out.status.code(),
        Some(0),
        "stderr: {}",
        String::from_utf8_lossy(&custom_out.stderr)
    );
    let custom_json: serde_json::Value = serde_json::from_slice(&custom_out.stdout).unwrap();
    assert_eq!(custom_json["complete"], true);
    assert_eq!(custom_json["languages"]["ts"], 2);

    // 5. Go-only explicit `projects = ["go.mod"]` passes without `--lang`.
    let go_dir = tempdir().unwrap();
    std::fs::write(
        go_dir.path().join("structure-lint.toml"),
        "projects = [\"go.mod\"]\n",
    )
    .unwrap();
    std::fs::write(
        go_dir.path().join("go.mod"),
        "module example.com/solo\n\ngo 1.26.0\n",
    )
    .unwrap();
    std::fs::write(
        go_dir.path().join("main.go"),
        "package main\n\nfunc main() {}\n",
    )
    .unwrap();
    let go_out = bin()
        .args([go_dir.path().to_str().unwrap(), "--json"])
        .output()
        .unwrap();
    assert_eq!(go_out.status.code(), Some(0));
    let go_json: serde_json::Value = serde_json::from_slice(&go_out.stdout).unwrap();
    assert_eq!(go_json["complete"], true);
    assert_eq!(go_json["languages"]["go"], 1);

    // 6. Zig-only explicit `projects = ["scripts"]` passes without `--lang`.
    let zig_dir = tempdir().unwrap();
    std::fs::create_dir_all(zig_dir.path().join("scripts")).unwrap();
    std::fs::write(
        zig_dir.path().join("structure-lint.toml"),
        "projects = [\"scripts\"]\n",
    )
    .unwrap();
    std::fs::write(
        zig_dir.path().join("scripts/main.zig"),
        "const std = @import(\"std\");\npub fn ok() u32 { _ = std; return 1; }\n",
    )
    .unwrap();
    let zig_out = bin()
        .args([zig_dir.path().to_str().unwrap(), "--json"])
        .output()
        .unwrap();
    assert_eq!(zig_out.status.code(), Some(0));
    let zig_json: serde_json::Value = serde_json::from_slice(&zig_out.stdout).unwrap();
    assert_eq!(zig_json["complete"], true);
    assert_eq!(zig_json["languages"]["zig"], 1);

    // 7. Unowned explicit project entry fails closed with exit 2.
    std::fs::write(
        ts_dir.path().join("structure-lint.toml"),
        "projects = [\"tsconfig.json\", \"unknown.py\"]\n",
    )
    .unwrap();
    let bad_out = bin()
        .args([ts_dir.path().to_str().unwrap(), "--json"])
        .output()
        .unwrap();
    assert_eq!(bad_out.status.code(), Some(2));
    assert!(
        String::from_utf8_lossy(&bad_out.stderr)
            .contains("is not owned by any selected language frontend")
    );
}

#[test]
fn managed_mode_enforces_scope_only_config_mixed_projects_and_per_lang_completeness() {
    let dir = tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("web/src")).unwrap();
    std::fs::create_dir_all(dir.path().join("api")).unwrap();
    std::fs::write(
        dir.path().join("structure-lint.toml"),
        "projects = [\"web/tsconfig.json\", \"api/go.mod\"]\n",
    )
    .unwrap();
    std::fs::write(
        dir.path().join("web/tsconfig.json"),
        r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
    )
    .unwrap();
    std::fs::write(dir.path().join("web/src/index.ts"), "export const x = 1;\n").unwrap();
    std::fs::write(
        dir.path().join("api/go.mod"),
        "module example.com/api\n\ngo 1.26.0\n",
    )
    .unwrap();
    std::fs::write(
        dir.path().join("api/main.go"),
        "package main\n\nfunc main() {}\n",
    )
    .unwrap();

    // 1. Mixed-repo shared `projects` works under both `--managed --lang ts` and `--managed --lang go`.
    let ts_run = bin()
        .args([
            dir.path().to_str().unwrap(),
            "--managed",
            "--lang",
            "ts",
            "--json",
        ])
        .output()
        .unwrap();
    assert_eq!(ts_run.status.code(), Some(0));
    let ts_json: serde_json::Value = serde_json::from_slice(&ts_run.stdout).unwrap();
    assert_eq!(ts_json["complete"], true);
    assert_eq!(ts_json["files"], 1);
    assert_eq!(ts_json["languages"]["ts"], 1);

    let go_run = bin()
        .args([
            dir.path().to_str().unwrap(),
            "--managed",
            "--lang",
            "go",
            "--json",
        ])
        .output()
        .unwrap();
    assert_eq!(go_run.status.code(), Some(0));
    let go_json: serde_json::Value = serde_json::from_slice(&go_run.stdout).unwrap();
    assert_eq!(go_json["complete"], true);
    assert_eq!(go_json["files"], 1);
    assert_eq!(go_json["languages"]["go"], 1);

    // 2. Requesting a language absent from explicit `projects` fails closed.
    let missing_proj = bin()
        .args([
            dir.path().to_str().unwrap(),
            "--managed",
            "--lang",
            "rust",
            "--json",
        ])
        .output()
        .unwrap();
    assert_eq!(missing_proj.status.code(), Some(2));
    assert!(
        String::from_utf8_lossy(&missing_proj.stderr)
            .contains("no entries owned by requested language \"rust\"")
    );

    // 3. Per-language completeness fails closed in `--json`, `--graph json`, and text output, naming the missing language.
    let partial_lang = bin()
        .args([
            dir.path().join("api").to_str().unwrap(),
            "--lang",
            "go,rust",
            "--json",
        ])
        .output()
        .unwrap();
    assert_eq!(partial_lang.status.code(), Some(2));
    let partial_json: serde_json::Value = serde_json::from_slice(&partial_lang.stdout).unwrap();
    assert_eq!(partial_json["complete"], false);

    let partial_graph = bin()
        .args([
            dir.path().join("api").to_str().unwrap(),
            "--lang",
            "go,rust",
            "--graph",
            "json",
        ])
        .output()
        .unwrap();
    assert_eq!(partial_graph.status.code(), Some(2));
    assert!(partial_graph.stdout.is_empty());
    assert!(String::from_utf8_lossy(&partial_graph.stderr).contains("rust"));

    let partial_text = bin()
        .args([
            dir.path().join("api").to_str().unwrap(),
            "--lang",
            "go,rust",
        ])
        .output()
        .unwrap();
    assert_eq!(partial_text.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&partial_text.stdout).contains("rust"));

    // 4. Managed CLI rejects missing --lang, metadata flags, and overriding flags.
    for bad_args in [
        vec!["--managed", "--json"],
        vec!["--managed", "--list-rules"],
        vec![
            "--managed",
            "--lang",
            "go",
            "--rule",
            "long-file",
            "--explain",
            "long-file",
        ],
        vec!["--managed", "--lang", "go", "--rule", "long-file", "--json"],
        vec![
            "--managed",
            "--lang",
            "go",
            "--go-target",
            "darwin/arm64",
            "--json",
        ],
        vec!["--managed", "--lang", "go", "--graph", "json"],
    ] {
        let mut args = vec![dir.path().to_str().unwrap()];
        args.extend(bad_args);
        let out = bin().args(args).output().unwrap();
        assert_eq!(out.status.code(), Some(2));
    }

    // 5. Managed mode rejects missing sibling-looking entries and unowned entries in `projects`.
    for bad_projects in [
        "projects = [\"api/go.mod\", \"web/typo.json\"]\n",
        "projects = [\"web/tsconfig.json\", \"api/go.mod\", \"bogus.py\"]\n",
    ] {
        std::fs::write(dir.path().join("structure-lint.toml"), bad_projects).unwrap();
        let out = bin()
            .args([
                dir.path().to_str().unwrap(),
                "--managed",
                "--lang",
                "go",
                "--json",
            ])
            .output()
            .unwrap();
        assert_eq!(
            out.status.code(),
            Some(2),
            "expected exit 2 for {bad_projects:?}"
        );
    }

    // 6. Managed mode rejects non-scope config keys, empty `projects`, disabled rules and options
    // that are fixed or raised above their default.
    for bad_toml in [
        "projects = []\n",
        "[rules]\nlong-file = false\n",
        "[rules.long-file]\nmax = 900\n",
        "[rules.long-boolean-chain]\nmax = 11\n",
        "languages = [\"go\"]\n",
        "go_target = \"darwin/arm64\"\n",
    ] {
        std::fs::write(dir.path().join("structure-lint.toml"), bad_toml).unwrap();
        let out = bin()
            .args([
                dir.path().to_str().unwrap(),
                "--managed",
                "--lang",
                "go",
                "--json",
            ])
            .output()
            .unwrap();
        assert_eq!(
            out.status.code(),
            Some(2),
            "expected exit 2 for {bad_toml:?}"
        );
    }

    // 7. Managed mode rejects `.unknot.allow` and `.unknot.json`.
    std::fs::write(
        dir.path().join("structure-lint.toml"),
        "projects = [\"web/tsconfig.json\", \"api/go.mod\"]\n",
    )
    .unwrap();
    for forbidden in [".unknot.allow", ".unknot.json"] {
        let path = dir.path().join(forbidden);
        std::fs::write(&path, "{}\n").unwrap();
        let out = bin()
            .args([
                dir.path().to_str().unwrap(),
                "--managed",
                "--lang",
                "go",
                "--json",
            ])
            .output()
            .unwrap();
        assert_eq!(
            out.status.code(),
            Some(2),
            "expected exit 2 for {forbidden}"
        );
        std::fs::remove_file(path).unwrap();
    }

    // 8. Managed mode applies a lowered `long-boolean-chain` limit.
    std::fs::write(
        dir.path().join("web/src/index.ts"),
        "export const x = (a: boolean) => a && a && a;\n",
    )
    .unwrap();
    let mut chain_findings = Vec::new();
    for limit in ["", "[rules.long-boolean-chain]\nmax = 2\n"] {
        std::fs::write(
            dir.path().join("structure-lint.toml"),
            format!("projects = [\"web/tsconfig.json\"]\n{limit}"),
        )
        .unwrap();
        let out = bin()
            .args([
                dir.path().to_str().unwrap(),
                "--managed",
                "--lang",
                "ts",
                "--json",
            ])
            .output()
            .unwrap();
        let json: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
        let count = json["findings"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|f| f["rule"] == "long-boolean-chain")
            .count();
        chain_findings.push((out.status.code(), count));
    }
    assert_eq!(chain_findings, vec![(Some(0), 0), (Some(1), 1)]);
}

#[test]
fn config_root_filters_ancestor_tsconfig_without_inheriting_gitignore() {
    let repo = tempdir().unwrap();
    let root = repo.path();
    std::fs::create_dir(root.join("app")).unwrap();
    std::fs::write(root.join("app/main.ts"), "export const main = 1;\n").unwrap();
    std::fs::write(root.join("tsconfig.json"), "{invalid JSON}").unwrap();
    std::fs::write(root.join(".gitignore"), "tsconfig.json\napp/main.ts\n").unwrap();
    let config = root.join("structure-lint.toml");
    let scan = || {
        bin()
            .arg(root.join("app"))
            .args(["--managed", "--lang", "ts", "--json", "--config"])
            .arg(&config)
            .arg("--config-root")
            .arg(root)
            .output()
            .unwrap()
    };

    std::fs::write(&config, "").unwrap();
    let unfiltered = scan();
    assert_eq!(unfiltered.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&unfiltered.stderr).contains("invalid JSON"));

    std::fs::write(&config, r#"ignore = ["tsconfig.json"]"#).unwrap();
    let filtered = scan();
    assert_eq!(
        filtered.status.code(),
        Some(0),
        "{}",
        String::from_utf8_lossy(&filtered.stderr)
    );
    let report: serde_json::Value = serde_json::from_slice(&filtered.stdout).unwrap();
    assert_eq!(report["files"], 1);
}

#[test]
fn config_root_discovers_parent_tsconfig_across_nested_git_root() {
    let repo = tempdir().unwrap();
    let root = repo.path();
    let app = root.join("app");
    let config = root.join("structure-lint.toml");
    std::fs::create_dir_all(app.join("a")).unwrap();
    std::fs::create_dir_all(app.join("b")).unwrap();
    let init = Command::new("git")
        .args(["init", "--quiet"])
        .arg(&app)
        .output()
        .unwrap();
    assert!(
        init.status.success(),
        "{}",
        String::from_utf8_lossy(&init.stderr)
    );
    std::fs::write(
        root.join("tsconfig.json"),
        r#"{"compilerOptions":{"paths":{"@demo/*":["./app/*"]}}}"#,
    )
    .unwrap();
    std::fs::write(
        app.join("a/a.ts"),
        "import { b } from '@demo/b/b';\nexport const a = () => b();\n",
    )
    .unwrap();
    std::fs::write(
        app.join("b/b.ts"),
        "import { a } from '@demo/a/a';\nexport const b = () => a();\n",
    )
    .unwrap();
    let scan = |glob_root: &std::path::Path| {
        bin()
            .arg(&app)
            .args(["--managed", "--lang", "ts", "--json", "--config"])
            .arg(&config)
            .arg("--config-root")
            .arg(glob_root)
            .output()
            .unwrap()
    };

    std::fs::write(&config, "").unwrap();
    let active = scan(root);
    assert_eq!(
        active.status.code(),
        Some(1),
        "{}{}",
        String::from_utf8_lossy(&active.stdout),
        String::from_utf8_lossy(&active.stderr)
    );
    let report: serde_json::Value = serde_json::from_slice(&active.stdout).unwrap();
    assert_eq!(report["findings"][0]["rule"], "module-cycle");

    let outside_glob_root = scan(&app);
    assert_eq!(outside_glob_root.status.code(), Some(0));

    std::fs::write(&config, r#"ignore = ["tsconfig.json"]"#).unwrap();
    let ignored = scan(root);
    assert_eq!(ignored.status.code(), Some(0));
    let report: serde_json::Value = serde_json::from_slice(&ignored.stdout).unwrap();
    assert_eq!(report["files"], 2);
    assert_eq!(report["findings"], serde_json::json!([]));
}

#[test]
fn config_root_matches_ignores_against_repo_paths_with_segment_bound_globs() {
    let repo = tempdir().unwrap();
    let root = repo.path();
    let write = |path: &str, text: &str| {
        let full = root.join(path);
        std::fs::create_dir_all(full.parent().unwrap()).unwrap();
        std::fs::write(full, text).unwrap();
    };
    let tsconfig = r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#;
    write("packages/app/tsconfig.json", tsconfig);
    write("packages/app/src/main.ts", "export const main = 1;\n");
    write("packages/app/codegen/a.ts", "export const a = 1;\n");
    write("packages/app/assets/b.ts", "export const b = 1;\n");
    write("packages/team/tsconfig.json", tsconfig);
    write("packages/team/app/assets/c.ts", "export const c = 1;\n");
    let scratch = tempdir().unwrap();
    let config = scratch.path().join("structure-lint.toml");
    std::fs::write(
        &config,
        "projects = [\"packages/app\", \"./packages/team/tsconfig.json\"]\n\
         ignore = [\"**/app/codegen/**\", \"packages/*/assets/**\"]\n",
    )
    .unwrap();
    let scan = |dir: &str| {
        bin()
            .arg(root.join(dir))
            .args(["--managed", "--lang", "ts", "--json", "--config"])
            .arg(&config)
            .arg("--config-root")
            .arg(root)
            .output()
            .unwrap()
    };

    // From a workspace, repo-relative ignores still apply and projects outside it drop out.
    let app = scan("packages/app");
    assert_eq!(
        app.status.code(),
        Some(0),
        "{}",
        String::from_utf8_lossy(&app.stderr)
    );
    let report: serde_json::Value = serde_json::from_slice(&app.stdout).unwrap();
    assert_eq!(report["files"], 1);

    // From the root, `*` stays in one segment: packages/team/app/assets is not packages/*/assets.
    let all = scan(".");
    assert_eq!(
        all.status.code(),
        Some(0),
        "{}",
        String::from_utf8_lossy(&all.stderr)
    );
    let report: serde_json::Value = serde_json::from_slice(&all.stdout).unwrap();
    assert_eq!(report["files"], 2);

    // A project naming the scan root itself stays in scope as ".".
    std::fs::write(&config, "projects = [\".\"]\n").unwrap();
    let dot = bin()
        .arg(root.join("packages/app"))
        .args(["--managed", "--lang", "ts", "--json", "--config"])
        .arg(&config)
        .arg("--config-root")
        .arg(root.join("packages/app"))
        .output()
        .unwrap();
    assert_eq!(
        dot.status.code(),
        Some(0),
        "{}",
        String::from_utf8_lossy(&dot.stderr)
    );
    let report: serde_json::Value = serde_json::from_slice(&dot.stdout).unwrap();
    assert_eq!(report["files"], 3);
}

#[test]
fn config_flags_fail_closed() {
    let repo = tempdir().unwrap();
    let root = repo.path();
    std::fs::create_dir_all(root.join("packages/app")).unwrap();
    let config = root.join("rules.toml");
    std::fs::write(&config, "projects = [\"packages/lib/tsconfig.json\"]\n").unwrap();
    let app = root.join("packages/app");
    let missing = root.join("missing.toml");
    let run = |args: &[&std::ffi::OsStr]| bin().args(args).output().unwrap();
    let cases: Vec<(Vec<&std::ffi::OsStr>, &str)> = vec![
        (
            vec![root.as_os_str(), "--config".as_ref(), config.as_os_str()],
            "--config-root",
        ),
        (
            vec![root.as_os_str(), "--config-root".as_ref(), root.as_os_str()],
            "--config",
        ),
        (
            vec![
                root.as_os_str(),
                "--lang".as_ref(),
                "ts".as_ref(),
                "--config".as_ref(),
                config.as_os_str(),
                "--config-root".as_ref(),
                root.as_os_str(),
            ],
            "--config requires --managed",
        ),
        (
            vec![
                root.as_os_str(),
                "--managed".as_ref(),
                "--lang".as_ref(),
                "ts".as_ref(),
                "--config".as_ref(),
                config.as_os_str(),
                "--config-root".as_ref(),
                app.as_os_str(),
            ],
            "is not under --config-root",
        ),
        (
            vec![
                app.as_os_str(),
                "--managed".as_ref(),
                "--lang".as_ref(),
                "ts".as_ref(),
                "--config".as_ref(),
                config.as_os_str(),
                "--config-root".as_ref(),
                root.as_os_str(),
            ],
            "no project in",
        ),
        (
            vec![
                root.as_os_str(),
                "--managed".as_ref(),
                "--lang".as_ref(),
                "ts".as_ref(),
                "--config".as_ref(),
                missing.as_os_str(),
                "--config-root".as_ref(),
                root.as_os_str(),
            ],
            "cannot read",
        ),
    ];
    for (projects, expected) in [
        ("/packages/app", "is absolute"),
        ("packages/lib/../app", "contains \"..\""),
        ("  ", "must not be empty"),
    ] {
        let bad = root.join("bad.toml");
        std::fs::write(&bad, format!("projects = [\"{projects}\"]\n")).unwrap();
        let out = bin()
            .arg(&app)
            .args(["--managed", "--lang", "ts", "--config"])
            .arg(&bad)
            .arg("--config-root")
            .arg(root)
            .output()
            .unwrap();
        assert_eq!(out.status.code(), Some(2), "{expected}");
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(stderr.contains(expected), "{expected}: {stderr}");
    }
    for (args, expected) in cases {
        let out = run(&args);
        assert_eq!(out.status.code(), Some(2), "{expected}");
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(stderr.contains(expected), "{expected}: {stderr}");
    }
}
