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
