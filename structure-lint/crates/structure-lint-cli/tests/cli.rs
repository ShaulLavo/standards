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
        .args([
            dir.path().to_str().unwrap(),
            "--rule",
            "rust/arc-mutex-leak",
        ])
        .output()
        .unwrap();
    assert_eq!(unimplemented_rule.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&unimplemented_rule.stderr).contains("unknown rule"));
}

#[test]
fn requesting_unshipped_language_fails_closed_with_exit_2() {
    let dir = tempdir().unwrap();
    let out = bin()
        .args([dir.path().to_str().unwrap(), "--lang", "rust"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&out.stderr).contains("not enabled in this build"));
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
