use std::fs;
use std::path::Path;
use structure_lint_core::config::Config;
use structure_lint_core::engine::{
    CollectMode, EXIT_CLEAN, EXIT_ERROR, EXIT_FINDINGS, LanguageFrontend, evaluate,
};
use structure_lint_core::model::Model;
use structure_lint_core::rules::Language;
use structure_lint_go::GoFrontend;
use tempfile::tempdir;

fn write_file(root: &Path, rel: &str, content: &str) {
    let full = root.join(rel);
    if let Some(parent) = full.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(full, content).unwrap();
}

fn scan_go(root: &Path, config: &Config, mode: CollectMode) -> Result<Model, String> {
    let canonical = root.canonicalize().unwrap();
    let mut model = Model::new(canonical.clone());
    GoFrontend
        .collect(&canonical, config, &mut model, mode)
        .map_err(|e| e.to_string())?;
    Ok(model)
}

#[test]
fn build_constraints_and_filename_suffixes_match_go_build_rules() {
    let dir = tempdir().unwrap();
    write_file(
        dir.path(),
        "go.mod",
        "module example.com/app\n\ngo 1.26.0\n",
    );

    // brine pattern: upgrade_linux.go + upgrade_other.go
    write_file(
        dir.path(),
        "internal/hostupgrade/upgrade_linux.go",
        "package hostupgrade\n\nfunc Upgrade() {}\n",
    );
    write_file(
        dir.path(),
        "internal/hostupgrade/upgrade_other.go",
        "//go:build !linux\n\npackage hostupgrade\n\nfunc Upgrade() {}\n",
    );

    // mesh pattern: discard_unix.go + discard_other.go
    write_file(
        dir.path(),
        "internal/socketclose/discard_unix.go",
        "//go:build unix\n\npackage socketclose\n\nfunc Discard() {}\n",
    );
    write_file(
        dir.path(),
        "internal/socketclose/discard_other.go",
        "//go:build !unix\n\npackage socketclose\n\nfunc Discard() {}\n",
    );

    // mesh pattern: attach_input_unix.go (`unix` is NEVER a GOOS filename suffix!)
    write_file(
        dir.path(),
        "internal/cli/attach_input_unix.go",
        "//go:build !windows\n\npackage cli\n\nfunc Attach() {}\n",
    );

    // mesh pattern: custom tag exclusion + opt-in
    write_file(
        dir.path(),
        "cmd/app/update_fixture_production.go",
        "//go:build !mesh_integration\n\npackage main\n\nfunc Fixture() {}\n",
    );
    write_file(
        dir.path(),
        "cmd/app/update_fixture_integration.go",
        "//go:build mesh_integration\n\npackage main\n\nfunc Fixture() {}\n",
    );

    // Legacy +build with blank line vs without blank line + UTF-8 BOM before //go:build
    write_file(
        dir.path(),
        "internal/legacy/win_only.go",
        "// +build windows\n\npackage legacy\n\nfunc Win() {}\n",
    );
    write_file(
        dir.path(),
        "internal/legacy/no_blank_line.go",
        "// +build windows\npackage legacy\n\nfunc AlwaysBuilt() {}\n",
    );
    write_file(
        dir.path(),
        "internal/legacy/bom_linux.go",
        "\u{feff}//go:build linux\n\npackage legacy\n\nfunc BomLinux() {}\n",
    );

    // Default linux/amd64 profile
    let linux_model = scan_go(dir.path(), &Config::default(), CollectMode::GraphOnly).unwrap();
    let linux_files: Vec<&str> = linux_model
        .files
        .iter()
        .map(|f| f.rel_path.as_str())
        .collect();
    assert_eq!(
        linux_files,
        vec![
            "cmd/app/update_fixture_production.go",
            "internal/cli/attach_input_unix.go",
            "internal/hostupgrade/upgrade_linux.go",
            "internal/legacy/bom_linux.go",
            "internal/legacy/no_blank_line.go",
            "internal/socketclose/discard_unix.go",
        ]
    );

    // darwin/arm64 profile
    let darwin_cfg = Config::parse_toml("go_target = \"darwin/arm64\"\n", "cfg").unwrap();
    let darwin_model = scan_go(dir.path(), &darwin_cfg, CollectMode::GraphOnly).unwrap();
    let darwin_files: Vec<&str> = darwin_model
        .files
        .iter()
        .map(|f| f.rel_path.as_str())
        .collect();
    assert_eq!(
        darwin_files,
        vec![
            "cmd/app/update_fixture_production.go",
            "internal/cli/attach_input_unix.go",
            "internal/hostupgrade/upgrade_other.go",
            "internal/legacy/no_blank_line.go",
            "internal/socketclose/discard_unix.go",
        ]
    );

    // windows/amd64 + custom tag
    let win_cfg = Config::parse_toml(
        "go_target = \"windows/amd64\"\ngo_build_tags = [\"mesh_integration\"]\n",
        "cfg",
    )
    .unwrap();
    let win_model = scan_go(dir.path(), &win_cfg, CollectMode::GraphOnly).unwrap();
    let win_files: Vec<&str> = win_model
        .files
        .iter()
        .map(|f| f.rel_path.as_str())
        .collect();
    assert_eq!(
        win_files,
        vec![
            "cmd/app/update_fixture_integration.go",
            "internal/hostupgrade/upgrade_other.go",
            "internal/legacy/no_blank_line.go",
            "internal/legacy/win_only.go",
            "internal/socketclose/discard_other.go",
        ]
    );
}

#[test]
fn module_boundaries_third_party_replace_internal_target_and_go_work() {
    let dir = tempdir().unwrap();
    write_file(
        dir.path(),
        "go.mod",
        r#"
module github.com/example/mesh

go 1.27.4

replace charm.land/wish/v2 => ./third_party/wish

require charm.land/wish/v2 v2.0.3

tool github.com/ShaulLavo/standards/go/cmd/checkgate
"#,
    );
    // third_party fork (must be skipped and treated as recognized external)
    write_file(
        dir.path(),
        "third_party/wish/go.mod",
        "module charm.land/wish/v2\n\ngo 1.26.0\n",
    );
    write_file(
        dir.path(),
        "third_party/wish/wish.go",
        "package wish\n\nfunc Serve() {}\n",
    );
    // nested module (must be excluded from root module tree)
    write_file(
        dir.path(),
        "integration/smoke/go.mod",
        "module github.com/example/mesh/integration/smoke\n\ngo 1.26.0\n",
    );
    write_file(
        dir.path(),
        "integration/smoke/smoke.go",
        "package smoke\n\nfunc Run() {}\n",
    );
    // Excluded directories & files: .gates, _draft, testdata, vendor, *_test.go, package documentation
    write_file(dir.path(), ".gates/check.go", "package gates\n");
    write_file(dir.path(), "_draft/draft.go", "package draft\n");
    write_file(dir.path(), "testdata/sample.go", "package testdata\n");
    write_file(dir.path(), "vendor/ext/ext.go", "package ext\n");
    write_file(
        dir.path(),
        "internal/target/target_test.go",
        "package target\n",
    );
    write_file(
        dir.path(),
        "internal/target/doc_ignored.go",
        "package documentation\n",
    );
    // `internal/target` MUST be admitted (never conflated with Rust's Cargo `target/`!)
    write_file(
        dir.path(),
        "internal/target/target.go",
        "package target\n\nfunc Name() string { return \"ok\" }\n",
    );
    write_file(
        dir.path(),
        "cmd/app/main.go",
        r#"
package main

import (
    "C"
    "fmt"
    "charm.land/wish/v2"
    "github.com/example/mesh/internal/target"
)

func main() {
    wish.Serve()
    fmt.Println(target.Name())
}
"#,
    );

    let model = scan_go(dir.path(), &Config::default(), CollectMode::Full).unwrap();
    let files: Vec<&str> = model.files.iter().map(|f| f.rel_path.as_str()).collect();
    assert_eq!(files, vec!["cmd/app/main.go", "internal/target/target.go"]);
    assert_eq!(model.edges.len(), 1);
    let outcome = evaluate(&model, &Config::default(), &[]);
    assert_eq!(outcome.exit_code, EXIT_CLEAN);
    assert!(outcome.report.complete);
    assert_eq!(outcome.report.unresolved_internal, 0);

    // Multi-module go.work with workspace-level replace relative to go.work dir.
    let ws_dir = tempdir().unwrap();
    write_file(
        ws_dir.path(),
        "go.work",
        "go 1.26.0\n\nuse (\n\t./svc\n\t./shared\n)\n\nreplace example.com/ext => ./third_party/ext\n",
    );
    write_file(ws_dir.path(), "third_party/ext/ext.go", "package ext\n");
    write_file(
        ws_dir.path(),
        "shared/go.mod",
        "module example.com/shared\n\ngo 1.26.0\n",
    );
    write_file(
        ws_dir.path(),
        "shared/util.go",
        "package shared\n\nfunc Hello() string { return \"hi\" }\n",
    );
    write_file(
        ws_dir.path(),
        "svc/go.mod",
        "module example.com/svc\n\ngo 1.26.0\n\nrequire example.com/shared v0.0.0\n",
    );
    write_file(
        ws_dir.path(),
        "svc/main.go",
        "package main\n\nimport (\n\t\"example.com/shared\"\n\t\"example.com/ext\"\n)\n\nfunc main() { _ = shared.Hello(); _ = ext.X }\n",
    );
    let ws_model = scan_go(ws_dir.path(), &Config::default(), CollectMode::GraphOnly).unwrap();
    assert_eq!(ws_model.files.len(), 2);
    assert_eq!(ws_model.edges.len(), 1);
    assert!(ws_model.unresolved_imports.is_empty());
}

#[test]
fn missing_internal_package_relative_import_and_syntax_errors_fail_closed() {
    let dir = tempdir().unwrap();
    write_file(
        dir.path(),
        "go.mod",
        "module example.com/broken\n\ngo 1.26.0\n",
    );
    write_file(
        dir.path(),
        "main.go",
        "package main\n\nimport \"example.com/broken/doesnotexist\"\n\nfunc main() { _ = doesnotexist.X }\n",
    );
    let model = scan_go(dir.path(), &Config::default(), CollectMode::Full).unwrap();
    let outcome = evaluate(&model, &Config::default(), &[]);
    assert_eq!(outcome.exit_code, EXIT_ERROR);
    assert!(!outcome.report.complete);
    assert_eq!(outcome.report.unresolved_internal, 1);

    // Relative import fails closed.
    write_file(
        dir.path(),
        "main.go",
        "package main\n\nimport \"./sub\"\n\nfunc main() { _ = sub.X }\n",
    );
    let rel_model = scan_go(dir.path(), &Config::default(), CollectMode::Full).unwrap();
    let rel_outcome = evaluate(&rel_model, &Config::default(), &[]);
    assert_eq!(rel_outcome.exit_code, EXIT_ERROR);
    assert_eq!(rel_outcome.report.unresolved_internal, 1);

    // Duplicate //go:build fails closed at load time.
    write_file(
        dir.path(),
        "main.go",
        "//go:build linux\n//go:build amd64\n\npackage main\n\nfunc main() {}\n",
    );
    assert!(scan_go(dir.path(), &Config::default(), CollectMode::Full).is_err());

    // Syntax error fails closed at parse time.
    write_file(dir.path(), "main.go", "package main\n\nfunc broken( {\n");
    assert!(scan_go(dir.path(), &Config::default(), CollectMode::Full).is_err());
}

#[test]
fn go_rules_detect_positives_and_respect_native_exemptions() {
    let dir = tempdir().unwrap();
    write_file(
        dir.path(),
        "go.mod",
        "module example.com/rules\n\ngo 1.26.0\n",
    );

    // 1. go/wide-package (4 files > max 3) vs wide-directory (must NOT flag package files).
    for i in 0..4 {
        write_file(
            dir.path(),
            &format!("internal/bigpkg/f{i}.go"),
            &format!("package bigpkg\n\nfunc F{i}() int {{ return {i} }}\n"),
        );
    }

    // 2. field-leak + exemptions:
    //    - Behavior struct `Engine` has a method -> writing `e.State` from another file flags.
    //    - Methodless DTO `ConfigDTO` -> writing `c.Host` from another file is EXEMPT.
    //    - Callback field `OnEvent func()` -> writing `e.OnEvent` from another file is EXEMPT.
    //    - Writing `e.InternalCount` inside `Engine`'s own method in sibling file is EXEMPT.
    write_file(
        dir.path(),
        "internal/core/engine.go",
        r#"
package core

type Engine struct {
    State         string
    InternalCount int
    OnEvent       func()
}

func (e *Engine) Start() {}

type ConfigDTO struct {
    Host string
}
"#,
    );
    write_file(
        dir.path(),
        "internal/core/engine_helper.go",
        r#"
package core

func (e *Engine) Bump() {
    e.InternalCount++
}
"#,
    );
    write_file(
        dir.path(),
        "internal/caller/caller.go",
        r#"
package caller

import "example.com/rules/internal/core"

func Mutate(e *core.Engine, c *core.ConfigDTO) {
    e.State = "mutated"
    e.OnEvent = func() {}
    c.Host = "localhost"
}
"#,
    );

    // 3. shared-state + sentinel error exemption + hyphenated package directory name:
    write_file(
        dir.path(),
        "internal/state-store/vars.go",
        r#"
package statestore

import "errors"

var ErrNotFound = errors.New("not found")
var GlobalRegistry = map[string]string{}
"#,
    );
    write_file(
        dir.path(),
        "internal/writers/w1.go",
        r#"
package writers

import "example.com/rules/internal/state-store"

func Write1() {
    statestore.GlobalRegistry["a"] = "1"
    statestore.ErrNotFound = nil
}
"#,
    );
    write_file(
        dir.path(),
        "internal/writers/w2.go",
        r#"
package writers

import "example.com/rules/internal/state-store"

func Write2() {
    statestore.GlobalRegistry["b"] = "2"
    statestore.ErrNotFound = nil
}
"#,
    );

    // 4. shallow-module + http.HandlerFunc exemption:
    write_file(
        dir.path(),
        "internal/facade/pass.go",
        r#"
package facade

import "example.com/rules/internal/bigpkg"

func A() int { return bigpkg.F0() }
func B() int { return bigpkg.F1() }
func C() int { return bigpkg.F2() }
"#,
    );
    write_file(
        dir.path(),
        "internal/facade/http_wrap.go",
        r#"
package facade

import (
    "net/http"
    "example.com/rules/internal/bigpkg"
)

func HandleA(w http.ResponseWriter, r *http.Request) { bigpkg.F0() }
func HandleB(w http.ResponseWriter, r *http.Request) { bigpkg.F1() }
func HandleC(w http.ResponseWriter, r *http.Request) { bigpkg.F2() }
"#,
    );

    // 5. wide-injection (NewService > 9 collaborators) + duplicate-type (4 fields in 2 files) + tangle:
    write_file(
        dir.path(),
        "internal/wired/a.go",
        r#"
package wired

type Dep1 struct{}
type Dep2 struct{}
type Dep3 struct{}
type Dep4 struct{}
type Dep5 struct{}
type Dep6 struct{}
type Dep7 struct{}
type Dep8 struct{}
type Dep9 struct{}
type Dep10 struct{}

func NewService(
    d1 *Dep1, d2 *Dep2, d3 *Dep3, d4 *Dep4, d5 *Dep5,
    d6 *Dep6, d7 *Dep7, d8 *Dep8, d9 *Dep9, d10 *Dep10,
) *Alpha {
    return &Alpha{}
}

type SharedRow struct {
    ID    string
    Name  string
    Email string
    Role  string
}

type Alpha struct {
    B *Beta
}
"#,
    );
    write_file(
        dir.path(),
        "internal/wired/b.go",
        r#"
package wired

type Beta struct {
    A *Alpha
}
"#,
    );
    write_file(
        dir.path(),
        "internal/other/dup.go",
        r#"
package other

type SharedRow struct {
    ID    string
    Name  string
    Email string
    Role  string
}
"#,
    );

    let config = Config::parse_toml(
        "[rules.\"go/wide-package\"]\nmax = 3\n[rules.wide-directory]\nmax = 20\n",
        "structure-lint.toml",
    )
    .unwrap();
    let model = scan_go(dir.path(), &config, CollectMode::Full).unwrap();
    let outcome = evaluate(&model, &config, &[]);
    assert_eq!(outcome.exit_code, EXIT_FINDINGS);
    assert!(outcome.report.complete);

    let rules_keys: Vec<(&str, &str, u32)> = outcome
        .report
        .findings
        .iter()
        .map(|f| {
            assert_eq!(f.language, Language::Go);
            (f.rule.as_str(), f.key.as_str(), f.measure)
        })
        .collect();

    // go/wide-package fired on internal/bigpkg (4 files), while wide-directory did NOT fire on it.
    assert!(
        rules_keys.contains(&("go/wide-package", "[go] internal/bigpkg", 4)),
        "expected go/wide-package, got: {rules_keys:?}"
    );
    assert!(
        !rules_keys.iter().any(|(r, _, _)| *r == "wide-directory"),
        "wide-directory must not count Go package files: {rules_keys:?}"
    );

    // field-leak fired ONLY on Engine.State (NOT ConfigDTO.Host, NOT Engine.OnEvent, NOT Engine.InternalCount).
    let field_leaks: Vec<&str> = outcome
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "field-leak")
        .map(|f| f.key.as_str())
        .collect();
    assert_eq!(
        field_leaks,
        vec!["[go] internal/core/engine.go#Engine.State"]
    );

    // shared-state fired ONLY on GlobalRegistry (NOT sentinel ErrNotFound).
    let shared: Vec<(&str, u32)> = outcome
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "shared-state")
        .map(|f| (f.key.as_str(), f.measure))
        .collect();
    assert_eq!(
        shared,
        vec![("[go] internal/state-store/vars.go#GlobalRegistry", 2)]
    );

    // shallow-module fired ONLY on pass.go (NOT http_wrap.go).
    let shallow: Vec<&str> = outcome
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "shallow-module")
        .map(|f| f.key.as_str())
        .collect();
    assert_eq!(shallow, vec!["[go] internal/facade/pass.go"]);

    // wide-injection fired on NewService (10 collaborators).
    assert!(
        rules_keys.contains(&("wide-injection", "[go] internal/wired/a.go#NewService", 10)),
        "expected wide-injection on NewService, got: {rules_keys:?}"
    );

    // duplicate-type fired on SharedRow with shrinkable key and measure 2.
    assert!(
        outcome
            .report
            .findings
            .iter()
            .any(|f| f.rule == "duplicate-type"
                && f.key.starts_with("[go] .#SharedRow#")
                && f.measure == 2),
        "expected duplicate-type for SharedRow, got: {rules_keys:?}"
    );

    // tangle fired on Alpha <-> Beta across a.go and b.go.
    assert!(
        rules_keys.contains(&(
            "tangle",
            "[go] internal/wired/a.go#Alpha ~ internal/wired/b.go#Beta",
            1
        )),
        "expected tangle on Alpha ~ Beta, got: {rules_keys:?}"
    );
}
