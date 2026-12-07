use std::fs;
use std::path::Path;
use structure_lint_core::config::Config;
use structure_lint_core::engine::{
    CollectMode, EXIT_CLEAN, EXIT_ERROR, EXIT_FINDINGS, LanguageFrontend, evaluate,
};
use structure_lint_core::model::{EdgeKind, Model};
use structure_lint_core::report::render_json;
use structure_lint_rust::RustFrontend;
use tempfile::tempdir;

fn write_file(root: &Path, rel: &str, content: &str) {
    let path = root.join(rel);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, content).unwrap();
}

fn write_files(root: &Path, files: &[(&str, &str)]) {
    for (rel, content) in files {
        write_file(root, rel, content);
    }
}

fn run_rust(
    root: &Path,
    config: &Config,
) -> Result<(Model, structure_lint_core::engine::ScanOutcome), String> {
    let mut model = Model::new(root.to_path_buf());
    RustFrontend
        .collect(root, config, &mut model, CollectMode::Full)
        .map_err(|err| err.to_string())?;
    let outcome = evaluate(&model, config, &[]);
    Ok((model, outcome))
}

fn scan_rust(root: &Path, config: &Config) -> (Model, structure_lint_core::engine::ScanOutcome) {
    let mut model = Model::new(root.to_path_buf());
    RustFrontend
        .collect(root, config, &mut model, CollectMode::Full)
        .expect("rust collect should succeed");
    let outcome = evaluate(&model, config, &[]);
    (model, outcome)
}

#[test]
fn multi_target_lib_and_bin_share_files_without_double_count_or_false_cycles() {
    let dir = tempdir().unwrap();
    write_file(
        dir.path(),
        "Cargo.toml",
        r#"[package]
name = "shell-engine"
version = "0.1.0"
edition = "2024"

[lib]
path = "src/lib.rs"

[[bin]]
name = "shell-runtime"
path = "src/runtime_main.rs"
"#,
    );
    write_file(
        dir.path(),
        "src/lib.rs",
        "pub mod shared;\npub struct Engine;\n",
    );
    write_file(
        dir.path(),
        "src/shared.rs",
        "pub fn greet() -> &'static str { \"hi\" }\n",
    );
    write_file(
        dir.path(),
        "src/runtime_main.rs",
        "mod shared;\nuse shell_engine::Engine;\nfn main() { let _ = (shared::greet(), Engine); }\n",
    );

    let (model, outcome) = scan_rust(dir.path(), &Config::default());
    assert_eq!(outcome.exit_code, EXIT_CLEAN);
    assert!(outcome.report.complete);
    // 3 unique physical `.rs` files even though `src/shared.rs` is mounted in both `lib` and `bin`.
    assert_eq!(outcome.report.files, 3);
    assert_eq!(outcome.report.unresolved_internal, 0);
    assert!(outcome.report.findings.is_empty());

    // ModDecl edges exist for both targets without producing any cycle.
    let mod_decl_count = model
        .edges
        .iter()
        .filter(|e| e.kind == EdgeKind::ModDecl)
        .count();
    assert_eq!(mod_decl_count, 2);
}

#[test]
fn cfg_profile_resolves_mutually_exclusive_platform_modules_and_three_mount_pipe_os() {
    let dir = tempdir().unwrap();
    write_file(
        dir.path(),
        "Cargo.toml",
        r#"[package]
name = "platform-crate"
version = "0.1.0"
edition = "2024"
"#,
    );
    write_file(
        dir.path(),
        "src/lib.rs",
        r#"pub mod host;
pub mod transport;
"#,
    );
    // Mirrors bunwasm-runtime/src/host.rs mutually exclusive Wasm vs host modules.
    write_file(
        dir.path(),
        "src/host.rs",
        r#"#[cfg(target_arch = "wasm32")]
#[path = "host_wasm.rs"]
pub mod runtime_proc;

#[cfg(not(target_arch = "wasm32"))]
#[path = "host_native.rs"]
pub mod runtime_proc;

pub fn id() -> u32 { runtime_proc::ID }
"#,
    );
    write_file(dir.path(), "src/host_wasm.rs", "pub const ID: u32 = 1;\n");
    write_file(dir.path(), "src/host_native.rs", "pub const ID: u32 = 2;\n");

    // Mirrors tsrs_api_transport/src/transport.rs three-mount `pipe_os`.
    write_file(
        dir.path(),
        "src/transport.rs",
        r#"#[cfg(unix)]
#[path = "transport_unix.rs"]
pub mod pipe_os;

#[cfg(windows)]
#[path = "transport_windows.rs"]
pub mod pipe_os;

#[cfg(not(any(unix, windows)))]
mod pipe_os {
    pub const KIND: &str = "unsupported";
}

pub fn kind() -> &'static str { pipe_os::KIND }
"#,
    );
    write_file(
        dir.path(),
        "src/transport_unix.rs",
        "pub const KIND: &str = \"unix\";\n",
    );
    write_file(
        dir.path(),
        "src/transport_windows.rs",
        "pub const KIND: &str = \"windows\";\n",
    );

    // 1. Default Linux profile: admits host_native.rs + transport_unix.rs (5 files).
    let (m_linux, o_linux) = scan_rust(dir.path(), &Config::default());
    assert_eq!(o_linux.exit_code, EXIT_CLEAN);
    assert!(o_linux.report.complete);
    let linux_paths: Vec<&str> = m_linux.files.iter().map(|f| f.rel_path.as_str()).collect();
    assert!(linux_paths.contains(&"src/host_native.rs"));
    assert!(linux_paths.contains(&"src/transport_unix.rs"));
    assert!(!linux_paths.contains(&"src/host_wasm.rs"));
    assert!(!linux_paths.contains(&"src/transport_windows.rs"));

    // 2. Windows profile: admits host_native.rs + transport_windows.rs (5 files).
    let win_cfg = Config {
        rust_target: Some("x86_64-pc-windows-msvc".to_string()),
        ..Config::default()
    };
    let (m_win, o_win) = scan_rust(dir.path(), &win_cfg);
    assert_eq!(o_win.exit_code, EXIT_CLEAN);
    assert!(o_win.report.complete);
    let win_paths: Vec<&str> = m_win.files.iter().map(|f| f.rel_path.as_str()).collect();
    assert!(win_paths.contains(&"src/host_native.rs"));
    assert!(win_paths.contains(&"src/transport_windows.rs"));
    assert!(!win_paths.contains(&"src/transport_unix.rs"));

    // 3. Wasm32-wasip1 profile: admits host_wasm.rs + inline pipe_os fallback (4 files).
    let wasm_cfg = Config {
        rust_target: Some("wasm32-wasip1".to_string()),
        ..Config::default()
    };
    let (m_wasm, o_wasm) = scan_rust(dir.path(), &wasm_cfg);
    assert_eq!(o_wasm.exit_code, EXIT_CLEAN);
    assert!(o_wasm.report.complete);
    let wasm_paths: Vec<&str> = m_wasm.files.iter().map(|f| f.rel_path.as_str()).collect();
    assert!(wasm_paths.contains(&"src/host_wasm.rs"));
    assert!(!wasm_paths.contains(&"src/host_native.rs"));
    assert!(!wasm_paths.contains(&"src/transport_unix.rs"));
    assert!(!wasm_paths.contains(&"src/transport_windows.rs"));
}

#[test]
fn rust_reference_inline_and_nested_path_attributes_resolve_and_missing_mod_fails_closed() {
    let dir = tempdir().unwrap();
    write_file(
        dir.path(),
        "Cargo.toml",
        r#"[package]
name = "path-rules"
version = "0.1.0"
edition = "2024"
"#,
    );
    write_file(
        dir.path(),
        "src/lib.rs",
        r#"mod foo;
#[path = "sub/custom.rs"]
mod custom;
pub fn ok() -> u32 { foo::inner::leaf::VAL + foo::alt::leaf2::VAL + custom::child::VAL }
"#,
    );
    write_file(
        dir.path(),
        "src/foo.rs",
        r#"pub mod inner {
    #[path = "x.rs"]
    pub mod leaf;
}
#[path = "custom_dir"]
pub mod alt {
    pub mod leaf2;
}
"#,
    );
    write_file(
        dir.path(),
        "src/foo/inner/x.rs",
        "pub const VAL: u32 = 1;\n",
    );
    write_file(
        dir.path(),
        "src/custom_dir/leaf2.rs",
        "pub const VAL: u32 = 2;\n",
    );
    write_file(dir.path(), "src/sub/custom.rs", "pub mod child;\n");
    write_file(dir.path(), "src/sub/child.rs", "pub const VAL: u32 = 3;\n");

    let (_, outcome) = scan_rust(dir.path(), &Config::default());
    assert_eq!(outcome.exit_code, EXIT_CLEAN);
    assert!(outcome.report.complete);
    assert_eq!(outcome.report.files, 6);

    // Missing `mod` fails closed with exit 2.
    write_file(dir.path(), "src/lib.rs", "mod missing_file;\n");
    let (_, missing_out) = scan_rust(dir.path(), &Config::default());
    assert_eq!(missing_out.exit_code, EXIT_ERROR);
    assert!(!missing_out.report.complete);
    assert_eq!(missing_out.report.unresolved_internal, 1);

    // Broken `use crate::nope::Item;` fails closed with exit 2.
    write_file(
        dir.path(),
        "src/lib.rs",
        "use crate::does_not_exist::Thing;\npub fn f() {}\n",
    );
    let (_, broken_use) = scan_rust(dir.path(), &Config::default());
    assert_eq!(broken_use.exit_code, EXIT_ERROR);
    assert!(!broken_use.report.complete);
    assert_eq!(broken_use.report.unresolved_internal, 1);

    // Syntax error fails closed with ScanError::Setup.
    write_file(dir.path(), "src/lib.rs", "fn broken( {\n");
    let mut model = Model::new(dir.path().to_path_buf());
    let err = RustFrontend.collect(
        dir.path(),
        &Config::default(),
        &mut model,
        CollectMode::Full,
    );
    assert!(err.is_err());
}

#[test]
fn opaque_include_counts_metadata_without_failing_and_excludes_cfg_test_lines() {
    let dir = tempdir().unwrap();
    write_file(
        dir.path(),
        "Cargo.toml",
        r#"[package]
name = "opaque-inc"
version = "0.1.0"
edition = "2024"
"#,
    );
    let mut test_block = String::from("#[cfg(test)]\nmod tests {\n");
    for i in 0..40 {
        test_block.push_str(&format!(
            "    #[test] fn t_{i}() {{ assert_eq!({i}, {i}); }}\n"
        ));
    }
    test_block.push_str("}\n");

    write_file(
        dir.path(),
        "src/lib.rs",
        &format!(
            r#"mod generated_host;
use crate::generated_host::GeneratedSymbol;
pub fn use_it() {{ let _ = GeneratedSymbol; }}
{test_block}
"#
        ),
    );
    write_file(
        dir.path(),
        "src/generated_host.rs",
        r#"include!(concat!(env!("OUT_DIR"), "/generated_syms.rs"));
pub fn marker() -> u32 { 1 }
"#,
    );

    let (model, outcome) = scan_rust(dir.path(), &Config::default());
    assert_eq!(outcome.exit_code, EXIT_CLEAN);
    assert!(outcome.report.complete);
    assert_eq!(outcome.report.opaque_includes, 1);
    assert_eq!(outcome.report.unresolved_internal, 0);

    // `src/lib.rs` must only count production lines (3 lines), excluding the 40-line `#[cfg(test)]` block.
    let lib_file = model
        .files
        .iter()
        .find(|f| f.rel_path == "src/lib.rs")
        .unwrap();
    assert!(
        lib_file.code_lines <= 5,
        "expected #[cfg(test)] block excluded from code_lines, got {}",
        lib_file.code_lines
    );
}

#[test]
fn detects_real_module_and_import_cycles_while_ignoring_parent_child_mod_decl() {
    let dir = tempdir().unwrap();
    write_file(
        dir.path(),
        "Cargo.toml",
        r#"[package]
name = "cycles-crate"
version = "0.1.0"
edition = "2024"
"#,
    );
    write_file(
        dir.path(),
        "src/lib.rs",
        "pub mod alpha;\npub mod beta;\npub struct RootState;\n",
    );
    // alpha <-> beta form a real module cycle; alpha referencing crate::RootState is parent-child only.
    write_file(
        dir.path(),
        "src/alpha.rs",
        "use crate::RootState;\nuse crate::beta::beta_fn;\npub fn alpha_fn() -> u32 { let _ = RootState; beta_fn() }\n",
    );
    write_file(
        dir.path(),
        "src/beta.rs",
        "use crate::alpha::alpha_fn;\npub fn beta_fn() -> u32 { alpha_fn() }\n",
    );

    let (_, outcome) = scan_rust(dir.path(), &Config::default());
    assert_eq!(outcome.exit_code, EXIT_FINDINGS);
    assert!(outcome.report.complete);
    let mod_cycles: Vec<_> = outcome
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "module-cycle")
        .collect();
    assert_eq!(mod_cycles.len(), 1);
    assert_eq!(
        mod_cycles[0].key,
        "[rust:cycles_crate:lib] crate::alpha <-> crate::beta"
    );
    assert_eq!(mod_cycles[0].measure, 2);
    assert_eq!(mod_cycles[0].unit, "edges");
}

#[test]
fn rust_rules_detect_positives_and_respect_dto_repr_c_and_trait_exemptions() {
    let dir = tempdir().unwrap();
    write_file(
        dir.path(),
        "Cargo.toml",
        r#"[package]
name = "rules-crate"
version = "0.1.0"
edition = "2024"
"#,
    );
    write_file(
        dir.path(),
        "src/lib.rs",
        r#"pub mod locks;
pub mod tangle_a;
pub mod tangle_b;
pub mod dto_exempt;
pub mod leak_owner;
pub mod leak_writer1;
pub mod leak_writer2;
pub mod shallow;
pub mod target_ops;
pub mod wide;
pub mod dup_a;
pub mod dup_b;
"#,
    );

    // 1. rust/arc-mutex-leak positive + negative (private field, trait impl, extern "C" exempt)
    write_file(
        dir.path(),
        "src/locks.rs",
        r#"use std::sync::{Arc, Mutex};
use std::rc::Rc;
use std::cell::RefCell;

pub struct Hub {
    pub shared: Arc<Mutex<Vec<u8>>>,
    private_lock: Arc<Mutex<u32>>,
}

pub fn take_rc(x: Rc<RefCell<u32>>) -> usize {
    let _ = x;
    0
}

pub trait Api {
    fn hidden(&self) -> Arc<Mutex<u32>>;
}

impl Api for Hub {
    fn hidden(&self) -> Arc<Mutex<u32>> {
        self.private_lock.clone()
    }
}
"#,
    );

    // 2. tangle positive between behavior structs ServiceA and ServiceB
    write_file(
        dir.path(),
        "src/tangle_a.rs",
        r#"use crate::tangle_b::ServiceB;
pub struct ServiceA;
impl ServiceA {
    pub fn call_b(&self, b: &ServiceB) { b.ping(); }
    pub fn pong(&self) {}
}
"#,
    );
    write_file(
        dir.path(),
        "src/tangle_b.rs",
        r#"use crate::tangle_a::ServiceA;
pub struct ServiceB;
impl ServiceB {
    pub fn call_a(&self, a: &ServiceA) { a.pong(); }
    pub fn ping(&self) {}
}
"#,
    );

    // 3. DTO and #[repr(C)] exemptions for field-leak and tangle
    write_file(
        dir.path(),
        "src/dto_exempt.rs",
        r#"#[derive(Serialize, Deserialize)]
pub struct UserDto {
    pub name: String,
}
impl UserDto {
    pub fn label(&self) -> &str { &self.name }
}

#[repr(C)]
pub struct FfiPacket {
    pub code: u32,
}
impl FfiPacket {
    pub fn reset(&mut self) { self.code = 0; }
}
"#,
    );

    // 4. field-leak + shared-state owner
    write_file(
        dir.path(),
        "src/leak_owner.rs",
        r#"use std::sync::atomic::{AtomicUsize, Ordering};
pub static GLOBAL_COUNTER: AtomicUsize = AtomicUsize::new(0);
pub struct Account {
    pub balance: i64,
}
impl Account {
    pub fn deposit(&mut self, amt: i64) {
        self.balance += amt;
        GLOBAL_COUNTER.fetch_add(1, Ordering::Relaxed);
    }
}
"#,
    );
    write_file(
        dir.path(),
        "src/leak_writer1.rs",
        r#"use std::sync::atomic::Ordering;
use crate::dto_exempt::{FfiPacket, UserDto};
use crate::leak_owner::{Account, GLOBAL_COUNTER};

pub fn mutate(acc: &mut Account, dto: &mut UserDto, pkt: &mut FfiPacket) {
    acc.balance = 10;
    dto.name = String::new();
    pkt.code = 42;
    GLOBAL_COUNTER.store(1, Ordering::Relaxed);
}
"#,
    );
    write_file(
        dir.path(),
        "src/leak_writer2.rs",
        r#"use std::sync::atomic::Ordering;
use crate::leak_owner::GLOBAL_COUNTER;
pub fn bump() {
    GLOBAL_COUNTER.fetch_add(1, Ordering::Relaxed);
}
"#,
    );

    // 5. shallow-module (3 forwarding pub fns + exempt trait impl)
    write_file(
        dir.path(),
        "src/target_ops.rs",
        r#"pub fn op_a(x: u32) -> u32 { x + 1 }
pub fn op_b(x: u32) -> u32 { x + 2 }
pub fn op_c(x: u32) -> u32 { x + 3 }
"#,
    );
    write_file(
        dir.path(),
        "src/shallow.rs",
        r#"use crate::target_ops::{op_a, op_b, op_c};
pub fn wrap_a(x: u32) -> u32 { op_a(x) }
pub fn wrap_b(x: u32) -> u32 { op_b(x) }
pub fn wrap_c(x: u32) -> u32 { op_c(x) }
"#,
    );

    // 6. wide-injection (10 behavior struct collaborators > 9; Copy structs ignored)
    write_file(
        dir.path(),
        "src/wide.rs",
        r#"pub struct S1; impl S1 { pub fn run(&self) {} }
pub struct S2; impl S2 { pub fn run(&self) {} }
pub struct S3; impl S3 { pub fn run(&self) {} }
pub struct S4; impl S4 { pub fn run(&self) {} }
pub struct S5; impl S5 { pub fn run(&self) {} }
pub struct S6; impl S6 { pub fn run(&self) {} }
pub struct S7; impl S7 { pub fn run(&self) {} }
pub struct S8; impl S8 { pub fn run(&self) {} }
pub struct S9; impl S9 { pub fn run(&self) {} }
pub struct S10; impl S10 { pub fn run(&self) {} }

pub struct Orchestrator {
    s1: S1, s2: S2, s3: S3, s4: S4, s5: S5,
    s6: S6, s7: S7, s8: S8, s9: S9, s10: S10,
}

#[derive(Copy, Clone)]
pub struct Flag(u8);
impl Flag { pub fn is_set(self) -> bool { self.0 != 0 } }

pub struct OptionsBag {
    f1: Flag, f2: Flag, f3: Flag, f4: Flag, f5: Flag,
    f6: Flag, f7: Flag, f8: Flag, f9: Flag, f10: Flag,
}
"#,
    );

    // 7. duplicate-type across dup_a.rs and dup_b.rs
    let dup_struct = r#"pub struct RecordShape {
    pub a: u32,
    pub b: String,
    pub c: bool,
    pub d: i64,
}
"#;
    write_file(dir.path(), "src/dup_a.rs", dup_struct);
    write_file(dir.path(), "src/dup_b.rs", dup_struct);

    let (_, outcome) = scan_rust(dir.path(), &Config::default());
    assert_eq!(outcome.exit_code, EXIT_FINDINGS);
    assert!(outcome.report.complete);

    let find = |rule: &str| -> Vec<_> {
        outcome
            .report
            .findings
            .iter()
            .filter(|f| f.rule == rule)
            .collect()
    };

    // rust/arc-mutex-leak: Hub.shared + take_rc = 2 sites (trait impl `hidden` & private field exempt)
    let leaks = find("rust/arc-mutex-leak");
    assert_eq!(leaks.len(), 1);
    assert_eq!(leaks[0].measure, 2);

    // tangle: ServiceA ~ ServiceB
    let tangles = find("tangle");
    assert_eq!(tangles.len(), 1);
    assert!(tangles[0].key.contains("ServiceA") && tangles[0].key.contains("ServiceB"));

    // field-leak: Account.balance flagged; UserDto.name and FfiPacket.code exempt!
    let fleaks = find("field-leak");
    assert_eq!(fleaks.len(), 1);
    assert_eq!(fleaks[0].key, "[rust] src/leak_owner.rs#Account.balance");
    assert_eq!(fleaks[0].measure, 1);

    // shared-state: GLOBAL_COUNTER written by leak_writer1 + leak_writer2 = 2 external files
    let shared = find("shared-state");
    assert_eq!(shared.len(), 1);
    assert_eq!(shared[0].key, "[rust] src/leak_owner.rs#GLOBAL_COUNTER");
    assert_eq!(shared[0].measure, 2);

    // shallow-module: src/shallow.rs has 3 forwards
    let shallow = find("shallow-module");
    assert_eq!(shallow.len(), 1);
    assert_eq!(shallow[0].key, "[rust] src/shallow.rs");
    assert_eq!(shallow[0].measure, 3);

    // wide-injection: Orchestrator flagged (10 collaborators); OptionsBag with Copy Flag exempt!
    let wide = find("wide-injection");
    assert_eq!(wide.len(), 1);
    assert_eq!(wide[0].key, "[rust] src/wide.rs#Orchestrator");
    assert_eq!(wide[0].measure, 10);

    // duplicate-type: RecordShape across dup_a & dup_b with shrinkable key
    let dups = find("duplicate-type");
    assert_eq!(dups.len(), 1);
    assert_eq!(dups[0].measure, 2);
    assert!(dups[0].key.starts_with("[rust] rules_crate#RecordShape#"));

    // GraphOnly skips all language rules while keeping graph complete.
    let mut g_model = Model::new(dir.path().to_path_buf());
    RustFrontend
        .collect(
            dir.path(),
            &Config::default(),
            &mut g_model,
            CollectMode::GraphOnly,
        )
        .unwrap();
    assert!(g_model.language_findings.is_empty());
    assert!(!g_model.edges.is_empty());

    // Deterministic JSON rendering across repeated scans.
    let (_, outcome2) = scan_rust(dir.path(), &Config::default());
    assert_eq!(render_json(&outcome.report), render_json(&outcome2.report));
}

#[test]
fn default_features_descendant_visibility_super_past_root_and_duplicate_shrink() {
    let dir = tempdir().unwrap();
    write_file(
        dir.path(),
        "Cargo.toml",
        r#"[package]
name = "vis-crate"
version = "0.1.0"
edition = "2024"

[features]
default = ["bundle"]
bundle = ["inner_feat"]
inner_feat = []
extra = []
"#,
    );
    write_file(
        dir.path(),
        "src/lib.rs",
        r#"mod parent;
mod types;
#[cfg(feature = "inner_feat")]
mod enabled_by_default;
#[cfg(feature = "extra")]
mod enabled_by_cli;
mod dup1;
mod dup2;
mod dup3;
"#,
    );
    write_file(dir.path(), "src/types.rs", "pub struct SharedCtx;\n");
    write_file(
        dir.path(),
        "src/parent.rs",
        r#"use crate::types::SharedCtx;
mod child;
use self::child as child_alias;
pub use self::child_alias::hello;
pub fn touch() -> SharedCtx { SharedCtx }
"#,
    );
    write_file(
        dir.path(),
        "src/parent/child.rs",
        r#"use super::SharedCtx;
pub fn hello() -> SharedCtx { SharedCtx }
"#,
    );
    write_file(
        dir.path(),
        "src/enabled_by_default.rs",
        "pub const OK: bool = true;\n",
    );
    write_file(
        dir.path(),
        "src/enabled_by_cli.rs",
        "pub const EXTRA: bool = true;\n",
    );
    let shape = "pub struct Item { pub a: u32, pub b: u32, pub c: u32, pub d: u32 }\n";
    write_file(dir.path(), "src/dup1.rs", shape);
    write_file(dir.path(), "src/dup2.rs", shape);
    write_file(dir.path(), "src/dup3.rs", shape);

    let (m_default, o_default) = scan_rust(dir.path(), &Config::default());
    assert!(o_default.report.complete);
    assert_eq!(o_default.report.unresolved_internal, 0);
    let paths: Vec<&str> = m_default
        .files
        .iter()
        .map(|f| f.rel_path.as_str())
        .collect();
    assert!(paths.contains(&"src/enabled_by_default.rs"));
    assert!(!paths.contains(&"src/enabled_by_cli.rs"));

    // Enabling `extra` via rust_features admits `enabled_by_cli.rs`.
    let extra_cfg = Config {
        rust_features: vec!["extra".to_string()],
        ..Config::default()
    };
    let (m_extra, o_extra) = scan_rust(dir.path(), &extra_cfg);
    assert!(o_extra.report.complete);
    assert!(
        m_extra
            .files
            .iter()
            .any(|f| f.rel_path == "src/enabled_by_cli.rs")
    );

    // `duplicate-type` key stays identical when shrinking from 3 copies to 2 copies.
    let dup_3 = o_default
        .report
        .findings
        .iter()
        .find(|f| f.rule == "duplicate-type")
        .unwrap();
    assert_eq!(dup_3.measure, 3);
    let key_3 = dup_3.key.clone();

    write_file(dir.path(), "src/dup3.rs", "pub struct Other;\n");
    let (_, o_shrunk) = scan_rust(dir.path(), &Config::default());
    let dup_2 = o_shrunk
        .report
        .findings
        .iter()
        .find(|f| f.rule == "duplicate-type")
        .unwrap();
    assert_eq!(dup_2.key, key_3);
    assert_eq!(dup_2.measure, 2);

    // `super::` walking past crate root fails closed with exit 2.
    write_file(dir.path(), "src/lib.rs", "use super::escaped;\n");
    let (_, o_super) = scan_rust(dir.path(), &Config::default());
    assert_eq!(o_super.exit_code, EXIT_ERROR);
    assert!(!o_super.report.complete);
    assert_eq!(o_super.report.unresolved_internal, 1);

    // Empty explicit `projects = []` fails closed with ScanError::Setup.
    let empty_cfg = Config {
        projects: Some(Vec::new()),
        ..Config::default()
    };
    let mut empty_model = Model::new(dir.path().to_path_buf());
    assert!(
        RustFrontend
            .collect(dir.path(), &empty_cfg, &mut empty_model, CollectMode::Full)
            .is_err()
    );
}

#[test]
fn workspace_admission_dangling_member_empty_explicit_and_implicit_path_dep() {
    // 1. Implicit local path dependency member of a root package workspace is admitted.
    let dir = tempdir().unwrap();
    write_file(
        dir.path(),
        "Cargo.toml",
        r#"[package]
name = "root-pkg"
version = "0.1.0"
edition = "2024"

[workspace]

[dependencies]
helper = { path = "helper" }
"#,
    );
    write_file(
        dir.path(),
        "src/lib.rs",
        "pub fn root_ok() -> u32 { helper::v() }\n",
    );
    write_file(
        dir.path(),
        "helper/Cargo.toml",
        "[package]\nname = \"helper\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
    );
    write_file(dir.path(), "helper/src/lib.rs", "pub fn v() -> u32 { 1 }\n");

    let cfg = Config {
        projects: Some(vec!["Cargo.toml".to_string()]),
        ..Config::default()
    };
    let (model, outcome) = scan_rust(dir.path(), &cfg);
    assert_eq!(outcome.exit_code, EXIT_CLEAN);
    assert!(
        model
            .files
            .iter()
            .any(|f| f.rel_path == "helper/src/lib.rs")
    );

    // 2. Explicit list containing one good package and one package with no targets fails closed.
    write_file(
        dir.path(),
        "empty_pkg/Cargo.toml",
        "[package]\nname = \"empty-pkg\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
    );
    let empty_member_cfg = Config {
        projects: Some(vec![
            "helper/Cargo.toml".to_string(),
            "empty_pkg/Cargo.toml".to_string(),
        ]),
        ..Config::default()
    };
    let mut m_empty = Model::new(dir.path().to_path_buf());
    assert!(
        RustFrontend
            .collect(
                dir.path(),
                &empty_member_cfg,
                &mut m_empty,
                CollectMode::Full
            )
            .is_err()
    );

    // 3. Glob workspace member with a dangling Cargo.toml symlink fails closed.
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let ws_dir = tempdir().unwrap();
        write_file(
            ws_dir.path(),
            "Cargo.toml",
            "[workspace]\nmembers = [\"crates/*\"]\n",
        );
        write_file(
            ws_dir.path(),
            "crates/good/Cargo.toml",
            "[package]\nname = \"good\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
        );
        write_file(ws_dir.path(), "crates/good/src/lib.rs", "pub fn ok() {}\n");
        fs::create_dir_all(ws_dir.path().join("crates/broken")).unwrap();
        symlink(
            ws_dir.path().join("crates/broken/nonexistent.toml"),
            ws_dir.path().join("crates/broken/Cargo.toml"),
        )
        .unwrap();

        let ws_cfg = Config {
            projects: Some(vec!["Cargo.toml".to_string()]),
            ..Config::default()
        };
        let mut m_ws = Model::new(ws_dir.path().to_path_buf());
        assert!(
            RustFrontend
                .collect(ws_dir.path(), &ws_cfg, &mut m_ws, CollectMode::Full)
                .is_err()
        );
    }
}

#[test]
fn cfg_profile_validation_atomics_transitive_features_and_effective_attrs() {
    let dir = tempdir().unwrap();
    write_file(
        dir.path(),
        "Cargo.toml",
        r#"[package]
name = "cfg-edge"
version = "0.1.0"
edition = "2024"

[features]
parent_feat = ["child_feat"]
child_feat = []
"#,
    );
    write_file(
        dir.path(),
        "src/lib.rs",
        r#"#[cfg(target_has_atomic = "ptr")]
pub mod atomic_mod;

#[cfg(feature = "child_feat")]
pub mod child_feat_mod;

#[cfg_attr(unix, cfg(test))]
mod unix_test_only;

#[cfg_attr(unix, cfg_attr(target_arch = "x86_64", path = "nested_target.rs"))]
pub mod nested_mod;

pub mod inner_test_file;
pub mod attr_owner;
pub mod attr_writer;

pub struct FieldHolder {
    #[cfg(windows)]
    pub win_only: crate::missing_win_mod::WinType,
    pub ok: u32,
}

pub enum PartialEnum {
    A,
    B,
    C,
    #[cfg(windows)]
    D,
}
"#,
    );
    write_file(
        dir.path(),
        "src/atomic_mod.rs",
        "pub const HAS_PTR: bool = true;\n",
    );
    write_file(
        dir.path(),
        "src/child_feat_mod.rs",
        "pub const CHILD: bool = true;\n",
    );
    write_file(
        dir.path(),
        "src/nested_target.rs",
        "pub const NESTED: u32 = 1;\n",
    );
    write_file(
        dir.path(),
        "src/inner_test_file.rs",
        "#![cfg(test)]\nuse crate::attr_owner::Account;\npub fn test_mutate(a: &mut Account) { a.bal = 1; }\n",
    );
    write_file(
        dir.path(),
        "src/attr_owner.rs",
        r#"#[cfg_attr(unix, repr(C))]
pub struct CAbi {
    pub code: u32,
}
impl CAbi {
    pub fn reset(&mut self) { self.code = 0; }
}
pub struct Account {
    pub bal: u32,
}
impl Account {
    pub fn inc(&mut self) { self.bal += 1; }
}
"#,
    );
    write_file(
        dir.path(),
        "src/attr_writer.rs",
        r#"use crate::attr_owner::{Account, CAbi};
pub fn touch(c: &mut CAbi, a: &mut Account) {
    c.code = 7;
    #[cfg(test)]
    {
        a.bal = 99;
    }
    let _ = a;
}
pub enum PartialEnum {
    A,
    B,
    C,
    #[cfg(windows)]
    D,
}
"#,
    );

    // 1. Unsupported target triple fails closed.
    let bad_target = Config {
        rust_target: Some("fake-vendor-os".to_string()),
        ..Config::default()
    };
    let mut m_bad = Model::new(dir.path().to_path_buf());
    assert!(
        RustFrontend
            .collect(dir.path(), &bad_target, &mut m_bad, CollectMode::Full)
            .is_err()
    );

    // 2. `--rust-cfg test` contradicts production profile and fails closed.
    let bad_cfg = Config {
        rust_cfgs: vec!["test".to_string()],
        ..Config::default()
    };
    let mut m_test = Model::new(dir.path().to_path_buf());
    assert!(
        RustFrontend
            .collect(dir.path(), &bad_cfg, &mut m_test, CollectMode::Full)
            .is_err()
    );

    // 3. Valid production scan with `parent_feat` expands `child_feat`, admits `target_has_atomic = "ptr"`,
    //    applies nested `cfg_attr`, skips `#![cfg(test)]` & test-only blocks & inactive fields/variants,
    //    and honors `#[cfg_attr(unix, repr(C))]`.
    let ok_cfg = Config {
        rust_features: vec!["parent_feat".to_string()],
        ..Config::default()
    };
    let (model, outcome) = scan_rust(dir.path(), &ok_cfg);
    assert_eq!(
        outcome.exit_code, EXIT_CLEAN,
        "findings={:?}",
        outcome.report.findings
    );
    assert!(outcome.report.complete);
    let paths: Vec<&str> = model.files.iter().map(|f| f.rel_path.as_str()).collect();
    assert!(paths.contains(&"src/atomic_mod.rs"));
    assert!(paths.contains(&"src/child_feat_mod.rs"));
    assert!(paths.contains(&"src/nested_target.rs"));
    assert!(!paths.contains(&"src/inner_test_file.rs"));
}

#[test]
fn strict_path_resolution_cycle_guard_lexical_symlinks_and_ignore() {
    // 1. Nonexistent `#[path = "vendor/missing.rs"]` (not ignored) MUST fail closed.
    let dir1 = tempdir().unwrap();
    write_file(
        dir1.path(),
        "Cargo.toml",
        "[package]\nname = \"v-strict\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
    );
    write_file(
        dir1.path(),
        "src/lib.rs",
        "#[path = \"vendor/missing.rs\"]\nmod missing;\n",
    );
    let (_, o1) = scan_rust(dir1.path(), &Config::default());
    assert_eq!(o1.exit_code, EXIT_ERROR);
    assert!(!o1.report.complete);

    // 2. Circular `#[path = "a.rs"] mod again;` fails closed without infinite growth.
    let dir2 = tempdir().unwrap();
    write_file(
        dir2.path(),
        "Cargo.toml",
        "[package]\nname = \"circ\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
    );
    write_file(dir2.path(), "src/lib.rs", "mod a;\n");
    write_file(dir2.path(), "src/a.rs", "#[path = \"a.rs\"]\nmod again;\n");
    let (_, o2) = scan_rust(dir2.path(), &Config::default());
    assert_eq!(o2.exit_code, EXIT_ERROR);
    assert!(!o2.report.complete);
    assert!(o2.report.unresolved_imports[0].reason.contains("circular"));

    // 3. Configured `ignore = ["src/skip.rs"]` excludes `mod skip;`.
    let dir3 = tempdir().unwrap();
    write_file(
        dir3.path(),
        "Cargo.toml",
        "[package]\nname = \"ign\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
    );
    write_file(
        dir3.path(),
        "src/lib.rs",
        "mod skip;\npub fn f() { skip::go(); }\n",
    );
    write_file(dir3.path(), "src/skip.rs", "pub fn go() {}\n");
    let ign_cfg = Config {
        ignore: vec!["src/skip.rs".to_string()],
        ..Config::default()
    };
    let (m3, o3) = scan_rust(dir3.path(), &ign_cfg);
    assert_eq!(o3.exit_code, EXIT_CLEAN);
    assert!(!m3.files.iter().any(|f| f.rel_path == "src/skip.rs"));

    // 4. Symlinked module file resolves child relative to lexical path, not canonical target.
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let dir4 = tempdir().unwrap();
        write_file(
            dir4.path(),
            "Cargo.toml",
            "[package]\nname = \"sym-mod\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
        );
        write_file(dir4.path(), "src/lib.rs", "pub mod linked;\n");
        write_file(dir4.path(), "shared/real_linked.rs", "pub mod child;\n");
        write_file(
            dir4.path(),
            "src/linked/child.rs",
            "pub fn ok() -> u32 { 1 }\n",
        );
        symlink(
            dir4.path().join("shared/real_linked.rs"),
            dir4.path().join("src/linked.rs"),
        )
        .unwrap();
        let (_, o4) = scan_rust(dir4.path(), &Config::default());
        assert_eq!(o4.exit_code, EXIT_CLEAN);
        assert!(o4.report.complete);
    }
}

#[test]
fn qualified_path_fail_closed_scoped_include_long_reexport_chain_and_glob_scc() {
    // 1. Broken qualified path `crate::missing::g()` fails closed.
    let d1 = tempdir().unwrap();
    write_file(
        d1.path(),
        "Cargo.toml",
        "[package]\nname = \"q1\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
    );
    write_file(
        d1.path(),
        "src/lib.rs",
        "pub fn f() { crate::missing::g(); }\n",
    );
    let (_, o1) = scan_rust(d1.path(), &Config::default());
    assert_eq!(o1.exit_code, EXIT_ERROR);
    assert!(!o1.report.complete);

    // 2. Function-body `include!("expr.txt")` does NOT relax module-level `use crate::does_not_exist;`.
    let d2 = tempdir().unwrap();
    write_file(
        d2.path(),
        "Cargo.toml",
        "[package]\nname = \"q2\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
    );
    write_file(
        d2.path(),
        "src/lib.rs",
        "mod sub;\nuse crate::sub::does_not_exist;\npub fn f() { let _ = does_not_exist; }\n",
    );
    write_file(
        d2.path(),
        "src/sub.rs",
        "pub fn val() -> u32 { include!(\"expr.txt\") }\n",
    );
    let (_, o2) = scan_rust(d2.path(), &Config::default());
    assert_eq!(o2.exit_code, EXIT_ERROR);
    assert_eq!(o2.report.opaque_includes, 1);
    assert!(!o2.report.complete);

    // 3. 8-hop `pub use` chain resolves cleanly + glob-imported child module catches real SCC
    //    + block-local `use` does not clobber module binding.
    let d3 = tempdir().unwrap();
    write_file(
        d3.path(),
        "Cargo.toml",
        "[package]\nname = \"q3\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
    );
    write_file(
        d3.path(),
        "src/lib.rs",
        "mod h1; mod h2; mod h3; mod h4; mod h5; mod h6; mod h7; mod h8; mod leaf;\nmod a; mod b;\npub use h1::VAL;\n",
    );
    write_file(d3.path(), "src/leaf.rs", "pub const VAL: u32 = 42;\n");
    write_file(d3.path(), "src/h8.rs", "pub use crate::leaf::VAL;\n");
    write_file(d3.path(), "src/h7.rs", "pub use crate::h8::VAL;\n");
    write_file(d3.path(), "src/h6.rs", "pub use crate::h7::VAL;\n");
    write_file(d3.path(), "src/h5.rs", "pub use crate::h6::VAL;\n");
    write_file(d3.path(), "src/h4.rs", "pub use crate::h5::VAL;\n");
    write_file(d3.path(), "src/h3.rs", "pub use crate::h4::VAL;\n");
    write_file(d3.path(), "src/h2.rs", "pub use crate::h3::VAL;\n");
    write_file(d3.path(), "src/h1.rs", "pub use crate::h2::VAL;\n");
    write_file(
        d3.path(),
        "src/a.rs",
        r#"use crate::b::*;
pub fn f() -> u32 {
    {
        use crate::h1 as b;
        let _ = b::VAL;
    }
    child::g()
}
"#,
    );
    write_file(d3.path(), "src/b.rs", "pub mod child;\n");
    write_file(
        d3.path(),
        "src/b/child.rs",
        "pub fn g() -> u32 { crate::a::f() }\n",
    );

    let (_, o3) = scan_rust(d3.path(), &Config::default());
    assert_eq!(o3.exit_code, EXIT_FINDINGS);
    assert!(o3.report.complete);
    assert_eq!(o3.report.unresolved_internal, 0);
    assert!(
        o3.report.findings.iter().any(|f| f.rule == "module-cycle"
            && f.key.contains("crate::a")
            && f.key.contains("crate::b::child")),
        "expected cycle between crate::a and crate::b::child, got {:?}",
        o3.report.findings
    );
}

#[test]
fn multi_target_measure_preservation_package_isolation_tuples_and_behavior_rules() {
    // 1. Two unrelated packages both named `fixture` do NOT trigger same-crate `duplicate-type`.
    let dup_dir = tempdir().unwrap();
    let shape = "pub struct Same(pub u32, pub String, pub bool, pub i64);\n";
    write_file(
        dup_dir.path(),
        "pkg_a/Cargo.toml",
        "[package]\nname = \"fixture\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
    );
    write_file(dup_dir.path(), "pkg_a/src/lib.rs", shape);
    write_file(
        dup_dir.path(),
        "pkg_b/Cargo.toml",
        "[package]\nname = \"fixture\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
    );
    write_file(dup_dir.path(), "pkg_b/src/lib.rs", shape);
    let (_, o_dup) = scan_rust(dup_dir.path(), &Config::default());
    assert_eq!(o_dup.exit_code, EXIT_CLEAN);

    // 2. Multi-target shared-state preserves max measure (lib=3 beats bin=2),
    //    tuple lock leaks + renamed imports + local Arc/Mutex negative,
    //    tuple duplicate-type, manual `impl Copy`, pure static wiring tangle exemption,
    //    local lock-guard mutation, and per-type split impl shallow-module ratio.
    let dir = tempdir().unwrap();
    write_file(
        dir.path(),
        "Cargo.toml",
        r#"[package]
name = "deep-rules"
version = "0.1.0"
edition = "2024"

[lib]
path = "src/lib.rs"

[[bin]]
name = "aaa-narrow"
path = "src/bin_main.rs"
"#,
    );
    write_file(
        dir.path(),
        "src/lib.rs",
        "pub mod state; pub mod w1; pub mod w2; pub mod w3; pub mod locks; pub mod wiring_a; pub mod wiring_b; pub mod split_impl; pub mod ops; pub mod copy_wide; pub mod tup1; pub mod tup2;\n",
    );
    write_file(
        dir.path(),
        "src/bin_main.rs",
        "mod state; mod w1; mod w2;\nfn main() { w1::inc(); w2::inc(); }\n",
    );
    write_file(
        dir.path(),
        "src/state.rs",
        "use std::sync::Mutex;\npub static STATE: Mutex<u32> = Mutex::new(0);\n",
    );
    let guard_writer =
        "use crate::state::STATE;\npub fn inc() { let mut g = STATE.lock().unwrap(); *g += 1; }\n";
    write_file(dir.path(), "src/w1.rs", guard_writer);
    write_file(dir.path(), "src/w2.rs", guard_writer);
    write_file(dir.path(), "src/w3.rs", guard_writer);

    // Tuple struct lock leak + renamed Arc/Mutex + local non-std Arc/Mutex (must NOT flag local!)
    write_file(
        dir.path(),
        "src/locks.rs",
        r#"use std::sync::{Arc as Shared, Mutex as Lock};
pub struct TupleLeak(pub Shared<Lock<u8>>);

pub mod fake_local {
    pub struct Arc<T>(pub T);
    pub struct Mutex<T>(pub T);
    pub struct NotALeak(pub Arc<Mutex<u8>>);
}
"#,
    );

    // Pure static construction wiring A::make() -> B { B::new(Self) } must NOT tangle
    write_file(
        dir.path(),
        "src/wiring_a.rs",
        r#"use crate::wiring_b::B;
pub struct A;
impl A {
    pub fn make() -> B { B::new(Self) }
    pub fn work(&self) {}
}
"#,
    );
    write_file(
        dir.path(),
        "src/wiring_b.rs",
        r#"use crate::wiring_a::A;
pub struct B { a: A }
impl B {
    pub fn new(a: A) -> Self { Self { a } }
    pub fn run(&self) { self.a.work(); }
}
"#,
    );

    // Split inherent impl blocks: 3 forwards + 8 non-forwards = 3/11 < 50% -> NOT shallow-module
    write_file(
        dir.path(),
        "src/ops.rs",
        "pub fn f1(x: u32) -> u32 { x }\npub fn f2(x: u32) -> u32 { x }\npub fn f3(x: u32) -> u32 { x }\n",
    );
    write_file(
        dir.path(),
        "src/split_impl.rs",
        r#"use crate::ops::{f1, f2, f3};
pub struct Facade;
impl Facade {
    pub fn a(&self, x: u32) -> u32 { f1(x) }
    pub fn b(&self, x: u32) -> u32 { f2(x) }
    pub fn c(&self, x: u32) -> u32 { f3(x) }
}
impl Facade {
    pub fn n1(&self) -> u32 { 1 }
    pub fn n2(&self) -> u32 { 2 }
    pub fn n3(&self) -> u32 { 3 }
    pub fn n4(&self) -> u32 { 4 }
    pub fn n5(&self) -> u32 { 5 }
    pub fn n6(&self) -> u32 { 6 }
    pub fn n7(&self) -> u32 { 7 }
    pub fn n8(&self) -> u32 { 8 }
}
"#,
    );

    // Manual `impl Copy` exempt from `wide-injection`
    write_file(
        dir.path(),
        "src/copy_wide.rs",
        r#"pub struct ManualCopy(u8);
impl Clone for ManualCopy { fn clone(&self) -> Self { *self } }
impl Copy for ManualCopy {}
impl ManualCopy { pub fn v(self) -> u8 { self.0 } }
pub struct Bag {
    a: ManualCopy, b: ManualCopy, c: ManualCopy, d: ManualCopy, e: ManualCopy,
    f: ManualCopy, g: ManualCopy, h: ManualCopy, i: ManualCopy, j: ManualCopy,
}
"#,
    );

    // Identical 4-field tuple structs flagged by `duplicate-type`
    write_file(dir.path(), "src/tup1.rs", shape);
    write_file(dir.path(), "src/tup2.rs", shape);

    let (_, outcome) = scan_rust(dir.path(), &Config::default());
    assert!(outcome.report.complete);
    let find = |rule: &str| -> Vec<_> {
        outcome
            .report
            .findings
            .iter()
            .filter(|f| f.rule == rule)
            .collect()
    };

    // shared-state via guard binding preserves lib's 3-writer measure (not bin's 2)
    let shared = find("shared-state");
    assert_eq!(shared.len(), 1);
    assert_eq!(shared[0].measure, 3);

    // rust/arc-mutex-leak flags TupleLeak (1 site) and ignores local fake Arc<Mutex>
    let leaks = find("rust/arc-mutex-leak");
    assert_eq!(leaks.len(), 1);
    assert_eq!(leaks[0].measure, 1);

    // duplicate-type flags 4-field tuple struct Same
    let dups = find("duplicate-type");
    assert_eq!(dups.len(), 1);
    assert_eq!(dups[0].measure, 2);

    // Pure static wiring, split impl < 50%, and manual Copy are all exempt!
    assert!(
        find("tangle").is_empty(),
        "pure static wiring must not tangle"
    );
    assert!(
        find("shallow-module").is_empty(),
        "split impl 3/11 must not trigger shallow-module"
    );
    assert!(
        find("wide-injection").is_empty(),
        "manual impl Copy must not trigger wide-injection"
    );
}

#[test]
fn round2_workspace_missing_glob_member_and_inherited_workspace_dep() {
    // 1. Glob-matched workspace member dir without Cargo.toml fails closed unless excluded.
    let missing_glob = tempdir().unwrap();
    write_files(
        missing_glob.path(),
        &[
            ("Cargo.toml", "[workspace]\nmembers = [\"crates/*\"]\n"),
            (
                "crates/good/Cargo.toml",
                "[package]\nname = \"good\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            ("crates/good/src/lib.rs", "pub fn ok() -> u32 { 1 }\n"),
            ("crates/orphan/README.md", "no manifest here\n"),
        ],
    );
    let err = run_rust(missing_glob.path(), &Config::default()).unwrap_err();
    assert!(
        err.contains("missing Cargo.toml"),
        "expected missing Cargo.toml error for glob member, got: {err}"
    );

    // Adding orphan to `[workspace] exclude` makes it scan cleanly.
    write_files(
        missing_glob.path(),
        &[(
            "Cargo.toml",
            "[workspace]\nmembers = [\"crates/*\"]\nexclude = [\"crates/orphan\"]\n",
        )],
    );
    let (_m_ok, out_ok) = run_rust(missing_glob.path(), &Config::default()).unwrap();
    assert_eq!(out_ok.exit_code, EXIT_CLEAN);
    assert_eq!(out_ok.report.files, 1);

    // 2. Root package + `[workspace.dependencies]` path dep opted in via `member.workspace = true`.
    let inherited = tempdir().unwrap();
    write_files(
        inherited.path(),
        &[
            (
                "Cargo.toml",
                r#"[package]
name = "root-pkg"
version = "0.1.0"
edition = "2024"

[workspace]

[workspace.dependencies]
member = { path = "member" }

[dependencies]
member.workspace = true
"#,
            ),
            ("src/lib.rs", "pub fn root_fn() -> u32 { 1 }\n"),
            (
                "member/Cargo.toml",
                "[package]\nname = \"member\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            ("member/src/lib.rs", "pub fn member_fn() -> u32 { 2 }\n"),
        ],
    );
    let cfg = Config {
        projects: Some(vec!["Cargo.toml".to_string()]),
        ..Config::default()
    };
    let (_m_inh, out_inh) = run_rust(inherited.path(), &cfg).unwrap();
    assert_eq!(out_inh.exit_code, EXIT_CLEAN);
    assert_eq!(
        out_inh.report.files, 2,
        "inherited workspace.dependencies path dep must be admitted: {:?}",
        out_inh.report
    );
}

#[test]
fn round2_cfg_profiles_contradictory_flags_deep_cfg_attr_and_active_boundaries() {
    // 1. Default x86_64-unknown-linux-gnu exposes target_feature = "sse2";
    //    x86_64-pc-windows-msvc exposes target_has_atomic = "128";
    //    aarch64-apple-ios-sim exposes target_env = "sim".
    let dir = tempdir().unwrap();
    write_files(
        dir.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"cfg-check\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            (
                "src/lib.rs",
                r#"#[cfg(target_feature = "sse2")]
mod sse_only;

#[cfg(target_has_atomic = "128")]
mod atomic128_only;

#[cfg(target_env = "sim")]
mod ios_sim_only;

// Nine nested cfg_attr(unix, ...) around cfg(test) must omit `never_exists`.
#[cfg_attr(unix, cfg_attr(unix, cfg_attr(unix, cfg_attr(unix, cfg_attr(unix, cfg_attr(unix, cfg_attr(unix, cfg_attr(unix, cfg_attr(unix, cfg(test))))))))))]
mod never_exists;

pub trait Api {
    #[cfg(windows)]
    fn win_only(_: crate::missing::Missing);
    fn ok(&self) -> u32;
}

pub fn pick(x: u32) -> u32 {
    match x {
        #[cfg(windows)]
        0 => crate::missing::g(),
        _ => 1,
    }
}
"#,
            ),
            ("src/sse_only.rs", "pub fn s() -> u32 { 1 }\n"),
            ("src/atomic128_only.rs", "pub fn a() -> u32 { 2 }\n"),
            ("src/ios_sim_only.rs", "pub fn i() -> u32 { 3 }\n"),
        ],
    );

    // Default Linux profile admits lib.rs + sse_only.rs (2 files) and skips inactive trait/match/9-deep cfg_attr.
    let (_m_lin, out_lin) = run_rust(dir.path(), &Config::default()).unwrap();
    assert_eq!(out_lin.exit_code, EXIT_CLEAN);
    assert_eq!(out_lin.report.files, 2);

    // Windows x86_64 MSVC profile exposes both sse2 and target_has_atomic = "128" (3 files).
    let win_cfg = Config {
        rust_target: Some("x86_64-pc-windows-msvc".to_string()),
        ..Config::default()
    };
    let win_dir = tempdir().unwrap();
    write_files(
        win_dir.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"win-check\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            (
                "src/lib.rs",
                "#[cfg(all(target_feature = \"sse2\", target_has_atomic = \"128\"))]\nmod both;\n",
            ),
            ("src/both.rs", "pub fn ok() -> u32 { 1 }\n"),
        ],
    );
    let (_m_win, out_win) = run_rust(win_dir.path(), &win_cfg).unwrap();
    assert_eq!(out_win.exit_code, EXIT_CLEAN);
    assert_eq!(out_win.report.files, 2);

    // aarch64-apple-ios-sim exposes target_env = "sim".
    let sim_cfg = Config {
        rust_target: Some("aarch64-apple-ios-sim".to_string()),
        ..Config::default()
    };
    let sim_dir = tempdir().unwrap();
    write_files(
        sim_dir.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"sim-check\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            (
                "src/lib.rs",
                "#[cfg(all(target_env = \"sim\", target_abi = \"sim\"))]\nmod sim;\n",
            ),
            ("src/sim.rs", "pub fn ok() -> u32 { 1 }\n"),
        ],
    );
    let (_m_sim, out_sim) = run_rust(sim_dir.path(), &sim_cfg).unwrap();
    assert_eq!(out_sim.exit_code, EXIT_CLEAN);
    assert_eq!(out_sim.report.files, 2);

    // Contradictory `--rust-cfg windows` and `--rust-cfg target_os=windows` on Linux fail closed.
    let bad_flag = Config {
        rust_cfgs: vec!["windows".to_string()],
        ..Config::default()
    };
    assert!(run_rust(dir.path(), &bad_flag).is_err());
    let bad_os = Config {
        rust_cfgs: vec!["target_os=windows".to_string()],
        ..Config::default()
    };
    assert!(run_rust(dir.path(), &bad_os).is_err());

    // Function-body `#[cfg(test)] { ... }` block is excluded from `long-file` line count.
    let long_dir = tempdir().unwrap();
    let mut body = String::from("pub fn main_logic() -> u32 {\n    #[cfg(test)]\n    {\n");
    for i in 0..40 {
        body.push_str(&format!("        let _v{i} = {i};\n"));
    }
    body.push_str("    }\n    1\n}\n");
    write_files(
        long_dir.path(),
        &[
            ("structure-lint.toml", "[rules.\"long-file\"]\nmax = 20\n"),
            (
                "Cargo.toml",
                "[package]\nname = \"long-block\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            ("src/lib.rs", &body),
        ],
    );
    let long_cfg = Config::load(long_dir.path()).unwrap();
    let (_m_long, out_long) = run_rust(long_dir.path(), &long_cfg).unwrap();
    assert_eq!(
        out_long.exit_code, EXIT_CLEAN,
        "function-body #[cfg(test)] block must be excluded from long-file: {:?}",
        out_long.report.findings
    );
}

#[test]
fn round2_uncollapsed_paths_ignored_root_strict_alias_long_chain_and_block_shadowing() {
    // 1. `#[path = "absent/../actual.rs"]` fails closed; `link/../actual.rs` follows symlink target parent.
    let absent_dir = tempdir().unwrap();
    write_files(
        absent_dir.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"absent-path\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            ("src/lib.rs", "#[path = \"absent/../actual.rs\"]\nmod m;\n"),
            ("src/actual.rs", "pub fn ok() -> u32 { 1 }\n"),
        ],
    );
    let (_m_ab, out_ab) = run_rust(absent_dir.path(), &Config::default()).unwrap();
    assert_eq!(out_ab.exit_code, EXIT_ERROR);
    assert!(!out_ab.report.complete);

    #[cfg(unix)]
    {
        let sym_dir = tempdir().unwrap();
        write_files(
            sym_dir.path(),
            &[
                (
                    "Cargo.toml",
                    "[package]\nname = \"sym-parent\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
                ),
                ("src/lib.rs", "#[path = \"link/../actual.rs\"]\nmod m;\n"),
                ("src/other/actual.rs", "pub fn ok() -> u32 { 1 }\n"),
                ("src/other/nested/keep.txt", "keep\n"),
            ],
        );
        std::os::unix::fs::symlink(
            sym_dir.path().join("src/other/nested"),
            sym_dir.path().join("src/link"),
        )
        .unwrap();
        let (_m_sym, out_sym) = run_rust(sym_dir.path(), &Config::default()).unwrap();
        assert_eq!(out_sym.exit_code, EXIT_CLEAN);
        assert_eq!(out_sym.report.files, 2);
    }

    // 2. Ignoring sole crate root `src/lib.rs` yields zero admitted files (exit 2).
    let ign_dir = tempdir().unwrap();
    write_files(
        ign_dir.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"ign-root\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            ("src/lib.rs", "pub fn ok() -> u32 { 1 }\n"),
        ],
    );
    let ign_cfg = Config {
        ignore: vec!["src/lib.rs".to_string()],
        ..Config::default()
    };
    let (_m_ign, out_ign) = run_rust(ign_dir.path(), &ign_cfg).unwrap();
    assert_eq!(out_ign.exit_code, EXIT_ERROR);
    assert_eq!(out_ign.report.files, 0);

    // 3. First-party module alias `use crate::a as x; x::missing();` fails closed.
    let alias_missing = tempdir().unwrap();
    write_files(
        alias_missing.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"alias-miss\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            (
                "src/lib.rs",
                "mod a;\nuse crate::a as x;\npub fn f() { x::missing(); }\n",
            ),
            ("src/a.rs", "pub fn real() {}\n"),
        ],
    );
    let (_m_am, out_am) = run_rust(alias_missing.path(), &Config::default()).unwrap();
    assert_eq!(out_am.exit_code, EXIT_ERROR);
    assert!(!out_am.report.complete);

    // 4. Reverse-ordered 20-step `pub use self::` chain in 2 modules converges cleanly.
    let chain_dir = tempdir().unwrap();
    let mut chain_lib = String::from("mod leaf;\n");
    for i in (1..=20).rev() {
        chain_lib.push_str(&format!("pub use self::s{i} as s{};\n", i + 1));
    }
    chain_lib.push_str("pub use self::leaf::target as s1;\n");
    chain_lib.push_str("pub fn run() { self::s21(); }\n");
    write_files(
        chain_dir.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"long-chain\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            ("src/lib.rs", &chain_lib),
            ("src/leaf.rs", "pub fn target() {}\n"),
        ],
    );
    let (_m_ch, out_ch) = run_rust(chain_dir.path(), &Config::default()).unwrap();
    assert_eq!(out_ch.exit_code, EXIT_CLEAN);
    assert!(out_ch.report.complete);

    // 5. Block-local `use crate::c as x;` shadows module-level `use crate::b as x;` without false SCC.
    let shadow_dir = tempdir().unwrap();
    write_files(
        shadow_dir.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"block-shadow\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            ("src/lib.rs", "pub mod a;\npub mod b;\npub mod c;\n"),
            (
                "src/a.rs",
                r#"#[allow(unused_imports)]
use crate::b as x;

pub fn entry() {
    use crate::c as x;
    x::child::g();
}

pub fn ping() {}
"#,
            ),
            (
                "src/b.rs",
                "pub mod child { pub fn g() { crate::a::ping(); } }\n",
            ),
            ("src/c.rs", "pub mod child { pub fn g() {} }\n"),
        ],
    );
    let (_m_sh, out_sh) = run_rust(shadow_dir.path(), &Config::default()).unwrap();
    assert!(out_sh.report.complete);
    let cycles: Vec<&str> = out_sh
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "module-cycle")
        .map(|f| f.key.as_str())
        .collect();
    assert!(
        cycles.is_empty(),
        "block-local alias shadowing must not create false SCC with b::child: {cycles:?}"
    );
}

#[test]
fn round2_behavior_negatives_copy_resolution_struct_literal_tangle_guards_and_cross_file_impls() {
    let dir = tempdir().unwrap();
    write_files(
        dir.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"neg-rules\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            (
                "src/lib.rs",
                r#"pub mod deps;
pub mod local_copy;
pub mod real_copy;
pub mod tangle_a;
pub mod tangle_b;
pub mod state;
pub mod writer1;
pub mod writer2;
pub mod split_wrapper;
pub mod split_extra;
"#,
            ),
            (
                "src/deps.rs",
                r#"pub trait D0 {} pub trait D1 {} pub trait D2 {} pub trait D3 {} pub trait D4 {}
pub trait D5 {} pub trait D6 {} pub trait D7 {} pub trait D8 {} pub trait D9 {}
pub struct Backend;
impl Backend {
    pub fn a(&self) -> u32 { 1 }
    pub fn b(&self) -> u32 { 2 }
    pub fn c(&self) -> u32 { 3 }
}
"#,
            ),
            // Local unrelated `trait Copy {}` on collaborator structs must NOT suppress wide-injection.
            (
                "src/local_copy.rs",
                r#"pub trait Copy {}
pub struct C0; impl C0 { pub fn f(&self) {} } impl Copy for C0 {}
pub struct C1; impl C1 { pub fn f(&self) {} } impl Copy for C1 {}
pub struct C2; impl C2 { pub fn f(&self) {} } impl Copy for C2 {}
pub struct C3; impl C3 { pub fn f(&self) {} } impl Copy for C3 {}
pub struct C4; impl C4 { pub fn f(&self) {} } impl Copy for C4 {}
pub struct C5; impl C5 { pub fn f(&self) {} } impl Copy for C5 {}
pub struct C6; impl C6 { pub fn f(&self) {} } impl Copy for C6 {}
pub struct C7; impl C7 { pub fn f(&self) {} } impl Copy for C7 {}
pub struct C8; impl C8 { pub fn f(&self) {} } impl Copy for C8 {}
pub struct C9; impl C9 { pub fn f(&self) {} } impl Copy for C9 {}
pub struct FakeCopyConsumer {
    pub c0: C0, pub c1: C1, pub c2: C2, pub c3: C3, pub c4: C4,
    pub c5: C5, pub c6: C6, pub c7: C7, pub c8: C8, pub c9: C9,
}
"#,
            ),
            // Aliased `use core::marker::Copy as RealCopy;` on collaborator structs MUST suppress wide-injection.
            (
                "src/real_copy.rs",
                r#"use core::marker::Copy as RealCopy;
#[derive(Clone)] pub struct R0; impl R0 { pub fn f(&self) {} } impl RealCopy for R0 {}
#[derive(Clone)] pub struct R1; impl R1 { pub fn f(&self) {} } impl RealCopy for R1 {}
#[derive(Clone)] pub struct R2; impl R2 { pub fn f(&self) {} } impl RealCopy for R2 {}
#[derive(Clone)] pub struct R3; impl R3 { pub fn f(&self) {} } impl RealCopy for R3 {}
#[derive(Clone)] pub struct R4; impl R4 { pub fn f(&self) {} } impl RealCopy for R4 {}
#[derive(Clone)] pub struct R5; impl R5 { pub fn f(&self) {} } impl RealCopy for R5 {}
#[derive(Clone)] pub struct R6; impl R6 { pub fn f(&self) {} } impl RealCopy for R6 {}
#[derive(Clone)] pub struct R7; impl R7 { pub fn f(&self) {} } impl RealCopy for R7 {}
#[derive(Clone)] pub struct R8; impl R8 { pub fn f(&self) {} } impl RealCopy for R8 {}
#[derive(Clone)] pub struct R9; impl R9 { pub fn f(&self) {} } impl RealCopy for R9 {}
pub struct TrueCopyConsumer {
    pub r0: R0, pub r1: R1, pub r2: R2, pub r3: R3, pub r4: R4,
    pub r5: R5, pub r6: R6, pub r7: R7, pub r8: R8, pub r9: R9,
}
"#,
            ),
            // Struct literal containing a behavior call `B { n: B::read() }` is NOT pure wiring -> must tangle!
            (
                "src/tangle_a.rs",
                r#"use crate::tangle_b::B;
pub struct A { pub n: u32 }
impl A {
    pub fn read() -> u32 { 1 }
    pub fn make_b() -> B { B { n: B::read() } }
}
"#,
            ),
            (
                "src/tangle_b.rs",
                r#"use crate::tangle_a::A;
pub struct B { pub n: u32 }
impl B {
    pub fn read() -> u32 { 2 }
    pub fn make_a() -> A { A { n: A::read() } }
}
"#,
            ),
            // Two shared statics: SHADOWED is only mutated after `let guard = &mut local;`,
            // FIELD_GUARD is mutated via `guard.count += 1`.
            (
                "src/state.rs",
                r#"use std::sync::Mutex;
pub struct Counter { pub count: u32 }
pub static SHADOWED: Mutex<u32> = Mutex::new(0);
pub static FIELD_GUARD: Mutex<Counter> = Mutex::new(Counter { count: 0 });
"#,
            ),
            (
                "src/writer1.rs",
                r#"use crate::state::{FIELD_GUARD, SHADOWED};
pub fn run() {
    let _g = SHADOWED.lock().unwrap();
    let mut local = 0u32;
    let guard = &mut local;
    *guard = 1;
    let mut fg = FIELD_GUARD.lock().unwrap();
    fg.count += 1;
}
"#,
            ),
            (
                "src/writer2.rs",
                r#"use crate::state::{FIELD_GUARD, SHADOWED};
pub fn run() {
    let guard = SHADOWED.lock().unwrap();
    let _ = *guard;
    let mut local = 0u32;
    let guard = &mut local;
    *guard = 2;
    let mut fg = FIELD_GUARD.lock().unwrap();
    fg.count += 2;
}
"#,
            ),
            // Split impl across TWO files: 3 forwards in split_wrapper.rs + 8 real methods in split_extra.rs => 3/11 (< 50%).
            (
                "src/split_wrapper.rs",
                r#"use crate::deps::Backend;
pub struct CrossFileWrapper { pub backend: Backend }
impl CrossFileWrapper {
    pub fn a(&self) -> u32 { self.backend.a() }
    pub fn b(&self) -> u32 { self.backend.b() }
    pub fn c(&self) -> u32 { self.backend.c() }
}
"#,
            ),
            (
                "src/split_extra.rs",
                r#"use crate::split_wrapper::CrossFileWrapper;
impl CrossFileWrapper {
    pub fn r1(&self, x: u32) -> u32 { x + 1 }
    pub fn r2(&self, x: u32) -> u32 { x + 2 }
    pub fn r3(&self, x: u32) -> u32 { x + 3 }
    pub fn r4(&self, x: u32) -> u32 { x + 4 }
    pub fn r5(&self, x: u32) -> u32 { x + 5 }
    pub fn r6(&self, x: u32) -> u32 { x + 6 }
    pub fn r7(&self, x: u32) -> u32 { x + 7 }
    pub fn r8(&self, x: u32) -> u32 { x + 8 }
}
"#,
            ),
        ],
    );

    let (_model, outcome) = run_rust(dir.path(), &Config::default()).unwrap();
    assert!(outcome.report.complete);
    let find = |rule: &str| -> Vec<&str> {
        outcome
            .report
            .findings
            .iter()
            .filter(|f| f.rule == rule)
            .map(|f| f.key.as_str())
            .collect()
    };

    let wide = find("wide-injection");
    assert!(
        wide.contains(&"[rust] src/local_copy.rs#FakeCopyConsumer"),
        "local trait Copy must NOT suppress wide-injection: {wide:?}"
    );
    assert!(
        !wide.contains(&"[rust] src/real_copy.rs#TrueCopyConsumer"),
        "aliased core::marker::Copy must suppress wide-injection: {wide:?}"
    );

    let tangles = find("tangle");
    assert!(
        !tangles.is_empty(),
        "reciprocal struct literals calling B::read() / A::read() must tangle: {tangles:?}"
    );

    let shared = find("shared-state");
    assert!(
        shared.contains(&"[rust] src/state.rs#FIELD_GUARD"),
        "guard.count += 1 across two files must trigger shared-state: {shared:?}"
    );
    assert!(
        !shared.contains(&"[rust] src/state.rs#SHADOWED"),
        "shadowed `let guard = &mut local; *guard = ...` must NOT trigger shared-state: {shared:?}"
    );

    let shallow = find("shallow-module");
    assert!(
        !shallow.contains(&"[rust] src/split_wrapper.rs"),
        "cross-file split impl 3/11 must NOT trigger shallow-module: {shallow:?}"
    );
}

#[test]
fn round3_lexical_block_glob_workspace_errors_cfg_atomics_inline_lines_symlink_ignore_and_guards() {
    // 1. Inner block glob `use crate::b::*;` shadows outer block explicit `use crate::a::child;`.
    let block_glob = tempdir().unwrap();
    write_files(
        block_glob.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"block-glob\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            ("src/lib.rs", "pub mod a;\npub mod b;\npub mod caller;\n"),
            ("src/a.rs", "pub mod child { pub fn other() {} }\n"),
            ("src/b.rs", "pub mod child { pub fn g() {} }\n"),
            (
                "src/caller.rs",
                r#"pub fn f() {
    #[allow(unused_imports)]
    use crate::a::child;
    {
        use crate::b::*;
        child::g();
    }
}
"#,
            ),
        ],
    );
    let (_m_bg, out_bg) = run_rust(block_glob.path(), &Config::default()).unwrap();
    assert_eq!(out_bg.exit_code, EXIT_CLEAN);
    assert!(out_bg.report.complete);

    // 2a. Unmatched workspace member glob `nonesuch/*` fails closed.
    let bad_glob = tempdir().unwrap();
    write_files(
        bad_glob.path(),
        &[
            (
                "Cargo.toml",
                "[workspace]\nmembers = [\"nonesuch/*\", \"good\"]\n",
            ),
            (
                "good/Cargo.toml",
                "[package]\nname = \"good\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            ("good/src/lib.rs", "pub fn ok() -> u32 { 1 }\n"),
        ],
    );
    let err_glob = run_rust(bad_glob.path(), &Config::default()).unwrap_err();
    assert!(
        err_glob.contains("matched no directories"),
        "unexpected error: {err_glob}"
    );

    // 2b. Missing manifest for inherited in-workspace path dependency fails closed.
    let missing_inh = tempdir().unwrap();
    write_files(
        missing_inh.path(),
        &[
            (
                "Cargo.toml",
                r#"[package]
name = "root-pkg"
version = "0.1.0"
edition = "2024"

[workspace]

[workspace.dependencies]
renamed = { package = "member", path = "member" }

[dependencies]
renamed.workspace = true
"#,
            ),
            ("src/lib.rs", "pub fn ok() -> u32 { 1 }\n"),
            ("member/src/lib.rs", "pub fn orphan() {}\n"),
        ],
    );
    let cfg_proj = Config {
        projects: Some(vec!["Cargo.toml".to_string()]),
        ..Config::default()
    };
    let err_inh = run_rust(missing_inh.path(), &cfg_proj).unwrap_err();
    assert!(
        err_inh.contains("missing Cargo.toml"),
        "expected missing Cargo.toml for inherited workspace path dep, got: {err_inh}"
    );

    // 3. Obsolete `target_has_atomic_equal_alignment` is disabled and contradictory `--rust-cfg target_has_atomic=128` fails closed.
    let atomic_dir = tempdir().unwrap();
    write_files(
        atomic_dir.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"atomic-cfg\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            (
                "src/lib.rs",
                "#[cfg(target_has_atomic_equal_alignment = \"64\")]\nmod nonexistent;\npub fn ok() -> u32 { 1 }\n",
            ),
        ],
    );
    let (_m_at, out_at) = run_rust(atomic_dir.path(), &Config::default()).unwrap();
    assert_eq!(out_at.exit_code, EXIT_CLEAN);
    let bad_atomic_cfg = Config {
        rust_cfgs: vec!["target_has_atomic=\"128\"".to_string()],
        ..Config::default()
    };
    assert!(run_rust(atomic_dir.path(), &bad_atomic_cfg).is_err());

    // 4. Inline inactive node sharing a line with active code STILL counts the line;
    //    multiline gated fn args / generics / struct literal fields are excluded from line count.
    let line_dir = tempdir().unwrap();
    let mut big_gated = String::from("pub struct S { #[cfg(windows)] x: u64, live: u64 }\n");
    big_gated.push_str(
        "pub fn one_line(v: u32) -> u32 { match v { #[cfg(windows)] 0 => 1, _ => 2 } }\n",
    );
    big_gated.push_str("pub fn with_args(\n");
    for i in 0..25 {
        big_gated.push_str(&format!("    #[cfg(windows)]\n    _a{i}: u32,\n"));
    }
    big_gated.push_str("    live: u32,\n) -> u32 { live }\n");
    write_files(
        line_dir.path(),
        &[
            ("structure-lint.toml", "[rules.\"long-file\"]\nmax = 10\n"),
            (
                "Cargo.toml",
                "[package]\nname = \"line-spans\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            ("src/lib.rs", &big_gated),
        ],
    );
    let line_cfg = Config::load(line_dir.path()).unwrap();
    let (m_line, out_line) = run_rust(line_dir.path(), &line_cfg).unwrap();
    assert_eq!(out_line.exit_code, EXIT_CLEAN);
    let lib_file = m_line
        .files
        .iter()
        .find(|f| f.rel_path == "src/lib.rs")
        .unwrap();
    assert_eq!(
        lib_file.code_lines, 5,
        "expected exactly 5 active lines (1 struct + 1 match + 3 fn lines), got {}",
        lib_file.code_lines
    );

    // 5. Missing file through symlinked prefix `alias -> ignored` respects `ignore = ["src/ignored/**"]`.
    #[cfg(unix)]
    {
        let sym_ign = tempdir().unwrap();
        write_files(
            sym_ign.path(),
            &[
                (
                    "Cargo.toml",
                    "[package]\nname = \"sym-ign\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
                ),
                ("src/lib.rs", "#[path = \"alias/missing.rs\"]\nmod m;\n"),
                ("src/ignored/keep.txt", "keep\n"),
            ],
        );
        std::os::unix::fs::symlink(
            sym_ign.path().join("src/ignored"),
            sym_ign.path().join("src/alias"),
        )
        .unwrap();
        let sym_ign_cfg = Config {
            ignore: vec!["src/ignored/**".to_string()],
            ..Config::default()
        };
        let (_m_si, out_si) = run_rust(sym_ign.path(), &sym_ign_cfg).unwrap();
        assert_eq!(out_si.exit_code, EXIT_CLEAN);
        assert!(out_si.report.complete);
    }

    // 6. Chained external Copy alias (`use core::marker as m; use m::Copy as Real;`),
    //    `let g = { g.n += 1; 0 };` initializer order, and match/tuple pattern guard shadowing.
    let chain_guard = tempdir().unwrap();
    write_files(
        chain_guard.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"chain-guard\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            (
                "src/lib.rs",
                "pub mod copy_chain;\npub mod state;\npub mod w1;\npub mod w2;\n",
            ),
            (
                "src/copy_chain.rs",
                r#"use core::marker as m;
use m::Copy as Real;
#[derive(Clone)] pub struct K0; impl K0 { pub fn f(&self) {} } impl Real for K0 {}
#[derive(Clone)] pub struct K1; impl K1 { pub fn f(&self) {} } impl Real for K1 {}
#[derive(Clone)] pub struct K2; impl K2 { pub fn f(&self) {} } impl Real for K2 {}
#[derive(Clone)] pub struct K3; impl K3 { pub fn f(&self) {} } impl Real for K3 {}
#[derive(Clone)] pub struct K4; impl K4 { pub fn f(&self) {} } impl Real for K4 {}
#[derive(Clone)] pub struct K5; impl K5 { pub fn f(&self) {} } impl Real for K5 {}
#[derive(Clone)] pub struct K6; impl K6 { pub fn f(&self) {} } impl Real for K6 {}
#[derive(Clone)] pub struct K7; impl K7 { pub fn f(&self) {} } impl Real for K7 {}
#[derive(Clone)] pub struct K8; impl K8 { pub fn f(&self) {} } impl Real for K8 {}
#[derive(Clone)] pub struct K9; impl K9 { pub fn f(&self) {} } impl Real for K9 {}
pub struct Consumer {
    pub k0: K0, pub k1: K1, pub k2: K2, pub k3: K3, pub k4: K4,
    pub k5: K5, pub k6: K6, pub k7: K7, pub k8: K8, pub k9: K9,
}
"#,
            ),
            (
                "src/state.rs",
                r#"use std::sync::Mutex;
pub struct Boxed { pub n: u32 }
pub static INIT_WRITE: Mutex<Boxed> = Mutex::new(Boxed { n: 0 });
pub static PAT_SHADOW: Mutex<Boxed> = Mutex::new(Boxed { n: 0 });
"#,
            ),
            (
                "src/w1.rs",
                r#"use crate::state::{Boxed, INIT_WRITE, PAT_SHADOW};
pub fn run() {
    let mut g = INIT_WRITE.lock().unwrap();
    let g = { g.n += 1; 0u32 };
    let _ = g;

    let _p = PAT_SHADOW.lock().unwrap();
    let (mut p, _) = (Boxed { n: 0 }, 1u32);
    p.n += 1;
}
"#,
            ),
            (
                "src/w2.rs",
                r#"use crate::state::{Boxed, INIT_WRITE, PAT_SHADOW};
pub fn run() {
    let mut g = INIT_WRITE.lock().unwrap();
    let g = { g.n += 2; 0u32 };
    let _ = g;

    let p = PAT_SHADOW.lock().unwrap();
    let _ = p.n;
    match (Boxed { n: 0 }) {
        mut p => { p.n += 2; }
    }
}
"#,
            ),
        ],
    );
    let (_m_cg, out_cg) = run_rust(chain_guard.path(), &Config::default()).unwrap();
    assert!(out_cg.report.complete);
    let wide_cg: Vec<&str> = out_cg
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "wide-injection")
        .map(|f| f.key.as_str())
        .collect();
    assert!(
        wide_cg.is_empty(),
        "chained `use core::marker as m; use m::Copy as Real;` must exempt wide-injection: {wide_cg:?}"
    );
    let shared_cg: Vec<&str> = out_cg
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "shared-state")
        .map(|f| f.key.as_str())
        .collect();
    assert!(
        shared_cg.contains(&"[rust] src/state.rs#INIT_WRITE"),
        "`let g = {{ g.n += 1; 0 }};` must detect write through old guard: {shared_cg:?}"
    );
    assert!(
        !shared_cg.contains(&"[rust] src/state.rs#PAT_SHADOW"),
        "tuple and match pattern bindings must shadow outer guard: {shared_cg:?}"
    );
}

#[test]
fn round4_glob_type_shadow_token_line_counts_lexical_parent_ignore_reexport_suffix_and_let_chains()
{
    // 1. Glob-imported struct `b::item` shadows outer module `a::item`.
    let glob_ty = tempdir().unwrap();
    write_files(
        glob_ty.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"glob-ty\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            ("src/lib.rs", "pub mod a;\npub mod b;\npub mod caller;\n"),
            ("src/a.rs", "pub mod item { pub fn other() {} }\n"),
            (
                "src/b.rs",
                "#[allow(non_camel_case_types)]\npub struct item;\nimpl item { pub fn g() {} }\n",
            ),
            (
                "src/caller.rs",
                r#"pub fn f() {
    #[allow(unused_imports)]
    use crate::a::item;
    {
        use crate::b::*;
        item::g();
    }
}
"#,
            ),
        ],
    );
    let (_m_gt, out_gt) = run_rust(glob_ty.path(), &Config::default()).unwrap();
    assert_eq!(out_gt.exit_code, EXIT_CLEAN);
    assert!(out_gt.report.complete);

    // 2. Token-based line counts ignore `"/*"` inside inactive const and detached `,` after comment.
    let tok_lines = tempdir().unwrap();
    write_files(
        tok_lines.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"tok-lines\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            (
                "src/lib.rs",
                "pub mod fields;\n#[cfg(windows)]\nconst X: &str = \"/*\";\npub fn live() {}\n",
            ),
            (
                "src/fields.rs",
                "pub struct S {\n    #[cfg(windows)]\n    x: u32 /* comment */,\n    live: u32,\n}\n",
            ),
        ],
    );
    let (m_tl, out_tl) = run_rust(tok_lines.path(), &Config::default()).unwrap();
    assert_eq!(out_tl.exit_code, EXIT_CLEAN);
    let lib_tl = m_tl
        .files
        .iter()
        .find(|f| f.rel_path == "src/lib.rs")
        .unwrap();
    assert_eq!(
        lib_tl.code_lines, 2,
        "string literal /* in inactive const must not swallow live()"
    );
    let fields_tl = m_tl
        .files
        .iter()
        .find(|f| f.rel_path == "src/fields.rs")
        .unwrap();
    assert_eq!(
        fields_tl.code_lines, 3,
        "detached comma after comment on inactive field must not count as active line"
    );

    // 3. Lexical ignore `ignore = ["src/alias/**"]` applies even after `alias/nested/../missing.rs`.
    #[cfg(unix)]
    {
        let lex_ign = tempdir().unwrap();
        write_files(
            lex_ign.path(),
            &[
                (
                    "Cargo.toml",
                    "[package]\nname = \"lex-ign\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
                ),
                (
                    "src/lib.rs",
                    "#[path = \"alias/nested/../missing.rs\"]\nmod m;\n",
                ),
                ("src/ignored/nested/keep.txt", "keep\n"),
            ],
        );
        std::os::unix::fs::symlink(
            lex_ign.path().join("src/ignored"),
            lex_ign.path().join("src/alias"),
        )
        .unwrap();
        let lex_ign_cfg = Config {
            ignore: vec!["src/alias/**".to_string()],
            ..Config::default()
        };
        let (_m_li, out_li) = run_rust(lex_ign.path(), &lex_ign_cfg).unwrap();
        assert_eq!(out_li.exit_code, EXIT_CLEAN);
        assert!(out_li.report.complete);
    }

    // 4. Internal path crossing external re-export preserves suffix (`bridge::m::Copy as Real`).
    // 5. Left-to-right `if let` chains install bindings before RHS; inactive `#[cfg]` pattern fields don't shadow.
    let reexp_and_let = tempdir().unwrap();
    write_files(
        reexp_and_let.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"reexp-let\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            (
                "src/lib.rs",
                "pub mod bridge;\npub mod consumer;\npub mod state;\npub mod w1;\npub mod w2;\n",
            ),
            ("src/bridge.rs", "pub use core::marker as m;\n"),
            (
                "src/consumer.rs",
                r#"use crate::bridge::m::Copy as Real;
#[derive(Clone)] pub struct R0; impl R0 { pub fn f(&self) {} } impl Real for R0 {}
#[derive(Clone)] pub struct R1; impl R1 { pub fn f(&self) {} } impl Real for R1 {}
#[derive(Clone)] pub struct R2; impl R2 { pub fn f(&self) {} } impl Real for R2 {}
#[derive(Clone)] pub struct R3; impl R3 { pub fn f(&self) {} } impl Real for R3 {}
#[derive(Clone)] pub struct R4; impl R4 { pub fn f(&self) {} } impl Real for R4 {}
#[derive(Clone)] pub struct R5; impl R5 { pub fn f(&self) {} } impl Real for R5 {}
#[derive(Clone)] pub struct R6; impl R6 { pub fn f(&self) {} } impl Real for R6 {}
#[derive(Clone)] pub struct R7; impl R7 { pub fn f(&self) {} } impl Real for R7 {}
#[derive(Clone)] pub struct R8; impl R8 { pub fn f(&self) {} } impl Real for R8 {}
#[derive(Clone)] pub struct R9; impl R9 { pub fn f(&self) {} } impl Real for R9 {}
pub struct Holder {
    pub r0: R0, pub r1: R1, pub r2: R2, pub r3: R3, pub r4: R4,
    pub r5: R5, pub r6: R6, pub r7: R7, pub r8: R8, pub r9: R9,
}
"#,
            ),
            (
                "src/state.rs",
                r#"use std::sync::Mutex;
pub struct Boxed { pub n: u32 }
pub static LET_CHAIN: Mutex<Boxed> = Mutex::new(Boxed { n: 0 });
pub static INACTIVE_PAT: Mutex<Boxed> = Mutex::new(Boxed { n: 0 });
"#,
            ),
            (
                "src/w1.rs",
                r#"use crate::state::{Boxed, INACTIVE_PAT, LET_CHAIN};
pub fn run() {
    let g = LET_CHAIN.lock().unwrap();
    let _ = g.n;
    if let Some(mut g) = Some(Boxed { n: 0 }) && { g.n += 1; g.n > 0 } {}

    let mut active = INACTIVE_PAT.lock().unwrap();
    let Boxed { #[cfg(windows)] n: active, .. } = Boxed { n: 0 };
    active.n += 1;
}
"#,
            ),
            (
                "src/w2.rs",
                r#"use crate::state::{Boxed, INACTIVE_PAT, LET_CHAIN};
pub fn run() {
    let g = LET_CHAIN.lock().unwrap();
    let _ = g.n;
    if let Some(mut g) = Some(Boxed { n: 0 }) && { g.n += 2; g.n > 0 } {}

    let mut active = INACTIVE_PAT.lock().unwrap();
    let Boxed { #[cfg(windows)] n: active, .. } = Boxed { n: 0 };
    active.n += 2;
}
"#,
            ),
        ],
    );
    let (_m_rl, out_rl) = run_rust(reexp_and_let.path(), &Config::default()).unwrap();
    assert!(out_rl.report.complete);
    let wide_rl: Vec<&str> = out_rl
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "wide-injection")
        .map(|f| f.key.as_str())
        .collect();
    assert!(
        wide_rl.is_empty(),
        "re-exported `bridge::m::Copy as Real` must preserve suffix and exempt wide-injection: {wide_rl:?}"
    );
    let shared_rl: Vec<&str> = out_rl
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "shared-state")
        .map(|f| f.key.as_str())
        .collect();
    assert!(
        !shared_rl.contains(&"[rust] src/state.rs#LET_CHAIN"),
        "if-let chain must install binding before RHS condition: {shared_rl:?}"
    );
    assert!(
        shared_rl.contains(&"[rust] src/state.rs#INACTIVE_PAT"),
        "inactive #[cfg(windows)] struct pattern field must not shadow active guard: {shared_rl:?}"
    );
}

#[test]
fn round5_glob_namespace_visibility_shebang_lines_let_chain_pat_and_glob_external_reexport() {
    // 1. Value-namespace fn, private struct, re-exported fn, and private mod in an inner glob
    //    must NOT shadow an outer block-imported module (`use crate::a::item;`).
    let ns_dir = tempdir().unwrap();
    write_files(
        ns_dir.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"glob-ns\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            (
                "src/lib.rs",
                "pub mod a;\npub mod b_fn;\npub mod b_priv_ty;\npub mod b_reexp_fn;\npub mod b_priv_mod;\npub mod caller;\n",
            ),
            ("src/a.rs", "pub mod item;\n"),
            ("src/a/item.rs", "pub mod leaf;\n"),
            ("src/a/item/leaf.rs", "pub fn g() {}\n"),
            ("src/b_fn.rs", "pub fn item() {}\n"),
            ("src/b_priv_ty.rs", "struct item;\n"),
            ("src/b_reexp_fn.rs", "pub use crate::b_fn::item;\n"),
            ("src/b_priv_mod.rs", "mod item { pub fn other() {} }\n"),
            (
                "src/caller.rs",
                r#"pub fn call_fn() {
    use crate::a::item;
    {
        use crate::b_fn::*;
        item::leaf::g();
    }
}
pub fn call_priv_ty() {
    use crate::a::item;
    {
        use crate::b_priv_ty::*;
        item::leaf::g();
    }
}
pub fn call_reexp_fn() {
    use crate::a::item;
    {
        use crate::b_reexp_fn::*;
        item::leaf::g();
    }
}
pub fn call_priv_mod() {
    use crate::a::item;
    {
        use crate::b_priv_mod::*;
        item::leaf::g();
    }
}
"#,
            ),
        ],
    );
    let (m_ns, out_ns) = run_rust(ns_dir.path(), &Config::default()).unwrap();
    assert!(out_ns.report.complete);
    let caller_id = m_ns
        .files
        .iter()
        .find(|f| f.rel_path == "src/caller.rs")
        .unwrap()
        .id;
    let leaf_id = m_ns
        .files
        .iter()
        .find(|f| f.rel_path == "src/a/item/leaf.rs")
        .unwrap()
        .id;
    assert!(
        m_ns.edges.iter().any(|e| e.from_file == caller_id
            && e.to_file == leaf_id
            && e.kind == EdgeKind::Runtime),
        "value/private glob items must not drop runtime edge from caller.rs to a/item/leaf.rs"
    );

    // Also test each individual variant in isolation so one cannot mask another.
    for (name, b_src) in [
        ("fn", "pub fn item() {}\n"),
        ("priv-ty", "struct item;\n"),
        ("reexp-fn", "pub use crate::v::item;\n"),
        ("priv-mod", "mod item { pub fn h() {} }\n"),
    ] {
        let iso = tempdir().unwrap();
        write_files(
            iso.path(),
            &[
                (
                    "Cargo.toml",
                    "[package]\nname = \"iso\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
                ),
                (
                    "src/lib.rs",
                    "pub mod a;\npub mod b;\npub mod v;\npub mod caller;\n",
                ),
                ("src/a.rs", "pub mod item;\n"),
                ("src/a/item.rs", "pub mod leaf;\n"),
                ("src/a/item/leaf.rs", "pub fn g() {}\n"),
                ("src/v.rs", "pub fn item() {}\n"),
                ("src/b.rs", b_src),
                (
                    "src/caller.rs",
                    "pub fn call() { use crate::a::item; { use crate::b::*; item::leaf::g(); } }\n",
                ),
            ],
        );
        let (m_iso, out_iso) = run_rust(iso.path(), &Config::default()).unwrap();
        assert!(out_iso.report.complete, "variant {name} must be complete");
        let cid = m_iso
            .files
            .iter()
            .find(|f| f.rel_path == "src/caller.rs")
            .unwrap()
            .id;
        let lid = m_iso
            .files
            .iter()
            .find(|f| f.rel_path == "src/a/item/leaf.rs")
            .unwrap()
            .id;
        assert!(
            m_iso
                .edges
                .iter()
                .any(|e| e.from_file == cid && e.to_file == lid && e.kind == EdgeKind::Runtime),
            "variant {name} must keep runtime edge to a/item/leaf.rs"
        );
    }

    // 2. Shebang with unmatched `(` must not zero out code_lines, and excluded spans stay aligned.
    let shebang_dir = tempdir().unwrap();
    write_files(
        shebang_dir.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"shebang\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            (
                "src/lib.rs",
                "#!/usr/bin/env rustx # a (\n#[cfg(windows)]\npub fn dead() {}\npub fn live() {}\n",
            ),
        ],
    );
    let (m_sb, out_sb) = run_rust(shebang_dir.path(), &Config::default()).unwrap();
    assert_eq!(out_sb.exit_code, EXIT_CLEAN);
    let lib_sb = m_sb
        .files
        .iter()
        .find(|f| f.rel_path == "src/lib.rs")
        .unwrap();
    assert_eq!(
        lib_sb.code_lines, 1,
        "shebang line must not zero out active code lines or shift excluded spans"
    );

    // 3. Let-chain pattern visits type paths for `tangle`.
    let let_tangle = tempdir().unwrap();
    write_files(
        let_tangle.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"let-tangle\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            ("src/lib.rs", "pub mod a;\npub mod b;\n"),
            (
                "src/a.rs",
                r#"pub struct A;
impl A {
    pub fn check(&self) {
        if let crate::b::B(true) = crate::b::make() && std::hint::black_box(true) {}
    }
}
"#,
            ),
            (
                "src/b.rs",
                r#"pub struct B(pub bool);
pub fn make() -> B { B(true) }
impl B {
    pub fn use_a(&self, _a: &crate::a::A) {}
}
"#,
            ),
        ],
    );
    let (_m_lt, out_lt) = run_rust(let_tangle.path(), &Config::default()).unwrap();
    assert!(out_lt.report.complete);
    let tangles: Vec<&str> = out_lt
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "tangle")
        .map(|f| f.key.as_str())
        .collect();
    assert!(
        tangles
            .iter()
            .any(|k| k.contains("src/a.rs#A") && k.contains("src/b.rs#B")),
        "let-chain pattern type reference must still produce A ~ B tangle: {tangles:?}"
    );

    // 4. Glob re-export of external alias (`bridge -> glob -> consumer::m::Copy as Real`).
    let glob_ext = tempdir().unwrap();
    write_files(
        glob_ext.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"glob-ext\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            (
                "src/lib.rs",
                "pub mod bridge;\npub mod glob;\npub mod consumer;\n",
            ),
            ("src/bridge.rs", "pub use core::marker as m;\n"),
            ("src/glob.rs", "pub use crate::bridge::*;\n"),
            (
                "src/consumer.rs",
                r#"use crate::glob::m::Copy as Real;
#[derive(Clone)] pub struct R0; impl R0 { pub fn f(&self) {} } impl Real for R0 {}
#[derive(Clone)] pub struct R1; impl R1 { pub fn f(&self) {} } impl Real for R1 {}
#[derive(Clone)] pub struct R2; impl R2 { pub fn f(&self) {} } impl Real for R2 {}
#[derive(Clone)] pub struct R3; impl R3 { pub fn f(&self) {} } impl Real for R3 {}
#[derive(Clone)] pub struct R4; impl R4 { pub fn f(&self) {} } impl Real for R4 {}
#[derive(Clone)] pub struct R5; impl R5 { pub fn f(&self) {} } impl Real for R5 {}
#[derive(Clone)] pub struct R6; impl R6 { pub fn f(&self) {} } impl Real for R6 {}
#[derive(Clone)] pub struct R7; impl R7 { pub fn f(&self) {} } impl Real for R7 {}
#[derive(Clone)] pub struct R8; impl R8 { pub fn f(&self) {} } impl Real for R8 {}
#[derive(Clone)] pub struct R9; impl R9 { pub fn f(&self) {} } impl Real for R9 {}
pub struct Holder {
    pub r0: R0, pub r1: R1, pub r2: R2, pub r3: R3, pub r4: R4,
    pub r5: R5, pub r6: R6, pub r7: R7, pub r8: R8, pub r9: R9,
}
"#,
            ),
        ],
    );
    let (_m_ge, out_ge) = run_rust(glob_ext.path(), &Config::default()).unwrap();
    assert!(out_ge.report.complete);
    let wide_ge: Vec<&str> = out_ge
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "wide-injection")
        .map(|f| f.key.as_str())
        .collect();
    assert!(
        wide_ge.is_empty(),
        "glob-reexported external alias must resolve and preserve ::Copy suffix: {wide_ge:?}"
    );
}

#[test]
fn round6_restricted_visibility_nonterminal_value_shadow_and_external_value_reexport() {
    // 1. `pub(self) use` and `pub(super) struct` must not shadow outer modules outside their scope.
    let vis_cases = [
        (
            "pub-self-use",
            "pub(self) use crate::v::PublicType as item;\n",
            "use crate::b::*;",
        ),
        (
            "pub-super-struct",
            "pub mod inner { pub(super) struct item; }\n",
            "use crate::b::inner::*;",
        ),
        (
            "external-value-reexport",
            "pub use core::mem::drop as item;\n",
            "use crate::b::*;",
        ),
    ];
    for (label, b_src, glob_use) in vis_cases {
        let dir = tempdir().unwrap();
        write_files(
            dir.path(),
            &[
                (
                    "Cargo.toml",
                    "[package]\nname = \"r6-vis\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
                ),
                (
                    "src/lib.rs",
                    "pub mod a;\npub mod b;\npub mod v;\npub mod caller;\n",
                ),
                ("src/a.rs", "pub mod item;\n"),
                ("src/a/item.rs", "pub mod leaf;\n"),
                ("src/a/item/leaf.rs", "pub fn g() {}\n"),
                ("src/v.rs", "pub struct PublicType;\n"),
                ("src/b.rs", b_src),
                (
                    "src/caller.rs",
                    &format!(
                        "pub fn call() {{ use crate::a::item; {{ {glob_use} item::leaf::g(); }} }}\n"
                    ),
                ),
            ],
        );
        let (m, out) = run_rust(dir.path(), &Config::default()).unwrap();
        assert!(out.report.complete, "{label} must complete cleanly");
        let cid = m
            .files
            .iter()
            .find(|f| f.rel_path == "src/caller.rs")
            .unwrap()
            .id;
        let lid = m
            .files
            .iter()
            .find(|f| f.rel_path == "src/a/item/leaf.rs")
            .unwrap()
            .id;
        assert!(
            m.edges
                .iter()
                .any(|e| e.from_file == cid && e.to_file == lid && e.kind == EdgeKind::Runtime),
            "{label} must preserve runtime edge from caller.rs to a/item/leaf.rs"
        );
    }

    // 2. Positive control: `pub(super) struct item;` IS visible to a sibling inside `b` and shadows
    //    `use crate::a::item;` (so `item::only_on_inner()` does NOT fail as missing in `a::item`).
    let vis_pos = tempdir().unwrap();
    write_files(
        vis_pos.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"r6-vis-pos\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            ("src/lib.rs", "pub mod a;\npub mod b;\n"),
            ("src/a.rs", "pub mod item;\n"),
            ("src/a/item.rs", "pub mod leaf;\n"),
            ("src/a/item/leaf.rs", "pub fn g() {}\n"),
            (
                "src/b.rs",
                "pub mod inner { pub(super) struct item; impl item { pub fn only_on_inner() {} } }\npub mod sibling;\n",
            ),
            (
                "src/b/sibling.rs",
                "pub fn call() { use crate::a::item; { use super::inner::*; item::only_on_inner(); } }\n",
            ),
        ],
    );
    let (_m_vp, out_vp) = run_rust(vis_pos.path(), &Config::default()).unwrap();
    assert!(
        out_vp.report.complete,
        "pub(super) struct item must be visible to b::sibling and shadow outer a::item"
    );

    // 2b. External module re-export fallback: `pub use core::marker as item;` + `item::PhantomData`
    //     completes cleanly even when outer `use crate::a::item;` does not have `PhantomData`.
    let ext_mod_fb = tempdir().unwrap();
    write_files(
        ext_mod_fb.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"r6-ext-fb\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            ("src/lib.rs", "pub mod a;\npub mod b;\npub mod caller;\n"),
            ("src/a.rs", "pub mod item;\n"),
            ("src/a/item.rs", "pub fn g() {}\n"),
            ("src/b.rs", "pub use core::marker as item;\n"),
            (
                "src/caller.rs",
                "pub fn call() { use crate::a::item; { use crate::b::*; let _: item::PhantomData<u8> = item::PhantomData; } }\n",
            ),
        ],
    );
    let (_m_ef, out_ef) = run_rust(ext_mod_fb.path(), &Config::default()).unwrap();
    assert!(
        out_ef.report.complete,
        "external module re-export fallback must not fail closed when outer internal module lacks symbol"
    );

    // 3. Same-named local function `pub fn m() {}` must not hide glob external module alias `m::Copy`.
    let fn_ext = tempdir().unwrap();
    write_files(
        fn_ext.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"r6-fn-ext\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            (
                "src/lib.rs",
                "pub mod bridge;\npub mod glob;\npub mod consumer;\n",
            ),
            ("src/bridge.rs", "pub use core::marker as m;\n"),
            ("src/glob.rs", "pub use crate::bridge::*;\npub fn m() {}\n"),
            (
                "src/consumer.rs",
                r#"use crate::glob::m::Copy as Real;
#[derive(Clone)] pub struct R0; impl R0 { pub fn f(&self) {} } impl Real for R0 {}
#[derive(Clone)] pub struct R1; impl R1 { pub fn f(&self) {} } impl Real for R1 {}
#[derive(Clone)] pub struct R2; impl R2 { pub fn f(&self) {} } impl Real for R2 {}
#[derive(Clone)] pub struct R3; impl R3 { pub fn f(&self) {} } impl Real for R3 {}
#[derive(Clone)] pub struct R4; impl R4 { pub fn f(&self) {} } impl Real for R4 {}
#[derive(Clone)] pub struct R5; impl R5 { pub fn f(&self) {} } impl Real for R5 {}
#[derive(Clone)] pub struct R6; impl R6 { pub fn f(&self) {} } impl Real for R6 {}
#[derive(Clone)] pub struct R7; impl R7 { pub fn f(&self) {} } impl Real for R7 {}
#[derive(Clone)] pub struct R8; impl R8 { pub fn f(&self) {} } impl Real for R8 {}
#[derive(Clone)] pub struct R9; impl R9 { pub fn f(&self) {} } impl Real for R9 {}
pub struct Holder {
    pub r0: R0, pub r1: R1, pub r2: R2, pub r3: R3, pub r4: R4,
    pub r5: R5, pub r6: R6, pub r7: R7, pub r8: R8, pub r9: R9,
}
"#,
            ),
        ],
    );
    let (_m_fe, out_fe) = run_rust(fn_ext.path(), &Config::default()).unwrap();
    assert!(out_fe.report.complete);
    let wide_fe: Vec<&str> = out_fe
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "wide-injection")
        .map(|f| f.key.as_str())
        .collect();
    assert!(
        wide_fe.is_empty(),
        "local value fn m() must not hide glob external module alias m::Copy: {wide_fe:?}"
    );
}

#[test]
fn round7_pub_self_in_scope_std_unix_shadow_and_drop_typo_fail_closed() {
    // 1. `pub(self) use` IS visible to a child module via `use super::*;` and shadows outer `a::item`.
    let pub_self_child = tempdir().unwrap();
    write_files(
        pub_self_child.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"r7-self\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            ("src/lib.rs", "pub mod a;\npub mod b;\npub mod v;\n"),
            ("src/a.rs", "pub mod item;\n"),
            ("src/a/item.rs", "pub fn g() {}\n"),
            (
                "src/v.rs",
                "pub struct PublicType;\nimpl PublicType { pub fn only_on_inner() {} }\n",
            ),
            (
                "src/b.rs",
                "pub(self) use crate::v::PublicType as item;\npub mod sibling;\n",
            ),
            (
                "src/b/sibling.rs",
                "pub fn call() { use crate::a::item; { use super::*; item::only_on_inner(); } }\n",
            ),
        ],
    );
    let (_m_ps, out_ps) = run_rust(pub_self_child.path(), &Config::default()).unwrap();
    assert!(
        out_ps.report.complete,
        "pub(self) use must be visible via `use super::*` inside child module"
    );

    // 2. `pub use std::os::unix as item;` shadows outer `a::item` without emitting a false edge to `a/item/fs.rs`.
    let unix_shadow = tempdir().unwrap();
    write_files(
        unix_shadow.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"r7-unix\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            ("src/lib.rs", "pub mod a;\npub mod b;\npub mod caller;\n"),
            ("src/a.rs", "pub mod item;\n"),
            ("src/a/item.rs", "pub mod fs;\n"),
            (
                "src/a/item/fs.rs",
                "pub fn symlink(_: &str, _: &str) -> u8 { 0 }\n",
            ),
            ("src/b.rs", "pub use std::os::unix as item;\n"),
            (
                "src/caller.rs",
                "pub fn call() -> std::io::Result<()> { use crate::a::item; { use crate::b::*; item::fs::symlink(\"from\", \"to\") } }\n",
            ),
        ],
    );
    let (m_us, out_us) = run_rust(unix_shadow.path(), &Config::default()).unwrap();
    assert!(out_us.report.complete);
    let caller_id = m_us
        .files
        .iter()
        .find(|f| f.rel_path == "src/caller.rs")
        .unwrap()
        .id;
    let fs_id = m_us
        .files
        .iter()
        .find(|f| f.rel_path == "src/a/item/fs.rs")
        .unwrap()
        .id;
    assert!(
        !m_us
            .edges
            .iter()
            .any(|e| e.from_file == caller_id && e.to_file == fs_id),
        "std::os::unix alias must shadow outer a::item without creating a false edge to a/item/fs.rs"
    );

    // 3. `pub use core::mem::drop as item;` does NOT silence a broken first-party path `item::leaf::typo()`.
    let drop_typo = tempdir().unwrap();
    write_files(
        drop_typo.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"r7-typo\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            ("src/lib.rs", "pub mod a;\npub mod b;\npub mod caller;\n"),
            ("src/a.rs", "pub mod item;\n"),
            ("src/a/item.rs", "pub mod leaf;\n"),
            ("src/a/item/leaf.rs", "pub fn g() {}\n"),
            ("src/b.rs", "pub use core::mem::drop as item;\n"),
            (
                "src/caller.rs",
                "pub fn call() { use crate::a::item; { use crate::b::*; item::leaf::typo(); } }\n",
            ),
        ],
    );
    let (_m_dt, out_dt) = run_rust(drop_typo.path(), &Config::default()).unwrap();
    assert_eq!(out_dt.exit_code, EXIT_ERROR);
    assert!(
        !out_dt.report.complete,
        "broken first-party path item::leaf::typo() must fail closed even with external value alias drop"
    );
}

#[test]
fn round8_explicit_type_beats_private_glob_and_arch_macro_does_not_shadow() {
    // 1. Explicit `pub(self) use crate::v::PublicType as item;` beats `use crate::x::*;` (which has `pub mod item`).
    let priv_glob = tempdir().unwrap();
    write_files(
        priv_glob.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"r8-priv-glob\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            ("src/lib.rs", "pub mod b;\npub mod v;\npub mod x;\n"),
            (
                "src/v.rs",
                "pub struct PublicType;\nimpl PublicType { pub fn only_on_inner() {} }\n",
            ),
            ("src/x.rs", "pub mod item;\n"),
            ("src/x/item.rs", "pub fn only_on_inner() {}\n"),
            (
                "src/b.rs",
                "use crate::x::*;\npub(self) use crate::v::PublicType as item;\npub mod sibling;\n",
            ),
            (
                "src/b/sibling.rs",
                "pub fn call() { use super::*; item::only_on_inner(); }\n",
            ),
        ],
    );
    let (m_pg, out_pg) = run_rust(priv_glob.path(), &Config::default()).unwrap();
    assert!(out_pg.report.complete);
    let sib_id = m_pg
        .files
        .iter()
        .find(|f| f.rel_path == "src/b/sibling.rs")
        .unwrap()
        .id;
    let x_item_id = m_pg
        .files
        .iter()
        .find(|f| f.rel_path == "src/x/item.rs")
        .unwrap()
        .id;
    assert!(
        !m_pg
            .edges
            .iter()
            .any(|e| e.from_file == sib_id && e.to_file == x_item_id),
        "explicit pub(self) type import in b must beat private glob `use crate::x::*`"
    );

    // 2. `pub use std::arch::is_x86_feature_detected as item;` is a macro, NOT a module/type:
    //    it preserves `caller -> a/item/leaf.rs` AND fails closed on `item::leaf::typo()`.
    let arch_ok = tempdir().unwrap();
    write_files(
        arch_ok.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"r8-arch-ok\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            ("src/lib.rs", "pub mod a;\npub mod b;\npub mod caller;\n"),
            ("src/a.rs", "pub mod item;\n"),
            ("src/a/item.rs", "pub mod leaf;\n"),
            ("src/a/item/leaf.rs", "pub fn g() {}\n"),
            (
                "src/b.rs",
                "pub use std::arch::is_x86_feature_detected as item;\n",
            ),
            (
                "src/caller.rs",
                "pub fn call() { use crate::a::item; { use crate::b::*; item::leaf::g(); } }\n",
            ),
        ],
    );
    let (m_ao, out_ao) = run_rust(arch_ok.path(), &Config::default()).unwrap();
    assert!(out_ao.report.complete);
    let cid = m_ao
        .files
        .iter()
        .find(|f| f.rel_path == "src/caller.rs")
        .unwrap()
        .id;
    let lid = m_ao
        .files
        .iter()
        .find(|f| f.rel_path == "src/a/item/leaf.rs")
        .unwrap()
        .id;
    assert!(
        m_ao.edges
            .iter()
            .any(|e| e.from_file == cid && e.to_file == lid && e.kind == EdgeKind::Runtime),
        "std::arch macro alias must not shadow outer module a::item"
    );

    let arch_typo = tempdir().unwrap();
    write_files(
        arch_typo.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"r8-arch-typo\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            ("src/lib.rs", "pub mod a;\npub mod b;\npub mod caller;\n"),
            ("src/a.rs", "pub mod item;\n"),
            ("src/a/item.rs", "pub mod leaf;\n"),
            ("src/a/item/leaf.rs", "pub fn g() {}\n"),
            (
                "src/b.rs",
                "pub use std::arch::is_x86_feature_detected as item;\n",
            ),
            (
                "src/caller.rs",
                "pub fn call() { use crate::a::item; { use crate::b::*; item::leaf::typo(); } }\n",
            ),
        ],
    );
    let (_m_at, out_at) = run_rust(arch_typo.path(), &Config::default()).unwrap();
    assert_eq!(out_at.exit_code, EXIT_ERROR);
    assert!(
        !out_at.report.complete,
        "item::leaf::typo() must fail closed with std::arch macro alias"
    );
}

#[test]
fn round9_and_10_external_aliases_std_env_consts_variant_and_glob_order() {
    // 1. `pub use syn::parse as item;` (unknown third-party external) shadows outer `a::item`:
    //    succeeds when `a::item` lacks `discouraged`, and emits no false edge when it has it.
    for with_local_discouraged in [false, true] {
        let dir = tempdir().unwrap();
        let mut files = vec![
            (
                "Cargo.toml",
                "[package]\nname = \"r9-syn\"\nversion = \"0.1.0\"\nedition = \"2024\"\n[dependencies]\nsyn = \"=2.0.119\"\n",
            ),
            ("src/lib.rs", "pub mod a;\npub mod b;\npub mod caller;\n"),
            ("src/a.rs", "pub mod item;\n"),
            (
                "src/a/item.rs",
                if with_local_discouraged {
                    "pub mod discouraged;\n"
                } else {
                    "pub fn g() {}\n"
                },
            ),
            ("src/b.rs", "pub use syn::parse as item;\n"),
            (
                "src/caller.rs",
                "pub fn call() { use crate::a::item; { use crate::b::*; fn needs<T: item::discouraged::Speculative>() {} } }\n",
            ),
        ];
        if with_local_discouraged {
            files.push(("src/a/item/discouraged.rs", "pub trait Speculative {}\n"));
        }
        write_files(dir.path(), &files);
        let (m, out) = run_rust(dir.path(), &Config::default()).unwrap();
        assert!(
            out.report.complete,
            "syn::parse alias must complete cleanly (with_local={with_local_discouraged})"
        );
        if with_local_discouraged {
            let cid = m
                .files
                .iter()
                .find(|f| f.rel_path == "src/caller.rs")
                .unwrap()
                .id;
            let did = m
                .files
                .iter()
                .find(|f| f.rel_path == "src/a/item/discouraged.rs")
                .unwrap()
                .id;
            assert!(
                !m.edges
                    .iter()
                    .any(|e| e.from_file == cid && e.to_file == did),
                "syn::parse alias must not emit a false runtime edge to a/item/discouraged.rs"
            );
        }
    }

    // 2. `pub use core::option::Option::Some as item;` occupies the type namespace in Rust,
    //    so it must NOT emit a false runtime edge to outer `a/item/leaf.rs`.
    let variant_dir = tempdir().unwrap();
    write_files(
        variant_dir.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"r9-variant\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            ("src/lib.rs", "pub mod a;\npub mod b;\npub mod caller;\n"),
            ("src/a.rs", "pub mod item;\n"),
            ("src/a/item.rs", "pub mod leaf;\n"),
            ("src/a/item/leaf.rs", "pub fn g() {}\n"),
            ("src/b.rs", "pub use core::option::Option::Some as item;\n"),
            (
                "src/caller.rs",
                "pub fn call() { use crate::a::item; { use crate::b::*; item::leaf::g(); } }\n",
            ),
        ],
    );
    let (m_v, out_v) = run_rust(variant_dir.path(), &Config::default()).unwrap();
    assert!(out_v.report.complete);
    let cid = m_v
        .files
        .iter()
        .find(|f| f.rel_path == "src/caller.rs")
        .unwrap()
        .id;
    let lid = m_v
        .files
        .iter()
        .find(|f| f.rel_path == "src/a/item/leaf.rs")
        .unwrap()
        .id;
    assert!(
        !m_v.edges
            .iter()
            .any(|e| e.from_file == cid && e.to_file == lid),
        "core::option::Option::Some variant alias occupies type namespace and must not emit edge to a/item/leaf.rs"
    );

    // 3. `pub use std::env::consts as item;` is a real stdlib module and must shadow outer `a::item`.
    let env_consts = tempdir().unwrap();
    write_files(
        env_consts.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"r10-env-consts\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            ("src/lib.rs", "pub mod a;\npub mod b;\npub mod caller;\n"),
            ("src/a.rs", "pub mod item;\n"),
            ("src/a/item.rs", ""),
            ("src/b.rs", "pub use std::env::consts as item;\n"),
            (
                "src/caller.rs",
                "pub fn call() { use crate::a::item; { use crate::b::*; let _ = item::OS; } }\n",
            ),
        ],
    );
    let (_m_ec, out_ec) = run_rust(env_consts.path(), &Config::default()).unwrap();
    assert!(
        out_ec.report.complete,
        "std::env::consts alias must shadow outer a::item without exiting 2"
    );

    // 4. Sibling globs in the same lexical scope: unknown external `syn::parse_str` must NOT erase
    //    definite local `a::item` in EITHER import order.
    for caller_src in [
        "pub fn call() { use crate::b::*; use crate::a::*; item::leaf::g(); }\n",
        "pub fn call() { use crate::a::*; use crate::b::*; item::leaf::g(); }\n",
    ] {
        let order_dir = tempdir().unwrap();
        write_files(
            order_dir.path(),
            &[
                (
                    "Cargo.toml",
                    "[package]\nname = \"r10-glob-order\"\nversion = \"0.1.0\"\nedition = \"2024\"\n[dependencies]\nsyn = \"=2.0.119\"\n",
                ),
                ("src/lib.rs", "pub mod a;\npub mod b;\npub mod caller;\n"),
                ("src/a.rs", "pub mod item;\n"),
                ("src/a/item.rs", "pub mod leaf;\n"),
                ("src/a/item/leaf.rs", "pub fn g() {}\n"),
                ("src/b.rs", "pub use syn::parse_str as item;\n"),
                ("src/caller.rs", caller_src),
            ],
        );
        let (m_ord, out_ord) = run_rust(order_dir.path(), &Config::default()).unwrap();
        assert!(out_ord.report.complete);
        let c_id = m_ord
            .files
            .iter()
            .find(|f| f.rel_path == "src/caller.rs")
            .unwrap()
            .id;
        let l_id = m_ord
            .files
            .iter()
            .find(|f| f.rel_path == "src/a/item/leaf.rs")
            .unwrap()
            .id;
        assert!(
            m_ord
                .edges
                .iter()
                .any(|e| e.from_file == c_id && e.to_file == l_id && e.kind == EdgeKind::Runtime),
            "unknown external glob must not hide definite local glob in either import order: {caller_src}"
        );
    }
}

#[test]
fn round11_explicit_std_beats_glob_offset_of_unix_epoch_and_reexport_glob() {
    // 1. Explicit `use std::io as item;` in the same block beats `use crate::a::*;`.
    let explicit_std = tempdir().unwrap();
    write_files(
        explicit_std.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"r11-std-io\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            ("src/lib.rs", "pub mod a;\npub mod caller;\n"),
            ("src/a.rs", "pub mod item;\n"),
            ("src/a/item.rs", "pub mod leaf;\n"),
            ("src/a/item/leaf.rs", "pub fn g() {}\n"),
            (
                "src/caller.rs",
                "pub fn call() { use crate::a::*; use std::io as item; let _ = item::stdout(); }\n",
            ),
        ],
    );
    let (_m_io, out_io) = run_rust(explicit_std.path(), &Config::default()).unwrap();
    assert!(
        out_io.report.complete,
        "explicit `use std::io as item;` must beat `use crate::a::*;`"
    );

    // 2. `core::mem::offset_of` and `std::time::UNIX_EPOCH` preserve `caller -> a/item/leaf.rs`
    //    and fail closed on `item::leaf::typo()`.
    for (label, b_src) in [
        ("offset_of", "pub use core::mem::offset_of as item;\n"),
        ("unix_epoch", "pub use std::time::UNIX_EPOCH as item;\n"),
    ] {
        let ok_dir = tempdir().unwrap();
        write_files(
            ok_dir.path(),
            &[
                (
                    "Cargo.toml",
                    "[package]\nname = \"r11-ok\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
                ),
                ("src/lib.rs", "pub mod a;\npub mod b;\npub mod caller;\n"),
                ("src/a.rs", "pub mod item;\n"),
                ("src/a/item.rs", "pub mod leaf;\n"),
                ("src/a/item/leaf.rs", "pub fn g() {}\n"),
                ("src/b.rs", b_src),
                (
                    "src/caller.rs",
                    "pub fn call() { use crate::a::item; { use crate::b::*; item::leaf::g(); } }\n",
                ),
            ],
        );
        let (m_ok, out_ok) = run_rust(ok_dir.path(), &Config::default()).unwrap();
        assert!(out_ok.report.complete, "{label} valid call must complete");
        let cid = m_ok
            .files
            .iter()
            .find(|f| f.rel_path == "src/caller.rs")
            .unwrap()
            .id;
        let lid = m_ok
            .files
            .iter()
            .find(|f| f.rel_path == "src/a/item/leaf.rs")
            .unwrap()
            .id;
        assert!(
            m_ok.edges
                .iter()
                .any(|e| e.from_file == cid && e.to_file == lid && e.kind == EdgeKind::Runtime),
            "{label} must preserve runtime edge to a/item/leaf.rs"
        );

        let typo_dir = tempdir().unwrap();
        write_files(
            typo_dir.path(),
            &[
                (
                    "Cargo.toml",
                    "[package]\nname = \"r11-typo\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
                ),
                ("src/lib.rs", "pub mod a;\npub mod b;\npub mod caller;\n"),
                ("src/a.rs", "pub mod item;\n"),
                ("src/a/item.rs", "pub mod leaf;\n"),
                ("src/a/item/leaf.rs", "pub fn g() {}\n"),
                ("src/b.rs", b_src),
                (
                    "src/caller.rs",
                    "pub fn call() { use crate::a::item; { use crate::b::*; item::leaf::typo(); } }\n",
                ),
            ],
        );
        let (_m_t, out_t) = run_rust(typo_dir.path(), &Config::default()).unwrap();
        assert_eq!(out_t.exit_code, EXIT_ERROR);
        assert!(
            !out_t.report.complete,
            "{label} must fail closed on item::leaf::typo()"
        );
    }

    // 3. Re-export glob alongside unknown external (`b.rs`: `pub use syn::parse_str as item; pub use crate::a::*;`)
    //    must still reach `a::item` and emit `caller.rs -> a/item/leaf.rs`.
    let reexp_glob = tempdir().unwrap();
    write_files(
        reexp_glob.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"r11-reexp\"\nversion = \"0.1.0\"\nedition = \"2024\"\n[dependencies]\nsyn = \"=2.0.119\"\n",
            ),
            ("src/lib.rs", "pub mod a;\npub mod b;\npub mod caller;\n"),
            ("src/a.rs", "pub mod item;\n"),
            ("src/a/item.rs", "pub mod leaf;\n"),
            ("src/a/item/leaf.rs", "pub fn g() {}\n"),
            (
                "src/b.rs",
                "pub use syn::parse_str as item;\npub use crate::a::*;\n",
            ),
            (
                "src/caller.rs",
                "pub fn call() { use crate::b::*; item::leaf::g(); }\n",
            ),
        ],
    );
    let (m_rg, out_rg) = run_rust(reexp_glob.path(), &Config::default()).unwrap();
    assert!(out_rg.report.complete);
    let cid = m_rg
        .files
        .iter()
        .find(|f| f.rel_path == "src/caller.rs")
        .unwrap()
        .id;
    let lid = m_rg
        .files
        .iter()
        .find(|f| f.rel_path == "src/a/item/leaf.rs")
        .unwrap()
        .id;
    assert!(
        m_rg.edges
            .iter()
            .any(|e| e.from_file == cid && e.to_file == lid && e.kind == EdgeKind::Runtime),
        "unknown external re-export in b must still follow b's visible glob exports to a::item"
    );
}

#[test]
fn round12_std_io_pipe_value_import_and_std_string_reexport_over_glob() {
    // 1. Explicit `use std::io::pipe as item;` in the same block as `use crate::a::*;` is a value
    //    function: it must preserve `caller -> a/item/leaf.rs` and fail closed on `item::leaf::typo()`.
    let pipe_ok = tempdir().unwrap();
    write_files(
        pipe_ok.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"r12-pipe-ok\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            ("src/lib.rs", "pub mod a;\npub mod caller;\n"),
            ("src/a.rs", "pub mod item;\n"),
            ("src/a/item.rs", "pub mod leaf;\n"),
            ("src/a/item/leaf.rs", "pub fn g() {}\n"),
            (
                "src/caller.rs",
                "pub fn call() { use crate::a::*; use std::io::pipe as item; item::leaf::g(); }\n",
            ),
        ],
    );
    let (m_po, out_po) = run_rust(pipe_ok.path(), &Config::default()).unwrap();
    assert!(out_po.report.complete);
    let cid = m_po
        .files
        .iter()
        .find(|f| f.rel_path == "src/caller.rs")
        .unwrap()
        .id;
    let lid = m_po
        .files
        .iter()
        .find(|f| f.rel_path == "src/a/item/leaf.rs")
        .unwrap()
        .id;
    assert!(
        m_po.edges
            .iter()
            .any(|e| e.from_file == cid && e.to_file == lid && e.kind == EdgeKind::Runtime),
        "std::io::pipe value import must not hide local glob a::item"
    );

    let pipe_typo = tempdir().unwrap();
    write_files(
        pipe_typo.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"r12-pipe-typo\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            ("src/lib.rs", "pub mod a;\npub mod caller;\n"),
            ("src/a.rs", "pub mod item;\n"),
            ("src/a/item.rs", "pub mod leaf;\n"),
            ("src/a/item/leaf.rs", "pub fn g() {}\n"),
            (
                "src/caller.rs",
                "pub fn call() { use crate::a::*; use std::io::pipe as item; item::leaf::typo(); }\n",
            ),
        ],
    );
    let (_m_pt, out_pt) = run_rust(pipe_typo.path(), &Config::default()).unwrap();
    assert_eq!(out_pt.exit_code, EXIT_ERROR);
    assert!(
        !out_pt.report.complete,
        "item::leaf::typo() must fail closed alongside `use std::io::pipe as item;`"
    );

    // 2. `pub use std::string::String as item; pub use crate::a::*;` in `b.rs` must select
    //    `String` (not look past it into `a::*` and reject `item::new()`).
    let str_reexp = tempdir().unwrap();
    write_files(
        str_reexp.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"r12-str\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            ("src/lib.rs", "pub mod a;\npub mod b;\npub mod caller;\n"),
            ("src/a.rs", "pub mod item;\n"),
            ("src/a/item.rs", "pub mod leaf;\n"),
            ("src/a/item/leaf.rs", "pub fn g() {}\n"),
            (
                "src/b.rs",
                "pub use std::string::String as item;\npub use crate::a::*;\n",
            ),
            (
                "src/caller.rs",
                "pub fn call() { use crate::b::*; let _ = item::new(); }\n",
            ),
        ],
    );
    let (_m_sr, out_sr) = run_rust(str_reexp.path(), &Config::default()).unwrap();
    assert!(
        out_sr.report.complete,
        "explicit `pub use std::string::String as item;` must win over `pub use crate::a::*;`"
    );
}

#[test]
fn round13_opaque_explicit_import_and_linux_raw_mode_t_beat_same_block_glob() {
    // 1. Explicit opaque third-party imports (`syn::punctuated::Punctuated`, `syn::parse`)
    //    must beat a same-block glob `use crate::a::*;`.
    for caller_src in [
        "pub fn call() { use crate::a::*; use syn::punctuated::Punctuated as item; let _ = item::<syn::Ident, syn::Token![,]>::new(); }\n",
        "pub fn call() { use crate::a::*; use syn::parse as item; fn needs<T: item::discouraged::Speculative>() {} }\n",
    ] {
        let dir = tempdir().unwrap();
        write_files(
            dir.path(),
            &[
                (
                    "Cargo.toml",
                    "[package]\nname = \"r13-syn\"\nversion = \"0.1.0\"\nedition = \"2024\"\n[dependencies]\nsyn = \"=2.0.119\"\n",
                ),
                ("src/lib.rs", "pub mod a;\npub mod caller;\n"),
                ("src/a.rs", "pub mod item;\n"),
                ("src/a/item.rs", ""),
                ("src/caller.rs", caller_src),
            ],
        );
        let (_m, out) = run_rust(dir.path(), &Config::default()).unwrap();
        assert!(
            out.report.complete,
            "explicit opaque import must beat same-block glob: {caller_src}"
        );
    }

    // 2. `use std::os::linux::raw::mode_t as item;` is a type and must beat `use crate::a::*;`.
    let raw_dir = tempdir().unwrap();
    write_files(
        raw_dir.path(),
        &[
            (
                "Cargo.toml",
                "[package]\nname = \"r13-linux-raw\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
            ),
            ("src/lib.rs", "pub mod a;\npub mod caller;\n"),
            ("src/a.rs", "pub mod item;\n"),
            ("src/a/item.rs", ""),
            (
                "src/caller.rs",
                "pub fn call() { use crate::a::*; use std::os::linux::raw::mode_t as item; let _ = item::MAX; }\n",
            ),
        ],
    );
    let (_m_raw, out_raw) = run_rust(raw_dir.path(), &Config::default()).unwrap();
    assert!(
        out_raw.report.complete,
        "std::os::linux::raw::mode_t must beat same-block glob a::*"
    );
}
