use std::fs;
use std::path::Path;
use structure_lint_core::config::Config;
use structure_lint_core::engine::{
    CollectMode, EXIT_CLEAN, EXIT_ERROR, EXIT_FINDINGS, LanguageFrontend, evaluate,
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
        .collect(&canon, &config, &mut model, CollectMode::Full)
        .map_err(|e| e.to_string())?;
    let outcome = evaluate(&model, &config, &[], &[]);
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
fn file_ignore_preserves_nested_project_discovery() {
    let dir = tempdir().unwrap();
    write_files(
        dir.path(),
        &[
            ("structure-lint.toml", r#"ignore = ["pkg/sub/x.ts"]"#),
            ("tsconfig.json", r#"{"files":["root.ts"]}"#),
            ("root.ts", "export const root = 1;\n"),
            ("pkg/sub/tsconfig.json", "{}"),
            ("pkg/sub/x.ts", "export const ignored = 1;\n"),
            (
                "pkg/sub/a/a.ts",
                "import { b } from '../b/b';\nexport const a = () => b();\n",
            ),
            (
                "pkg/sub/b/b.ts",
                "import { a } from '../a/a';\nexport const b = () => a();\n",
            ),
        ],
    );

    let (_, outcome) = run_ts(dir.path()).unwrap();
    assert_eq!(outcome.exit_code, EXIT_FINDINGS);
    assert_eq!(outcome.report.files, 3);
    assert_eq!(outcome.report.findings[0].rule, "module-cycle");

    write_files(
        dir.path(),
        &[("structure-lint.toml", r#"ignore = ["pkg/sub/**"]"#)],
    );
    let (_, outcome) = run_ts(dir.path()).unwrap();
    assert_eq!(outcome.exit_code, EXIT_CLEAN);
    assert_eq!(outcome.report.files, 1);
}

#[test]
fn ignored_manifests_do_not_configure_loose_sources_or_their_imports() {
    for manifest in ["pkg/staged/tsconfig.json", "pkg/staged/jsconfig.json"] {
        let dir = tempdir().unwrap();
        write_files(
            dir.path(),
            &[
                (manifest, "{not valid JSON}"),
                (
                    "pkg/staged/a.ts",
                    "import { b } from './b';\nexport const a = b;\n",
                ),
                ("pkg/staged/b.ts", "export const b = 1;\n"),
            ],
        );
        let err = run_ts(dir.path()).unwrap_err();
        assert!(err.contains(manifest), "unexpected error: {err}");

        let config = format!("ignore = [\"{manifest}\"]\n");
        write_files(dir.path(), &[("structure-lint.toml", &config)]);
        let (_, outcome) = run_ts(dir.path()).unwrap();
        assert_eq!(outcome.exit_code, EXIT_CLEAN);
        assert_eq!(outcome.report.files, 2);
        assert_eq!(outcome.report.unresolved_internal, 0);
    }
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
    let graph_json = render_graph_json(&build_graph_report(&model, &[]));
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
#[cfg(unix)]
fn discovered_tsconfig_symlink_respects_ignores_on_its_target() {
    let dir = tempdir().unwrap();
    write_files(
        dir.path(),
        &[
            ("pkg/skipped/tsconfig.json", "{invalid JSON}"),
            ("src/a.ts", "export const a = 1;\n"),
        ],
    );
    std::os::unix::fs::symlink(
        "pkg/skipped/tsconfig.json",
        dir.path().join("tsconfig.json"),
    )
    .unwrap();
    let err = run_ts(dir.path()).unwrap_err();
    assert!(err.contains("invalid JSON"), "unexpected error: {err}");

    write_files(
        dir.path(),
        &[("structure-lint.toml", r#"ignore = ["pkg/skipped/**"]"#)],
    );
    let (_, outcome) = run_ts(dir.path()).unwrap();
    assert_eq!(outcome.exit_code, EXIT_CLEAN);
    assert_eq!(outcome.report.files, 1);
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
    let graph_json = render_graph_json(&build_graph_report(&model, &[]));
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
    let graph_json = render_graph_json(&build_graph_report(&model, &[]));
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

#[test]
fn ancestor_aliases_solution_paths_and_dot_extends_resolve_cleanly() {
    // 1. Owned child project scanning subdirectory borrows alias from parent root tsconfig.json.
    let sub_scan = tempdir().unwrap();
    write_files(
        sub_scan.path(),
        &[
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"paths":{"@/*":["./app/src/*"]}}}"#,
            ),
            ("app/tsconfig.json", r#"{"include":["src"]}"#),
            ("app/src/b.ts", "export const b = 1;\n"),
            (
                "app/src/a.ts",
                "import { b } from '@/b';\nexport const a = b + 1;\n",
            ),
        ],
    );
    let (m1, out1) = run_ts(&sub_scan.path().join("app")).unwrap();
    assert_eq!(out1.exit_code, EXIT_CLEAN);
    assert!(out1.report.complete);
    assert_eq!(m1.edges.len(), 1);

    // 2. Solution root tsconfig with paths + references exposes aliases to referenced child project.
    let sol = tempdir().unwrap();
    write_files(
        sol.path(),
        &[
            (
                "tsconfig.json",
                r#"{"files":[],"compilerOptions":{"paths":{"@/*":["./app/src/*"]}},"references":[{"path":"./app"}]}"#,
            ),
            ("app/tsconfig.json", r#"{"include":["src"]}"#),
            ("app/src/b.ts", "export const b = 1;\n"),
            (
                "app/src/a.ts",
                "import { b } from '@/b';\nexport const a = b + 1;\n",
            ),
        ],
    );
    let (m2, out2) = run_ts(sol.path()).unwrap();
    assert_eq!(out2.exit_code, EXIT_CLEAN);
    assert!(out2.report.complete);
    assert_eq!(m2.edges.len(), 1);

    // 3. Extensionless dotted extends (`./tsconfig.base`) resolves `./tsconfig.base.json`, not itself.
    let dotted = tempdir().unwrap();
    write_files(
        dotted.path(),
        &[
            (
                "tsconfig.base.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            ("tsconfig.json", r#"{"extends":"./tsconfig.base"}"#),
            ("src/a.ts", "export const a = 1;\n"),
        ],
    );
    let (_m3, out3) = run_ts(dotted.path()).unwrap();
    assert_eq!(out3.exit_code, EXIT_CLEAN);
    assert_eq!(out3.report.files, 1);
}

#[test]
fn workspace_exports_respects_conditions_root_dot_and_custom_source_entry() {
    // Inactive `browser` condition and absent `.` root export must fail closed.
    let cond_dir = tempdir().unwrap();
    write_files(
        cond_dir.path(),
        &[
            ("package.json", r#"{"workspaces":["packages/*"]}"#),
            (
                "packages/p/package.json",
                r#"{"name":"p","main":"./src/index.ts","exports":{"./feature":{"browser":"./dist/feature.js"}}}"#,
            ),
            ("packages/p/src/index.ts", "export const root = 1;\n"),
            ("packages/p/src/feature.ts", "export const f = 2;\n"),
            (
                "packages/app/tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            (
                "packages/app/src/main.ts",
                "import { f } from 'p/feature';\nimport { root } from 'p';\nexport const x = [f, root];\n",
            ),
        ],
    );
    let (_m1, out1) = run_ts(cond_dir.path()).unwrap();
    assert_eq!(out1.exit_code, EXIT_ERROR);
    let specs: Vec<&str> = out1
        .report
        .unresolved_imports
        .iter()
        .map(|u| u.specifier.as_str())
        .collect();
    assert!(specs.contains(&"p/feature"), "got: {specs:?}");
    assert!(specs.contains(&"p"), "got: {specs:?}");

    // Relative built import with `main: ./dist/index.js` + `source: ./src/main.ts` works identically
    // before and after `dist/index.js` exists on disk.
    let custom_src = tempdir().unwrap();
    write_files(
        custom_src.path(),
        &[
            (
                "packages/p/package.json",
                r#"{"name":"p","main":"./dist/index.js","source":"./src/main.ts"}"#,
            ),
            ("packages/p/src/main.ts", "export const val = 1;\n"),
            (
                "consumer/tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            (
                "consumer/a.ts",
                "import { val } from '../packages/p/dist/index.js';\nexport const a = val;\n",
            ),
        ],
    );
    let (m_clean, out_clean) = run_ts(custom_src.path()).unwrap();
    assert_eq!(out_clean.exit_code, EXIT_CLEAN);
    assert_eq!(m_clean.edges.len(), 1);
    let g_clean = render_graph_json(&build_graph_report(&m_clean, &[]));
    assert!(g_clean.contains("\"to\": \"packages/p/src/main.ts\""));

    write_files(
        custom_src.path(),
        &[("packages/p/dist/index.js", "export const val = 1;\n")],
    );
    let (m_built, out_built) = run_ts(custom_src.path()).unwrap();
    assert_eq!(out_built.exit_code, EXIT_CLEAN);
    assert_eq!(m_built.edges.len(), 1);
    assert_eq!(
        g_clean,
        render_graph_json(&build_graph_report(&m_built, &[]))
    );
}

#[test]
fn verbatim_module_syntax_preserves_inline_type_import_and_graph_only_skips_ts_rules() {
    let dir = tempdir().unwrap();
    write_files(
        dir.path(),
        &[
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","verbatimModuleSyntax":true}}"#,
            ),
            (
                "src/a/one.ts",
                "import { type T } from '../b/two';\nexport const n: T = 1;\nexport const a = 1;\n",
            ),
            (
                "src/b/two.ts",
                "import { a } from '../a/one';\nexport type T = number;\nexport const b = a + 1;\n",
            ),
        ],
    );
    let (_m, out) = run_ts(dir.path()).unwrap();
    assert_eq!(
        out.exit_code, EXIT_FINDINGS,
        "verbatimModuleSyntax:true emits `import {{}}` for inline `import {{ type T }}`"
    );
    assert_eq!(out.report.findings[0].rule, "module-cycle");

    // Declaration-level `import type` stays erased even with verbatimModuleSyntax: true.
    let decl_dir = tempdir().unwrap();
    write_files(
        decl_dir.path(),
        &[
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","verbatimModuleSyntax":true}}"#,
            ),
            (
                "src/a/one.ts",
                "import type { T } from '../b/two';\nexport const n: T = 1;\nexport const a = 1;\n",
            ),
            (
                "src/b/two.ts",
                "import { a } from '../a/one';\nexport type T = number;\nexport const b = a + 1;\n",
            ),
        ],
    );
    let (_m2, out2) = run_ts(decl_dir.path()).unwrap();
    assert_eq!(out2.exit_code, EXIT_CLEAN);

    // GraphOnly mode skips TS-specific language rules completely.
    let canon = dir.path().canonicalize().unwrap();
    let cfg = Config::load(&canon).unwrap();
    let mut graph_model = Model::new(canon.clone());
    TsFrontend
        .collect(&canon, &cfg, &mut graph_model, CollectMode::GraphOnly)
        .unwrap();
    assert!(graph_model.language_findings.is_empty());
    assert_eq!(graph_model.edges.len(), 2);
}

#[test]
fn sfc_comment_in_script_and_quoted_script_attr_and_shadowed_factory_and_nested_template() {
    // 1. Comment marker inside `<script>` must not blank a second `<script setup>`.
    let vue_comment = tempdir().unwrap();
    write_files(
        vue_comment.path(),
        &[
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            (
                "src/App.vue",
                "<script>const html = \"<!--\";</script>\n<script setup>import \"./missing\";</script>\n",
            ),
        ],
    );
    let (_m1, out1) = run_ts(vue_comment.path()).unwrap();
    assert_eq!(out1.exit_code, EXIT_ERROR);
    assert_eq!(out1.report.unresolved_internal, 1);

    // 2. Quoted `<script>` inside HTML attribute must not fail as unclosed script.
    let vue_attr = tempdir().unwrap();
    write_files(
        vue_attr.path(),
        &[
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            (
                "src/Attr.vue",
                "<template><div title=\"<script>\">Hi</div></template>\n",
            ),
        ],
    );
    let (_m2, out2) = run_ts(vue_attr.path()).unwrap();
    assert_eq!(out2.exit_code, EXIT_CLEAN);

    // 3. Shadowed local `make` parameter must not attribute writes to `Service.count`,
    //    while computed string-key `s["count"]++` on a real instance MUST trigger field-leak.
    let factory_dir = tempdir().unwrap();
    write_files(
        factory_dir.path(),
        &[
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            (
                "src/svc.ts",
                "export class Service { public count = 0; public score = 0; act() { return this.count; } }\nexport function make(): Service { return new Service(); }\n",
            ),
            (
                "src/shadow.ts",
                "import { make } from './svc';\nexport function run(make: () => { count: number }) {\n  const local = make();\n  local.count++;\n}\nexport const ref = make;\n",
            ),
            (
                "src/computed.ts",
                "import { make } from './svc';\nexport function bump() {\n  const s = make();\n  s[\"score\"]++;\n}\n",
            ),
        ],
    );
    let (_m3, out3) = run_ts(factory_dir.path()).unwrap();
    let leak_keys: Vec<&str> = out3
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "field-leak")
        .map(|f| f.key.as_str())
        .collect();
    assert!(
        !leak_keys.contains(&"src/svc.ts#Service.count"),
        "shadowed make param must not trigger field-leak: {leak_keys:?}"
    );
    assert!(
        leak_keys.contains(&"src/svc.ts#Service.score"),
        "computed string-key s[\"score\"]++ must trigger field-leak: {leak_keys:?}"
    );

    // 4. Nested template literal types preserve inner whitespace.
    let tpl_dir = tempdir().unwrap();
    write_files(
        tpl_dir.path(),
        &[
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            (
                "src/a.ts",
                "export interface Options { kind: `${`show all`}`; b: string; c: number; d: boolean; }\n",
            ),
            (
                "src/b.ts",
                "export interface Options { kind: `${`show  all`}`; b: string; c: number; d: boolean; }\n",
            ),
        ],
    );
    let (_m4, out4) = run_ts(tpl_dir.path()).unwrap();
    assert!(
        !out4
            .report
            .findings
            .iter()
            .any(|f| f.rule == "duplicate-type"),
        "nested template literal whitespace must stay distinct: {:?}",
        out4.report.findings
    );
}

#[test]
fn gitignore_parent_directory_pruning_blocks_nested_negation_in_closure() {
    let dir = tempdir().unwrap();
    write_files(
        dir.path(),
        &[
            (".gitignore", "ignored/\n"),
            ("ignored/.gitignore", "!b.ts\n"),
            ("ignored/b.ts", "export const b = 1;\n"),
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            (
                "src/a.ts",
                "import { b } from '../ignored/b';\nexport const a = b;\n",
            ),
        ],
    );
    let (_m, out) = run_ts(dir.path()).unwrap();
    assert_eq!(
        out.report.files, 1,
        "nested !b.ts inside gitignored parent directory must not re-admit ignored/b.ts"
    );
}

#[test]
fn real_lib_source_root_export_custom_source_condition_order_vue_dotted_tag_and_ignored_manifest() {
    // 1. Real source directory named `lib/` resolves cleanly as a normal relative source edge.
    let lib_dir = tempdir().unwrap();
    write_files(
        lib_dir.path(),
        &[
            ("package.json", r#"{"name":"lib-source"}"#),
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            ("lib/a.ts", "export const a = 1;\n"),
            (
                "src/main.ts",
                "import { a } from '../lib/a';\nexport const m = a + 1;\n",
            ),
        ],
    );
    let (m_lib, out_lib) = run_ts(lib_dir.path()).unwrap();
    assert_eq!(out_lib.exit_code, EXIT_CLEAN);
    assert_eq!(m_lib.edges.len(), 1);
    let g_lib = render_graph_json(&build_graph_report(&m_lib, &[]));
    assert!(g_lib.contains("\"to\": \"lib/a.ts\""));

    // 2. Authorized root `exports: "./dist/index.js"` with `source: "./src/main.ts"` redirects
    //    identically on clean and built checkouts.
    let exp_src = tempdir().unwrap();
    write_files(
        exp_src.path(),
        &[
            ("package.json", r#"{"workspaces":["packages/*"]}"#),
            (
                "packages/p/package.json",
                r#"{"name":"p","exports":"./dist/index.js","source":"./src/main.ts"}"#,
            ),
            ("packages/p/src/main.ts", "export const b = 1;\n"),
            (
                "packages/app/tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            (
                "packages/app/src/index.ts",
                "import { b } from 'p';\nexport const x = b + 1;\n",
            ),
        ],
    );
    let (m_clean, out_clean) = run_ts(exp_src.path()).unwrap();
    assert_eq!(out_clean.exit_code, EXIT_CLEAN);
    let g_clean = render_graph_json(&build_graph_report(&m_clean, &[]));
    assert!(g_clean.contains("\"to\": \"packages/p/src/main.ts\""));

    write_files(
        exp_src.path(),
        &[("packages/p/dist/index.js", "export const b = 1;\n")],
    );
    #[cfg(unix)]
    {
        fs::create_dir_all(exp_src.path().join("node_modules")).unwrap();
        std::os::unix::fs::symlink(
            exp_src.path().join("packages/p"),
            exp_src.path().join("node_modules/p"),
        )
        .unwrap();
    }
    let (m_built, out_built) = run_ts(exp_src.path()).unwrap();
    assert_eq!(out_built.exit_code, EXIT_CLEAN);
    assert_eq!(
        g_clean,
        render_graph_json(&build_graph_report(&m_built, &[]))
    );

    // 3. Export condition selection follows manifest key order (`import` before `default`/`development`).
    let order_dir = tempdir().unwrap();
    write_files(
        order_dir.path(),
        &[
            ("package.json", r#"{"workspaces":["packages/*"]}"#),
            (
                "packages/p/package.json",
                r#"{"name":"p","exports":{".":{"import":"./src/import.js","default":"./src/default.js","development":"./src/dev.js"}}}"#,
            ),
            ("packages/p/src/import.js", "export const b = 1;\n"),
            ("packages/p/src/default.js", "export const b = 2;\n"),
            ("packages/p/src/dev.js", "export const b = 3;\n"),
            (
                "packages/app/tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","allowJs":true}}"#,
            ),
            (
                "packages/app/src/index.ts",
                "import { b } from 'p';\nexport const x = b + 1;\n",
            ),
        ],
    );
    let (m_ord, out_ord) = run_ts(order_dir.path()).unwrap();
    assert_eq!(out_ord.exit_code, EXIT_CLEAN);
    let g_ord = render_graph_json(&build_graph_report(&m_ord, &[]));
    assert!(
        g_ord.contains("\"to\": \"packages/p/src/import.js\""),
        "must pick manifest-first active condition `import`: {g_ord}"
    );

    // 4. Dotted Vue component tag `<script.widget>` is not mistaken for `<script>`.
    let vue_dot = tempdir().unwrap();
    write_files(
        vue_dot.path(),
        &[
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            (
                "src/App.vue",
                "<template><script.widget>Hi</script.widget></template>\n",
            ),
        ],
    );
    let (_m_vue, out_vue) = run_ts(vue_dot.path()).unwrap();
    assert_eq!(out_vue.exit_code, EXIT_CLEAN);

    // 5. Directly gitignored `package.json` is skipped by Workspace::discover.
    let ign_pkg = tempdir().unwrap();
    write_files(
        ign_pkg.path(),
        &[
            (".gitignore", "packages/p/package.json\n"),
            (
                "packages/p/package.json",
                r#"{"name":"ignored-p","source":"./src/a.ts"}"#,
            ),
            ("packages/p/src/a.ts", "export const a = 1;\n"),
            (
                "consumer/tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            (
                "consumer/main.ts",
                "import { a } from 'ignored-p';\nexport const m = a + 1;\n",
            ),
        ],
    );
    let (m_ign, out_ign) = run_ts(ign_pkg.path()).unwrap();
    assert_eq!(out_ign.exit_code, EXIT_CLEAN);
    assert!(
        m_ign.edges.is_empty(),
        "gitignored package.json must not resolve `ignored-p` to first-party source"
    );
}

#[test]
fn active_null_export_blocks_conditional_redirect_stays_stable_and_native_js_lib_works_uninstalled()
{
    // 1. Active `import: null` blocks resolution even when `default` and `source` exist.
    let null_dir = tempdir().unwrap();
    write_files(
        null_dir.path(),
        &[
            ("package.json", r#"{"workspaces":["packages/*"]}"#),
            (
                "packages/p/package.json",
                r#"{"name":"p","exports":{"import":null,"default":"./src/fallback.js"},"source":"./src/main.ts"}"#,
            ),
            ("packages/p/src/fallback.js", "export const b = 1;\n"),
            ("packages/p/src/main.ts", "export const b = 2;\n"),
            (
                "packages/app/tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","allowJs":true}}"#,
            ),
            (
                "packages/app/src/index.ts",
                "import { b } from 'p';\nexport const x = b + 1;\n",
            ),
        ],
    );
    let (_m_null, out_null) = run_ts(null_dir.path()).unwrap();
    assert_eq!(out_null.exit_code, EXIT_ERROR);
    assert_eq!(out_null.report.unresolved_internal, 1);

    // 2. Conditional export selects `import: ./dist/index.js` -> `source: ./src/main.ts`
    //    identically before and after `dist/index.js` is built (never falling through to `default`).
    let cond_dir = tempdir().unwrap();
    write_files(
        cond_dir.path(),
        &[
            ("package.json", r#"{"workspaces":["packages/*"]}"#),
            (
                "packages/p/package.json",
                r#"{"name":"p","exports":{"import":"./dist/index.js","default":"./src/fallback.js"},"source":"./src/main.ts"}"#,
            ),
            ("packages/p/src/fallback.js", "export const b = 1;\n"),
            ("packages/p/src/main.ts", "export const b = 2;\n"),
            (
                "packages/app/tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","allowJs":true}}"#,
            ),
            (
                "packages/app/src/index.ts",
                "import { b } from 'p';\nexport const x = b + 1;\n",
            ),
        ],
    );
    #[cfg(unix)]
    {
        fs::create_dir_all(cond_dir.path().join("node_modules")).unwrap();
        std::os::unix::fs::symlink(
            cond_dir.path().join("packages/p"),
            cond_dir.path().join("node_modules/p"),
        )
        .unwrap();
    }
    let (m_before, out_before) = run_ts(cond_dir.path()).unwrap();
    assert_eq!(out_before.exit_code, EXIT_CLEAN);
    let g_before = render_graph_json(&build_graph_report(&m_before, &[]));
    assert!(
        g_before.contains("\"to\": \"packages/p/src/main.ts\""),
        "must redirect selected `import` condition to `source`, not fall back to `default`: {g_before}"
    );
    write_files(
        cond_dir.path(),
        &[("packages/p/dist/index.js", "export const b = 2;\n")],
    );
    let (m_after, out_after) = run_ts(cond_dir.path()).unwrap();
    assert_eq!(out_after.exit_code, EXIT_CLEAN);
    assert_eq!(
        g_before,
        render_graph_json(&build_graph_report(&m_after, &[]))
    );

    // 3. Native JS package with `exports: "./lib/index.js"` resolves without workspace symlink.
    let js_lib = tempdir().unwrap();
    write_files(
        js_lib.path(),
        &[
            ("package.json", r#"{"workspaces":["packages/*"]}"#),
            (
                "packages/p/package.json",
                r#"{"name":"p","exports":"./lib/index.js"}"#,
            ),
            ("packages/p/lib/index.js", "export const b = 1;\n"),
            (
                "packages/app/tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","allowJs":true}}"#,
            ),
            (
                "packages/app/src/index.ts",
                "import { b } from 'p';\nexport const x = b + 1;\n",
            ),
        ],
    );
    let (m_js, out_js) = run_ts(js_lib.path()).unwrap();
    assert_eq!(out_js.exit_code, EXIT_CLEAN);
    let g_js = render_graph_json(&build_graph_report(&m_js, &[]));
    assert!(
        g_js.contains("\"to\": \"packages/p/lib/index.js\""),
        "native JS `exports: ./lib/index.js` must resolve without node_modules symlink: {g_js}"
    );

    // 4. `types` condition pointing at a separate legacy d.ts dir does not shadow runtime `import`.
    let types_first = tempdir().unwrap();
    write_files(
        types_first.path(),
        &[
            ("package.json", r#"{"workspaces":["packages/*"]}"#),
            (
                "packages/p/package.json",
                r#"{"name":"p","exports":{".":{"types":"./types/legacy/index.d.ts","import":"./dist/index.js"}}}"#,
            ),
            ("packages/p/src/index.ts", "export const b = 1;\n"),
            (
                "packages/app/tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            (
                "packages/app/src/index.ts",
                "import { b } from 'p';\nexport const x = b + 1;\n",
            ),
        ],
    );
    let (m_tf, out_tf) = run_ts(types_first.path()).unwrap();
    assert_eq!(out_tf.exit_code, EXIT_CLEAN);
    let g_tf = render_graph_json(&build_graph_report(&m_tf, &[]));
    assert!(
        g_tf.contains("\"to\": \"packages/p/src/index.ts\""),
        "runtime `import` must take precedence over separate legacy `types` condition: {g_tf}"
    );

    // 5. Linked `node_modules/p` still honors active `import: null` block.
    #[cfg(unix)]
    {
        fs::create_dir_all(null_dir.path().join("node_modules")).unwrap();
        std::os::unix::fs::symlink(
            null_dir.path().join("packages/p"),
            null_dir.path().join("node_modules/p"),
        )
        .unwrap();
        let (_m_null_linked, out_null_linked) = run_ts(null_dir.path()).unwrap();
        assert_eq!(
            out_null_linked.exit_code, EXIT_ERROR,
            "linked workspace symlink must not bypass active `import: null` block"
        );

        // Explicit tsconfig `paths` alias targeting a local file outside the blocked package
        // must still resolve cleanly.
        write_files(
            null_dir.path(),
            &[
                ("packages/app/src/override.ts", "export const b = 99;\n"),
                (
                    "packages/app/tsconfig.json",
                    r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","allowJs":true,"paths":{"p":["./src/override.ts"]}}}"#,
                ),
            ],
        );
        let (m_override, out_override) = run_ts(null_dir.path()).unwrap();
        assert_eq!(out_override.exit_code, EXIT_CLEAN);
        let g_override = render_graph_json(&build_graph_report(&m_override, &[]));
        assert!(
            g_override.contains("\"to\": \"packages/app/src/override.ts\""),
            "explicit tsconfig `paths` alias must not be blocked by workspace package `exports`: {g_override}"
        );
    }

    // 6. Export array `[null, "./src/index.js"]` falls through to `./src/index.js` without symlink.
    let arr_dir = tempdir().unwrap();
    write_files(
        arr_dir.path(),
        &[
            ("package.json", r#"{"workspaces":["packages/*"]}"#),
            (
                "packages/p/package.json",
                r#"{"name":"p","exports":[null,"./src/index.js"]}"#,
            ),
            ("packages/p/src/index.js", "export const b = 1;\n"),
            (
                "packages/app/tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","allowJs":true}}"#,
            ),
            (
                "packages/app/src/index.ts",
                "import { b } from 'p';\nexport const x = b + 1;\n",
            ),
        ],
    );
    let (m_arr, out_arr) = run_ts(arr_dir.path()).unwrap();
    assert_eq!(out_arr.exit_code, EXIT_CLEAN);
    let g_arr = render_graph_json(&build_graph_report(&m_arr, &[]));
    assert!(
        g_arr.contains("\"to\": \"packages/p/src/index.js\""),
        "export array must continue past `null` to `./src/index.js`: {g_arr}"
    );

    // 7. More specific suffix wildcard `./features/*.js: null` overrides broader `./features/*`.
    let wild_dir = tempdir().unwrap();
    write_files(
        wild_dir.path(),
        &[
            ("package.json", r#"{"workspaces":["packages/*"]}"#),
            (
                "packages/p/package.json",
                r#"{"name":"p","exports":{"./features/*":"./src/broad/*","./features/*.js":null}}"#,
            ),
            ("packages/p/src/broad/item.js", "export const b = 1;\n"),
            (
                "packages/app/tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","allowJs":true}}"#,
            ),
            (
                "packages/app/src/index.ts",
                "import { b } from 'p/features/item.js';\nexport const x = b + 1;\n",
            ),
        ],
    );
    let (_m_w1, out_w1) = run_ts(wild_dir.path()).unwrap();
    assert_eq!(
        out_w1.exit_code, EXIT_ERROR,
        "more specific `./features/*.js: null` must block `p/features/item.js`"
    );
    #[cfg(unix)]
    {
        fs::create_dir_all(wild_dir.path().join("node_modules")).unwrap();
        std::os::unix::fs::symlink(
            wild_dir.path().join("packages/p"),
            wild_dir.path().join("node_modules/p"),
        )
        .unwrap();
        let (_m_w2, out_w2) = run_ts(wild_dir.path()).unwrap();
        assert_eq!(
            out_w2.exit_code, EXIT_ERROR,
            "linked symlink must not bypass more specific `./features/*.js: null` block"
        );
    }
}

#[test]
fn type_alias_intersection_and_chained_contracts_exempt_shallow_methods_and_fields() {
    let dir = tempdir().unwrap();
    write_files(
        dir.path(),
        &[
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            (
                "src/backend.ts",
                r#"export class Backend {
  open(id: string) { return id; }
  close(id: string) { return id; }
  stat(id: string) { return id; }
  flush(id: string) { return id; }
  extra(id: string) { return id; }
  extra2(id: string) { return id; }
  extra3(id: string) { return id; }
}
"#,
            ),
            (
                "src/models.ts",
                r#"export interface Contract {}
export interface Empty {}
"#,
            ),
            (
                "src/contracts.ts",
                r#"import type * as Models from './models';

export interface BaseSession {
  open(id: string): string;
  close(id: string): string;
  stat(id: string): string;
}
export type ExtendedSession = Readonly<BaseSession> & {
  flush(id: string): string;
  tag: string;
};
export type ChainedSession = ExtendedSession;
export type CyclicA = CyclicB & { open(id: string): string };
export type CyclicB = CyclicA;

// Collision controls: local `Contract` and `T` must NEVER be inherited via `Models.Contract` or `<T>`.
interface Contract {
  open(id: string): string;
  close(id: string): string;
  stat(id: string): string;
  count: number;
}
export type QualifiedAlias = Models.Contract;

interface T {
  open(id: string): string;
  close(id: string): string;
  stat(id: string): string;
  count: number;
}
export type GenericParamAlias<T> = T & {};
export const _keepLocalRefs: [Contract | null, T | null] = [null, null];
"#,
            ),
            (
                "src/shadow_empty_readonly.ts",
                r#"import { Backend } from './backend';
import type { BaseSession } from './contracts';

interface Readonly<T> {
  _phantom?: T;
}
type ShadowedEmpty = Readonly<BaseSession>;

export class ShadowEmptyImpl implements ShadowedEmpty {
  public _phantom?: BaseSession;
  constructor(private readonly backend: Backend) {}
  open(id: string) { return this.backend.open(id); }
  close(id: string) { return this.backend.close(id); }
  stat(id: string) { return this.backend.stat(id); }
}
"#,
            ),
            (
                "src/shadow_member_readonly.ts",
                r#"import { Backend } from './backend';
import type { Empty } from './models';

interface Readonly<T> {
  _phantom?: T;
  open(id: string): string;
  close(id: string): string;
  stat(id: string): string;
}
type ShadowedMembers = Readonly<Empty>;

export class ShadowMembersImpl implements ShadowedMembers {
  constructor(private readonly backend: Backend) {}
  open(id: string) { return this.backend.open(id); }
  close(id: string) { return this.backend.close(id); }
  stat(id: string) { return this.backend.stat(id); }
}
"#,
            ),
            (
                "src/adapter.ts",
                r#"import { Backend } from './backend';
import type { ChainedSession } from './contracts';

export class SessionAdapter implements ChainedSession {
  public tag = 'v1';
  constructor(private readonly backend: Backend) {}
  open(id: string) { return this.backend.open(id); }
  close(id: string) { return this.backend.close(id); }
  stat(id: string) { return this.backend.stat(id); }
  flush(id: string) { return this.backend.flush(id); }
}
"#,
            ),
            (
                "src/qualified_collision.ts",
                r#"import { Backend } from './backend';
import type { QualifiedAlias } from './contracts';

export class QualifiedCollision implements QualifiedAlias {
  public count = 0;
  constructor(private readonly backend: Backend) {}
  open(id: string) { return this.backend.open(id); }
  close(id: string) { return this.backend.close(id); }
  stat(id: string) { return this.backend.stat(id); }
}
"#,
            ),
            (
                "src/generic_collision.ts",
                r#"import { Backend } from './backend';
import type { GenericParamAlias } from './contracts';
import type { Empty } from './models';

export class GenericCollision implements GenericParamAlias<Empty> {
  public count = 0;
  constructor(private readonly backend: Backend) {}
  open(id: string) { return this.backend.open(id); }
  close(id: string) { return this.backend.close(id); }
  stat(id: string) { return this.backend.stat(id); }
}
"#,
            ),
            (
                "src/external_writer.ts",
                r#"import { SessionAdapter } from './adapter';
import { QualifiedCollision } from './qualified_collision';
import { GenericCollision } from './generic_collision';

export function rewrite(
  adapter: SessionAdapter,
  qualified: QualifiedCollision,
  generic: GenericCollision,
) {
  adapter.tag = 'external';
  qualified.count = 1;
  generic.count = 2;
}
"#,
            ),
            (
                "src/uncontracted.ts",
                r#"import { Backend } from './backend';
import type { CyclicA } from './contracts';

export class NonContractWrapper implements CyclicA {
  constructor(private readonly backend: Backend) {}
  open(id: string) { return this.backend.open(id); }
  extra(id: string) { return this.backend.extra(id); }
  extra2(id: string) { return this.backend.extra2(id); }
  extra3(id: string) { return this.backend.extra3(id); }
}
"#,
            ),
            // External imported type shadows built-in Readonly even without scanning its .d.ts.
            (
                "src/shadow_external_readonly.ts",
                r#"import { Backend } from './backend';
import type { BaseSession } from './contracts';
import type { Readonly } from 'external-types';

type ExternalShadowed = Readonly<BaseSession & { count: number }>;

export class ExternalShadowImpl implements ExternalShadowed {
  public _phantom?: BaseSession & { count: number };
  public count = 0;
  constructor(private readonly backend: Backend) {}
  open(id: string) { return this.backend.open(id); }
  close(id: string) { return this.backend.close(id); }
  stat(id: string) { return this.backend.stat(id); }
}
"#,
            ),
            // Value-only `export const Readonly = 0` must NOT shadow built-in type `Readonly<T>`.
            (
                "src/value_only_readonly.ts",
                r#"import { Backend } from './backend';
import type { BaseSession } from './contracts';

export const Readonly = 0;
type ValueOnlyAlias = Readonly<BaseSession & { tag: string }>;

export class ValueOnlyReadonlyImpl implements ValueOnlyAlias {
  public tag = 'ok';
  constructor(private readonly backend: Backend) {}
  open(id: string) { return this.backend.open(id); }
  close(id: string) { return this.backend.close(id); }
  stat(id: string) { return this.backend.stat(id); }
}
"#,
            ),
            // Barrel with private `interface Readonly<T>` + explicit re-export `export type { Empty as Readonly }`.
            (
                "src/barrel_shadow.ts",
                r#"export type Empty<T> = { _phantom?: T };
"#,
            ),
            (
                "src/barrel_private_conflict.ts",
                r#"interface Readonly<T> {
  _phantom?: T;
  open(id: string): string;
  close(id: string): string;
  stat(id: string): string;
  count: number;
}
export type { Empty as Readonly } from './barrel_shadow';
export const _keepPrivate: Readonly<unknown> | null = null;
"#,
            ),
            (
                "src/barrel_consumer.ts",
                r#"import { Backend } from './backend';
import type { BaseSession } from './contracts';
import type { Readonly } from './barrel_private_conflict';

type BarrelShadowed = Required<Readonly<BaseSession & { count: number }>>;

export class BarrelShadowImpl implements BarrelShadowed {
  public _phantom = null as unknown as BaseSession & { count: number };
  public count = 0;
  constructor(private readonly backend: Backend) {}
  open(id: string) { return this.backend.open(id); }
  close(id: string) { return this.backend.close(id); }
  stat(id: string) { return this.backend.stat(id); }
}
"#,
            ),
            // Default export class named `Readonly` must not shadow explicit named re-export `Readonly`.
            (
                "src/barrel_default_class_conflict.ts",
                r#"export default class Readonly<T> {
  public _phantom?: T;
  public count = 0;
  open(id: string) { return id; }
  close(id: string) { return id; }
  stat(id: string) { return id; }
}
export type { Empty as Readonly } from './barrel_shadow';
"#,
            ),
            (
                "src/default_class_consumer.ts",
                r#"import { Backend } from './backend';
import type { BaseSession } from './contracts';
import type { Readonly } from './barrel_default_class_conflict';

type NamedOverDefault = Readonly<BaseSession & { count: number }>;

export class DefaultClassNamedConsumer implements NamedOverDefault {
  public _phantom?: BaseSession & { count: number };
  public count = 0;
  constructor(private readonly backend: Backend) {}
  open(id: string) { return this.backend.open(id); }
  close(id: string) { return this.backend.close(id); }
  stat(id: string) { return this.backend.stat(id); }
}
"#,
            ),
            // `export default interface Empty<T> {}` imported as `Readonly` must shadow built-in `Readonly`.
            (
                "src/default_empty_iface.ts",
                r#"export default interface Empty<T> {
  _phantom?: T;
}
"#,
            ),
            (
                "src/default_iface_consumer.ts",
                r#"import { Backend } from './backend';
import type { BaseSession } from './contracts';
import type Readonly from './default_empty_iface';

type DefaultIfaceShadowed = Readonly<BaseSession & { count: number }>;

export class DefaultIfaceConsumer implements DefaultIfaceShadowed {
  public _phantom?: BaseSession & { count: number };
  public count = 0;
  constructor(private readonly backend: Backend) {}
  open(id: string) { return this.backend.open(id); }
  close(id: string) { return this.backend.close(id); }
  stat(id: string) { return this.backend.stat(id); }
}
"#,
            ),
            // `export * as Whatever` is a namespace export, not a star export; `export * from` wins.
            (
                "src/ns_noncontract.ts",
                r#"export type Readonly<T> = { _phantom?: T };
"#,
            ),
            (
                "src/ns_contract.ts",
                r#"export interface Readonly<T> {
  _phantom?: T;
  open(id: string): string;
  close(id: string): string;
  stat(id: string): string;
  tag: string;
}
"#,
            ),
            (
                "src/ns_barrel.ts",
                r#"export * as Whatever from './ns_noncontract';
export * from './ns_contract';
"#,
            ),
            (
                "src/ns_export_consumer.ts",
                r#"import { Backend } from './backend';
import type { Empty } from './models';
import type { Readonly } from './ns_barrel';

type FromStarBarrel = Readonly<Empty>;

export class NsExportConsumer implements FromStarBarrel {
  public tag = 'ok';
  constructor(private readonly backend: Backend) {}
  open(id: string) { return this.backend.open(id); }
  close(id: string) { return this.backend.close(id); }
  stat(id: string) { return this.backend.stat(id); }
}
"#,
            ),
            // `import * as Readonly from './models'` is a namespace import, not a bare type shadow.
            (
                "src/ns_import_consumer.ts",
                r#"import { Backend } from './backend';
import type { BaseSession } from './contracts';
import * as Readonly from './models';

export const _useNs = Readonly;
type UnshadowedByNsImport = Readonly<BaseSession & { tag: string }>;

export class NsImportConsumer implements UnshadowedByNsImport {
  public tag = 'ok';
  constructor(private readonly backend: Backend) {}
  open(id: string) { return this.backend.open(id); }
  close(id: string) { return this.backend.close(id); }
  stat(id: string) { return this.backend.stat(id); }
}
"#,
            ),
            // Anonymous `export default class<T> {}` binds in type space and shadows built-in `Readonly`.
            (
                "src/default_anon_class.ts",
                r#"export default class<T> {
  public _phantom?: T;
}
"#,
            ),
            (
                "src/default_anon_consumer.ts",
                r#"import { Backend } from './backend';
import type { BaseSession } from './contracts';
import type Readonly from './default_anon_class';

type AnonClassShadowed = Readonly<BaseSession & { count: number }>;

export class DefaultAnonClassConsumer implements AnonClassShadowed {
  public _phantom?: BaseSession & { count: number };
  public count = 0;
  constructor(private readonly backend: Backend) {}
  open(id: string) { return this.backend.open(id); }
  close(id: string) { return this.backend.close(id); }
  stat(id: string) { return this.backend.stat(id); }
}
"#,
            ),
            // Value-only `export default numberFrom(Marker)` must NOT bind Marker's type as default export.
            (
                "src/default_value_expr.ts",
                r#"class Marker {
  public tag = 'marker';
  open(id: string) { return id; }
  close(id: string) { return id; }
  stat(id: string) { return id; }
}
function numberFrom(_cls: typeof Marker): number {
  return 1;
}
export default numberFrom(Marker);
"#,
            ),
            (
                "src/default_value_expr_consumer.ts",
                r#"import { Backend } from './backend';
import type { Empty } from './models';
import Readonly from './default_value_expr';

export const _useVal = Readonly;
type ValueExprAlias = Readonly<Empty>;

export class DefaultValueExprConsumer implements ValueExprAlias {
  public tag = 'ok';
  constructor(private readonly backend: Backend) {}
  open(id: string) { return this.backend.open(id); }
  close(id: string) { return this.backend.close(id); }
  stat(id: string) { return this.backend.stat(id); }
}
"#,
            ),
            // Anonymous default class static members must NOT suppress instance findings.
            (
                "src/default_anon_static.ts",
                r#"export default class<T> {
  public _phantom?: T;
  static tag = '';
  static open(id: string) { return id; }
  static close(id: string) { return id; }
  static stat(id: string) { return id; }
}
"#,
            ),
            (
                "src/default_anon_static_consumer.ts",
                r#"import { Backend } from './backend';
import type Readonly from './default_anon_static';

type AnonStaticAlias = Readonly<Record<never, never>>;

export class DefaultAnonStaticConsumer implements AnonStaticAlias {
  public _phantom?: Record<never, never>;
  public tag = 'inst';
  constructor(private readonly backend: Backend) {}
  open(id: string) { return this.backend.open(id); }
  close(id: string) { return this.backend.close(id); }
  stat(id: string) { return this.backend.stat(id); }
}
"#,
            ),
            // `export * from './other'; export default 1;` must NOT forward other's default class.
            (
                "src/star_default_source.ts",
                r#"export default class DefaultSource<T> {
  public _phantom?: T;
  public tag = 'src';
  open(id: string) { return id; }
  close(id: string) { return id; }
  stat(id: string) { return id; }
}
"#,
            ),
            (
                "src/star_default_barrel.ts",
                r#"export * from './star_default_source';
export default 1;
"#,
            ),
            (
                "src/star_default_consumer.ts",
                r#"import { Backend } from './backend';
import Readonly from './star_default_barrel';

export const _useBarrelDefault = Readonly;
type StarDefaultAlias = Readonly<Record<never, never>>;

export class StarDefaultConsumer implements StarDefaultAlias {
  public tag = 'inst';
  constructor(private readonly backend: Backend) {}
  open(id: string) { return this.backend.open(id); }
  close(id: string) { return this.backend.close(id); }
  stat(id: string) { return this.backend.stat(id); }
}
"#,
            ),
            // Parenthesized `export default (Marker);` exports a value, not Marker's type binding.
            (
                "src/default_paren_expr.ts",
                r#"class Marker {
  public tag = 'marker';
  open(id: string) { return id; }
  close(id: string) { return id; }
  stat(id: string) { return id; }
}
export default (Marker);
"#,
            ),
            (
                "src/default_paren_consumer.ts",
                r#"import { Backend } from './backend';
import Readonly from './default_paren_expr';

export const _useParenDefault = Readonly;
type ParenDefaultAlias = Readonly<Record<never, never>>;

export class DefaultParenConsumer implements ParenDefaultAlias {
  public tag = 'inst';
  constructor(private readonly backend: Backend) {}
  open(id: string) { return this.backend.open(id); }
  close(id: string) { return this.backend.close(id); }
  stat(id: string) { return this.backend.stat(id); }
}
"#,
            ),
            // Anonymous default class public and override-only constructor parameter properties ARE contract fields.
            (
                "src/default_anon_ctor_prop.ts",
                r#"class Base {
  protected overridden = 'base';
}
export default class extends Base {
  constructor(public tag: string, override overridden: string) {
    super();
  }
}
"#,
            ),
            (
                "src/default_anon_ctor_consumer.ts",
                r#"import type AnonCtorContract from './default_anon_ctor_prop';

type AnonCtorAlias = AnonCtorContract;

export class DefaultAnonCtorConsumer implements AnonCtorAlias {
  public tag = 'ok';
  public overridden = 'ok';
  public bump() {
    this.tag = 'bumped';
    this.overridden = 'bumped';
  }
}
"#,
            ),
            (
                "src/external_writer_extra.ts",
                r#"import { ExternalShadowImpl } from './shadow_external_readonly';
import { ValueOnlyReadonlyImpl } from './value_only_readonly';
import { BarrelShadowImpl } from './barrel_consumer';
import { DefaultClassNamedConsumer } from './default_class_consumer';
import { DefaultIfaceConsumer } from './default_iface_consumer';
import { NsExportConsumer } from './ns_export_consumer';
import { NsImportConsumer } from './ns_import_consumer';
import { DefaultAnonClassConsumer } from './default_anon_consumer';
import { DefaultValueExprConsumer } from './default_value_expr_consumer';
import { DefaultAnonStaticConsumer } from './default_anon_static_consumer';
import { StarDefaultConsumer } from './star_default_consumer';
import { DefaultParenConsumer } from './default_paren_consumer';
import { DefaultAnonCtorConsumer } from './default_anon_ctor_consumer';

export function rewriteExtra(
  ext: ExternalShadowImpl,
  val: ValueOnlyReadonlyImpl,
  barrel: BarrelShadowImpl,
  defCls: DefaultClassNamedConsumer,
  defIface: DefaultIfaceConsumer,
  nsExp: NsExportConsumer,
  nsImp: NsImportConsumer,
  defAnon: DefaultAnonClassConsumer,
  defValExpr: DefaultValueExprConsumer,
  defAnonStatic: DefaultAnonStaticConsumer,
  starDef: StarDefaultConsumer,
  defParen: DefaultParenConsumer,
  defAnonCtor: DefaultAnonCtorConsumer,
) {
  ext.count = 1;
  val.tag = 'changed';
  barrel.count = 2;
  defCls.count = 3;
  defIface.count = 4;
  nsExp.tag = 'changed';
  nsImp.tag = 'changed';
  defAnon.count = 5;
  defValExpr.tag = 'changed';
  defAnonStatic.tag = 'changed';
  starDef.tag = 'changed';
  defParen.tag = 'changed';
  defAnonCtor.tag = 'changed';
  defAnonCtor.overridden = 'changed';
}
"#,
            ),
        ],
    );

    let (_model, outcome) = run_ts(dir.path()).unwrap();
    assert!(outcome.report.complete);
    let shallow_findings: Vec<_> = outcome
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "shallow-module")
        .collect();
    let shallow_keys: Vec<&str> = shallow_findings.iter().map(|f| f.key.as_str()).collect();

    // Unshadowed Readonly<BaseSession> (3 methods) + inline flush exempts SessionAdapter.
    assert!(
        !shallow_keys.contains(&"src/adapter.ts"),
        "methods satisfying chained/Readonly/intersection contract must be exempt: {shallow_keys:?}"
    );
    // Shadowed local `Readonly<T>` declaring 3 methods exempts ShadowMembersImpl.
    assert!(
        !shallow_keys.contains(&"src/shadow_member_readonly.ts"),
        "local Readonly<T> declaring members must be resolved normally: {shallow_keys:?}"
    );
    // Value-only `const Readonly = 0` must NOT shadow built-in `Readonly<BaseSession>`.
    assert!(
        !shallow_keys.contains(&"src/value_only_readonly.ts"),
        "value-only const Readonly must not shadow built-in Readonly type: {shallow_keys:?}"
    );
    // `export * as Whatever` must not pollute `export * from './ns_contract'`.
    assert!(
        !shallow_keys.contains(&"src/ns_export_consumer.ts"),
        "namespace export must not override star export: {shallow_keys:?}"
    );
    // `import * as Readonly` is a namespace import and must not shadow built-in `Readonly<T>`.
    assert!(
        !shallow_keys.contains(&"src/ns_import_consumer.ts"),
        "namespace import must not shadow built-in Readonly type: {shallow_keys:?}"
    );
    // Shadowed empty local `Readonly<T>` must NOT unwrap BaseSession's members.
    assert!(
        shallow_keys.contains(&"src/shadow_empty_readonly.ts"),
        "shadowed empty Readonly<T> must not unwrap BaseSession: {shallow_keys:?}"
    );
    // External imported `Readonly` must shadow built-in even when unscanned.
    assert!(
        shallow_keys.contains(&"src/shadow_external_readonly.ts"),
        "external imported Readonly must shadow built-in: {shallow_keys:?}"
    );
    // Barrel private `interface Readonly` must not override explicit `export type { Empty as Readonly }`.
    assert!(
        shallow_keys.contains(&"src/barrel_consumer.ts"),
        "explicit re-export in barrel must beat private local declaration: {shallow_keys:?}"
    );
    // Default class named `Readonly` must not override explicit named re-export `Readonly`.
    assert!(
        shallow_keys.contains(&"src/default_class_consumer.ts"),
        "explicit named re-export must beat export default class Readonly: {shallow_keys:?}"
    );
    // Default interface `export default interface Empty<T> {}` imported as `Readonly` must shadow built-in.
    assert!(
        shallow_keys.contains(&"src/default_iface_consumer.ts"),
        "export default interface imported as Readonly must shadow built-in: {shallow_keys:?}"
    );
    // Anonymous `export default class<T> {}` imported as `Readonly` must shadow built-in.
    assert!(
        shallow_keys.contains(&"src/default_anon_consumer.ts"),
        "anonymous export default class imported as Readonly must shadow built-in: {shallow_keys:?}"
    );
    // Value-only `export default numberFrom(Marker)` must NOT inherit Marker's members.
    assert!(
        shallow_keys.contains(&"src/default_value_expr_consumer.ts"),
        "value-only default call expression must not bind argument class in type space: {shallow_keys:?}"
    );
    // Static members of anonymous default class must NOT suppress instance shallow-module findings.
    assert!(
        shallow_keys.contains(&"src/default_anon_static_consumer.ts"),
        "static members of anonymous default class must not suppress instance shallow-module: {shallow_keys:?}"
    );
    // `export * from` must NOT forward default export in type space.
    assert!(
        shallow_keys.contains(&"src/star_default_consumer.ts"),
        "export * must not forward default class in type space: {shallow_keys:?}"
    );
    // Parenthesized `export default (Marker)` must NOT bind Marker in type space.
    assert!(
        shallow_keys.contains(&"src/default_paren_consumer.ts"),
        "parenthesized export default (Marker) must not bind Marker in type space: {shallow_keys:?}"
    );
    // Qualified `Models.Contract` and generic `<T>` must NOT collide with local `Contract` or `T`.
    assert!(
        shallow_keys.contains(&"src/qualified_collision.ts"),
        "Models.Contract must not inherit local Contract: {shallow_keys:?}"
    );
    assert!(
        shallow_keys.contains(&"src/generic_collision.ts"),
        "GenericParamAlias<Empty> must not inherit local T: {shallow_keys:?}"
    );

    // CyclicA exempts `open`, leaving exactly the 3 non-contract forwards (extra, extra2, extra3).
    let uncontracted = shallow_findings
        .iter()
        .find(|f| f.key == "src/uncontracted.ts")
        .expect("non-contract forwarding methods must be flagged");
    assert_eq!(uncontracted.measure, 3);
    let reported_methods: Vec<&str> = uncontracted
        .notes
        .iter()
        .filter_map(|line| line.split_whitespace().nth(1))
        .collect();
    assert_eq!(
        reported_methods,
        vec![
            "NonContractWrapper.extra",
            "NonContractWrapper.extra2",
            "NonContractWrapper.extra3",
        ],
        "expected exact non-contract methods, got notes: {:?}",
        uncontracted.notes
    );

    // Field-leak: contract fields are exempt; shadowed/collision fields remain flagged.
    let field_leaks: Vec<&str> = outcome
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "field-leak")
        .map(|f| f.key.as_str())
        .collect();
    assert!(!field_leaks.contains(&"src/adapter.ts#SessionAdapter.tag"));
    assert!(
        !field_leaks.contains(&"src/value_only_readonly.ts#ValueOnlyReadonlyImpl.tag"),
        "value-only const Readonly must not block contract field exemption: {field_leaks:?}"
    );
    assert!(
        !field_leaks.contains(&"src/ns_export_consumer.ts#NsExportConsumer.tag"),
        "namespace export must not block star export field exemption: {field_leaks:?}"
    );
    assert!(
        !field_leaks.contains(&"src/ns_import_consumer.ts#NsImportConsumer.tag"),
        "namespace import must not block built-in Readonly field exemption: {field_leaks:?}"
    );
    assert!(
        !field_leaks.contains(&"src/default_anon_ctor_consumer.ts#DefaultAnonCtorConsumer.tag"),
        "anonymous default class public constructor parameter property must exempt field-leak: {field_leaks:?}"
    );
    assert!(
        !field_leaks
            .contains(&"src/default_anon_ctor_consumer.ts#DefaultAnonCtorConsumer.overridden"),
        "anonymous default class override-only constructor parameter property must exempt field-leak: {field_leaks:?}"
    );
    assert!(
        field_leaks.contains(&"src/shadow_external_readonly.ts#ExternalShadowImpl.count"),
        "external imported Readonly must not suppress field-leak: {field_leaks:?}"
    );
    assert!(
        field_leaks.contains(&"src/barrel_consumer.ts#BarrelShadowImpl.count"),
        "barrel private Readonly must not suppress field-leak: {field_leaks:?}"
    );
    assert!(
        field_leaks.contains(&"src/default_class_consumer.ts#DefaultClassNamedConsumer.count"),
        "export default class Readonly must not suppress field-leak on named import: {field_leaks:?}"
    );
    assert!(
        field_leaks.contains(&"src/default_iface_consumer.ts#DefaultIfaceConsumer.count"),
        "export default interface imported as Readonly must not suppress field-leak: {field_leaks:?}"
    );
    assert!(
        field_leaks.contains(&"src/default_anon_consumer.ts#DefaultAnonClassConsumer.count"),
        "anonymous export default class must not suppress field-leak: {field_leaks:?}"
    );
    assert!(
        field_leaks.contains(&"src/default_value_expr_consumer.ts#DefaultValueExprConsumer.tag"),
        "value-only default call expression must not suppress field-leak: {field_leaks:?}"
    );
    assert!(
        field_leaks.contains(&"src/default_anon_static_consumer.ts#DefaultAnonStaticConsumer.tag"),
        "static members of anonymous default class must not suppress instance field-leak: {field_leaks:?}"
    );
    assert!(
        field_leaks.contains(&"src/star_default_consumer.ts#StarDefaultConsumer.tag"),
        "export * must not forward default class to suppress field-leak: {field_leaks:?}"
    );
    assert!(
        field_leaks.contains(&"src/default_paren_consumer.ts#DefaultParenConsumer.tag"),
        "parenthesized export default (Marker) must not suppress field-leak: {field_leaks:?}"
    );
    assert!(
        field_leaks.contains(&"src/qualified_collision.ts#QualifiedCollision.count"),
        "Models.Contract must not suppress field-leak: {field_leaks:?}"
    );
    assert!(
        field_leaks.contains(&"src/generic_collision.ts#GenericCollision.count"),
        "GenericParamAlias<Empty> must not suppress field-leak: {field_leaks:?}"
    );
}

#[test]
fn scattered_string_domain_catches_cross_file_clusters_and_skips_noise() {
    let dir = tempdir().unwrap();
    let deep_path = format!(
        "deep.{}",
        (0..70)
            .map(|n| format!("s{n}"))
            .collect::<Vec<_>>()
            .join(".")
    );
    let src_a = format!(
        r#"
export type Kind = "open" | "closed";
export type UnionOnly = "alpha" | "beta";
export type Foo = string;
export type Bar = string;
export type Box<T> = T;
export const Safe = {{ Open: "open", Closed: "closed" }} as const;
export enum SafeEnum {{ Open = "open", Closed = "closed" }}

export function route(
  kind: Kind,
  sole: UnionOnly,
  step: string,
  other: string,
  fallback: boolean,
  val: unknown,
  m: Record<string, string>,
  nums: Record<number, string>,
  states: Record<string, string>,
  zone: string,
  slot: string,
  i: number,
  j: number,
  k: number,
  a: {{ kind: string }} | undefined,
  deep: any,
  pick: () => string,
): number {{
  switch (kind) {{
    case "open":
    case "closed":
      return 1;
    case "only_here":
      return 2;
    case "--json":
    case "/tmp/x":
    case "human prose with spaces":
      return 3;
  }}
  if (sole === "alpha") return 4;
  if (step === "nest_a" || step === "nest_b") {{
    return 5;
  }} else if (step === "nest_c") {{
    return 6;
  }}
  if (step === "if_a") {{
    return 60;
  }} else if (step === "if_b") {{
    return 61;
  }}
  if (step === "if_or_leak" || fallback) {{
    return 62;
  }} else if (step !== "if_or_other") {{
    return 63;
  }}
  if (step !== "mixed_a" && step !== "mixed_b" || fallback) return 64;
  if ((step !== "mixed_p1" && step !== "mixed_p2") || fallback) return 65;
  if (states[[zone, slot].join(":")] === "arr_one" || states[[zone, slot].join(":")] === "arr_two") return 66;
  if ({deep_path} === "deep_one" || {deep_path} === "deep_two") return 67;
  if ((val as Foo) === "cast_same_a" || (/* ok */ val as Foo) === "cast_same_b") return 68;
  if ((val as Foo) === "cast_diff_a" || (val as Bar) === "cast_diff_b") return 69;
  if ((val as Box<Box<string>>) === "generic_a" || (val as Box<Box<string> >) === "generic_b") return 70;
  if (pick() === "pure_a" || (/*#__PURE__*/ pick()) === "pure_b") return 701;
  if ((() => {{ return val; }})() === "asi_one" || (() => {{
    return
    val;
  }})() === "asi_two") return 71;
  if ((/* route */ step) === "retry" || step === (/* tag */ "abort")) return 7;
  if (step === "esc\x61ped" || step === `alt_esc`) return 8;
  if (typeof val === "string" || typeof val === "number") return 9;
  switch (typeof val) {{
    case "boolean":
    case "object":
      if (step === "nested_in_typeof" || step === "nested_peer") return 10;
      return 11;
  }}
  if (m["a b"] === "sp_one" || m["a  b"] === "sp_two") return 12;
  if (m["a b"] === "esc_sp_one" || m["a\x20b"] === "esc_sp_two") return 120;
  if (nums[(i + j) * k] === "grp_one" || nums[i + j * k] === "grp_two") return 13;
  if (a?.kind === "opt_one" || a.kind === "opt_two") return 14;
  if (step === "left" || other === "right") return 15;
  if (step === `interp-${{other}}`) return 16;
  return 0;
}}
"#
    );
    write_files(
        dir.path(),
        &[
            (
                "package.json",
                r#"{"name":"root","workspaces":["packages/*","[go]"]}"#,
            ),
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","jsx":"react-jsx"},"include":["src/**/*","packages/**/*"]}"#,
            ),
            ("src/a.ts", &src_a),
            (
                "src/jsx.tsx",
                r#"
export function checkJsx(): boolean {
  return (<i>a b</i>).props.children === "jsx_one" || (<i>a  b</i>).props.children === "jsx_two";
}
"#,
            ),
            (
                "src/b.ts",
                r#"
export function check(
  kind: string,
  sole: string,
  step: string,
  other: string,
  third: string,
  fourth: string,
  fifth: string,
  sixth: string,
  seventh: string,
  val: unknown,
): boolean {
  if (kind === "open") return true;
  if (sole === "alpha") return true;
  if (step === "nest_a") return true;
  if (step === "nest_c") return true;
  if (step === "if_a") return true;
  if (step === "if_or_leak") return true;
  if (step === "mixed_a") return true;
  if (step === "mixed_p1") return true;
  if (step === "arr_one") return true;
  if (step === "deep_one") return true;
  if (step === "cast_same_a") return true;
  if (step === "generic_a") return true;
  if (step === "pure_a") return true;
  if (step === "esc_sp_one") return true;
  if (step !== "retry" && step !== "abort") return false;
  if (step === `escaped`) return true;
  if (typeof val === "string" || typeof val === "boolean") return true;
  if (step === "nested_in_typeof") return true;
  if (
    step === "sp_one" ||
    other === "grp_one" ||
    third === "opt_one" ||
    fourth === "cast_diff_a" ||
    fifth === "asi_one" ||
    sixth === "jsx_one" ||
    seventh === "non_existent"
  ) {
    return true;
  }
  if (step === "left" || other === "right") return false;
  return kind === "open";
}
"#,
            ),
            (
                "src/a.test.ts",
                r#"
export function checkTest(kind: string): boolean {
  return kind === "only_here";
}
"#,
            ),
            // Separate package: must not pool with root package.
            ("packages/other/package.json", r#"{"name":"other"}"#),
            (
                "packages/other/src/one.ts",
                r#"
export function parse(kind: string): number {
  switch (kind) {
    case "open":
    case "closed":
      return 1;
  }
  return 0;
}
"#,
            ),
            // Package directory starting with `[go]` must escape with `[ts] ` prefix.
            ("[go]/package.json", r#"{"name":"bracket-go"}"#),
            (
                "[go]/tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            (
                "[go]/a.ts",
                r#"
export function checkA(mode: string): boolean {
  return mode === "shared" || mode === "other_mode";
}
"#,
            ),
            (
                "[go]/b.ts",
                r#"
export function checkB(mode: string): boolean {
  return mode === "shared";
}
"#,
            ),
        ],
    );

    let (_model, outcome) = run_ts(dir.path()).unwrap();
    assert!(outcome.report.complete);
    let mut got: Vec<(String, u32)> = outcome
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "scattered-string-domain")
        .map(|f| {
            assert_eq!(f.unit, "sites");
            (f.key.clone(), f.measure)
        })
        .collect();
    got.sort();
    assert_eq!(
        got,
        vec![
            (".::abort".to_string(), 2),
            (".::arr_one".to_string(), 2),
            (".::cast_same_a".to_string(), 2),
            (".::deep_one".to_string(), 2),
            (".::esc_sp_one".to_string(), 2),
            (".::escaped".to_string(), 2),
            (".::generic_a".to_string(), 2),
            (".::if_a".to_string(), 2),
            (".::mixed_a".to_string(), 2),
            (".::mixed_p1".to_string(), 2),
            (".::nest_a".to_string(), 2),
            (".::nested_in_typeof".to_string(), 2),
            (".::open".to_string(), 3),
            (".::pure_a".to_string(), 2),
            (".::retry".to_string(), 2),
            ("[ts] [go]::shared".to_string(), 2),
        ]
    );
}

#[test]
fn scattered_string_domain_sfc_two_blocks_count_as_one_file_and_keep_original_lines() {
    let dir = tempdir().unwrap();
    write_files(
        dir.path(),
        &[
            ("package.json", r#"{"name":"sfc-app"}"#),
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            (
                "src/Widget.vue",
                r#"<template>
  <div>widget</div>
</template>
<script lang="ts">
export function classify(mode: string): boolean {
  return mode === "compact" || mode === "expanded";
}
</script>
<script setup lang="ts">
function isCompact(mode: string): boolean {
  return mode === "compact";
}
</script>
"#,
            ),
        ],
    );

    // One two-block SFC alone counts as one file -> no cross-file finding.
    let (_m1, out1) = run_ts(dir.path()).unwrap();
    assert_eq!(out1.exit_code, EXIT_CLEAN);
    assert!(
        out1.report
            .findings
            .iter()
            .all(|f| f.rule != "scattered-string-domain"),
        "two script blocks in one SFC must count as a single file: {:?}",
        out1.report.findings
    );

    // Adding a second file triggers the finding with the original line numbers in Widget.vue.
    write_files(
        dir.path(),
        &[(
            "src/helper.ts",
            "export function isCompactMode(mode: string): boolean {\n  return mode === \"compact\";\n}\n",
        )],
    );
    let (_m2, out2) = run_ts(dir.path()).unwrap();
    assert_eq!(out2.exit_code, EXIT_FINDINGS);
    let findings: Vec<_> = out2
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "scattered-string-domain")
        .collect();
    assert_eq!(findings.len(), 1);
    assert_eq!(findings[0].key, ".::compact");
    assert_eq!(findings[0].measure, 3);
    assert_eq!(findings[0].at, "src/Widget.vue:6");
    assert_eq!(
        findings[0].notes,
        vec![
            "src/Widget.vue:6: compares \"compact\" (2 sites)",
            "src/helper.ts:2: compares \"compact\" (1 site)",
        ]
    );
}

#[test]
fn magic_atomic_literal_catches_direct_and_named_aliases_and_skips_noise() {
    let dir = tempdir().unwrap();
    write_files(
        dir.path(),
        &[
            ("package.json", r#"{"name":"atomic-app"}"#),
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            (
                "src/core.ts",
                r#"export const atomicsStore = Atomics.store;
export const { load: atomicsLoad, compareExchange: atomicsCas, add: atomicsAdd } = Atomics;
export const atomicsWaitAsync = (Atomics as unknown as {
  waitAsync(a: Int32Array, i: number, v: number, t?: number): unknown;
}).waitAsync;
const fake = { store(_a: Int32Array, _i: number, _v: number) {} };
export { fake as "*" };
const secretStore = Atomics.store;
export type { secretStore as TypeOnlyStore };
export default secretStore;
"#,
            ),
            (
                "src/star_named.ts",
                r#"const realStore = Atomics.store;
export { realStore as "*" };
"#,
            ),
            (
                "src/cjs_core.cts",
                r#"export const store = Atomics.store;
module.exports = { store(_a: Int32Array, _i: number, _v: number) {} };
"#,
            ),
            (
                "src/cjs_consumer.cts",
                r#"import legacy = require("./cjs_core.cjs");

export function callCjs(a: Int32Array) {
  legacy.store(a, 0, 1);
}
"#,
            ),
            (
                "src/barrel.ts",
                r#"export { atomicsStore, atomicsLoad, atomicsCas, atomicsAdd, atomicsWaitAsync } from "./core";
export type { atomicsStore as TypeReexportStore } from "./core";
"#,
            ),
            (
                "src/star_barrel.ts",
                r#"export * from "./core";
"#,
            ),
            (
                "src/cycle_a.ts",
                r#"export { loopFn } from "./cycle_b";
"#,
            ),
            (
                "src/cycle_b.ts",
                r#"export { loopFn } from "./cycle_a";
"#,
            ),
            (
                "src/direct.ts",
                r#"export function directCases(
  a: Int32Array,
  b: BigInt64Array,
  flag: boolean,
  prev: number,
  next: number,
  rest: [number, number],
) {
  Atomics.store(a, 0, 1); // +1 (val 1)
  if (Atomics.compareExchange(a, 0, 0, 1) !== 0) {} // +3 (exp 0, rep 1, cmp 0)
  Atomics.wait(a, 0, 0, 100); // +1 (val 0; timeout 100 ignored)
  Atomics.and(a, 0, 0x04); // +1
  Atomics.or(a, 0, 0x08); // +1
  Atomics.xor(a, 0, 0x10); // +1
  Atomics.exchange(b, 0, -1n); // +1
  globalThis.Atomics.store(a, 0, 2); // +1
  Atomics.compareExchange(a, 0, prev, flag ? -48 : -64); // +2 (both cond arms)
  Atomics.store(a, flag ? 1 : 0, next); // +1 (only non-zero idx 1)
  Atomics.load(a, 2); // +1 (non-zero idx 2)
  Atomics.add(a, 3, 1); // +1 (non-zero idx 3; add val 1 ignored)
  Atomics.load(a, next * 4 + 1); // +1 (field offset 1 under +)
  if (Atomics.load(a, 0) === 1) {} // +1 (return cmp)
  if (2 !== Atomics.exchange(a, 0, next)) {} // +1 (return cmp)
  // Exclusions (0 sites):
  Atomics.add(a, 0, 1);
  Atomics.sub(a, 0, 1);
  Atomics.notify(a, 0, 1);
  if (Atomics.load(a, 0) > 0) {}
  Atomics.store(a, 0, next);
  Atomics.store(a, ...rest, 1);
  Atomics.load(a, (next - 1) * 4);
}
"#,
            ),
            (
                "src/aliases.ts",
                r#"import { atomicsStore, atomicsLoad, atomicsCas, atomicsAdd, atomicsWaitAsync } from "./barrel";
import * as intr from "./barrel";
import { "*" as starNamedStore } from "./star_named";

const localStore = Atomics.store;
const chainedStore = localStore;

declare const sharedBuf: Int32Array;
export enum RuntimeStatus {
  Start = Atomics.store(sharedBuf, 0, 1), // +1
  Ready = Atomics.load(sharedBuf, 1), // +1
}

export function aliasCases(a: Int32Array) {
  atomicsStore(a, 0, 1); // +1
  if (atomicsLoad(a, 0) === 2) {} // +1
  atomicsCas(a, 0, 0, 1); // +2
  atomicsWaitAsync(a, 0, 0, 50); // +1 (timeout 50 ignored)
  intr.atomicsStore(a, 4, 1); // +2 (idx 4, val 1)
  chainedStore(a, 0, 1); // +1
  const fnLocal = Atomics.store;
  fnLocal(a, 0, 1); // +1
  starNamedStore(a, 0, 1); // +1 (explicit "*" named export of Atomics.store)
  // Excluded: add value 1 at index 0
  atomicsAdd(a, 0, 1);
}
"#,
            ),
            (
                "src/clean_exclusions.ts",
                r#"import defaultStore, { "*" as customFake, TypeOnlyStore } from "./core";
import { atomicsStore as starStore } from "./star_barrel";
import { atomicsStore, TypeReexportStore } from "./barrel";
import type { atomicsStore as typeImportedStore } from "./barrel";
import { loopFn } from "./cycle_a";

export function shadowedAndDeferred(
  a: Int32Array,
  atomicsStore: (x: Int32Array, i: number, v: number) => void,
) {
  // Shadowed parameter must NOT match imported atomicsStore
  atomicsStore(a, 0, 1);
  // Explicit "*" named export pointing to unrelated object must NOT be treated as namespace import
  customFake.store(a, 0, 1);
  // Type-only local export, type-only re-export, and import type must NOT resolve at runtime
  (TypeOnlyStore as unknown as (x: Int32Array, i: number, v: number) => void)(a, 0, 1);
  (TypeReexportStore as unknown as (x: Int32Array, i: number, v: number) => void)(a, 0, 1);
  (typeImportedStore as unknown as (x: Int32Array, i: number, v: number) => void)(a, 0, 1);
  // Deferred export default / export * / cyclic re-export
  defaultStore(a, 0, 1);
  starStore(a, 0, 1);
  loopFn(a, 0, 1);
}

export function shadowedGlobal(a: Int32Array) {
  const Atomics = { store(_a: Int32Array, _i: number, _v: number) {} };
  Atomics.store(a, 0, 1);
}

export function cleanNamed(a: Int32Array) {
  const READY = 1;
  const SLOT = 0;
  atomicsStore(a, SLOT, READY);
}
"#,
            ),
        ],
    );

    let (_model, outcome) = run_ts(dir.path()).unwrap();
    assert!(outcome.report.complete);
    let mut got: Vec<(String, u32)> = outcome
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "magic-atomic-literal")
        .map(|f| {
            assert_eq!(f.unit, "sites");
            (f.key.clone(), f.measure)
        })
        .collect();
    got.sort();
    assert_eq!(
        got,
        vec![
            ("src/aliases.ts".to_string(), 12),
            ("src/direct.ts".to_string(), 18),
        ]
    );

    // Determinism check across repeated runs
    let (_m2, outcome2) = run_ts(dir.path()).unwrap();
    assert_eq!(
        structure_lint_core::report::render_json(&outcome.report),
        structure_lint_core::report::render_json(&outcome2.report)
    );
}

#[test]
fn magic_byte_width_flags_element_conversions_and_skips_byte_counts() {
    let dir = tempdir().unwrap();
    write_files(
        dir.path(),
        &[
            ("package.json", r#"{"name":"byte-width-app"}"#),
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            (
                "src/intrinsics.ts",
                r#"export const atomicsLoad = Atomics.load;
export const Int32ArrayConstructor = Int32Array;
export const SharedArrayBufferConstructor = SharedArrayBuffer;
"#,
            ),
            (
                "src/positive.ts",
                r#"import { atomicsLoad, Int32ArrayConstructor, SharedArrayBufferConstructor } from "./intrinsics";

const FIELD = 1;

export function positives(
  v: Int32Array,
  b: BigInt64Array,
  buf: SharedArrayBuffer,
  addr: number,
  index: number,
  count: number,
  wide: boolean,
) {
  Atomics.load(v, addr / 4); // +1
  Atomics.store(v, index * 4 + FIELD, 0); // +1
  atomicsLoad(v, 1 + (addr >>> 2)); // +1 (aliased Atomics.load)
  Atomics.wait(b, Math.floor(addr / 8), 0n); // +1
  Atomics.notify(v, wide ? addr / 8 : addr / 4); // +2
  new Int32Array(buf, index * 8, count); // +1 (byte offset)
  new DataView(buf, 0, count * 4); // +1 (length)
  new Int32ArrayConstructor(buf, 0, count / 2); // +1 (aliased constructor)
  new SharedArrayBuffer(count * 8); // +1 (size)
  new SharedArrayBufferConstructor(count << 3); // +1 (aliased size)
  new globalThis.ArrayBuffer(count * 2); // +1
  new ArrayBuffer(Math.ceil(count / 4)); // +1
  new Int32Array(buf, Math.trunc(addr / 8), count); // +1
  new Int32Array(buf, index << 2, count); // +1
  new Int32Array(buf, 0, count >> 1); // +1
  return wide ? 8 : 4; // +1 (width selection)
}
"#,
            ),
            (
                "src/skips.ts",
                r#"const WORD_BYTES = 4;
const layout = { slotBytes: 8, bytes: 16 };

export function skips(v: Int32Array, buf: SharedArrayBuffer, n: number, flag: boolean) {
  new SharedArrayBuffer(n * WORD_BYTES);
  new SharedArrayBuffer(4 * WORD_BYTES);
  new SharedArrayBuffer(2 * layout.slotBytes);
  new SharedArrayBuffer(4 * buf.byteLength);
  new SharedArrayBuffer(8 * layout.bytes);
  new SharedArrayBuffer(65 * 4);
  new SharedArrayBuffer(8);
  new Int32Array(n * 4);
  new Int32Array(buf, 0, n * 16);
  new Int32Array(buf, 0, n >>> 4);
  Atomics.load(v, n % 4);
  Atomics.load(v, String(n * 4).length);
  Atomics.add(v, 0, n * 4);
  const reserve = flag ? 4n : 2n;
  const pair = flag ? 4n : 8n;
  const same = flag ? 4 : 4;
  const narrow = flag ? 2 : 4;
  const mask = (n >>> 2) & 3;
  const bytes = n * 4;
  return [reserve, pair, same, narrow, mask, bytes];
}

export function shadowed(buf: SharedArrayBuffer, n: number) {
  const DataView = class {
    constructor(_buffer: SharedArrayBuffer, _offset: number) {}
  };
  return new DataView(buf, n * 4);
}
"#,
            ),
        ],
    );

    let (_model, outcome) = run_ts(dir.path()).unwrap();
    assert!(outcome.report.complete);
    let findings: Vec<_> = outcome
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "magic-byte-width")
        .collect();
    assert_eq!(findings.len(), 1, "only positive.ts has byte-width sites");
    let finding = findings[0];
    assert_eq!(finding.key, "src/positive.ts");
    assert_eq!(finding.unit, "sites");
    assert_eq!(finding.measure, 17);
    assert_eq!(finding.at, "src/positive.ts:14");
    assert_eq!(
        finding.notes[..3],
        [
            "src/positive.ts:14: raw literal in Atomics.load index: 4",
            "src/positive.ts:15: raw literal in Atomics.store index: 4",
            "src/positive.ts:16: raw literal in Atomics.load index: 2",
        ]
    );
    assert_eq!(finding.body, vec!["and 9 more sites"]);
}

#[test]
fn width_selection_in_an_atomics_argument_is_reported_once() {
    let dir = tempdir().unwrap();
    write_files(
        dir.path(),
        &[
            ("package.json", r#"{"name":"width-owner-app"}"#),
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            (
                "src/cell.ts",
                r#"export function publish(cell: Int32Array, big: boolean, next: number) {
  Atomics.store(cell, 3, big ? 8 : 4);
  Atomics.load(cell, next + (big ? 8 : 4));
}
"#,
            ),
        ],
    );

    let (_model, outcome) = run_ts(dir.path()).unwrap();
    assert!(outcome.report.complete);
    let measures: Vec<(&str, u32, &[String])> = outcome
        .report
        .findings
        .iter()
        .map(|f| (f.rule.as_str(), f.measure, f.notes.as_slice()))
        .collect();
    assert_eq!(
        measures,
        vec![
            (
                "magic-atomic-literal",
                1,
                &["src/cell.ts:2: raw literal in Atomics.store index 3".to_string()][..],
            ),
            (
                "magic-byte-width",
                2,
                &[
                    "src/cell.ts:2: raw literal in width selection: big ? 8 : 4".to_string(),
                    "src/cell.ts:3: raw literal in width selection: big ? 8 : 4".to_string(),
                ][..],
            ),
        ]
    );
}

#[test]
fn magic_numeric_branch_catches_switches_chains_and_skips_noise() {
    let dir = tempdir().unwrap();
    write_files(
        dir.path(),
        &[
            ("package.json", r#"{"name":"branch-app"}"#),
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            (
                "src/branches.ts",
                r#"export function classifySwitch(code: number): string {
  switch (code) {
    case -8:
      return "badf";
    case -64:
      return "lost";
    case 0:
      return "ok";
    default:
      return "other";
  }
}

export function classifyIfElse(state: number, enabled: boolean): number {
  if (state === 0) {
    return 10;
  } else if (!enabled) {
    return 20;
  } else if (state === 1) {
    return 30;
  } else if (state === 2) {
    return 40;
  }
  return 0;
}

export function runtimeConstPredicates(
  phase: bigint,
  mixed: number | bigint,
  big: number,
  huge: bigint,
): boolean {
  const validPhase = phase !== 1n && phase !== 2n && phase !== 3n; // +3
  const typeSensitive = mixed == 1 || mixed == 1n || mixed == 2; // +3 (1 != 1n)
  const hugeNum = big === 1e40 || big === 2e40 || big === 3e40; // +3 (beyond i128)
  const hugeBig =
    huge === 10000000000000000000000000000000000000000n ||
    huge === 20000000000000000000000000000000000000000n ||
    huge === 30000000000000000000000000000000000000000n; // +3 (beyond i128)
  return validPhase && typeSensitive && hugeNum && hugeBig;
}
"#,
            ),
            (
                "src/clean.ts",
                r#"export const OK = 0;
export const ERR = 1;
export const BUSY = 2;

export function belowThreshold(x: number, y: number, z: number, ratio: number): boolean {
  switch (x) {
    case 0:
      return true;
    case 1:
      return false;
    default:
      break;
  }
  // Equivalent canonical forms + 1 distinct value = 2 distinct values (would hit 3 if broken)
  const sameZero = x === 0 || x === -0 || x === 1;
  const sameHex = x === 0x10 || x === 16 || x === 17;
  // Non-integer floats are excluded
  const floats = ratio === 0.25 || ratio === 0.5 || ratio === 0.75;
  // Distinct targets do not cluster
  const diffTargets = x === 1 || y === 2 || z === 3;
  // 2-value chain below threshold
  const two = x === 1 || x === 2;
  return sameZero || sameHex || floats || diffTargets || two;
}
"#,
            ),
            (
                "src/Widget.vue",
                r#"<template>
  <div>widget</div>
</template>
<script lang="ts">
export function classify(mode: number): boolean {
  return mode === 0 || mode === 1 || mode === 2;
}
</script>
"#,
            ),
        ],
    );

    let (_model, outcome) = run_ts(dir.path()).unwrap();
    assert!(outcome.report.complete);
    let mut got: Vec<(String, u32, String)> = outcome
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "magic-numeric-branch")
        .map(|f| {
            assert_eq!(f.unit, "sites");
            (f.key.clone(), f.measure, f.at.clone())
        })
        .collect();
    got.sort();
    assert_eq!(
        got,
        vec![
            (
                "src/Widget.vue".to_string(),
                3,
                "src/Widget.vue:6".to_string()
            ),
            (
                "src/branches.ts".to_string(),
                18,
                "src/branches.ts:3".to_string()
            ),
        ]
    );
}

#[test]
fn long_boolean_chain_counts_operands_in_product_and_test_files_at_the_configured_limit() {
    let dir = tempdir().unwrap();
    write_files(
        dir.path(),
        &[
            ("package.json", r#"{"name":"chain-app"}"#),
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}"#,
            ),
            (
                "src/guards.ts",
                r#"export function guards(a: number, b: number, c: number, d: number, e: number, f: number) {
  // Mixed `&&`/`||` and parentheses stay one chain: 11 operands.
  const eleven = a > 0 && (b > 0 || c > 0) && d > 0 && e > 0 && f > 0 && (a < 9 || b < 9 || c < 9) && d < 9 && e < 9;
  const six = a && b && c && d && e && f;
  // `??` ends a chain: two chains of 6, never one of 12.
  const split = (a && b && c && d && e && f) ?? (a || b || c || d || e || f);
  // A call ends a chain: 4 outside, 6 inside the callback.
  const nested = a && b && [c].some((x) => x && d && e && f && a && b) && c;
  // A conditional ends a chain: 3 and 3.
  const picked = (a && b && c) ? d : (e || f || a);
  return [eleven, six, split, nested, picked];
}
"#,
            ),
            (
                "src/guards.test.ts",
                r#"import { guards } from "./guards";
const [a, b, c, d, e, f, g, h, i, j, k] = guards(1, 2, 3, 4, 5, 6);
export const twelve = a && b && c && d && e && f && g && h && i && j && k && a;
"#,
            ),
            (
                "tests/fixtures/case.ts",
                "export const six = (a: boolean, b: boolean) => a && b && a && b && a && b;\n",
            ),
            (
                "tests/api.generated.ts",
                "export const skip = (a: boolean) => a && a && a && a && a && a && a && a && a && a && a;\n",
            ),
            // Fixtures may hold invalid code on purpose: skipped, the scan still completes.
            ("tests/fixtures/invalid.ts", "export const = ;\n"),
        ],
    );

    let chains = |root: &Path| -> Vec<(String, u32, String)> {
        let (_model, outcome) = run_ts(root).unwrap();
        assert!(outcome.report.complete);
        let mut got: Vec<(String, u32, String)> = outcome
            .report
            .findings
            .iter()
            .filter(|f| f.rule == "long-boolean-chain")
            .map(|f| {
                assert_eq!(f.unit, "chains");
                (f.key.clone(), f.measure, f.at.clone())
            })
            .collect();
        got.sort();
        got
    };
    let finding = |key: &str, measure: u32, at: &str| (key.to_string(), measure, at.to_string());

    assert_eq!(
        chains(dir.path()),
        vec![
            finding("src/guards.test.ts", 1, "src/guards.test.ts:3"),
            finding("src/guards.ts", 1, "src/guards.ts:3"),
        ]
    );

    write_files(
        dir.path(),
        &[(
            "structure-lint.toml",
            "[rules.long-boolean-chain]\nmax = 5\n",
        )],
    );
    assert_eq!(
        chains(dir.path()),
        vec![
            finding("src/guards.test.ts", 1, "src/guards.test.ts:3"),
            finding("src/guards.ts", 5, "src/guards.ts:3"),
            finding("tests/fixtures/case.ts", 1, "tests/fixtures/case.ts:1"),
        ]
    );
}

#[test]
fn long_boolean_chain_test_walk_stays_inside_explicit_projects_and_reads_each_file_once() {
    let eleven = "export const long = (a: boolean) => a && a && a && a && a && a && a && a && a && a && a;\n";
    let dir = tempdir().unwrap();
    write_files(
        dir.path(),
        &[
            ("package.json", r#"{"name":"chain-projects"}"#),
            (
                "structure-lint.toml",
                "projects = [\"web/tsconfig.json\"]\n",
            ),
            (
                "web/tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"},"include":["src","test-support"]}"#,
            ),
            ("web/src/app.ts", "export const app = 1;\n"),
            ("web/src/app.test.ts", eleven),
            // Listed by the project and walked as test support: read once.
            ("web/test-support/helpers.ts", eleven),
            // Outside the listed project.
            ("server/src/server.test.ts", eleven),
        ],
    );

    let (_model, outcome) = run_ts(dir.path()).unwrap();
    assert!(outcome.report.complete);
    let mut keys: Vec<&str> = outcome
        .report
        .findings
        .iter()
        .filter(|f| f.rule == "long-boolean-chain")
        .map(|f| f.key.as_str())
        .collect();
    keys.sort();
    assert_eq!(
        keys,
        vec!["web/src/app.test.ts", "web/test-support/helpers.ts"]
    );
}
