use std::fs;
use std::path::Path;
use structure_lint_core::config::Config;
use structure_lint_core::engine::{
    EXIT_CLEAN, EXIT_ERROR, EXIT_FINDINGS, LanguageFrontend, evaluate,
};
use structure_lint_core::model::Model;
use structure_lint_core::report::{render_graph_json, render_json};
use structure_lint_ts::TsFrontend;
use tempfile::tempdir;

fn write_files(root: &Path, files: &[(&str, &str)]) {
    for (rel, content) in files {
        let full = root.join(rel);
        if let Some(parent) = full.parent() {
            fs::create_dir_all(parent).expect("create parent dirs");
        }
        fs::write(&full, content).expect("write fixture file");
    }
}

fn run_ts(root: &Path) -> Result<(Model, structure_lint_core::engine::ScanOutcome), String> {
    let canon = root.canonicalize().expect("canonicalize tempdir");
    let config = Config::load(&canon).map_err(|e| e.to_string())?;
    let mut model = Model::new(canon.clone());
    TsFrontend
        .collect(&canon, &config, &mut model)
        .map_err(|e| e.to_string())?;
    let outcome = evaluate(&model, &config, &[]);
    Ok((model, outcome))
}

#[test]
fn f14_unowned_shared_import_closure_and_unresolved_alias_fail_closed() {
    let dir = tempdir().unwrap();
    write_files(
        dir.path(),
        &[
            (
                "apps/web/tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"},"include":["src/**/*"]}"#,
            ),
            (
                "apps/web/src/a.ts",
                "import { shared } from '../../shared/s';\nexport const a = shared + 1;\n",
            ),
            (
                "apps/shared/s.ts",
                "import { missing } from '@/does-not-exist';\nexport const shared = missing;\n",
            ),
        ],
    );

    let (_model, outcome) = run_ts(dir.path()).expect("collection succeeds with unresolved record");
    assert_eq!(outcome.exit_code, EXIT_ERROR);
    assert!(!outcome.report.complete);
    assert_eq!(outcome.report.files, 2);
    assert_eq!(outcome.report.unresolved_internal, 1);
    assert_eq!(
        outcome.report.unresolved_imports[0].file,
        "apps/shared/s.ts"
    );
    assert_eq!(
        outcome.report.unresolved_imports[0].specifier,
        "@/does-not-exist"
    );
}

#[test]
fn unlisted_shared_file_participating_in_module_cycle_is_caught() {
    let dir = tempdir().unwrap();
    write_files(
        dir.path(),
        &[
            (
                "apps/web/tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"},"include":["src/**/*"]}"#,
            ),
            (
                "apps/web/src/a.ts",
                "import { s } from '../../shared/s';\nexport const a = s + 1;\n",
            ),
            (
                "apps/shared/s.ts",
                "import { a } from '../web/src/a';\nexport const s = a + 1;\n",
            ),
        ],
    );

    let (_model, outcome) = run_ts(dir.path()).unwrap();
    assert_eq!(outcome.exit_code, EXIT_FINDINGS);
    assert!(outcome.report.complete);
    assert_eq!(outcome.report.files, 2);
    assert_eq!(outcome.report.findings.len(), 1);
    assert_eq!(outcome.report.findings[0].rule, "module-cycle");
    assert_eq!(
        outcome.report.findings[0].key,
        "apps/shared <-> apps/web/src"
    );
    assert_eq!(outcome.report.findings[0].measure, 2);
    assert_eq!(outcome.report.findings[0].unit, "edges");
}

#[test]
fn f7b_partial_cover_and_configless_nested_root_admit_loose_sources() {
    let dir = tempdir().unwrap();
    write_files(
        dir.path(),
        &[
            (
                "packages/web/tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            ("packages/web/src/a.ts", "export const a = 1;\n"),
            (
                "packages/web/src/b.ts",
                "import { a } from './a';\nexport const b = a;\n",
            ),
            ("scripts/tool.ts", "export const tool = 42;\n"),
        ],
    );

    let (_model, full) = run_ts(dir.path()).unwrap();
    assert_eq!(full.exit_code, EXIT_CLEAN);
    assert_eq!(full.report.files, 3);

    // Scanning directly inside `packages/web/src` (above which tsconfig.json sits) still admits both files.
    let (_model2, nested) = run_ts(&dir.path().join("packages/web/src")).unwrap();
    assert_eq!(nested.exit_code, EXIT_CLEAN);
    assert_eq!(nested.report.files, 2);
}

#[test]
fn nuxt4_parent_relative_include_and_sfc_resolution() {
    let dir = tempdir().unwrap();
    write_files(
        dir.path(),
        &[
            (
                "tsconfig.json",
                r#"{"files":[],"references":[{"path":"./.nuxt/tsconfig.app.json"}]}"#,
            ),
            (
                ".nuxt/tsconfig.app.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","paths":{"~/*":["../app/*"]}},"include":["../app/**/*"]}"#,
            ),
            ("app/composables/c.ts", "export const val = 1;\n"),
            (
                "app/pages/index.vue",
                "<script setup lang=\"ts\">\nimport { val } from '~/composables/c';\nconsole.log(val);\n</script>\n<template><div/></template>\n",
            ),
        ],
    );

    let (model, outcome) = run_ts(dir.path()).unwrap();
    assert_eq!(outcome.exit_code, EXIT_CLEAN);
    assert!(outcome.report.complete);
    assert_eq!(outcome.report.files, 2);
    assert_eq!(outcome.report.unresolved_internal, 0);
    let graph_json = render_graph_json(&model, &outcome.report);
    assert!(graph_json.contains("app/pages/index.vue"));
    assert!(graph_json.contains("app/composables/c.ts"));
}

#[test]
fn broken_extends_missing_explicit_file_and_reference_cycles_fail_closed() {
    let bad_extends = tempdir().unwrap();
    write_files(
        bad_extends.path(),
        &[
            ("tsconfig.json", r#"{"extends":"./does-not-exist.json"}"#),
            ("src/a.ts", "export const a = 1;\n"),
        ],
    );
    let err = run_ts(bad_extends.path()).unwrap_err();
    assert!(err.contains("extends"), "unexpected error: {err}");

    let bad_file = tempdir().unwrap();
    write_files(
        bad_file.path(),
        &[("tsconfig.json", r#"{"files":["src/missing.ts"]}"#)],
    );
    let err = run_ts(bad_file.path()).unwrap_err();
    assert!(
        err.contains("missing explicit \"files\""),
        "unexpected error: {err}"
    );

    let cyclic_refs = tempdir().unwrap();
    write_files(
        cyclic_refs.path(),
        &[
            (
                "tsconfig.json",
                r#"{"files":[],"references":[{"path":"./tsconfig.a.json"}]}"#,
            ),
            (
                "tsconfig.a.json",
                r#"{"files":[],"references":[{"path":"./tsconfig.b.json"}]}"#,
            ),
            (
                "tsconfig.b.json",
                r#"{"files":[],"references":[{"path":"./tsconfig.a.json"}]}"#,
            ),
        ],
    );
    let err = run_ts(cyclic_refs.path()).unwrap_err();
    assert!(
        err.contains("cyclic tsconfig references"),
        "unexpected error: {err}"
    );
}

#[test]
fn allow_js_and_scripts_build_ts_admission_and_unbuilt_dist_redirect() {
    let dir = tempdir().unwrap();
    write_files(
        dir.path(),
        &[
            (
                "package.json",
                r#"{"name":"demo-pkg","main":"./dist/index.js","exports":{".":"./dist/index.js"}}"#,
            ),
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"},"include":["src","scripts/**/*.ts"]}"#,
            ),
            ("src/index.ts", "export const ok = 1;\n"),
            (
                "scripts/build/helper.ts",
                "import { ok } from '../../dist/index.js';\nexport const h = ok;\n",
            ),
            ("scripts/ignored.mjs", "export const m = 1;\n"),
        ],
    );

    let (model, outcome) = run_ts(dir.path()).unwrap();
    assert_eq!(outcome.exit_code, EXIT_CLEAN);
    assert!(outcome.report.complete);
    assert_eq!(
        outcome.report.files, 2,
        "scripts/build/helper.ts admitted, ignored.mjs excluded"
    );
    assert_eq!(outcome.report.unresolved_internal, 0);
    assert_eq!(model.edges.len(), 1);
}

#[test]
fn inherited_isolated_modules_and_preserve_const_enums_control_const_enum_cycles() {
    let base_off = tempdir().unwrap();
    write_files(
        base_off.path(),
        &[
            (
                "tsconfig.base.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            ("tsconfig.json", r#"{"extends":"./tsconfig.base.json"}"#),
            (
                "src/a/index.ts",
                "import { Mode } from '../b/index';\nexport const x = Mode.Fast;\nexport const a = 1;\n",
            ),
            (
                "src/b/index.ts",
                "import { a } from '../a/index';\nexport const enum Mode { Fast = 1 }\nexport const b = a + 1;\n",
            ),
        ],
    );
    let (_m1, off_out) = run_ts(base_off.path()).unwrap();
    assert_eq!(
        off_out.exit_code, EXIT_CLEAN,
        "const enum is erased without isolatedModules"
    );

    let base_on = tempdir().unwrap();
    write_files(
        base_on.path(),
        &[
            (
                "tsconfig.base.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","isolatedModules":true}}"#,
            ),
            ("tsconfig.json", r#"{"extends":"./tsconfig.base.json"}"#),
            (
                "src/a/index.ts",
                "import { Mode } from '../b/index';\nexport const x = Mode.Fast;\nexport const a = 1;\n",
            ),
            (
                "src/b/index.ts",
                "import { a } from '../a/index';\nexport const enum Mode { Fast = 1 }\nexport const b = a + 1;\n",
            ),
        ],
    );
    let (_m2, on_out) = run_ts(base_on.path()).unwrap();
    assert_eq!(on_out.exit_code, EXIT_FINDINGS);
    assert_eq!(on_out.report.findings[0].rule, "module-cycle");
}

#[test]
fn tangle_catches_type_only_method_calls_and_exempts_pure_static_wiring() {
    let tangled = tempdir().unwrap();
    write_files(
        tangled.path(),
        &[
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            (
                "src/a.ts",
                "import type { B } from './b';\nexport class A {\n  private b!: B;\n  run() { this.b.step(); }\n}\n",
            ),
            (
                "src/b.ts",
                "import type { A } from './a';\nexport class B {\n  private a!: A;\n  step() { this.a.run(); }\n}\n",
            ),
        ],
    );
    let (_m, out) = run_ts(tangled.path()).unwrap();
    assert!(out.report.findings.iter().any(|f| f.rule == "tangle"));

    let wiring_only = tempdir().unwrap();
    write_files(
        wiring_only.path(),
        &[
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            (
                "src/a.ts",
                "import { B } from './b';\nexport class A {\n  static create() { return new B(new A()); }\n  work() { return 1; }\n}\n",
            ),
            (
                "src/b.ts",
                "import type { A } from './a';\nexport class B {\n  constructor(private a: A) {}\n  go() { return this.a.work(); }\n}\n",
            ),
        ],
    );
    let (_m2, out2) = run_ts(wiring_only.path()).unwrap();
    assert!(
        !out2.report.findings.iter().any(|f| f.rule == "tangle"),
        "pure static new Partner(this) wiring should not trigger tangle: {:?}",
        out2.report.findings
    );
}

#[test]
fn field_leak_and_shared_state_respect_callback_and_registry_exemptions() {
    let dir = tempdir().unwrap();
    write_files(
        dir.path(),
        &[
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            (
                "src/account.ts",
                "export class Account {\n  public balance = 0;\n  public onChange: () => void = () => {};\n  deposit(n: number) { this.balance += n; }\n}\n",
            ),
            (
                "src/state.ts",
                "export const cache: Record<string, number> = {};\nexport const handlers: Record<string, () => void> = {};\n",
            ),
            (
                "src/writer1.ts",
                "import { Account } from './account';\nimport { cache, handlers } from './state';\nexport function w1(a: Account) {\n  a.balance = 10;\n  a.onChange = () => {};\n  cache.x = 1;\n  handlers.a = () => {};\n}\n",
            ),
            (
                "src/writer2.ts",
                "import { cache, handlers } from './state';\nexport function w2() {\n  cache.y = 2;\n  handlers.b = () => {};\n}\n",
            ),
        ],
    );

    let (_m, out) = run_ts(dir.path()).unwrap();
    let rules: Vec<(&str, &str)> = out
        .report
        .findings
        .iter()
        .map(|f| (f.rule.as_str(), f.key.as_str()))
        .collect();
    assert!(rules.contains(&("field-leak", "src/account.ts#Account.balance")));
    assert!(!rules.iter().any(|(_, k)| k.contains("onChange")));
    assert!(rules.contains(&("shared-state", "src/state.ts#cache")));
    assert!(!rules.iter().any(|(_, k)| k.contains("handlers")));
}

#[test]
fn shallow_module_wide_injection_and_forward_ref_trigger_and_exempt_cleanly() {
    let dir = tempdir().unwrap();
    write_files(
        dir.path(),
        &[
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","experimentalDecorators":true}}"#,
            ),
            (
                "src/target.ts",
                "export function f1(a: number) { return a; }\nexport function f2(a: number) { return a; }\nexport function f3(a: number) { return a; }\n",
            ),
            (
                "src/facade.ts",
                "import { f1, f2, f3 } from './target';\nexport function w1(a: number) { return f1(a); }\nexport function w2(a: number) { return f2(a); }\nexport function w3(a: number) { return f3(a); }\n",
            ),
            (
                "src/services.ts",
                "export class S1 { a() {} }\nexport class S2 { a() {} }\nexport class S3 { a() {} }\nexport class S4 { a() {} }\nexport class S5 { a() {} }\nexport class S6 { a() {} }\nexport class S7 { a() {} }\nexport class S8 { a() {} }\nexport class S9 { a() {} }\nexport class S10 { a() {} }\n",
            ),
            (
                "src/god.ts",
                "import { forwardRef } from '@nestjs/common';\nimport { S1, S2, S3, S4, S5, S6, S7, S8, S9, S10 } from './services';\nexport class God {\n  constructor(a: S1, b: S2, c: S3, d: S4, e: S5, f: S6, g: S7, h: S8, i: S9, j: S10) {\n    void [a, b, c, d, e, f, g, h, i, j, forwardRef(() => S1)];\n  }\n}\n",
            ),
        ],
    );

    let (_m, out) = run_ts(dir.path()).unwrap();
    let rule_ids: Vec<&str> = out
        .report
        .findings
        .iter()
        .map(|f| f.rule.as_str())
        .collect();
    assert!(rule_ids.contains(&"shallow-module"));
    assert!(rule_ids.contains(&"wide-injection"));
    assert!(rule_ids.contains(&"forward-ref"));
}

#[test]
fn prop_drilling_wide_component_and_duplicate_type_with_shrinkable_key() {
    let dir = tempdir().unwrap();
    let mut wide_hooks =
        String::from("import { useState, useEffect } from 'react';\nexport function Mega() {\n");
    for i in 0..10 {
        wide_hooks.push_str(&format!("  const [s{i}] = useState(0);\n"));
    }
    for i in 0..6 {
        wide_hooks.push_str(&format!("  useEffect(() => {{ void s{i}; }}, []);\n"));
    }
    wide_hooks.push_str("  return <div>{s0}</div>;\n}\n");

    write_files(
        dir.path(),
        &[
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","jsx":"preserve"}}"#,
            ),
            (
                "src/A.tsx",
                "import { B } from './B';\nexport function A({ user }: { user: string }) { return <B user={user} />; }\n",
            ),
            (
                "src/B.tsx",
                "import { C } from './C';\nexport function B({ user }: { user: string }) { return <C user={user} />; }\n",
            ),
            (
                "src/C.tsx",
                "import { D } from './D';\nexport function C({ user }: { user: string }) { return <D user={user} />; }\n",
            ),
            (
                "src/D.tsx",
                "export function D({ user }: { user: string }) { return <b>{user}</b>; }\n",
            ),
            ("src/Mega.tsx", &wide_hooks),
            (
                "src/t1.ts",
                "export interface Item { id: string; name: string; kind: string; count: number; }\n",
            ),
            (
                "src/t2.ts",
                "export interface Item { id: string; name: string; kind: string; count: number; }\n",
            ),
            (
                "src/v1/ver.ts",
                "export interface Ver { id: string; name: string; kind: string; count: number; }\n",
            ),
            (
                "src/v2/ver.ts",
                "export interface Ver { id: string; name: string; kind: string; count: number; }\n",
            ),
        ],
    );

    let (_m1, out1) = run_ts(dir.path()).unwrap();
    let (_m2, out2) = run_ts(dir.path()).unwrap();
    assert_eq!(
        render_json(&out1.report),
        render_json(&out2.report),
        "report must be deterministic"
    );

    assert!(
        out1.report
            .findings
            .iter()
            .any(|f| f.rule == "prop-drilling" && f.measure == 3)
    );
    assert!(
        out1.report
            .findings
            .iter()
            .any(|f| f.rule == "wide-component" && f.measure == 16)
    );
    let dups: Vec<_> = out1
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "duplicate-type")
        .collect();
    assert_eq!(dups.len(), 1, "versioned v1/v2 copies must be exempt");
    assert!(
        dups[0].key.starts_with(".#Item#"),
        "shrinkable duplicate-type key: {}",
        dups[0].key
    );
    assert_eq!(dups[0].measure, 2);
}

#[test]
fn configless_nested_root_inherits_ancestor_emit_flags_and_fails_on_broken_ancestor() {
    let ok_dir = tempdir().unwrap();
    write_files(
        ok_dir.path(),
        &[
            (
                "packages/pkg/tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","isolatedModules":true}}"#,
            ),
            (
                "packages/pkg/src/a/index.ts",
                "import { Mode } from '../b/index';\nexport const x = Mode.Fast;\nexport const a = 1;\n",
            ),
            (
                "packages/pkg/src/b/index.ts",
                "import { a } from '../a/index';\nexport const enum Mode { Fast = 1 }\nexport const b = a + 1;\n",
            ),
        ],
    );
    let (_m, out) = run_ts(&ok_dir.path().join("packages/pkg/src")).unwrap();
    assert_eq!(out.exit_code, EXIT_FINDINGS);
    assert_eq!(out.report.findings[0].rule, "module-cycle");

    let broken_dir = tempdir().unwrap();
    write_files(
        broken_dir.path(),
        &[
            (
                "packages/pkg/tsconfig.json",
                r#"{"extends":"./missing-base.json"}"#,
            ),
            ("packages/pkg/src/a.ts", "export const a = 1;\n"),
        ],
    );
    let err = run_ts(&broken_dir.path().join("packages/pkg/src")).unwrap_err();
    assert!(
        err.contains("extends"),
        "broken ancestor extends must fail closed: {err}"
    );
}

#[cfg(unix)]
#[test]
fn dangling_tsconfig_symlink_fails_closed() {
    let dir = tempdir().unwrap();
    write_files(dir.path(), &[("src/a.ts", "export const a = 1;\n")]);
    std::os::unix::fs::symlink(
        dir.path().join("does-not-exist.json"),
        dir.path().join("tsconfig.json"),
    )
    .unwrap();
    let err = run_ts(dir.path()).unwrap_err();
    assert!(
        err.contains("cannot read tsconfig"),
        "dangling tsconfig symlink must fail closed: {err}"
    );
}
