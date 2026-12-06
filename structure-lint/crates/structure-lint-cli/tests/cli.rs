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
        .args([dir.path().to_str().unwrap(), "--rule", "tangle"])
        .output()
        .unwrap();
    assert_eq!(unimplemented_rule.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&unimplemented_rule.stderr).contains("unknown rule"));
}

#[test]
fn requesting_unshipped_language_fails_closed_with_exit_2() {
    let dir = tempdir().unwrap();
    let out = bin()
        .args([dir.path().to_str().unwrap(), "--lang", "ts"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&out.stderr).contains("not enabled in this build"));
}
