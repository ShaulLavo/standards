use serde_json::Value;
use std::fs;
use std::process::Command;
use tempfile::tempdir;

const ENABLE: &str = "[rules]\ncomponent-files = true\n";
const PAIR: &str = "export const First = () => <a/>; export const Second = () => <b/>;";

fn scan_all(files: &[(&str, &str)], options: &[&str]) -> Vec<Value> {
    let dir = tempdir().unwrap();
    for (path, text) in files {
        let file = dir.path().join(path);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, text).unwrap();
    }
    let result = Command::new(env!("CARGO_BIN_EXE_structure-lint"))
        .arg(dir.path())
        .args(["--lang", "ts", "--json"])
        .args(options)
        .output()
        .unwrap();
    assert!(
        matches!(result.status.code(), Some(0 | 1)),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let report: Value = serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(report["complete"], true);
    let findings = report["findings"].as_array().unwrap();
    assert_eq!(result.status.success(), findings.is_empty());
    findings.clone()
}

fn scan(files: &[(&str, &str)], options: &[&str]) -> Vec<Value> {
    scan_all(files, options)
        .into_iter()
        .filter(|finding| finding["rule"] == "component-files")
        .collect()
}

fn check(files: &[(&str, &str)]) -> Vec<Value> {
    scan(files, &["--rule", "component-files"])
}

#[test]
fn opt_in_only_including_managed_scans() {
    let product = ("src/view.tsx", PAIR);
    assert!(scan(&[product], &["--managed"]).is_empty());
    assert!(scan(&[product], &[]).is_empty());
    let enabled = scan(&[product, ("structure-lint.toml", ENABLE)], &["--managed"]);
    assert_eq!(enabled, check(&[product]));
    assert_eq!(enabled.len(), 1);
    assert_eq!(enabled[0]["key"], product.0);
    assert_eq!(enabled[0]["measure"], 1);
    assert_eq!(enabled[0]["unit"], "declarations");
}

#[test]
fn wrappers_hooks_and_utilities_count_per_file_without_line_numbers() {
    let src = r#"
        export default React.memo(forwardRef((props, ref) => <main ref={ref}/>))
        export const Other = lazy(() => import('external'))
        export const Pane = (function() { return <aside/> }) satisfies Component
        export const useStore = () => 1
        function label() { return 'a' }
        const format = () => 'b'
    "#;
    let findings = check(&[("view.tsx", src)]);
    assert_eq!(findings.len(), 1);
    assert_eq!(findings[0]["measure"], 5);
    assert_eq!(findings[0]["at"], "view.tsx:3");
    let notes = findings[0]["notes"].to_string();
    for name in ["Other", "Pane", "useStore", "label", "format"] {
        assert!(notes.contains(name), "{notes}");
    }
    let shifted = check(&[("view.tsx", &format!("\n{src}"))]);
    assert_eq!(findings[0]["key"], shifted[0]["key"]);
    assert_eq!(findings[0]["measure"], shifted[0]["measure"]);
}

#[test]
fn only_private_components_up_to_fifteen_lines_can_stay() {
    let source = |lines: usize| {
        format!(
            "function Helper() {{\n{}return <b/>\n}}\nexport function Panel() {{return <Helper/>}}",
            "\n".repeat(lines - 3)
        )
    };
    let tiny = source(15);
    assert!(check(&[("view.jsx", &tiny)]).is_empty());
    assert_eq!(check(&[("view.jsx", &source(16))])[0]["measure"], 1);
    for export in [
        "export { Helper as Badge }",
        "export default Helper",
        "export default memo(Helper)",
        "export const Alias = Helper",
    ] {
        assert_eq!(
            check(&[("view.jsx", &format!("{export}\n{tiny}"))])[0]["measure"],
            1,
            "{export}"
        );
    }
}

#[test]
fn list_item_must_be_rendered_by_the_list() {
    let pair =
        |body: &str| format!("export const Row = () => <li/>; export const List = () => {body}");
    for body in [
        "items.map(item => <Row item={item}/>)",
        "<ul>{items.map(function(item) {return item && <Row/>})}</ul>",
        "<For each={items}>{item => <Row item={item}/>}</For>",
        "<Index each={items}>{item => <Row/>}</Index>",
        "Array.from(items, item => <Row/>)",
    ] {
        assert!(check(&[("items.tsx", &pair(body))]).is_empty(), "{body}");
    }
    for body in [
        "<Row/>",
        "items.map(Row => <Row/>)",
        "items.map(x => <Other><Row/></Other>)",
    ] {
        assert_eq!(
            check(&[("items.tsx", &pair(body))])[0]["measure"],
            1,
            "{body}"
        );
    }
}

#[test]
fn hooks_own_ts_files_and_plain_utilities_do_not() {
    let findings = check(&[
        (
            "hooks.ts",
            "export function useFocus() {}\nconst useBlur = function() {}; function normalize(){}",
        ),
        ("utils.ts", "function user() {} function useful() {}"),
        (
            "clean.tsx",
            "type Props = {}; const title = 'ok'; export function View(p:Props) { function nested() {} return <div/> }",
        ),
        (
            "wrapper.tsx",
            "function Inner(){return <i/>} export const View = memo(Inner)",
        ),
    ]);
    assert_eq!(findings.len(), 1);
    assert_eq!(findings[0]["key"], "hooks.ts");
    assert_eq!(findings[0]["measure"], 2);
}

#[test]
fn examples_and_tests_are_out_of_scope() {
    let findings = check(&[
        ("src/view.tsx", PAIR),
        ("src/view.test.tsx", PAIR),
        ("tests/view.jsx", PAIR),
        ("src/view.stories.tsx", PAIR),
        ("src/view.story.jsx", PAIR),
        ("stories/example.tsx", PAIR),
        ("src/demo-fixture.tsx", PAIR),
        ("src/test.fixture.tsx", PAIR),
        ("fixtures/view.jsx", PAIR),
        ("src/fixtures.tsx", PAIR),
    ]);
    assert_eq!(findings.len(), 1);
    assert_eq!(findings[0]["key"], "src/view.tsx");
}

#[test]
fn default_components_classes_and_named_loaders_own_their_files() {
    for component in [
        "export default () => <main/>",
        "export default function() { return <></> }",
        "export default class Boundary extends React.Component { render() { return null } }",
        "export const Page = lazy(load)",
        "export const Page = React.memo(() => null)",
    ] {
        let source = format!("function load() {{return import('external')}}\n{component}");
        let findings = check(&[("index.tsx", &source)]);
        assert_eq!(findings.len(), 1, "{component}");
        assert_eq!(findings[0]["measure"], 1);
        assert!(findings[0]["notes"].to_string().contains("load"));
    }
}

#[test]
fn forward_ref_and_its_local_render_function_are_one_component() {
    let src = r#"
        const render = (p, ref) => <input ref={ref}/>
        export const Input = forwardRef(render)
        const normalize = s => s.trim()
    "#;
    let findings = check(&[("input.tsx", src)]);
    assert_eq!(findings.len(), 1);
    assert_eq!(findings[0]["measure"], 1);
    assert!(findings[0]["notes"].to_string().contains("normalize"));
}

#[test]
fn wrapper_exports_and_list_items_share_the_implementation_binding() {
    let row = "function Item(){return <li/>} export const Row = memo(Item)";
    let list = "export const List = () => items.map(x => <Row key={x}/>)";
    let pair = format!("{row}\n{list}");
    let chain = "const render = (p,ref) => <li/>; const Base = forwardRef(render); export const Row = memo(Base)";
    assert!(
        check(&[
            ("items.tsx", &pair),
            ("wrapped.tsx", &format!("{list}\n{chain}"))
        ])
        .is_empty()
    );
    let unrelated = format!("{row}\nexport const Other = () => <div/>");
    assert_eq!(check(&[("extra.tsx", &unrelated)])[0]["measure"], 1);
}

#[test]
fn local_list_item_beats_imported_item_in_either_order() {
    let row = "export const Row = ({ cells }) => cells.map(c => <Cell value={c}/>)";
    let table = "export const Table = ({ rows }) => rows.map(cells => <Row cells={cells}/>)";
    for (first, second) in [(row, table), (table, row)] {
        let src = format!("import {{ Cell }} from 'ui'\n{first}\n{second}");
        assert!(check(&[("table.tsx", &src)]).is_empty());
    }
}

#[test]
fn class_render_and_solid_control_flow_keep_the_direct_item() {
    let row = "export const Row = () => <li/>";
    let files = [
        (
            "class.tsx",
            "export class List extends React.Component { render(){ return this.props.items.map(x => <Row key={x}/>) } }",
        ),
        (
            "show.tsx",
            "export const List = p => <Show when={p.items}>{xs => <For each={xs()}>{x => <Row/>}</For>}</Show>",
        ),
        (
            "namespace.tsx",
            "import * as Solid from 'solid-js'; export const List = p => <Solid.For each={p.items}>{x => <Row/>}</Solid.For>",
        ),
    ];
    let sources = files.map(|(path, list)| (path, format!("{row}\n{list}")));
    let findings = check(
        &sources
            .each_ref()
            .map(|(path, source)| (*path, source.as_str())),
    );
    assert!(findings.is_empty(), "{findings:?}");
    let nested = format!(
        "{row}\nexport const List = p => <Show when={{p.items}}>{{xs => <For each={{xs()}}>{{x => <Cell><Row/></Cell>}}</For>}}</Show>"
    );
    assert_eq!(check(&[("nested.tsx", &nested)])[0]["measure"], 1);
}

#[test]
fn class_expression_counts_under_its_variable_name() {
    let src = "export const A = () => <a/>; export const B = class extends React.Component { render(){return <b/>} }";
    let findings = check(&[("pair.tsx", src)]);
    assert_eq!(findings.len(), 1);
    assert_eq!(findings[0]["measure"], 1);
    assert!(findings[0]["notes"].to_string().contains("`B`"));
}

#[test]
fn explicit_rule_keeps_existing_boolean_chain_disable_behavior() {
    let files = [
        (
            "match.ts",
            "export const matches = a && b && c && d && e && f && g && h && i && j && k",
        ),
        (
            "structure-lint.toml",
            "[rules]\nlong-boolean-chain = false\n",
        ),
    ];
    let options = ["--rule", "long-boolean-chain"];
    assert_eq!(scan_all(&files[..1], &options).len(), 1);
    assert!(scan_all(&files, &options).is_empty());
}
