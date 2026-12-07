use std::fs;
use std::path::Path;
use structure_lint_core::config::Config;
use structure_lint_core::engine::{CollectMode, LanguageFrontend, evaluate};
use structure_lint_core::model::Model;
use structure_lint_core::report::render_json;
use structure_lint_zig::ZigFrontend;
use tempfile::tempdir;

fn write_file(root: &Path, rel: &str, content: &str) {
    let full = root.join(rel);
    if let Some(parent) = full.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(full, content).unwrap();
}

fn scan_zig(root: &Path, config: &Config, mode: CollectMode) -> Result<Model, String> {
    let mut model = Model::new(root.canonicalize().unwrap());
    ZigFrontend
        .collect(&model.root.clone(), config, &mut model, mode)
        .map_err(|e| e.to_string())?;
    Ok(model)
}

#[test]
fn admission_test_stripping_and_resolution_contract() {
    let dir = tempdir().unwrap();
    write_file(
        dir.path(),
        "main.zig",
        r#"
const std = @import("std");
const builtin = @import("builtin");
const root_mod = @import("root");
const ext = @import("ghostty-c");
const c = @cImport({ @cInclude("stdio.h"); });
const helper = @import("sub/helper.zig");
const escaped = @import("sub/\x65xtra.zig");

pub fn run(x: u32) u32 {
    _ = std;
    _ = builtin;
    _ = root_mod;
    _ = ext;
    _ = c;
    return helper.add(x, escaped.one());
}

test "test block imports and lines are stripped" {
    const missing_in_test = @import("does_not_exist_test_only.zig");
    _ = missing_in_test;
    const a = 1;
    const b = 2;
    const c_val = a + b;
    _ = c_val;
}
"#,
    );
    write_file(
        dir.path(),
        "sub/helper.zig",
        "pub fn add(a: u32, b: u32) u32 { return a + b; }\n",
    );
    write_file(
        dir.path(),
        "sub/extra.zig",
        "pub fn one() u32 { return 1; }\n",
    );
    // Excluded files: *.test.zig, *_test.zig, .zig-cache/, zig-out/, third_party/, @generated
    write_file(
        dir.path(),
        "helper.test.zig",
        "const bad = @import(\"nope.zig\");\n",
    );
    write_file(
        dir.path(),
        "helper_test.zig",
        "const bad = @import(\"nope.zig\");\n",
    );
    write_file(
        dir.path(),
        ".zig-cache/cached.zig",
        "const bad = @import(\"nope.zig\");\n",
    );
    write_file(
        dir.path(),
        "zig-out/out.zig",
        "const bad = @import(\"nope.zig\");\n",
    );
    write_file(
        dir.path(),
        "third_party/vendored.zig",
        "const bad = @import(\"nope.zig\");\n",
    );
    write_file(
        dir.path(),
        "gen.zig",
        "// @generated DO NOT EDIT\nconst bad = @import(\"nope.zig\");\n",
    );

    let model = scan_zig(dir.path(), &Config::default(), CollectMode::Full).unwrap();
    let files: Vec<&str> = model.files.iter().map(|f| f.rel_path.as_str()).collect();
    assert_eq!(files, vec!["main.zig", "sub/extra.zig", "sub/helper.zig"]);
    assert!(
        model.unresolved_imports.is_empty(),
        "test-only missing import must not fail production scan: {:?}",
        model.unresolved_imports
    );
    assert_eq!(model.edges.len(), 2);
    // ghostty-c + @cImport = 2 external_unresolved (std/builtin/root are builtins)
    assert_eq!(model.external_unresolved, 2);

    // main.zig code_lines must exclude the test block and blank lines
    let main_file = model
        .files
        .iter()
        .find(|f| f.rel_path == "main.zig")
        .unwrap();
    assert!(
        main_file.code_lines < 20,
        "test block lines must be stripped from code_lines, got {}",
        main_file.code_lines
    );
}

#[test]
fn missing_relative_escaping_empty_and_syntax_error_fail_closed() {
    // 1. Missing relative .zig fails closed
    let missing_dir = tempdir().unwrap();
    write_file(
        missing_dir.path(),
        "main.zig",
        "const nope = @import(\"missing.zig\");\npub fn f() void { _ = nope; }\n",
    );
    let model = scan_zig(
        missing_dir.path(),
        &Config::default(),
        CollectMode::GraphOnly,
    )
    .unwrap();
    assert_eq!(model.unresolved_imports.len(), 1);
    assert_eq!(model.unresolved_imports[0].specifier, "missing.zig");
    let outcome = evaluate(&model, &Config::default(), &[], &[]);
    assert_eq!(outcome.exit_code, 2);

    // 2. Empty @import("") fails closed
    let empty_dir = tempdir().unwrap();
    write_file(
        empty_dir.path(),
        "main.zig",
        "const nope = @import(\"\");\npub fn f() void { _ = nope; }\n",
    );
    let empty_model =
        scan_zig(empty_dir.path(), &Config::default(), CollectMode::GraphOnly).unwrap();
    assert_eq!(empty_model.unresolved_imports.len(), 1);

    // 3. Relative import escaping scan root fails closed
    let outer = tempdir().unwrap();
    write_file(outer.path(), "outside.zig", "pub fn x() void {}\n");
    write_file(
        outer.path(),
        "inner/main.zig",
        "const out = @import(\"../outside.zig\");\npub fn f() void { out.x(); }\n",
    );
    let esc_model = scan_zig(
        &outer.path().join("inner"),
        &Config::default(),
        CollectMode::GraphOnly,
    )
    .unwrap();
    assert_eq!(esc_model.unresolved_imports.len(), 1);
    assert!(
        esc_model.unresolved_imports[0]
            .reason
            .contains("escapes scan root")
    );

    // 4. Syntax error fails closed with deterministic error
    let bad_dir = tempdir().unwrap();
    write_file(bad_dir.path(), "a.zig", "pub fn broken( {\n");
    write_file(bad_dir.path(), "b.zig", "pub fn also_broken( {\n");
    let err = scan_zig(bad_dir.path(), &Config::default(), CollectMode::GraphOnly).unwrap_err();
    assert!(
        err.starts_with("a.zig:"),
        "first parse error must be deterministic sorted path, got: {err}"
    );

    // 5. Dynamic comptime @import(expr) counts as opaque_includes without failing scan
    let dyn_dir = tempdir().unwrap();
    write_file(
        dyn_dir.path(),
        "main.zig",
        "const path = \"std\";\nconst m = @import(path);\npub fn f() void { _ = m; }\n",
    );
    let dyn_model = scan_zig(dyn_dir.path(), &Config::default(), CollectMode::GraphOnly).unwrap();
    assert!(dyn_model.unresolved_imports.is_empty());
    assert_eq!(dyn_model.opaque_includes, 1);
}

#[test]
fn explicit_projects_follow_first_party_import_closure() {
    let dir = tempdir().unwrap();
    write_file(
        dir.path(),
        "scripts/entry.zig",
        "const shared = @import(\"../shared/util.zig\");\npub fn run() u32 { return shared.v(); }\n",
    );
    write_file(
        dir.path(),
        "shared/util.zig",
        "pub fn v() u32 { return 7; }\n",
    );
    write_file(
        dir.path(),
        "other/unreferenced.zig",
        "pub fn unused() u32 { return 9; }\n",
    );
    let cfg = Config {
        projects: Some(vec!["scripts".to_string()]),
        ..Config::default()
    };
    let model = scan_zig(dir.path(), &cfg, CollectMode::GraphOnly).unwrap();
    let files: Vec<&str> = model.files.iter().map(|f| f.rel_path.as_str()).collect();
    assert_eq!(files, vec!["scripts/entry.zig", "shared/util.zig"]);
    assert!(model.unresolved_imports.is_empty());
    assert_eq!(model.edges.len(), 1);
}

#[test]
fn module_cycle_and_import_cycle_are_detected() {
    // 1. Folder module-cycle (a <-> b)
    let dir = tempdir().unwrap();
    write_file(
        dir.path(),
        "a/a.zig",
        "const b = @import(\"../b/b.zig\");\npub fn a() u32 { return b.b(); }\n",
    );
    write_file(
        dir.path(),
        "b/b.zig",
        "const a = @import(\"../a/a.zig\");\npub fn b() u32 { return a.a(); }\n",
    );
    let model = scan_zig(dir.path(), &Config::default(), CollectMode::Full).unwrap();
    let outcome = evaluate(&model, &Config::default(), &[], &[]);
    let mod_cycles: Vec<_> = outcome
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "module-cycle")
        .collect();
    assert_eq!(mod_cycles.len(), 1);
    assert_eq!(mod_cycles[0].measure, 2);
    assert_eq!(mod_cycles[0].unit, "edges");

    // 2. Same-directory file import-cycle (x.zig <-> y.zig)
    let dir2 = tempdir().unwrap();
    write_file(
        dir2.path(),
        "x.zig",
        "const y = @import(\"y.zig\");\npub fn x() u32 { return y.y(); }\n",
    );
    write_file(
        dir2.path(),
        "y.zig",
        "const x = @import(\"x.zig\");\npub fn y() u32 { return x.x(); }\n",
    );
    let model2 = scan_zig(dir2.path(), &Config::default(), CollectMode::Full).unwrap();
    let outcome2 = evaluate(&model2, &Config::default(), &[], &[]);
    let imp_cycles: Vec<_> = outcome2
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "import-cycle")
        .collect();
    assert_eq!(imp_cycles.len(), 1);
    assert_eq!(imp_cycles[0].measure, 2);
    assert_eq!(imp_cycles[0].unit, "files");
}

#[test]
fn tangle_detects_explicit_structs_and_file_structs() {
    // 1. Explicit structs in separate files
    let dir = tempdir().unwrap();
    write_file(
        dir.path(),
        "a.zig",
        r#"
const b_mod = @import("b.zig");
pub const Alpha = struct {
    partner: *b_mod.Beta,
    pub fn step(self: *Alpha) void {
        self.partner.ping();
    }
};
"#,
    );
    write_file(
        dir.path(),
        "b.zig",
        r#"
const a_mod = @import("a.zig");
pub const Beta = struct {
    partner: *a_mod.Alpha,
    pub fn ping(self: *Beta) void {
        _ = self;
    }
};
"#,
    );
    let model = scan_zig(dir.path(), &Config::default(), CollectMode::Full).unwrap();
    let outcome = evaluate(&model, &Config::default(), &["tangle".to_string()], &[]);
    assert_eq!(outcome.report.findings.len(), 1);
    assert_eq!(outcome.report.findings[0].rule, "tangle");
    assert_eq!(
        outcome.report.findings[0].key,
        "[zig] a.zig#Alpha ~ b.zig#Beta"
    );

    // 2. @This() file-structs referencing each other
    let dir2 = tempdir().unwrap();
    write_file(
        dir2.path(),
        "node_a.zig",
        r#"
const NodeB = @import("node_b.zig");
const Self = @This();
peer: *NodeB,
pub fn run(self: *Self) void { _ = self; }
"#,
    );
    write_file(
        dir2.path(),
        "node_b.zig",
        r#"
const NodeA = @import("node_a.zig");
const Self = @This();
peer: *NodeA,
pub fn run(self: *Self) void { _ = self; }
"#,
    );
    let model2 = scan_zig(dir2.path(), &Config::default(), CollectMode::Full).unwrap();
    let outcome2 = evaluate(&model2, &Config::default(), &["tangle".to_string()], &[]);
    assert_eq!(outcome2.report.findings.len(), 1);
    assert_eq!(
        outcome2.report.findings[0].key,
        "[zig] node_a.zig#node_a ~ node_b.zig#node_b"
    );
}

#[test]
fn field_leak_and_shared_state_respect_ffi_data_callback_and_shadowing() {
    let dir = tempdir().unwrap();
    write_file(
        dir.path(),
        "state.zig",
        r#"
pub var shared_count: u32 = 0;
pub const constant_val: u32 = 1;
extern var c_global: u32;
var private_count: u32 = 0;

pub const Callback = *const fn (u32) void;

pub const Service = struct {
    count: u32,
    on_event: Callback,
    pub fn inc(self: *Service) void {
        self.count += 1;
    }
};

pub const Frame = extern struct {
    width: u32,
    pub fn reset(self: *Frame) void {
        self.width = 0;
    }
};

pub const PackedBits = packed struct {
    flags: u32,
    pub fn clear(self: *PackedBits) void {
        self.flags = 0;
    }
};

pub const PureDto = struct {
    x: u32,
};

pub fn touchPrivate() void {
    private_count += 1;
    _ = constant_val;
    _ = c_global;
}
"#,
    );
    write_file(
        dir.path(),
        "writer1.zig",
        r#"
const state = @import("state.zig");

pub fn mutate(
    svc: *state.Service,
    frame: *state.Frame,
    bits: *state.PackedBits,
    dto: *state.PureDto,
    cb: state.Callback,
) void {
    svc.count = 42;
    svc.on_event = cb;
    frame.width = 80;
    bits.flags = 1;
    dto.x = 7;
    state.shared_count += 1;
}
"#,
    );
    write_file(
        dir.path(),
        "writer2.zig",
        r#"
const state = @import("state.zig");

pub fn mutateAgain() void {
    state.shared_count = 99;
}

pub fn shadowedNoLeak() void {
    var state_local: u32 = 0;
    state_local += 1;
    _ = state_local;
    {
        var state = struct { shared_count: u32 }{ .shared_count = 0 };
        state.shared_count = 5;
        _ = state;
    }
}
"#,
    );

    let model = scan_zig(dir.path(), &Config::default(), CollectMode::Full).unwrap();
    let outcome = evaluate(
        &model,
        &Config::default(),
        &["field-leak".to_string(), "shared-state".to_string()],
        &[],
    );

    let field_leaks: Vec<&str> = outcome
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "field-leak")
        .map(|f| f.key.as_str())
        .collect();
    assert_eq!(
        field_leaks,
        vec!["[zig] state.zig#Service.count"],
        "extern/packed/DTO/callback fields must be exempt, got: {field_leaks:?}"
    );

    let shared_states: Vec<&str> = outcome
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "shared-state")
        .map(|f| f.key.as_str())
        .collect();
    assert_eq!(shared_states, vec!["[zig] state.zig#shared_count"]);
}

#[test]
fn shallow_module_wide_injection_and_duplicate_type_with_ffi_exemptions() {
    let dir = tempdir().unwrap();
    write_file(
        dir.path(),
        "target.zig",
        r#"
pub fn f1(x: u32) u32 { return x + 1; }
pub fn f2(x: u32) u32 { return x + 2; }
pub fn f3(x: u32) !u32 { return x + 3; }
"#,
    );
    // Shallow wrapper: 3/3 pub fns forward to target
    write_file(
        dir.path(),
        "wrapper.zig",
        r#"
const target = @import("target.zig");
pub fn a(x: u32) u32 { return target.f1(x); }
pub fn b(x: u32) u32 { return target.f2(x); }
pub fn c(x: u32) !u32 { return try target.f3(x); }
"#,
    );
    // FFI bridge: export fn and callconv(.c) are exempt from shallow-module
    write_file(
        dir.path(),
        "ffi_bridge.zig",
        r#"
const target = @import("target.zig");
export fn c_a(x: u32) u32 { return target.f1(x); }
export fn c_b(x: u32) u32 { return target.f2(x); }
pub fn c_c(x: u32) callconv(.c) u32 { return target.f1(x); }
pub fn c_d(x: u32) callconv(.c) u32 { return target.f2(x); }
"#,
    );
    // Wide injection (> 9 collaborators) + exempt extern struct
    write_file(
        dir.path(),
        "deps.zig",
        r#"
pub const D0 = struct { v: u32 };
pub const D1 = struct { v: u32 };
pub const D2 = struct { v: u32 };
pub const D3 = struct { v: u32 };
pub const D4 = struct { v: u32 };
pub const D5 = struct { v: u32 };
pub const D6 = struct { v: u32 };
pub const D7 = struct { v: u32 };
pub const D8 = struct { v: u32 };
pub const D9 = struct { v: u32 };
"#,
    );
    write_file(
        dir.path(),
        "wide.zig",
        r#"
const d = @import("deps.zig");
pub const Orchestrator = struct {
    d0: *d.D0, d1: *d.D1, d2: *d.D2, d3: *d.D3, d4: *d.D4,
    d5: *d.D5, d6: *d.D6, d7: *d.D7, d8: *d.D8, d9: *d.D9,
    pub fn run(self: *Orchestrator) void { _ = self; }
};
pub const AbiTable = extern struct {
    d0: *d.D0, d1: *d.D1, d2: *d.D2, d3: *d.D3, d4: *d.D4,
    d5: *d.D5, d6: *d.D6, d7: *d.D7, d8: *d.D8, d9: *d.D9,
};
"#,
    );
    // Duplicate type (struct + enum across 2 files in same package)
    write_file(
        dir.path(),
        "dup1.zig",
        r#"
pub const Metrics = struct { a: u32, b: u32, c: u32, d: u32 };
pub const Status = enum { idle, running, paused, done };
"#,
    );
    write_file(
        dir.path(),
        "dup2.zig",
        r#"
pub const Metrics = struct { a: u32, b: u32, c: u32, d: u32 };
pub const Status = enum { idle, running, paused, done };
"#,
    );
    // Separate Zig package with its own build.zig must not collide with root package
    write_file(dir.path(), "subpkg/build.zig", "pub fn build() void {}\n");
    write_file(
        dir.path(),
        "subpkg/dup3.zig",
        "pub const Metrics = struct { a: u32, b: u32, c: u32, d: u32 };\n",
    );

    let model = scan_zig(dir.path(), &Config::default(), CollectMode::Full).unwrap();
    let outcome = evaluate(
        &model,
        &Config::default(),
        &[
            "shallow-module".to_string(),
            "wide-injection".to_string(),
            "duplicate-type".to_string(),
        ],
        &[],
    );

    let shallow: Vec<&str> = outcome
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "shallow-module")
        .map(|f| f.key.as_str())
        .collect();
    assert_eq!(
        shallow,
        vec!["[zig] wrapper.zig"],
        "export fn and callconv(.c) must be exempt: {shallow:?}"
    );

    let wide: Vec<&str> = outcome
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "wide-injection")
        .map(|f| f.key.as_str())
        .collect();
    assert_eq!(wide, vec!["[zig] wide.zig#Orchestrator"]);

    let dups: Vec<(&str, u32)> = outcome
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "duplicate-type")
        .map(|f| (f.key.as_str(), f.measure))
        .collect();
    assert_eq!(
        dups.len(),
        2,
        "expected Metrics and Status duplicates: {dups:?}"
    );
    assert!(
        dups.iter()
            .all(|(k, m)| k.starts_with("[zig] .#") && *m == 2)
    );
}

#[test]
fn deeply_nested_blocks_and_deterministic_json() {
    let dir = tempdir().unwrap();
    let mut deep_src = String::with_capacity(24_000);
    deep_src.push_str("pub fn deep() void {\n");
    for _ in 0..10_000 {
        deep_src.push('{');
    }
    for _ in 0..10_000 {
        deep_src.push('}');
    }
    deep_src.push_str("\n}\n");
    write_file(dir.path(), "deep.zig", &deep_src);
    write_file(
        dir.path(),
        "a.zig",
        "const b = @import(\"b.zig\");\npub fn a() u32 { return b.b(); }\n",
    );
    write_file(
        dir.path(),
        "b.zig",
        "const a = @import(\"a.zig\");\npub fn b() u32 { return a.a(); }\n",
    );

    let model1 = scan_zig(dir.path(), &Config::default(), CollectMode::Full).unwrap();
    let model2 = scan_zig(dir.path(), &Config::default(), CollectMode::Full).unwrap();
    assert_eq!(model1.files.len(), 3);
    let json1 = render_json(&evaluate(&model1, &Config::default(), &[], &[]).report);
    let json2 = render_json(&evaluate(&model2, &Config::default(), &[], &[]).report);
    assert_eq!(json1, json2);
}

#[test]
fn round1_nested_import_exclusions_empty_project_and_same_line_test() {
    // 1. Missing literal @import nested inside @TypeOf must fail closed.
    let nested_dir = tempdir().unwrap();
    write_file(
        nested_dir.path(),
        "main.zig",
        "pub const T = @TypeOf(@import(\"missing.zig\").value);\n",
    );
    let nested_model = scan_zig(
        nested_dir.path(),
        &Config::default(),
        CollectMode::GraphOnly,
    )
    .unwrap();
    assert_eq!(
        nested_model.unresolved_imports.len(),
        1,
        "missing @import inside @TypeOf must fail closed"
    );
    assert_eq!(nested_model.unresolved_imports[0].specifier, "missing.zig");

    // 2. Import closure excludes fixtures/ and generated/ consistently with seed discovery.
    let excl_dir = tempdir().unwrap();
    write_file(
        excl_dir.path(),
        "src/main.zig",
        r#"
const fix = @import("../fixtures/data.zig");
const gen = @import("../generated/out.zig");
pub fn run() void { _ = fix; _ = gen; }
"#,
    );
    write_file(
        excl_dir.path(),
        "fixtures/data.zig",
        "const nope = @import(\"broken_fixture_dep.zig\");\npub const x = nope;\n",
    );
    write_file(
        excl_dir.path(),
        "generated/out.zig",
        "const nope = @import(\"broken_gen_dep.zig\");\npub const y = nope;\n",
    );
    let excl_model = scan_zig(excl_dir.path(), &Config::default(), CollectMode::GraphOnly).unwrap();
    let excl_files: Vec<&str> = excl_model
        .files
        .iter()
        .map(|f| f.rel_path.as_str())
        .collect();
    assert_eq!(excl_files, vec!["src/main.zig"]);
    assert!(
        excl_model.unresolved_imports.is_empty(),
        "excluded fixture/generated imports must not pull broken files into closure"
    );

    // 3. Explicit test file (`probe.test.zig`) and empty explicit project alongside non-empty project fail closed.
    let proj_dir = tempdir().unwrap();
    write_file(proj_dir.path(), "src/main.zig", "pub fn ok() void {}\n");
    write_file(proj_dir.path(), "empty/noise.test.zig", "test \"x\" {}\n");
    write_file(proj_dir.path(), "probe.test.zig", "test \"y\" {}\n");

    let cfg_empty = Config {
        projects: Some(vec!["src".to_string(), "empty".to_string()]),
        ..Config::default()
    };
    let err_empty = scan_zig(proj_dir.path(), &cfg_empty, CollectMode::GraphOnly).unwrap_err();
    assert!(
        err_empty.contains("empty") && err_empty.contains("zero production"),
        "empty explicit project must fail closed, got: {err_empty}"
    );

    let cfg_test_file = Config {
        projects: Some(vec!["probe.test.zig".to_string()]),
        ..Config::default()
    };
    let err_test = scan_zig(proj_dir.path(), &cfg_test_file, CollectMode::GraphOnly).unwrap_err();
    assert!(
        err_test.contains("probe.test.zig"),
        "explicit *.test.zig must fail closed, got: {err_test}"
    );

    // 4. Production code sharing a line with a test block must keep code_lines == 1.
    let line_dir = tempdir().unwrap();
    write_file(
        line_dir.path(),
        "inline.zig",
        "test \"one\" {} pub fn prod() void {}\n",
    );
    let line_model = scan_zig(line_dir.path(), &Config::default(), CollectMode::Full).unwrap();
    assert_eq!(line_model.files[0].code_lines, 1);
}

#[test]
fn round1_bidirectional_ffi_static_tangle_member_shared_state_self_order_and_enum_values() {
    // 1. Bidirectional FFI exemptions:
    //    - export fn and callconv(.c) writing a normal behavior struct's field do NOT trigger field-leak
    //    - forwarding methods inside extern struct do NOT trigger shallow-module
    let ffi_dir = tempdir().unwrap();
    write_file(
        ffi_dir.path(),
        "svc.zig",
        r#"
pub const Svc = struct {
    count: u32,
    pub fn inc(self: *Svc) void { self.count += 1; }
};
pub fn f1(x: u32) u32 { return x + 1; }
pub fn f2(x: u32) u32 { return x + 2; }
pub fn f3(x: u32) u32 { return x + 3; }
"#,
    );
    write_file(
        ffi_dir.path(),
        "ffi_writer.zig",
        r#"
const svc = @import("svc.zig");
export fn c_write(s: *svc.Svc) void { s.count = 1; }
pub fn cc_write(s: *svc.Svc) callconv(.c) void { s.count = 2; }
pub const ExternFacade = extern struct {
    raw: u32,
    pub fn a(x: u32) u32 { return svc.f1(x); }
    pub fn b(x: u32) u32 { return svc.f2(x); }
    pub fn c(x: u32) u32 { return svc.f3(x); }
};
"#,
    );
    write_file(
        ffi_dir.path(),
        "normal_writer.zig",
        r#"
const svc = @import("svc.zig");
pub fn badWrite(s: *svc.Svc) void { s.count = 9; }
"#,
    );
    let ffi_model = scan_zig(ffi_dir.path(), &Config::default(), CollectMode::Full).unwrap();
    let ffi_outcome = evaluate(
        &ffi_model,
        &Config::default(),
        &["field-leak".to_string(), "shallow-module".to_string()],
        &[],
    );
    let ffi_leaks: Vec<&str> = ffi_outcome
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "field-leak")
        .map(|f| f.at.as_str())
        .collect();
    assert_eq!(
        ffi_leaks,
        vec!["normal_writer.zig:3"],
        "only non-FFI writer must report field-leak: {:?}",
        ffi_outcome.report.findings
    );
    assert!(
        !ffi_outcome
            .report
            .findings
            .iter()
            .any(|f| f.rule == "shallow-module"),
        "extern struct forwarding methods must be exempt from shallow-module"
    );

    // 2. Static methods with primitive-only signatures calling partner behavior trigger tangle
    //    (while constructor-only init wiring does not).
    let st_dir = tempdir().unwrap();
    write_file(
        st_dir.path(),
        "a.zig",
        r#"
const b = @import("b.zig");
pub const A = struct {
    pub fn run() u32 { return b.B.value(); }
    pub fn value() u32 { return 1; }
};
"#,
    );
    write_file(
        st_dir.path(),
        "b.zig",
        r#"
const a = @import("a.zig");
pub const B = struct {
    pub fn run() u32 { return a.A.value(); }
    pub fn value() u32 { return 2; }
};
"#,
    );
    let st_model = scan_zig(st_dir.path(), &Config::default(), CollectMode::Full).unwrap();
    let st_outcome = evaluate(&st_model, &Config::default(), &["tangle".to_string()], &[]);
    assert_eq!(st_outcome.report.findings.len(), 1);
    assert_eq!(st_outcome.report.findings[0].key, "[zig] a.zig#A ~ b.zig#B");

    // 3. Direct member writes to a pub var global (`state.metrics.total += 1`) trigger shared-state.
    let mem_dir = tempdir().unwrap();
    write_file(
        mem_dir.path(),
        "state.zig",
        "pub const Metrics = struct { total: u32 = 0 };\npub var metrics: Metrics = .{};\n",
    );
    write_file(
        mem_dir.path(),
        "w1.zig",
        "const state = @import(\"state.zig\");\npub fn f() void { state.metrics.total += 1; }\n",
    );
    write_file(
        mem_dir.path(),
        "w2.zig",
        "const state = @import(\"state.zig\");\npub fn g() void { state.metrics.total = 5; }\n",
    );
    let mem_model = scan_zig(mem_dir.path(), &Config::default(), CollectMode::Full).unwrap();
    let mem_outcome = evaluate(
        &mem_model,
        &Config::default(),
        &["shared-state".to_string()],
        &[],
    );
    assert_eq!(mem_outcome.report.findings.len(), 1);
    assert_eq!(
        mem_outcome.report.findings[0].key,
        "[zig] state.zig#metrics"
    );

    // 4. `const Self = @This();` placed BELOW `init` still triggers wide-injection identically.
    let self_dir = tempdir().unwrap();
    write_file(
        self_dir.path(),
        "dep.zig",
        "pub const Dep = struct { v: u32 };\n",
    );
    write_file(
        self_dir.path(),
        "below.zig",
        r#"
const d = @import("dep.zig");
pub const Widget = struct {
    pub fn init(a: *d.Dep, b: *d.Dep) Self {
        _ = a;
        _ = b;
        return .{};
    }
    const Self = @This();
};
"#,
    );
    write_file(
        self_dir.path(),
        "structure-lint.toml",
        "[rules.wide-injection]\nmax = 1\n",
    );
    let cfg_wide = Config::load(self_dir.path()).unwrap();
    let self_model = scan_zig(self_dir.path(), &cfg_wide, CollectMode::Full).unwrap();
    let self_outcome = evaluate(&self_model, &cfg_wide, &["wide-injection".to_string()], &[]);
    assert_eq!(self_outcome.report.findings.len(), 1);
    assert_eq!(self_outcome.report.findings[0].measure, 2);

    // 5. Enums with different explicit tag values must NOT be conflated by duplicate-type.
    let enum_dir = tempdir().unwrap();
    write_file(
        enum_dir.path(),
        "e1.zig",
        "pub const Status = enum(u8) { idle = 0, running = 1, paused = 2, done = 3 };\n",
    );
    write_file(
        enum_dir.path(),
        "e2.zig",
        "pub const Status = enum(u8) { idle = 4, running = 5, paused = 6, done = 7 };\n",
    );
    let enum_model = scan_zig(enum_dir.path(), &Config::default(), CollectMode::Full).unwrap();
    let enum_outcome = evaluate(
        &enum_model,
        &Config::default(),
        &["duplicate-type".to_string()],
        &[],
    );
    assert!(
        enum_outcome.report.findings.is_empty(),
        "enums with different tag values must not match: {:?}",
        enum_outcome.report.findings
    );
}

#[test]
fn round2_annotated_bound_import_root_gitignore_static_tangle_and_tagged_union() {
    // 1. Missing literal @import inside the type annotation of a bound import fails closed
    //    without double-counting the RHS import.
    let ann_dir = tempdir().unwrap();
    write_file(
        ann_dir.path(),
        "main.zig",
        "pub const Module: @TypeOf(@import(\"missing.zig\")) = @import(\"std\");\n",
    );
    let ann_model = scan_zig(ann_dir.path(), &Config::default(), CollectMode::GraphOnly).unwrap();
    assert_eq!(ann_model.unresolved_imports.len(), 1);
    assert_eq!(ann_model.unresolved_imports[0].specifier, "missing.zig");
    assert_eq!(ann_model.external_unresolved, 0);

    // 2. Root-anchored `/skip.zig` in `.gitignore` must NOT drop `src/skip.zig` under `projects = ["src"]`
    //    or under explicit `projects = ["src/skip.zig"]`.
    let gi_dir = tempdir().unwrap();
    write_file(gi_dir.path(), ".gitignore", "/skip.zig\n");
    write_file(gi_dir.path(), "skip.zig", "pub fn root_ignored() void {}\n");
    write_file(gi_dir.path(), "src/main.zig", "pub fn main_ok() void {}\n");
    write_file(gi_dir.path(), "src/skip.zig", "pub fn kept() void {}\n");

    let cfg_dir = Config {
        projects: Some(vec!["src".to_string()]),
        ..Config::default()
    };
    let gi_model = scan_zig(gi_dir.path(), &cfg_dir, CollectMode::GraphOnly).unwrap();
    let gi_files: Vec<&str> = gi_model.files.iter().map(|f| f.rel_path.as_str()).collect();
    assert_eq!(gi_files, vec!["src/main.zig", "src/skip.zig"]);

    let cfg_file = Config {
        projects: Some(vec!["src/skip.zig".to_string()]),
        ..Config::default()
    };
    let gi_file_model = scan_zig(gi_dir.path(), &cfg_file, CollectMode::GraphOnly).unwrap();
    let gi_single: Vec<&str> = gi_file_model
        .files
        .iter()
        .map(|f| f.rel_path.as_str())
        .collect();
    assert_eq!(gi_single, vec!["src/skip.zig"]);

    // 3a. `initialCount()` returning `u32` (non-constructor with `init` prefix) MUST still trigger tangle.
    let ic_dir = tempdir().unwrap();
    write_file(
        ic_dir.path(),
        "a.zig",
        r#"
const b = @import("b.zig");
pub const A = struct {
    pub fn run() u32 { return b.B.initialCount(); }
    pub fn initialCount() u32 { return 1; }
};
"#,
    );
    write_file(
        ic_dir.path(),
        "b.zig",
        r#"
const a = @import("a.zig");
pub const B = struct {
    pub fn run() u32 { return a.A.initialCount(); }
    pub fn initialCount() u32 { return 2; }
};
"#,
    );
    let ic_model = scan_zig(ic_dir.path(), &Config::default(), CollectMode::Full).unwrap();
    let ic_outcome = evaluate(&ic_model, &Config::default(), &["tangle".to_string()], &[]);
    assert_eq!(ic_outcome.report.findings.len(), 1);
    assert_eq!(ic_outcome.report.findings[0].key, "[zig] a.zig#A ~ b.zig#B");

    // 3b. Pure constructor `init()` returning `Self` stays exempt from tangle (negative control).
    let ctor_dir = tempdir().unwrap();
    write_file(
        ctor_dir.path(),
        "a.zig",
        r#"
const b = @import("b.zig");
pub const A = struct {
    pub fn make() void { _ = b.B.init(); }
    pub fn init() A { return .{}; }
};
"#,
    );
    write_file(
        ctor_dir.path(),
        "b.zig",
        r#"
const a = @import("a.zig");
pub const B = struct {
    pub fn make() void { _ = a.A.init(); }
    pub fn init() B { return .{}; }
};
"#,
    );
    let ctor_model = scan_zig(ctor_dir.path(), &Config::default(), CollectMode::Full).unwrap();
    let ctor_outcome = evaluate(
        &ctor_model,
        &Config::default(),
        &["tangle".to_string()],
        &[],
    );
    assert!(
        ctor_outcome.report.findings.is_empty(),
        "pure constructor wiring must not trigger tangle: {:?}",
        ctor_outcome.report.findings
    );

    // 3c. Parameterless top-level functions inside `@This()` file-structs calling each other trigger tangle.
    let fs_dir = tempdir().unwrap();
    write_file(
        fs_dir.path(),
        "fa.zig",
        r#"
const fb = @import("fb.zig");
const Self = @This();
pub fn run() u32 { _ = Self; return fb.value(); }
pub fn value() u32 { return 1; }
"#,
    );
    write_file(
        fs_dir.path(),
        "fb.zig",
        r#"
const fa = @import("fa.zig");
const Self = @This();
pub fn run() u32 { _ = Self; return fa.value(); }
pub fn value() u32 { return 2; }
"#,
    );
    let fs_model = scan_zig(fs_dir.path(), &Config::default(), CollectMode::Full).unwrap();
    let fs_outcome = evaluate(&fs_model, &Config::default(), &["tangle".to_string()], &[]);
    assert_eq!(fs_outcome.report.findings.len(), 1);
    assert_eq!(
        fs_outcome.report.findings[0].key,
        "[zig] fa.zig#fa ~ fb.zig#fb"
    );

    // 4. Tagged unions `union(enum(u8))` vs `union(enum(u16))` must NOT be conflated by duplicate-type.
    let union_dir = tempdir().unwrap();
    write_file(
        union_dir.path(),
        "u1.zig",
        "pub const Val = union(enum(u8)) { a: u32, b: u64, c: bool, d: f32 };\n",
    );
    write_file(
        union_dir.path(),
        "u2.zig",
        "pub const Val = union(enum(u16)) { a: u32, b: u64, c: bool, d: f32 };\n",
    );
    let union_model = scan_zig(union_dir.path(), &Config::default(), CollectMode::Full).unwrap();
    let union_outcome = evaluate(
        &union_model,
        &Config::default(),
        &["duplicate-type".to_string()],
        &[],
    );
    assert!(
        union_outcome.report.findings.is_empty(),
        "tagged unions with different backing types must not match: {:?}",
        union_outcome.report.findings
    );
}

#[test]
fn round3_tag_comments_qualified_init_return_and_empty_containers() {
    // 1. Comments inside enum/union tag clauses must not hide duplicate-type.
    let comment_dir = tempdir().unwrap();
    write_file(
        comment_dir.path(),
        "c1.zig",
        r#"
pub const Kind = enum(
    // Stable wire tag.
    u8
) { a, b, c, d };
pub const Val = union(
    // Wire tag.
    enum(
        // Width.
        u8
    )
) { a: u32, b: u64, c: bool, d: f32 };
"#,
    );
    write_file(
        comment_dir.path(),
        "c2.zig",
        r#"
pub const Kind = enum(u8) { a, b, c, d };
pub const Val = union(enum(u8)) { a: u32, b: u64, c: bool, d: f32 };
"#,
    );
    let comment_model =
        scan_zig(comment_dir.path(), &Config::default(), CollectMode::Full).unwrap();
    let comment_outcome = evaluate(
        &comment_model,
        &Config::default(),
        &["duplicate-type".to_string()],
        &[],
    );
    assert_eq!(
        comment_outcome.report.findings.len(),
        2,
        "comments inside tag clauses must not hide duplicate-type: {:?}",
        comment_outcome.report.findings
    );

    // 2. Qualified return type with same last name (`backing.A`) must NOT get constructor exemption.
    let qual_dir = tempdir().unwrap();
    write_file(
        qual_dir.path(),
        "backing.zig",
        "pub const A = struct { x: u32 };\npub const B = struct { y: u32 };\n",
    );
    write_file(
        qual_dir.path(),
        "a.zig",
        r#"
const backing = @import("backing.zig");
const b = @import("b.zig");
pub const A = struct {
    pub fn run() backing.B { return b.B.init(); }
    pub fn init() backing.A { return .{ .x = 1 }; }
};
"#,
    );
    write_file(
        qual_dir.path(),
        "b.zig",
        r#"
const backing = @import("backing.zig");
const a = @import("a.zig");
pub const B = struct {
    pub fn run() backing.A { return a.A.init(); }
    pub fn init() backing.B { return .{ .y = 2 }; }
};
"#,
    );
    let qual_model = scan_zig(qual_dir.path(), &Config::default(), CollectMode::Full).unwrap();
    let qual_outcome = evaluate(
        &qual_model,
        &Config::default(),
        &["tangle".to_string()],
        &[],
    );
    assert_eq!(
        qual_outcome.report.findings.len(),
        1,
        "init returning backing.A/backing.B must not be exempted as constructor: {:?}",
        qual_outcome.report.findings
    );
    assert_eq!(
        qual_outcome.report.findings[0].key,
        "[zig] a.zig#A ~ b.zig#B"
    );

    // 3. Valid empty containers (`struct {}`, `enum {}`, `union {}`, `opaque {}`, with comments/tags)
    //    parse cleanly while actual syntax errors still fail closed.
    let empty_dir = tempdir().unwrap();
    write_file(
        empty_dir.path(),
        "empty.zig",
        r#"
pub const EmptyStruct = struct {};
pub const EmptyExtern = extern struct {};
pub const EmptyComment = struct {
    // intentionally empty
};
pub const EmptyEnum = enum(u8) {};
pub const EmptyUnion = union(enum(u8)) {};
pub const EmptyOpaque = opaque {};
pub fn make() EmptyStruct { return .{}; }
"#,
    );
    let empty_model = scan_zig(empty_dir.path(), &Config::default(), CollectMode::Full).unwrap();
    assert_eq!(empty_model.files.len(), 1);
    assert!(empty_model.unresolved_imports.is_empty());
    assert_eq!(empty_model.files[0].code_lines, 8);

    // Real syntax error alongside an empty struct must still fail closed.
    let broken_dir = tempdir().unwrap();
    write_file(
        broken_dir.path(),
        "broken.zig",
        "pub const Empty = struct {};\npub fn bad( {\n",
    );
    let err = scan_zig(
        broken_dir.path(),
        &Config::default(),
        CollectMode::GraphOnly,
    )
    .unwrap_err();
    assert!(err.contains("Zig syntax error"));
}

#[test]
fn round4_inline_and_paren_qualified_returns_and_unattached_doc_comment() {
    // 1a. Inline `@import("backing.zig").A` return type must NOT receive constructor exemption.
    let inline_dir = tempdir().unwrap();
    write_file(
        inline_dir.path(),
        "backing.zig",
        "pub const A = struct { x: u32 };\npub const B = struct { y: u32 };\n",
    );
    write_file(
        inline_dir.path(),
        "a.zig",
        r#"
const b = @import("b.zig");
pub const A = struct {
    pub fn run() @import("backing.zig").B { return b.B.init(); }
    pub fn init() @import("backing.zig").A { return .{ .x = 1 }; }
};
"#,
    );
    write_file(
        inline_dir.path(),
        "b.zig",
        r#"
const a = @import("a.zig");
pub const B = struct {
    pub fn run() @import("backing.zig").A { return a.A.init(); }
    pub fn init() @import("backing.zig").B { return .{ .y = 2 }; }
};
"#,
    );
    let inline_model = scan_zig(inline_dir.path(), &Config::default(), CollectMode::Full).unwrap();
    let inline_outcome = evaluate(
        &inline_model,
        &Config::default(),
        &["tangle".to_string()],
        &[],
    );
    assert_eq!(inline_outcome.report.findings.len(), 1);
    assert_eq!(
        inline_outcome.report.findings[0].key,
        "[zig] a.zig#A ~ b.zig#B"
    );

    // 1b. Parenthesized `(backing).A` return type must NOT receive constructor exemption.
    let paren_dir = tempdir().unwrap();
    write_file(
        paren_dir.path(),
        "backing.zig",
        "pub const A = struct { x: u32 };\npub const B = struct { y: u32 };\n",
    );
    write_file(
        paren_dir.path(),
        "a.zig",
        r#"
const backing = @import("backing.zig");
const b = @import("b.zig");
pub const A = struct {
    pub fn run() (backing).B { return b.B.init(); }
    pub fn init() (backing).A { return .{ .x = 1 }; }
};
"#,
    );
    write_file(
        paren_dir.path(),
        "b.zig",
        r#"
const backing = @import("backing.zig");
const a = @import("a.zig");
pub const B = struct {
    pub fn run() (backing).A { return a.A.init(); }
    pub fn init() (backing).B { return .{ .y = 2 }; }
};
"#,
    );
    let paren_model = scan_zig(paren_dir.path(), &Config::default(), CollectMode::Full).unwrap();
    let paren_outcome = evaluate(
        &paren_model,
        &Config::default(),
        &["tangle".to_string()],
        &[],
    );
    assert_eq!(paren_outcome.report.findings.len(), 1);
    assert_eq!(
        paren_outcome.report.findings[0].key,
        "[zig] a.zig#A ~ b.zig#B"
    );

    // 2a. Unattached `///` doc comment inside an otherwise empty struct must fail closed.
    let unattached_dir = tempdir().unwrap();
    write_file(
        unattached_dir.path(),
        "bad_doc.zig",
        "pub const A = struct {\n    /// unattached docs\n};\n",
    );
    let doc_err = scan_zig(
        unattached_dir.path(),
        &Config::default(),
        CollectMode::GraphOnly,
    )
    .unwrap_err();
    assert!(doc_err.contains("Zig syntax error"));

    // 2b. Valid container doc `//!` inside an empty struct stays accepted.
    let container_doc_dir = tempdir().unwrap();
    write_file(
        container_doc_dir.path(),
        "ok_doc.zig",
        "pub const A = struct {\n    //! container docs\n};\n",
    );
    let ok_doc_model = scan_zig(
        container_doc_dir.path(),
        &Config::default(),
        CollectMode::Full,
    )
    .unwrap();
    assert_eq!(ok_doc_model.files.len(), 1);
}
