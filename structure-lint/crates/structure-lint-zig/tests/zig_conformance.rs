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
    let outcome = evaluate(&model, &Config::default(), &[]);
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
    let outcome = evaluate(&model, &Config::default(), &[]);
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
    let outcome2 = evaluate(&model2, &Config::default(), &[]);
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
    let outcome = evaluate(&model, &Config::default(), &["tangle".to_string()]);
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
    let outcome2 = evaluate(&model2, &Config::default(), &["tangle".to_string()]);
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
    let json1 = render_json(&evaluate(&model1, &Config::default(), &[]).report);
    let json2 = render_json(&evaluate(&model2, &Config::default(), &[]).report);
    assert_eq!(json1, json2);
}
