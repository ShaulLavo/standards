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
