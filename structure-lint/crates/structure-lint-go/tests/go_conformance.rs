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
    let outcome = evaluate(&model, &Config::default(), &[], &[]);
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
    let outcome = evaluate(&model, &Config::default(), &[], &[]);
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
    let rel_outcome = evaluate(&rel_model, &Config::default(), &[], &[]);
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
    let outcome = evaluate(&model, &config, &[], &[]);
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

#[test]
fn round1_escaped_imports_workspace_isolation_replaces_and_file_selection() {
    // 1. Escaped import string must decode (`example.com/dem\x6f/missing` fails closed; present emits edge)
    //    and `go.work` `use "./space\x20name"` must decode `\x20`.
    let esc_dir = tempdir().unwrap();
    write_file(
        esc_dir.path(),
        "go.work",
        "go 1.26.0\n\nuse \"./space\\x20name\"\n",
    );
    write_file(
        esc_dir.path(),
        "space name/go.mod",
        "module example.com/demo\n\ngo 1.26.0\n",
    );
    write_file(
        esc_dir.path(),
        "space name/main.go",
        "package main\n\nimport _ \"example.com/dem\\x6f/missing\"\n\nfunc main() {}\n",
    );
    let miss_model = scan_go(esc_dir.path(), &Config::default(), CollectMode::GraphOnly).unwrap();
    assert_eq!(miss_model.unresolved_imports.len(), 1);
    assert_eq!(
        miss_model.unresolved_imports[0].specifier,
        "example.com/demo/missing"
    );

    write_file(
        esc_dir.path(),
        "space name/missing/m.go",
        "package missing\n",
    );
    let ok_model = scan_go(esc_dir.path(), &Config::default(), CollectMode::GraphOnly).unwrap();
    assert!(ok_model.unresolved_imports.is_empty());
    assert_eq!(ok_model.edges.len(), 1);

    // 2 & 3. Distinct workspaces with same module path stay isolated, and versioned/foreign
    //    `go.work` replaces never suppress another workspace's or main module's real edges.
    let iso_dir = tempdir().unwrap();
    write_file(iso_dir.path(), "a/go.work", "go 1.26.0\n\nuse ./mod\n");
    write_file(
        iso_dir.path(),
        "a/mod/go.mod",
        "module example.com/demo\n\ngo 1.26.0\n",
    );
    write_file(
        iso_dir.path(),
        "a/mod/extra/local/local.go",
        "package local\n\nfunc A() {}\n",
    );
    write_file(
        iso_dir.path(),
        "a/mod/main.go",
        "package main\n\nimport \"example.com/demo/extra/local\"\n\nfunc main() { local.A() }\n",
    );
    write_file(
        iso_dir.path(),
        "b/go.work",
        "go 1.26.0\n\nuse ./mod\n\nreplace example.com/demo/extra v1.1.0 => ./third_party/extra\n",
    );
    write_file(
        iso_dir.path(),
        "b/mod/go.mod",
        "module example.com/demo\n\ngo 1.26.0\n",
    );
    write_file(
        iso_dir.path(),
        "b/mod/extra/local/local.go",
        "package local\n\nfunc B() {}\n",
    );
    write_file(
        iso_dir.path(),
        "b/mod/main.go",
        "package main\n\nimport \"example.com/demo/extra/local\"\n\nfunc main() { local.B() }\n",
    );

    let iso_model = scan_go(iso_dir.path(), &Config::default(), CollectMode::GraphOnly).unwrap();
    assert!(iso_model.unresolved_imports.is_empty());
    assert_eq!(iso_model.edges.len(), 2);
    let mut edge_pairs: Vec<(&str, &str)> = iso_model
        .edges
        .iter()
        .map(|e| {
            (
                iso_model.file(e.from_file).rel_path.as_str(),
                iso_model.file(e.to_file).rel_path.as_str(),
            )
        })
        .collect();
    edge_pairs.sort();
    assert_eq!(
        edge_pairs,
        vec![
            ("a/mod/main.go", "a/mod/extra/local/local.go"),
            ("b/mod/main.go", "b/mod/extra/local/local.go"),
        ]
    );

    // 4. Go filename tag matching (`android/arm64` admits `_linux.go` and `_linux_arm64.go`,
    //    `amd64.v1` matches default `linux/amd64`, `-tags=windows` admits `_windows.go`,
    //    bare `// +build` excludes).
    let sel_dir = tempdir().unwrap();
    write_file(
        sel_dir.path(),
        "go.mod",
        "module example.com/sel\n\ngo 1.26.0\n",
    );
    write_file(sel_dir.path(), "only_linux.go", "package sel\n");
    write_file(sel_dir.path(), "only_linux_arm64.go", "package sel\n");
    write_file(sel_dir.path(), "only_windows.go", "package sel\n");
    write_file(
        sel_dir.path(),
        "amd64_v1.go",
        "//go:build amd64.v1\n\npackage sel\n",
    );
    write_file(
        sel_dir.path(),
        "bare_plus_build.go",
        "// +build\n\npackage sel\n",
    );

    let android_cfg = Config::parse_toml("go_target = \"android/arm64\"\n", "cfg").unwrap();
    let android_model = scan_go(sel_dir.path(), &android_cfg, CollectMode::GraphOnly).unwrap();
    let android_files: Vec<&str> = android_model
        .files
        .iter()
        .map(|f| f.rel_path.as_str())
        .collect();
    assert_eq!(android_files, vec!["only_linux.go", "only_linux_arm64.go"]);

    let linux_win_tag_cfg = Config::parse_toml("go_build_tags = [\"windows\"]\n", "cfg").unwrap();
    let linux_win_model =
        scan_go(sel_dir.path(), &linux_win_tag_cfg, CollectMode::GraphOnly).unwrap();
    let linux_win_files: Vec<&str> = linux_win_model
        .files
        .iter()
        .map(|f| f.rel_path.as_str())
        .collect();
    assert_eq!(
        linux_win_files,
        vec!["amd64_v1.go", "only_linux.go", "only_windows.go"]
    );
}

#[test]
fn round1_exclusions_malformed_inputs_and_declaration_based_rules() {
    // 5 & 6. `go.mod` `ignore`, explicit `third_party/`, `go.work` `_dep/`, `package documentation`
    //    with broken body, comment-only file rejection, and bare `require` rejection.
    let ex_dir = tempdir().unwrap();
    write_file(
        ex_dir.path(),
        "go.mod",
        "module example.com/ex\n\ngo 1.26.0\n\nignore ./ignored\n",
    );
    write_file(ex_dir.path(), "main.go", "package main\n\nfunc main() {}\n");
    write_file(
        ex_dir.path(),
        "ignored/ignored.go",
        "package ignored\n\nfunc Ignored() {}\n",
    );
    write_file(
        ex_dir.path(),
        "doc.go",
        "package documentation\n\nthis is intentionally invalid Go syntax {{{{\n",
    );
    let ex_model = scan_go(ex_dir.path(), &Config::default(), CollectMode::GraphOnly).unwrap();
    let ex_files: Vec<&str> = ex_model.files.iter().map(|f| f.rel_path.as_str()).collect();
    assert_eq!(ex_files, vec!["main.go"]);

    // Explicit third_party project and go.work `_dep` must not be admitted.
    let tp_dir = tempdir().unwrap();
    write_file(
        tp_dir.path(),
        "third_party/dep/go.mod",
        "module example.com/tp\n\ngo 1.26.0\n",
    );
    write_file(tp_dir.path(), "third_party/dep/a.go", "package tp\n");
    let tp_cfg = Config::parse_toml("projects = [\"third_party/dep/go.mod\"]\n", "cfg").unwrap();
    let tp_model = scan_go(tp_dir.path(), &tp_cfg, CollectMode::GraphOnly).unwrap();
    assert!(tp_model.files.is_empty());

    let uw_dir = tempdir().unwrap();
    write_file(uw_dir.path(), "go.work", "go 1.26.0\n\nuse ./_dep\n");
    write_file(
        uw_dir.path(),
        "_dep/go.mod",
        "module example.com/u\n\ngo 1.26.0\n",
    );
    write_file(uw_dir.path(), "_dep/u.go", "package u\n");
    let uw_model = scan_go(uw_dir.path(), &Config::default(), CollectMode::GraphOnly).unwrap();
    assert!(uw_model.files.is_empty());

    // Comment-only `.go` file fails closed.
    let cmt_dir = tempdir().unwrap();
    write_file(
        cmt_dir.path(),
        "go.mod",
        "module example.com/c\n\ngo 1.26.0\n",
    );
    write_file(cmt_dir.path(), "only_comment.go", "// just a comment\n");
    assert!(scan_go(cmt_dir.path(), &Config::default(), CollectMode::GraphOnly).is_err());

    // Bare `require` fails closed.
    let req_dir = tempdir().unwrap();
    write_file(
        req_dir.path(),
        "go.mod",
        "module example.com/r\n\ngo 1.26.0\nrequire\n",
    );
    write_file(req_dir.path(), "main.go", "package main\n");
    assert!(scan_go(req_dir.path(), &Config::default(), CollectMode::GraphOnly).is_err());

    // 7, 8, 9. Shadowed capitalized locals, aliased std imports, declared func types vs struct
    //    spelling, mismatched package dir forwarders, multiline raw strings, and struct tags.
    let r_dir = tempdir().unwrap();
    write_file(
        r_dir.path(),
        "go.mod",
        "module example.com/r1\n\ngo 1.26.0\n",
    );

    // Shadowed capitalized locals must NOT trigger shared-state; aliased errors.New IS exempt;
    // slice containing errors.New is NOT exempt.
    write_file(
        r_dir.path(),
        "internal/st/vars.go",
        r#"
package st

import e "errors"

var Shared = 1
var ErrAlias = e.New("boom")
var ErrList = []error{e.New("x")}
"#,
    );
    write_file(
        r_dir.path(),
        "internal/st/local1.go",
        r#"
package st

func Shadow1() {
    Shared := 1
    Shared++
    _ = Shared
    ErrAlias = nil
    ErrList = nil
}
"#,
    );
    write_file(
        r_dir.path(),
        "internal/st/local2.go",
        r#"
package st

func Shadow2(Shared int) {
    Shared++
    _ = Shared
    ErrAlias = nil
    ErrList = nil
}
"#,
    );

    // Declared `type Hook func()` is exempt, while concrete `EventHandler` struct is NOT exempt.
    write_file(
        r_dir.path(),
        "internal/cb/cb.go",
        r#"
package cb

type Hook func()
type EventHandler struct {
    ID int
}
type Service struct {
    OnRun   Hook
    Handler EventHandler
}

func (s *Service) Start() {}
"#,
    );
    write_file(
        r_dir.path(),
        "internal/cb/caller.go",
        r#"
package cb

func Wire(s *Service) {
    s.OnRun = func() {}
    s.Handler = EventHandler{ID: 1}
}
"#,
    );

    // Mismatched dir (`real-dir` -> `package real`) forwarders MUST be detected;
    // aliased `import h "net/http"` handlers MUST be exempt.
    write_file(
        r_dir.path(),
        "internal/real-dir/real.go",
        "package real\n\nfunc A() int { return 1 }\nfunc B() int { return 2 }\nfunc C() int { return 3 }\n",
    );
    write_file(
        r_dir.path(),
        "internal/wrap/fwd.go",
        r#"
package wrap

import "example.com/r1/internal/real-dir"

func A() int { return real.A() }
func B() int { return real.B() }
func C() int { return real.C() }
"#,
    );
    write_file(
        r_dir.path(),
        "internal/wrap/http_alias.go",
        r#"
package wrap

import (
    h "net/http"
    "example.com/r1/internal/real-dir"
)

func H1(w h.ResponseWriter, r *h.Request) { real.A() }
func H2(w h.ResponseWriter, r *h.Request) { real.B() }
func H3(w h.ResponseWriter, r *h.Request) { real.C() }
"#,
    );

    // Struct tags distinguish types in duplicate-type; multiline raw string counts as data (not 25 code lines).
    write_file(
        r_dir.path(),
        "internal/tags/a.go",
        "package tags\n\ntype Row struct {\n\tA string `json:\"a\"`\n\tB string `json:\"b\"`\n\tC string `json:\"c\"`\n\tD string `json:\"d\"`\n}\nconst Raw = `\n1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n13\n14\n15\n16\n17\n18\n19\n20\n`\n",
    );
    write_file(
        r_dir.path(),
        "internal/tags/b.go",
        "package tags\n\ntype Row struct {\n\tA string `json:\"x\"`\n\tB string `json:\"b\"`\n\tC string `json:\"c\"`\n\tD string `json:\"d\"`\n}\n",
    );

    let r_model = scan_go(r_dir.path(), &Config::default(), CollectMode::Full).unwrap();
    let raw_file = r_model
        .files
        .iter()
        .find(|f| f.rel_path == "internal/tags/a.go")
        .unwrap();
    assert!(
        raw_file.code_lines <= 10,
        "multiline raw string must not count as 20+ code lines, got {}",
        raw_file.code_lines
    );

    let outcome = evaluate(&r_model, &Config::default(), &[], &[]);
    let shared: Vec<&str> = outcome
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "shared-state")
        .map(|f| f.key.as_str())
        .collect();
    assert_eq!(shared, vec!["[go] internal/st/vars.go#ErrList"]);

    let field_leaks: Vec<&str> = outcome
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "field-leak")
        .map(|f| f.key.as_str())
        .collect();
    assert_eq!(field_leaks, vec!["[go] internal/cb/cb.go#Service.Handler"]);

    let shallow: Vec<&str> = outcome
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "shallow-module")
        .map(|f| f.key.as_str())
        .collect();
    assert_eq!(shallow, vec!["[go] internal/wrap/fwd.go"]);

    assert!(
        !outcome
            .report
            .findings
            .iter()
            .any(|f| f.rule == "duplicate-type"),
        "structs with differing tags must not trigger duplicate-type"
    );

    // 10. Deterministic first syntax error across parallel files.
    let err_dir = tempdir().unwrap();
    write_file(
        err_dir.path(),
        "go.mod",
        "module example.com/errs\n\ngo 1.26.0\n",
    );
    for i in 0..32 {
        write_file(
            err_dir.path(),
            &format!("f{i:03}.go"),
            "package errs\n\nfunc broken( {\n",
        );
    }
    for _ in 0..5 {
        let err = scan_go(err_dir.path(), &Config::default(), CollectMode::GraphOnly).unwrap_err();
        assert!(
            err.starts_with("f000.go:"),
            "expected deterministic f000.go error, got: {err}"
        );
    }
}

#[test]
fn round2_mvs_replaces_cross_module_local_replace_unanchored_ignore_and_scopes() {
    // 1. MVS version selection + sibling workspace member replacement.
    let mvs_dir = tempdir().unwrap();
    write_file(
        mvs_dir.path(),
        "go.work",
        "go 1.26.0\n\nuse (\n\t./a\n\t./b\n)\n\nreplace example.com/demo/dep v1.1.0 => ./third_party/dep11\nreplace example.com/demo/dep => ./third_party/dep12\n",
    );
    write_file(
        mvs_dir.path(),
        "third_party/dep11/child/child.go",
        "package child\n",
    );
    write_file(mvs_dir.path(), "third_party/dep12/dep.go", "package dep\n");
    write_file(mvs_dir.path(), "third_party/sib/sib.go", "package sib\n");
    write_file(
        mvs_dir.path(),
        "a/go.mod",
        "module example.com/demo\n\ngo 1.26.0\n\nrequire example.com/demo/dep v1.1.0\n",
    );
    write_file(
        mvs_dir.path(),
        "a/dep/child/child.go",
        "package child\n\nfunc Hello() {}\n",
    );
    write_file(
        mvs_dir.path(),
        "a/main.go",
        "package main\n\nimport (\n\t\"example.com/demo/dep/child\"\n\t\"example.com/demo/sib\"\n)\n\nfunc main() { child.Hello(); _ = sib.X }\n",
    );
    write_file(
        mvs_dir.path(),
        "b/go.mod",
        "module example.com/other\n\ngo 1.26.0\n\nrequire example.com/demo/dep v1.2.0\n\nreplace example.com/demo/sib => ../third_party/sib\n",
    );
    write_file(mvs_dir.path(), "b/b.go", "package other\n");

    let mvs_model = scan_go(mvs_dir.path(), &Config::default(), CollectMode::GraphOnly).unwrap();
    assert!(
        mvs_model.unresolved_imports.is_empty(),
        "unexpected unresolved: {:?}",
        mvs_model.unresolved_imports
    );
    let mvs_edges: Vec<(&str, &str)> = mvs_model
        .edges
        .iter()
        .map(|e| {
            (
                mvs_model.file(e.from_file).rel_path.as_str(),
                mvs_model.file(e.to_file).rel_path.as_str(),
            )
        })
        .collect();
    assert_eq!(mvs_edges, vec![("a/main.go", "a/dep/child/child.go")]);

    // 2. Explicit local replacement across independent discovered modules (`a/` -> `../dep`).
    let rep_dir = tempdir().unwrap();
    write_file(
        rep_dir.path(),
        "a/go.mod",
        "module example.com/a\n\ngo 1.26.0\n\nrequire example.com/parent/dep v0.0.0\n\nreplace example.com/parent/dep => ../dep\n",
    );
    write_file(
        rep_dir.path(),
        "a/main.go",
        "package main\n\nimport \"example.com/parent/dep/child\"\n\nfunc main() { child.Work() }\n",
    );
    write_file(
        rep_dir.path(),
        "dep/go.mod",
        "module example.com/parent/dep\n\ngo 1.26.0\n",
    );
    write_file(
        rep_dir.path(),
        "dep/child/child.go",
        "package child\n\nfunc Work() {}\n",
    );
    let rep_model = scan_go(rep_dir.path(), &Config::default(), CollectMode::GraphOnly).unwrap();
    assert!(rep_model.unresolved_imports.is_empty());
    assert_eq!(rep_model.edges.len(), 1);
    assert_eq!(
        rep_model.file(rep_model.edges[0].from_file).rel_path,
        "a/main.go"
    );
    assert_eq!(
        rep_model.file(rep_model.edges[0].to_file).rel_path,
        "dep/child/child.go"
    );

    // 3. Reject `var X = 1` before `package p`, malformed `require` with extra token, duplicate `module`.
    let bad_pkg = tempdir().unwrap();
    write_file(
        bad_pkg.path(),
        "go.mod",
        "module example.com/badpkg\n\ngo 1.26.0\n",
    );
    write_file(bad_pkg.path(), "a.go", "var X = 1\npackage p\n");
    assert!(scan_go(bad_pkg.path(), &Config::default(), CollectMode::GraphOnly).is_err());

    // 4. Unanchored `ignore generated` skips `sub/generated/gen.go`, while `ignore ./rooted` only skips root `rooted/`.
    let ign_dir = tempdir().unwrap();
    write_file(
        ign_dir.path(),
        "go.mod",
        "module example.com/ign\n\ngo 1.26.0\n\nignore generated\nignore ./rooted\n",
    );
    write_file(
        ign_dir.path(),
        "main.go",
        "package main\n\nfunc main() {}\n",
    );
    write_file(
        ign_dir.path(),
        "sub/generated/gen.go",
        "package generated\n",
    );
    write_file(ign_dir.path(), "rooted/r.go", "package rooted\n");
    write_file(ign_dir.path(), "sub/rooted/keep.go", "package rooted\n");
    let ign_model = scan_go(ign_dir.path(), &Config::default(), CollectMode::GraphOnly).unwrap();
    let ign_files: Vec<&str> = ign_model
        .files
        .iter()
        .map(|f| f.rel_path.as_str())
        .collect();
    assert_eq!(ign_files, vec!["main.go", "sub/rooted/keep.go"]);

    // 5, 6, 7. Block-scoped shadows, `for Shared = range`, transitive `type Hook Base`,
    //    parenthesized/named HTTP result wrappers, raw-byte tags, and structured tag shapes.
    let rule_dir = tempdir().unwrap();
    write_file(
        rule_dir.path(),
        "go.mod",
        "module example.com/r2\n\ngo 1.26.0\n",
    );
    write_file(
        rule_dir.path(),
        "internal/scope/vars.go",
        "package scope\n\nvar Shared = 0\nvar Ranged = 0\n",
    );
    write_file(
        rule_dir.path(),
        "internal/scope/w1.go",
        r#"
package scope

func InnerShadowThenWrite() {
    {
        Shared := 0
        _ = Shared
    }
    Shared++
    for Ranged = range []int{1} {
    }
}
"#,
    );
    write_file(
        rule_dir.path(),
        "internal/scope/w2.go",
        r#"
package scope

func DirectWrite() {
    Shared++
    Ranged++
}
"#,
    );

    // Transitive callable type `type Base func(); type Hook Base` exempt from field-leak.
    write_file(
        rule_dir.path(),
        "internal/hook/hook.go",
        r#"
package hook

type Base func()
type Hook Base
type Svc struct {
    OnHook Hook
}

func (s *Svc) Run() {}
"#,
    );
    write_file(
        rule_dir.path(),
        "internal/hook/caller.go",
        "package hook\n\nfunc Set(s *Svc) { s.OnHook = func() {} }\n",
    );

    // Aliased HTTP wrappers with 3 direct forwards using `(h.Handler)` / `(out h.Handler)` / `(h.HandlerFunc)`
    // MUST be exempt from shallow-module, while a non-HTTP 3-forward file in the same package still flags.
    write_file(
        rule_dir.path(),
        "internal/httpwrap/target.go",
        "package httpwrap\n\nimport h \"net/http\"\n\nfunc Make1() h.Handler { return nil }\nfunc Make2() h.Handler { return nil }\nfunc Make3() h.HandlerFunc { return nil }\nfunc Plain1() int { return 1 }\nfunc Plain2() int { return 2 }\nfunc Plain3() int { return 3 }\n",
    );
    write_file(
        rule_dir.path(),
        "internal/httpwrap/wrap.go",
        r#"
package httpwrap

import (
    h "net/http"
    "example.com/r2/internal/scope"
)

func W1() (h.Handler) { return h.NotFoundHandler() }
func W2() (out h.Handler) { return h.NotFoundHandler() }
func W3() (out h.HandlerFunc) { return h.NotFound }
func KeepScope() { scope.DirectWrite() }
"#,
    );
    write_file(
        rule_dir.path(),
        "internal/httpwrap/non_http_wrap.go",
        r#"
package httpwrap

import "example.com/r2/internal/scope"

func P1() { scope.DirectWrite() }
func P2() { scope.DirectWrite() }
func P3() { scope.DirectWrite() }
"#,
    );

    // Raw-byte tags `\xff` and `\377` MUST match as duplicate-type;
    // delimiter-collision tags must NOT match as duplicate-type.
    write_file(
        rule_dir.path(),
        "internal/tagbytes/a.go",
        "package tagbytes\n\ntype RawDup struct {\n\tA int \"\\xff\"\n\tB int \"b\"\n\tC int \"c\"\n\tD int \"d\"\n}\ntype NoCollide struct {\n\tA int \"one;B:int:two\"\n\tB int \"three\"\n\tC int \"c\"\n\tD int \"d\"\n}\n",
    );
    write_file(
        rule_dir.path(),
        "internal/tagbytes/b.go",
        "package tagbytes\n\ntype RawDup struct {\n\tA int \"\\377\"\n\tB int \"b\"\n\tC int \"c\"\n\tD int \"d\"\n}\ntype NoCollide struct {\n\tA int \"one\"\n\tB int \"two;B:int:three\"\n\tC int \"c\"\n\tD int \"d\"\n}\n",
    );

    let rule_model = scan_go(rule_dir.path(), &Config::default(), CollectMode::Full).unwrap();
    let outcome = evaluate(&rule_model, &Config::default(), &[], &[]);

    let mut shared: Vec<&str> = outcome
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "shared-state")
        .map(|f| f.key.as_str())
        .collect();
    shared.sort();
    assert_eq!(
        shared,
        vec![
            "[go] internal/scope/vars.go#Ranged",
            "[go] internal/scope/vars.go#Shared",
        ]
    );

    assert!(
        !outcome
            .report
            .findings
            .iter()
            .any(|f| f.rule == "field-leak"),
        "transitive `type Hook Base` must be exempt from field-leak"
    );

    let shallow_keys: Vec<&str> = outcome
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "shallow-module")
        .map(|f| f.key.as_str())
        .collect();
    assert_eq!(
        shallow_keys,
        vec!["[go] internal/httpwrap/non_http_wrap.go"],
        "HTTP wrappers with 3 direct forwards must be exempt while non-HTTP forwards still trigger"
    );

    let dup_keys: Vec<&str> = outcome
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "duplicate-type")
        .map(|f| f.key.as_str())
        .collect();
    assert_eq!(dup_keys.len(), 1, "expected only RawDup, got: {dup_keys:?}");
    assert!(dup_keys[0].starts_with("[go] .#RawDup#"));
}

#[test]
fn round3_transitive_mvs_conflicts_headers_ignored_imports_named_results_and_deep_blocks() {
    // 1. Transitive local-replacement MVS: main requires dep v1.0.0 and mid v1.0.0 -> ../mid;
    //    mid/go.mod requires dep v1.1.0 -> edge MUST resolve to y/y.go (v1.1.0), not x/x.go (v1.0.0).
    let mvs_dir = tempdir().unwrap();
    write_file(
        mvs_dir.path(),
        "main/go.mod",
        r#"
module example.com/main

go 1.26.0

require (
    example.com/dep v1.0.0
    example.com/mid v1.0.0
)

replace example.com/mid v1.0.0 => ../mid
replace example.com/dep v1.0.0 => ../x
replace example.com/dep v1.1.0 => ../y
"#,
    );
    write_file(
        mvs_dir.path(),
        "main/main.go",
        "package main\n\nimport \"example.com/dep\"\n\nfunc main() { dep.Run() }\n",
    );
    write_file(
        mvs_dir.path(),
        "mid/go.mod",
        "module example.com/mid\n\ngo 1.26.0\n\nrequire example.com/dep v1.1.0\n",
    );
    write_file(mvs_dir.path(), "mid/mid.go", "package mid\n");
    write_file(
        mvs_dir.path(),
        "x/go.mod",
        "module example.com/dep\n\ngo 1.26.0\n",
    );
    write_file(mvs_dir.path(), "x/x.go", "package dep\n\nfunc Run() {}\n");
    write_file(
        mvs_dir.path(),
        "y/go.mod",
        "module example.com/dep\n\ngo 1.26.0\n",
    );
    write_file(mvs_dir.path(), "y/y.go", "package dep\n\nfunc Run() {}\n");

    let mvs_model = scan_go(mvs_dir.path(), &Config::default(), CollectMode::GraphOnly).unwrap();
    assert!(mvs_model.unresolved_imports.is_empty());
    assert_eq!(mvs_model.edges.len(), 1);
    assert_eq!(
        mvs_model.file(mvs_model.edges[0].to_file).rel_path,
        "y/y.go"
    );

    // 2. Conflicting workspace replacements fail closed unless overridden by go.work.
    let conf_dir = tempdir().unwrap();
    write_file(
        conf_dir.path(),
        "go.work",
        "go 1.26.0\n\nuse (\n\t./a\n\t./b\n)\n",
    );
    write_file(
        conf_dir.path(),
        "a/go.mod",
        "module example.com/a\n\ngo 1.26.0\n\nreplace example.com/d => ../x\n",
    );
    write_file(conf_dir.path(), "a/a.go", "package a\n");
    write_file(
        conf_dir.path(),
        "b/go.mod",
        "module example.com/b\n\ngo 1.26.0\n\nreplace example.com/d => ../y\n",
    );
    write_file(conf_dir.path(), "b/b.go", "package b\n");
    write_file(conf_dir.path(), "x/x.go", "package d\n");
    write_file(conf_dir.path(), "y/y.go", "package d\n");
    assert!(scan_go(conf_dir.path(), &Config::default(), CollectMode::GraphOnly).is_err());

    // Equivalent targets resolved relative to declaring manifests succeed.
    write_file(
        conf_dir.path(),
        "b/go.mod",
        "module example.com/b\n\ngo 1.26.0\n\nreplace example.com/d => ../a/../x\n",
    );
    assert!(scan_go(conf_dir.path(), &Config::default(), CollectMode::GraphOnly).is_ok());

    // 3. Malformed Go headers (`package p\npackage q`, `import` after `var`) fail closed.
    let hdr_dir = tempdir().unwrap();
    write_file(
        hdr_dir.path(),
        "go.mod",
        "module example.com/hdr\n\ngo 1.26.0\n",
    );
    write_file(hdr_dir.path(), "dup.go", "package p\npackage q\n");
    assert!(scan_go(hdr_dir.path(), &Config::default(), CollectMode::GraphOnly).is_err());

    write_file(
        hdr_dir.path(),
        "dup.go",
        "package p\n\nvar X = 1\n\nimport \"fmt\"\n\nfunc F() { fmt.Println(X) }\n",
    );
    assert!(scan_go(hdr_dir.path(), &Config::default(), CollectMode::GraphOnly).is_err());

    // 4. `ignore /generated` matches at any depth, AND explicit import of `sub/generated` resolves cleanly.
    let ign_dir = tempdir().unwrap();
    write_file(
        ign_dir.path(),
        "go.mod",
        "module example.com/ign\n\ngo 1.26.0\n\nignore /generated\n",
    );
    write_file(
        ign_dir.path(),
        "main.go",
        "package main\n\nimport \"example.com/ign/sub/generated\"\n\nfunc main() { generated.Ok() }\n",
    );
    write_file(
        ign_dir.path(),
        "sub/generated/gen.go",
        "package generated\n\nfunc Ok() {}\n",
    );
    let ign_model = scan_go(ign_dir.path(), &Config::default(), CollectMode::GraphOnly).unwrap();
    let ign_files: Vec<&str> = ign_model
        .files
        .iter()
        .map(|f| f.rel_path.as_str())
        .collect();
    assert_eq!(ign_files, vec!["main.go"]);
    assert!(
        ign_model.unresolved_imports.is_empty(),
        "explicit import into ignored dir must resolve cleanly"
    );

    // 5. Named results and type-switch variables must NOT trigger false shared-state.
    let bind_dir = tempdir().unwrap();
    write_file(
        bind_dir.path(),
        "go.mod",
        "module example.com/bind\n\ngo 1.26.0\n",
    );
    write_file(
        bind_dir.path(),
        "pkg/vars.go",
        "package pkg\n\nvar Shared = 0\nvar Switched = 0\n",
    );
    write_file(
        bind_dir.path(),
        "pkg/real_writer.go",
        "package pkg\n\nfunc Real() {\n\tShared++\n\tSwitched++\n}\n",
    );
    write_file(
        bind_dir.path(),
        "pkg/shadows.go",
        r#"
package pkg

func NamedResult() (Shared int) {
    Shared++
    return
}

func TypeSwitch(v any) {
    switch Switched := v.(type) {
    case int:
        Switched++
        _ = Switched
    }
}
"#,
    );
    let bind_model = scan_go(bind_dir.path(), &Config::default(), CollectMode::Full).unwrap();
    let bind_outcome = evaluate(&bind_model, &Config::default(), &[], &[]);
    assert!(
        !bind_outcome
            .report
            .findings
            .iter()
            .any(|f| f.rule == "shared-state"),
        "named result and type-switch shadow must not trigger shared-state: {:?}",
        bind_outcome.report.findings
    );

    // 6. 10,000 nested blocks must scan cleanly without stack overflow.
    let deep_dir = tempdir().unwrap();
    write_file(
        deep_dir.path(),
        "go.mod",
        "module example.com/deep\n\ngo 1.26.0\n",
    );
    let mut deep_src = String::with_capacity(25_000);
    deep_src.push_str("package deep\n\nfunc Deep() {\n");
    for _ in 0..10_000 {
        deep_src.push('{');
    }
    for _ in 0..10_000 {
        deep_src.push('}');
    }
    deep_src.push_str("\n}\n");
    write_file(deep_dir.path(), "deep.go", &deep_src);
    let deep_model = scan_go(deep_dir.path(), &Config::default(), CollectMode::Full).unwrap();
    assert_eq!(deep_model.files.len(), 1);
}

#[test]
fn round4_reachable_mvs_and_remote_replace_precedence() {
    // Part A: Requirements from a reachable lower-version local module (mid v1.0.0 -> dep v1.1.0)
    // must still raise MVS selection even when a sibling member requires mid v1.1.0 (-> dep v1.0.0).
    let dir = tempdir().unwrap();
    write_file(
        dir.path(),
        "go.work",
        "go 1.26.0\n\nuse (\n\t./a\n\t./b\n\t./dep-v10\n\t./dep-v11\n)\n",
    );
    write_file(
        dir.path(),
        "a/go.mod",
        concat!(
            "module example.com/a\n\ngo 1.26.0\n\n",
            "require (\n\texample.com/mid v1.0.0\n\texample.com/dep v1.0.0\n)\n\n",
            "replace (\n",
            "\texample.com/mid v1.0.0 => ../mid-v10\n",
            "\texample.com/dep v1.0.0 => ../dep-v10\n",
            "\texample.com/dep v1.1.0 => ../dep-v11\n",
            ")\n",
        ),
    );
    write_file(
        dir.path(),
        "a/a.go",
        "package a\n\nimport \"example.com/dep\"\n\nfunc Run() { dep.V() }\n",
    );
    write_file(
        dir.path(),
        "b/go.mod",
        concat!(
            "module example.com/b\n\ngo 1.26.0\n\n",
            "require example.com/mid v1.1.0\n\n",
            "replace example.com/mid v1.1.0 => ../mid-v11\n",
        ),
    );
    write_file(dir.path(), "b/b.go", "package b\n\nfunc B() {}\n");
    write_file(
        dir.path(),
        "mid-v10/go.mod",
        "module example.com/mid\n\ngo 1.26.0\n\nrequire example.com/dep v1.1.0\n",
    );
    write_file(
        dir.path(),
        "mid-v11/go.mod",
        "module example.com/mid\n\ngo 1.26.0\n\nrequire example.com/dep v1.0.0\n",
    );
    write_file(
        dir.path(),
        "dep-v10/go.mod",
        "module example.com/dep10\n\ngo 1.26.0\n",
    );
    write_file(dir.path(), "dep-v10/d.go", "package dep\n\nfunc V() {}\n");
    write_file(
        dir.path(),
        "dep-v11/go.mod",
        "module example.com/dep11\n\ngo 1.26.0\n",
    );
    write_file(dir.path(), "dep-v11/d.go", "package dep\n\nfunc V() {}\n");

    let model = scan_go(dir.path(), &Config::default(), CollectMode::GraphOnly).unwrap();
    assert!(model.unresolved_imports.is_empty());
    let targets: Vec<&str> = model
        .edges
        .iter()
        .map(|e| model.file(e.to_file).rel_path.as_str())
        .collect();
    assert_eq!(
        targets,
        vec!["dep-v11/d.go"],
        "reachable mid v1.0.0 requirement on dep v1.1.0 must select dep-v11"
    );

    // Part B: An exact remote replace must beat a wildcard local replace during MVS expansion,
    // so requirements from the overridden local directory are NOT loaded.
    let dir2 = tempdir().unwrap();
    write_file(
        dir2.path(),
        "go.work",
        "go 1.26.0\n\nuse (\n\t./app\n\t./dep-v10\n\t./dep-v11\n)\n",
    );
    write_file(
        dir2.path(),
        "app/go.mod",
        concat!(
            "module example.com/app\n\ngo 1.26.0\n\n",
            "require (\n\texample.com/mid v1.0.0\n\texample.com/dep v1.0.0\n)\n\n",
            "replace (\n",
            "\texample.com/mid => ../mid-local\n",
            "\texample.com/mid v1.0.0 => example.com/remote-mid v1.0.0\n",
            "\texample.com/dep v1.0.0 => ../dep-v10\n",
            "\texample.com/dep v1.1.0 => ../dep-v11\n",
            ")\n",
        ),
    );
    write_file(
        dir2.path(),
        "app/app.go",
        "package app\n\nimport \"example.com/dep\"\n\nfunc Run() { dep.V() }\n",
    );
    write_file(
        dir2.path(),
        "mid-local/go.mod",
        "module example.com/mid\n\ngo 1.26.0\n\nrequire example.com/dep v1.1.0\n",
    );
    write_file(
        dir2.path(),
        "dep-v10/go.mod",
        "module example.com/dep10\n\ngo 1.26.0\n",
    );
    write_file(dir2.path(), "dep-v10/d.go", "package dep\n\nfunc V() {}\n");
    write_file(
        dir2.path(),
        "dep-v11/go.mod",
        "module example.com/dep11\n\ngo 1.26.0\n",
    );
    write_file(dir2.path(), "dep-v11/d.go", "package dep\n\nfunc V() {}\n");

    let model2 = scan_go(dir2.path(), &Config::default(), CollectMode::GraphOnly).unwrap();
    assert!(model2.unresolved_imports.is_empty());
    let targets2: Vec<&str> = model2
        .edges
        .iter()
        .map(|e| model2.file(e.to_file).rel_path.as_str())
        .collect();
    assert_eq!(
        targets2,
        vec!["dep-v10/d.go"],
        "exact remote replace must override wildcard local replace and prevent loading dep v1.1.0"
    );
}

#[test]
fn round4_wildcard_go_work_override_resolves_member_conflict() {
    let dir = tempdir().unwrap();
    write_file(
        dir.path(),
        "go.work",
        "go 1.26.0\n\nuse (\n\t./a\n\t./b\n\t./z\n)\n\nreplace example.com/dep => ./z\n",
    );
    write_file(
        dir.path(),
        "a/go.mod",
        "module example.com/a\n\ngo 1.26.0\n\nrequire example.com/dep v1.0.0\n\nreplace example.com/dep v1.0.0 => ../x\n",
    );
    write_file(
        dir.path(),
        "a/a.go",
        "package a\n\nimport \"example.com/dep\"\n\nfunc Run() { dep.Z() }\n",
    );
    write_file(
        dir.path(),
        "b/go.mod",
        "module example.com/b\n\ngo 1.26.0\n\nrequire example.com/dep v1.0.0\n\nreplace example.com/dep v1.0.0 => ../y\n",
    );
    write_file(dir.path(), "b/b.go", "package b\n\nfunc B() {}\n");
    write_file(
        dir.path(),
        "z/go.mod",
        "module example.com/z\n\ngo 1.26.0\n",
    );
    write_file(dir.path(), "z/z.go", "package dep\n\nfunc Z() {}\n");

    let model = scan_go(dir.path(), &Config::default(), CollectMode::GraphOnly).unwrap();
    assert!(model.unresolved_imports.is_empty());
    let targets: Vec<&str> = model
        .edges
        .iter()
        .map(|e| model.file(e.to_file).rel_path.as_str())
        .collect();
    assert_eq!(targets, vec!["z/z.go"]);
}

#[test]
fn round4_ignored_dir_nested_mod_doc_only_and_local_replace() {
    // Part A: Ignored subdir containing a nested go.mod must fail closed.
    let nested_dir = tempdir().unwrap();
    write_file(
        nested_dir.path(),
        "go.mod",
        "module example.com/root\n\ngo 1.26.0\n\nignore ./ignored\n",
    );
    write_file(
        nested_dir.path(),
        "main.go",
        "package main\n\nimport \"example.com/root/ignored/sub\"\n\nfunc main() { sub.Ok() }\n",
    );
    write_file(
        nested_dir.path(),
        "ignored/sub/go.mod",
        "module example.com/root/ignored/sub\n\ngo 1.26.0\n",
    );
    write_file(
        nested_dir.path(),
        "ignored/sub/sub.go",
        "package sub\n\nfunc Ok() {}\n",
    );
    let nested_model = scan_go(
        nested_dir.path(),
        &Config::default(),
        CollectMode::GraphOnly,
    )
    .unwrap();
    assert_eq!(
        nested_model.unresolved_imports.len(),
        1,
        "import crossing nested go.mod inside ignored dir must fail closed"
    );

    // Part B: Ignored subdir containing only `package documentation` must fail closed.
    let doc_dir = tempdir().unwrap();
    write_file(
        doc_dir.path(),
        "go.mod",
        "module example.com/docmod\n\ngo 1.26.0\n\nignore ./ignored\n",
    );
    write_file(
        doc_dir.path(),
        "main.go",
        "package main\n\nimport \"example.com/docmod/ignored\"\n\nfunc main() {}\n",
    );
    write_file(doc_dir.path(), "ignored/doc.go", "package documentation\n");
    let doc_model = scan_go(doc_dir.path(), &Config::default(), CollectMode::GraphOnly).unwrap();
    assert_eq!(
        doc_model.unresolved_imports.len(),
        1,
        "ignored dir with only package documentation must fail closed"
    );

    // Part C: Importing a valid ignored package through a local replace to a scanned module succeeds.
    let rep_dir = tempdir().unwrap();
    write_file(
        rep_dir.path(),
        "go.work",
        "go 1.26.0\n\nuse (\n\t./a\n\t./dep\n)\n",
    );
    write_file(
        rep_dir.path(),
        "a/go.mod",
        "module example.com/a\n\ngo 1.26.0\n\nreplace example.com/dep => ../dep\n",
    );
    write_file(
        rep_dir.path(),
        "a/a.go",
        "package a\n\nimport \"example.com/dep/generated\"\n\nfunc Run() { generated.Ok() }\n",
    );
    write_file(
        rep_dir.path(),
        "dep/go.mod",
        "module example.com/dep-real\n\ngo 1.26.0\n\nignore ./generated\n",
    );
    write_file(
        rep_dir.path(),
        "dep/dep.go",
        "package dep\n\nfunc Dep() {}\n",
    );
    write_file(
        rep_dir.path(),
        "dep/generated/gen.go",
        "package generated\n\nfunc Ok() {}\n",
    );
    let rep_model = scan_go(rep_dir.path(), &Config::default(), CollectMode::GraphOnly).unwrap();
    assert!(
        rep_model.unresolved_imports.is_empty(),
        "valid ignored package reached via local replace must resolve cleanly: {:?}",
        rep_model.unresolved_imports
    );
}

#[test]
fn round4_exact_literal_go_mod_ignore_patterns() {
    // `././sub` normalizes to `/./sub/` and does NOT match `/sub/`.
    let dir1 = tempdir().unwrap();
    write_file(
        dir1.path(),
        "go.mod",
        "module example.com/lit\n\ngo 1.26.0\n\nignore ././sub\n",
    );
    write_file(dir1.path(), "main.go", "package main\n\nfunc main() {}\n");
    write_file(dir1.path(), "sub/sub.go", "package sub\n\nfunc Ok() {}\n");
    let model1 = scan_go(dir1.path(), &Config::default(), CollectMode::GraphOnly).unwrap();
    let files1: Vec<&str> = model1.files.iter().map(|f| f.rel_path.as_str()).collect();
    assert_eq!(files1, vec!["main.go", "sub/sub.go"]);

    // `/` normalizes to `/` which matches root `/./`, excluding the whole module.
    let dir2 = tempdir().unwrap();
    write_file(
        dir2.path(),
        "go.mod",
        "module example.com/rootign\n\ngo 1.26.0\n\nignore /\n",
    );
    write_file(dir2.path(), "main.go", "package main\n\nfunc main() {}\n");
    write_file(dir2.path(), "sub/sub.go", "package sub\n\nfunc Ok() {}\n");
    let model2 = scan_go(dir2.path(), &Config::default(), CollectMode::GraphOnly).unwrap();
    assert!(
        model2.files.is_empty(),
        "ignore / must exclude the entire module, got: {:?}",
        model2
            .files
            .iter()
            .map(|f| f.rel_path.as_str())
            .collect::<Vec<_>>()
    );

    // Quoted empty `ignore ""` also normalizes to `/` and excludes the whole module.
    let dir3 = tempdir().unwrap();
    write_file(
        dir3.path(),
        "go.mod",
        "module example.com/emptyign\n\ngo 1.26.0\n\nignore \"\"\n",
    );
    write_file(dir3.path(), "main.go", "package main\n\nfunc main() {}\n");
    let model3 = scan_go(dir3.path(), &Config::default(), CollectMode::GraphOnly).unwrap();
    assert!(
        model3.files.is_empty(),
        "ignore \"\" must exclude the entire module"
    );
}

#[test]
fn round5_versioned_go_work_override_and_conflicting_ignored_packages() {
    // 1. Versioned `go.work` replace skips member conflict check by module path while
    //    still applying version matching during resolution.
    let dir = tempdir().unwrap();
    write_file(
        dir.path(),
        "go.work",
        "go 1.26.0\n\nuse (\n\t./a\n\t./b\n\t./z\n)\n\nreplace example.com/dep v1.1.0 => ./z\n",
    );
    write_file(
        dir.path(),
        "a/go.mod",
        "module example.com/a\n\ngo 1.26.0\n\nrequire example.com/dep v1.1.0\n\nreplace example.com/dep v1.0.0 => ../x\n",
    );
    write_file(
        dir.path(),
        "a/a.go",
        "package a\n\nimport \"example.com/dep\"\n\nfunc Run() { dep.Z() }\n",
    );
    write_file(
        dir.path(),
        "b/go.mod",
        "module example.com/b\n\ngo 1.26.0\n\nrequire example.com/dep v1.1.0\n\nreplace example.com/dep v1.0.0 => ../y\n",
    );
    write_file(dir.path(), "b/b.go", "package b\n\nfunc B() {}\n");
    write_file(
        dir.path(),
        "z/go.mod",
        "module example.com/z\n\ngo 1.26.0\n",
    );
    write_file(dir.path(), "z/z.go", "package dep\n\nfunc Z() {}\n");

    let model = scan_go(dir.path(), &Config::default(), CollectMode::GraphOnly).unwrap();
    assert!(model.unresolved_imports.is_empty());
    let targets: Vec<&str> = model
        .edges
        .iter()
        .map(|e| model.file(e.to_file).rel_path.as_str())
        .collect();
    assert_eq!(targets, vec!["z/z.go"]);

    // 2. Ignored directory with conflicting package names (`package a` vs `package b`) must fail closed
    //    both for direct imports and through a local replace alias.
    let conflict_dir = tempdir().unwrap();
    write_file(
        conflict_dir.path(),
        "go.mod",
        "module example.com/root\n\ngo 1.26.0\n\nignore ./ignored\n",
    );
    write_file(
        conflict_dir.path(),
        "main.go",
        "package main\n\nimport \"example.com/root/ignored\"\n\nfunc main() { ignored.Ok() }\n",
    );
    write_file(
        conflict_dir.path(),
        "ignored/a.go",
        "package a\n\nfunc Ok() {}\n",
    );
    write_file(
        conflict_dir.path(),
        "ignored/b.go",
        "package b\n\nfunc Other() {}\n",
    );
    let conflict_model = scan_go(
        conflict_dir.path(),
        &Config::default(),
        CollectMode::GraphOnly,
    )
    .unwrap();
    assert_eq!(
        conflict_model.unresolved_imports.len(),
        1,
        "ignored dir with conflicting package names must fail closed"
    );

    let rep_conflict = tempdir().unwrap();
    write_file(
        rep_conflict.path(),
        "go.work",
        "go 1.26.0\n\nuse (\n\t./a\n\t./dep\n)\n",
    );
    write_file(
        rep_conflict.path(),
        "a/go.mod",
        "module example.com/a\n\ngo 1.26.0\n\nreplace example.com/dep => ../dep\n",
    );
    write_file(
        rep_conflict.path(),
        "a/a.go",
        "package a\n\nimport \"example.com/dep/ignored\"\n\nfunc Run() { ignored.Ok() }\n",
    );
    write_file(
        rep_conflict.path(),
        "dep/go.mod",
        "module example.com/dep-real\n\ngo 1.26.0\n\nignore ./ignored\n",
    );
    write_file(
        rep_conflict.path(),
        "dep/dep.go",
        "package dep\n\nfunc D() {}\n",
    );
    write_file(
        rep_conflict.path(),
        "dep/ignored/a.go",
        "package a\n\nfunc Ok() {}\n",
    );
    write_file(
        rep_conflict.path(),
        "dep/ignored/b.go",
        "package b\n\nfunc Other() {}\n",
    );
    let rep_conflict_model = scan_go(
        rep_conflict.path(),
        &Config::default(),
        CollectMode::GraphOnly,
    )
    .unwrap();
    assert_eq!(
        rep_conflict_model.unresolved_imports.len(),
        1,
        "replaced ignored dir with conflicting package names must fail closed"
    );
}

#[test]
fn scattered_string_domain_catches_cross_file_clusters_and_skips_noise() {
    let dir = tempdir().unwrap();
    write_file(
        dir.path(),
        "go.mod",
        "module example.com/domains\n\ngo 1.26.0\n",
    );

    // Package `apply`: cross-file scattered domain tags (`completed`, `intent`, `retry`, `abort`)
    // plus non-findings (single-file switch tag `pending`, single-sentinel `brine`, mismatched
    // boolean-chain targets `a == "left" || b == "right"`, prose, flags, paths, const, struct tag,
    // and _test.go).
    write_file(
        dir.path(),
        "apply/a.go",
        r#"package apply

const Saved = "completed"

type Record struct {
	Code string `json:"completed"`
}

func Route(step string, a, b, user string) int {
	switch step {
	case "completed", "intent":
		return 1
	case "pending":
		return 2
	case "--json", "/tmp/x", "human prose with spaces":
		return 3
	}
	if (/* route */ step) == "retry" || step == (/* tag */ "abort") {
		return 4
	}
	if a == "left" || b == "right" {
		return 5
	}
	if user == "brine" {
		return 6
	}
	return 0
}

func DistinctTargets(m map[string]string, nums map[int]string, i, j, k int, x, y string) int {
	if m["a b"] == "space_one" || m["a  b"] == "space_two" {
		return 1
	}
	if nums[(i+j)*k] == "group_one" || nums[i+j*k] == "group_two" {
		return 2
	}
	if state := x; state == "shadow_one" {
		return 3
	} else if state := y; state == "shadow_two" {
		return 4
	}
	return 0
}
"#,
    );
    write_file(
        dir.path(),
        "apply/b.go",
        r#"package apply

func Check(step string, a, b, user string) bool {
	if step == "completed" {
		return true
	} else if step == "intent" {
		return true
	}
	if step != "retry" && step != "abort" {
		return false
	}
	if a == "left" || b == "right" {
		return false
	}
	if user == "brine" {
		return true
	}
	if step == "space_one" || user == "shadow_one" || a == "group_one" {
		return true
	}
	return step == "completed"
}
"#,
    );
    write_file(
        dir.path(),
        "apply/a_test.go",
        r#"package apply

func helper(step string) bool {
	return step == "pending"
}
"#,
    );

    // Package `other`: uses `"completed"` in only 1 file -> must not pool with `apply`.
    write_file(
        dir.path(),
        "other/one.go",
        r#"package other

func Parse(s string) int {
	switch s {
	case "completed", "failed":
		return 1
	}
	return 0
}
"#,
    );

    let model = scan_go(dir.path(), &Config::default(), CollectMode::Full).unwrap();
    let outcome = evaluate(
        &model,
        &Config::default(),
        &["scattered-string-domain".to_string()],
        &[Language::Go],
    );
    assert!(outcome.report.complete);
    let mut got: Vec<(String, u32)> = outcome
        .report
        .findings
        .iter()
        .map(|f| {
            assert_eq!(f.rule, "scattered-string-domain");
            assert_eq!(f.unit, "sites");
            (f.key.clone(), f.measure)
        })
        .collect();
    got.sort();
    assert_eq!(
        got,
        vec![
            ("[go] apply::abort".to_string(), 2),
            ("[go] apply::completed".to_string(), 3),
            ("[go] apply::intent".to_string(), 2),
            ("[go] apply::retry".to_string(), 2),
        ]
    );
}

#[test]
fn magic_numeric_branch_catches_switches_chains_and_skips_noise() {
    let dir = tempdir().unwrap();
    write_file(
        dir.path(),
        "go.mod",
        "module example.com/num\n\ngo 1.26.0\n",
    );

    write_file(
        dir.path(),
        "proto/dispatch.go",
        r#"package proto

func Handle(state int, code int, enabled bool) int {
	switch state {
	case 0, 1:
		return 10
	case 2:
		return 20
	}
	if code == -8 {
		return 1
	} else if !enabled {
		return 2
	} else if code == -64 {
		return 3
	} else if code == 0 {
		return 4
	}
	if code == 010 || code == 9 || code == 10 {
		return 5
	}
	if state != 10000000000000000000000000000000000000000 &&
		state != 20000000000000000000000000000000000000000 &&
		state != 30000000000000000000000000000000000000000 {
		return 6
	}
	return 0
}
"#,
    );

    write_file(
        dir.path(),
        "proto/clean.go",
        r#"package proto

const (
	StateA = 0
	StateB = 1
	StateC = 2
)

func nextVal() int { return 0 }

func Clean(x int, r rune, f float64, h int) int {
	// Tagless condition switch must be skipped
	switch {
	case h >= 4:
		return 3
	case h >= 2:
		return 2
	case h >= 1:
		return 1
	}
	// Rune literals must be skipped
	switch r {
	case 'a':
		return 1
	case 'b':
		return 2
	case 'c':
		return 3
	}
	// Float literals must be skipped
	switch f {
	case 1.5:
		return 1
	case 2.5:
		return 2
	case 3.5:
		return 3
	}
	// Legacy octal 010 == 8 == 0o10 counts as 1 distinct value
	if x == 010 || x == 8 || x == 0o10 {
		return 1
	}
	// 2-value switch below threshold
	switch x {
	case 0:
		return 1
	case 1:
		return 2
	}
	// Short-var initializer splits if/else-if chain
	if x == 1 {
		return 1
	} else if x == 2 {
		return 2
	} else if x := nextVal(); x == 3 {
		return 3
	}
	// Plain assignment initializer ALSO splits if/else-if chain
	if x == 10 {
		return 1
	} else if x == 20 {
		return 2
	} else if x = nextVal(); x == 30 {
		return 3
	}
	return 0
}
"#,
    );

    // Test files must be excluded
    write_file(
        dir.path(),
        "proto/dispatch_test.go",
        r#"package proto

func helper(s int) int {
	switch s {
	case 0:
		return 1
	case 1:
		return 2
	case 2:
		return 3
	}
	return 0
}
"#,
    );

    let model = scan_go(dir.path(), &Config::default(), CollectMode::Full).unwrap();
    let outcome = evaluate(
        &model,
        &Config::default(),
        &["magic-numeric-branch".to_string()],
        &[Language::Go],
    );
    assert!(outcome.report.complete);
    let got: Vec<(String, u32, String)> = outcome
        .report
        .findings
        .iter()
        .map(|f| {
            assert_eq!(f.rule, "magic-numeric-branch");
            assert_eq!(f.unit, "sites");
            (f.key.clone(), f.measure, f.at.clone())
        })
        .collect();
    assert_eq!(
        got,
        vec![(
            "[go] proto/dispatch.go".to_string(),
            12,
            "proto/dispatch.go:5".to_string()
        )]
    );

    // Determinism check
    let model2 = scan_go(dir.path(), &Config::default(), CollectMode::Full).unwrap();
    let outcome2 = evaluate(
        &model2,
        &Config::default(),
        &["magic-numeric-branch".to_string()],
        &[Language::Go],
    );
    assert_eq!(
        structure_lint_core::report::render_json(&outcome.report),
        structure_lint_core::report::render_json(&outcome2.report)
    );
}
