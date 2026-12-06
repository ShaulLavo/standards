use std::fs;
use std::path::Path;
use structure_lint_core::config::Config;
use structure_lint_core::engine::{
    EXIT_CLEAN, EXIT_ERROR, EXIT_FINDINGS, LanguageFrontend, evaluate,
};
use structure_lint_core::model::Model;
use structure_lint_core::report::{build_graph_report, render_graph_json, render_json};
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
    let graph_json = render_graph_json(&build_graph_report(&model));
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

#[test]
fn loose_subdir_resolves_parent_tsconfig_alias_and_closure_validates_neighbor_tsconfig() {
    let ok_dir = tempdir().unwrap();
    write_files(
        ok_dir.path(),
        &[
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","paths":{"@/*":["./src/*"]}}}"#,
            ),
            ("src/b.ts", "export const b = 1;\n"),
            (
                "src/a.ts",
                "import { b } from '@/b';\nexport const a = b + 1;\n",
            ),
        ],
    );
    let (model, out) = run_ts(&ok_dir.path().join("src")).unwrap();
    assert_eq!(out.exit_code, EXIT_CLEAN);
    assert!(out.report.complete);
    assert_eq!(out.report.unresolved_internal, 0);
    assert_eq!(model.edges.len(), 1);

    let broken_neighbor = tempdir().unwrap();
    write_files(
        broken_neighbor.path(),
        &[
            (
                "structure-lint.toml",
                "projects = [\"apps/web/tsconfig.json\"]\n",
            ),
            (
                "apps/web/tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"},"include":["src/**/*"]}"#,
            ),
            (
                "apps/web/src/a.ts",
                "import { s } from '../../shared/s';\nexport const a = s + 1;\n",
            ),
            ("apps/shared/tsconfig.json", "{ broken json"),
            ("apps/shared/s.ts", "export const s = 1;\n"),
        ],
    );
    let err = run_ts(broken_neighbor.path()).unwrap_err();
    assert!(
        err.contains("invalid JSON"),
        "broken neighbor tsconfig on closure file must fail closed: {err}"
    );
}

#[test]
fn strict_tsconfig_validation_multi_extends_and_exact_path_patterns() {
    let bad_refs = tempdir().unwrap();
    write_files(
        bad_refs.path(),
        &[
            ("tsconfig.json", r#"{"references":"not-an-array"}"#),
            ("src/a.ts", "export const a = 1;\n"),
        ],
    );
    let err = run_ts(bad_refs.path()).unwrap_err();
    assert!(
        err.contains("\"references\" must be an array"),
        "unexpected error: {err}"
    );

    let empty_non_solution = tempdir().unwrap();
    write_files(
        empty_non_solution.path(),
        &[
            ("structure-lint.toml", "projects = [\"tsconfig.json\"]\n"),
            (
                "tsconfig.json",
                r#"{"include":["missing/**/*"],"references":[{"path":"./tsconfig.app.json"}]}"#,
            ),
            ("tsconfig.app.json", r#"{"include":["src/**/*"]}"#),
            ("src/a.ts", "export const a = 1;\n"),
        ],
    );
    let err = run_ts(empty_non_solution.path()).unwrap_err();
    assert!(
        err.contains("admitted zero source files"),
        "non-solution explicit project with unmatched include must fail: {err}"
    );

    let multi_ext = tempdir().unwrap();
    write_files(
        multi_ext.path(),
        &[
            (
                "tsconfig.a.json",
                r#"{"compilerOptions":{"allowJs":true,"isolatedModules":true}}"#,
            ),
            (
                "tsconfig.b.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            (
                "tsconfig.json",
                r#"{"extends":["./tsconfig.a.json","./tsconfig.b.json"],"include":["src/**/*"]}"#,
            ),
            ("src/a.js", "export const a = 1;\n"),
        ],
    );
    let (_m, out) = run_ts(multi_ext.path()).unwrap();
    assert_eq!(out.exit_code, EXIT_CLEAN);
    assert_eq!(
        out.report.files, 1,
        "allowJs:true from first base in extends array must be preserved"
    );

    let paths_dir = tempdir().unwrap();
    write_files(
        paths_dir.path(),
        &[
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","paths":{"my-lib":["./src/missing.ts"],"data/*/local":["./src/data/*/local.ts"]}}}"#,
            ),
            (
                "src/a.ts",
                "import { x } from 'my-lib';\nimport { ext } from 'data/remote';\nexport const a = [x, ext];\n",
            ),
        ],
    );
    let (_m2, out2) = run_ts(paths_dir.path()).unwrap();
    assert_eq!(out2.exit_code, EXIT_ERROR);
    assert_eq!(out2.report.unresolved_internal, 1);
    assert_eq!(out2.report.unresolved_imports[0].specifier, "my-lib");
}

#[test]
fn built_dist_matches_clean_checkout_and_exports_and_missing_local_deps_fail_closed() {
    let built_dir = tempdir().unwrap();
    write_files(
        built_dir.path(),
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
            ("dist/index.js", "export const ok = 1;\n"),
            (
                "scripts/helper.ts",
                "import { ok } from '../dist/index.js';\nexport const h = ok;\n",
            ),
        ],
    );
    let (model, out) = run_ts(built_dir.path()).unwrap();
    assert_eq!(out.exit_code, EXIT_CLEAN);
    assert_eq!(model.edges.len(), 1);
    let graph_json = render_graph_json(&build_graph_report(&model));
    assert!(
        graph_json.contains("\"to\": \"src/index.ts\""),
        "built dist import must redirect to src/index.ts: {graph_json}"
    );

    let unexported_dir = tempdir().unwrap();
    write_files(
        unexported_dir.path(),
        &[
            ("package.json", r#"{"workspaces":["packages/*"]}"#),
            (
                "packages/lib/package.json",
                r#"{"name":"@ws/lib","exports":{".":"./dist/index.js"}}"#,
            ),
            ("packages/lib/src/index.ts", "export const ok = 1;\n"),
            ("packages/lib/src/hidden.ts", "export const secret = 2;\n"),
            (
                "packages/app/package.json",
                r#"{"name":"@ws/app","dependencies":{"@ws/lib":"workspace:*","@ws/missing":"workspace:*"}}"#,
            ),
            (
                "packages/app/tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            (
                "packages/app/src/main.ts",
                "import { ok } from '@ws/lib';\nimport { secret } from '@ws/lib/hidden';\nimport { m } from '@ws/missing';\nexport const res = [ok, secret, m];\n",
            ),
        ],
    );
    let (_m2, out2) = run_ts(unexported_dir.path()).unwrap();
    assert_eq!(out2.exit_code, EXIT_ERROR);
    let specs: Vec<&str> = out2
        .report
        .unresolved_imports
        .iter()
        .map(|u| u.specifier.as_str())
        .collect();
    assert!(specs.contains(&"@ws/lib/hidden"), "got: {specs:?}");
    assert!(specs.contains(&"@ws/missing"), "got: {specs:?}");
    assert!(!specs.contains(&"@ws/lib"), "got: {specs:?}");
}

#[test]
fn type_only_unresolved_fails_closed_and_graph_emits_exact_edge_kinds() {
    let missing_type = tempdir().unwrap();
    write_files(
        missing_type.path(),
        &[
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            (
                "src/a.ts",
                "import type { Missing } from './missing';\nexport type A = Missing;\n",
            ),
        ],
    );
    let (_m, out) = run_ts(missing_type.path()).unwrap();
    assert_eq!(out.exit_code, EXIT_ERROR);
    assert!(!out.report.complete);
    assert_eq!(out.report.unresolved_internal, 1);

    let kinds_dir = tempdir().unwrap();
    write_files(
        kinds_dir.path(),
        &[
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            (
                "src/a/types.ts",
                "import { v } from '../b/val';\nexport interface T { n: typeof v; }\n",
            ),
            (
                "src/b/val.ts",
                "import type { T } from '../a/types';\nexport const v = 1;\nexport type UseT = T;\n",
            ),
            ("src/c/side.ts", "export const init = true;\n"),
            (
                "src/d/entry.ts",
                "import '../c/side';\nexport { v } from '../b/val';\n",
            ),
        ],
    );
    let (model, out) = run_ts(kinds_dir.path()).unwrap();
    assert_eq!(
        out.exit_code, EXIT_CLEAN,
        "type-only back-edge must not form cycle"
    );
    assert!(out.report.complete);
    let graph_json = render_graph_json(&build_graph_report(&model));
    assert!(
        graph_json.contains("\"kind\": \"type-only\""),
        "{graph_json}"
    );
    assert!(
        graph_json.contains("\"kind\": \"side-effect\""),
        "{graph_json}"
    );
    assert!(
        graph_json.contains("\"kind\": \"re-export\""),
        "{graph_json}"
    );
}

#[test]
fn sfc_unclosed_script_fails_closed_and_commented_script_is_ignored() {
    let bad_sfc = tempdir().unwrap();
    write_files(
        bad_sfc.path(),
        &[
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            (
                "src/Broken.vue",
                "<script lang=\"ts\">\nexport const x = 1;\n",
            ),
        ],
    );
    let err = run_ts(bad_sfc.path()).unwrap_err();
    assert!(err.contains("unclosed <script>"), "unexpected error: {err}");

    let good_sfc = tempdir().unwrap();
    write_files(
        good_sfc.path(),
        &[
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            ("src/real.ts", "export const ok = 1;\n"),
            (
                "src/Good.vue",
                "<!-- <script lang=\"ts\">import './does-not-exist';</script> -->\n<script setup lang=\"ts\">\nimport { ok } from './real';\nconsole.log(ok);\n</script >\n",
            ),
        ],
    );
    let (model, out) = run_ts(good_sfc.path()).unwrap();
    assert_eq!(out.exit_code, EXIT_CLEAN);
    assert!(out.report.complete);
    assert_eq!(model.edges.len(), 1);
}

#[test]
fn shadowed_bindings_update_ops_type_reexports_factories_and_cross_file_prop_drilling() {
    // 1. Shadowed import binding must not create a false runtime cycle.
    let shadow_cycle = tempdir().unwrap();
    write_files(
        shadow_cycle.path(),
        &[
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            (
                "src/a/index.ts",
                "import { B } from '../b/index';\nexport function f(B: number) { return B + 1; }\nexport type UseB = B;\nexport const a = 1;\n",
            ),
            (
                "src/b/index.ts",
                "import { a } from '../a/index';\nexport class B { x = a; }\n",
            ),
        ],
    );
    let (_m1, out1) = run_ts(shadow_cycle.path()).unwrap();
    assert_eq!(
        out1.exit_code, EXIT_CLEAN,
        "shadowing parameter B must not turn type-only import into runtime cycle"
    );

    // 2. Shadowed state param must not trigger shared-state; ++ update must trigger shared-state;
    //    export type + imported factory + ++ update must trigger field-leak.
    let state_and_leak = tempdir().unwrap();
    write_files(
        state_and_leak.path(),
        &[
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            (
                "src/state.ts",
                "export const state = { count: 0 };\nexport const shadowOnly = { count: 0 };\n",
            ),
            (
                "src/account.ts",
                "class Account { public balance = 0; add(n: number) { this.balance += n; } }\nexport type { Account as Acc };\nexport function makeAccount(): Account { return new Account(); }\n",
            ),
            (
                "src/w1.ts",
                "import { state, shadowOnly } from './state';\nimport { makeAccount } from './account';\nexport function f(shadowOnly: { count: number }) {\n  shadowOnly.count++;\n  state.count++;\n  const a = makeAccount();\n  a.balance++;\n}\n",
            ),
            (
                "src/w2.ts",
                "import { state, shadowOnly } from './state';\nexport function g(shadowOnly: { count: number }) {\n  shadowOnly.count = 5;\n  state.count++;\n}\n",
            ),
        ],
    );
    let (_m2, out2) = run_ts(state_and_leak.path()).unwrap();
    let pairs: Vec<(&str, &str)> = out2
        .report
        .findings
        .iter()
        .map(|f| (f.rule.as_str(), f.key.as_str()))
        .collect();
    assert!(
        pairs.contains(&("shared-state", "src/state.ts#state")),
        "got: {pairs:?}"
    );
    assert!(
        !pairs.iter().any(|(_, k)| k.contains("shadowOnly")),
        "shadowed parameter must not trigger shared-state: {pairs:?}"
    );
    assert!(
        pairs.contains(&("field-leak", "src/account.ts#Account.balance")),
        "imported factory + ++ write must trigger field-leak: {pairs:?}"
    );

    // 3. Longer single-file prop branch must not mask a parallel cross-file prop-drilling chain.
    let drill = tempdir().unwrap();
    write_files(
        drill.path(),
        &[
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","jsx":"preserve"}}"#,
            ),
            (
                "src/A.tsx",
                "import { B } from './B';\nfunction L4({ user }: { user: string }) { return <i>{user}</i>; }\nfunction L3({ user }: { user: string }) { return <L4 user={user} />; }\nfunction L2({ user }: { user: string }) { return <L3 user={user} />; }\nfunction L1({ user }: { user: string }) { return <L2 user={user} />; }\nexport function A({ user }: { user: string }) { return <><L1 user={user} /><B user={user} /></>; }\n",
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
        ],
    );
    let (_m3, out3) = run_ts(drill.path()).unwrap();
    assert!(
        out3.report
            .findings
            .iter()
            .any(|f| f.rule == "prop-drilling" && f.measure == 3),
        "cross-file 3-hop chain must not be hidden by 4-hop single-file branch: {:?}",
        out3.report.findings
    );
}

#[test]
fn duplicate_type_preserves_literal_whitespace_and_gitignore_blocks_closure() {
    let dir = tempdir().unwrap();
    write_files(
        dir.path(),
        &[
            (".gitignore", "ignored_dir/\n"),
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            (
                "src/a.ts",
                "export type Mode = 'show all' | 'active' | 'done';\nimport { hidden } from '../ignored_dir/secret';\nexport const a = hidden;\n",
            ),
            (
                "src/b.ts",
                "export type Mode = 'show  all' | 'active' | 'done';\n",
            ),
            ("ignored_dir/secret.ts", "export const hidden = 1;\n"),
        ],
    );
    let (_m, out) = run_ts(dir.path()).unwrap();
    assert!(
        !out.report
            .findings
            .iter()
            .any(|f| f.rule == "duplicate-type"),
        "distinct literal whitespace must not collide as duplicate-type: {:?}",
        out.report.findings
    );
    assert_eq!(
        out.report.files, 2,
        "gitignored file must not be admitted via import closure"
    );
}
