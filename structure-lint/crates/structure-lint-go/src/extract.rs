use rustc_hash::{FxHashMap, FxHashSet};
use structure_lint_core::engine::CollectMode;
use tree_sitter::{Node, Parser};

#[derive(Debug, Clone)]
pub struct GoImport {
    pub path: String,
    pub explicit_alias: Option<String>,
    pub local_name: String,
    pub is_blank: bool,
    pub is_dot: bool,
    pub line: u32,
}

#[derive(Debug, Clone)]
pub struct GoField {
    pub name: String,
    pub exported: bool,
    pub type_text: String,
    pub type_ref: Option<GoTypeRef>,
    pub is_callable: bool,
    pub is_primitive: bool,
    pub line: u32,
}

#[derive(Debug, Clone)]
pub struct GoStruct {
    pub name: String,
    pub exported: bool,
    pub line: u32,
    pub fields: Vec<GoField>,
}

#[derive(Debug, Clone)]
pub struct GoInterface {
    pub name: String,
    pub exported: bool,
    pub line: u32,
    pub members: Vec<String>,
    pub is_callback_only: bool,
}

#[derive(Debug, Clone)]
pub struct GoTypeRef {
    pub pkg_alias: Option<String>,
    pub type_name: String,
    pub line: u32,
}

#[derive(Debug, Clone)]
pub struct GoFunc {
    pub name: String,
    pub receiver_type: Option<String>,
    pub exported: bool,
    pub line: u32,
    pub params: Vec<GoParam>,
    pub is_http_handler: bool,
    pub is_forward: bool,
    pub forward_target_pkg: Option<String>,
}

#[derive(Debug, Clone)]
pub struct GoParam {
    pub name: Option<String>,
    pub type_text: String,
    pub type_ref: Option<GoTypeRef>,
    pub is_primitive: bool,
}

#[derive(Debug, Clone)]
pub struct GoPackageVar {
    pub name: String,
    pub exported: bool,
    pub line: u32,
    pub is_sentinel_err: bool,
}

#[derive(Debug, Clone)]
pub struct GoFieldWrite {
    pub owner_type: Option<String>,
    pub target_pkg: Option<String>,
    pub target_type: String,
    pub field_name: String,
    pub line: u32,
}

#[derive(Debug, Clone)]
pub struct GoVarWrite {
    pub target_pkg: Option<String>,
    pub var_name: String,
    pub line: u32,
}

#[derive(Debug, Clone)]
pub struct GoTypeEdge {
    pub from_type: String,
    pub to_pkg: Option<String>,
    pub to_type: String,
    pub line: u32,
}

#[derive(Debug, Clone, Default)]
pub struct GoFileFacts {
    pub package_name: String,
    pub code_lines: u32,
    pub imports: Vec<GoImport>,
    pub structs: Vec<GoStruct>,
    pub interfaces: Vec<GoInterface>,
    pub funcs: Vec<GoFunc>,
    pub package_vars: Vec<GoPackageVar>,
    pub field_writes: Vec<GoFieldWrite>,
    pub var_writes: Vec<GoVarWrite>,
    pub type_edges: Vec<GoTypeEdge>,
}

pub fn extract_go_file(
    source: &str,
    rel_path: &str,
    mode: CollectMode,
) -> Result<GoFileFacts, String> {
    let mut parser = Parser::new();
    parser
        .set_language(&tree_sitter_go::LANGUAGE.into())
        .map_err(|err| format!("failed to initialize tree-sitter-go: {err}"))?;
    let tree = parser
        .parse(source, None)
        .ok_or_else(|| format!("{rel_path}: tree-sitter-go returned no syntax tree"))?;
    let root = tree.root_node();
    if root.has_error() {
        return Err(format!("{rel_path}: Go syntax error"));
    }

    let src = source.as_bytes();
    let mut facts = GoFileFacts {
        code_lines: count_code_lines(root, src),
        ..GoFileFacts::default()
    };

    let mut cursor = root.walk();
    for child in root.named_children(&mut cursor) {
        match child.kind() {
            "package_clause" => {
                if let Some(pkg) = first_named_of_kind(child, "package_identifier") {
                    facts.package_name = node_text(pkg, src).to_string();
                }
            }
            "import_declaration" => extract_imports(child, src, &mut facts.imports),
            _ => {}
        }
    }

    if mode == CollectMode::GraphOnly {
        return Ok(facts);
    }

    let import_aliases: FxHashSet<String> = facts
        .imports
        .iter()
        .filter(|imp| !imp.is_blank && !imp.is_dot)
        .map(|imp| imp.local_name.clone())
        .collect();

    let mut pkg_var_types: FxHashMap<String, (Option<String>, String)> = FxHashMap::default();
    let mut cursor = root.walk();
    for child in root.named_children(&mut cursor) {
        match child.kind() {
            "type_declaration" => extract_type_decl(child, src, &mut facts),
            "var_declaration" => extract_pkg_var_decl(child, src, &mut facts, &mut pkg_var_types),
            _ => {}
        }
    }

    let mut cursor = root.walk();
    for child in root.named_children(&mut cursor) {
        match child.kind() {
            "function_declaration" => {
                extract_func_decl(child, src, &import_aliases, &pkg_var_types, &mut facts);
            }
            "method_declaration" => {
                extract_method_decl(child, src, &import_aliases, &pkg_var_types, &mut facts);
            }
            _ => {}
        }
    }

    Ok(facts)
}

fn count_code_lines(root: Node<'_>, src: &[u8]) -> u32 {
    let mut active_lines: FxHashSet<usize> = FxHashSet::default();
    let mut stack = vec![root];
    while let Some(node) = stack.pop() {
        let kind = node.kind();
        if kind == "comment" {
            continue;
        }
        if node.child_count() == 0 {
            let start = node.start_position().row;
            let end = node.end_position().row;
            if is_data_multiline_literal(kind) && end > start + 2 {
                active_lines.insert(start);
                continue;
            }
            for row in start..=end {
                active_lines.insert(row);
            }
            continue;
        }
        if is_large_data_literal(node, src) {
            active_lines.insert(node.start_position().row);
            continue;
        }
        let mut cursor = node.walk();
        for child in node.children(&mut cursor) {
            stack.push(child);
        }
    }
    u32::try_from(active_lines.len()).unwrap_or(u32::MAX)
}

fn is_data_multiline_literal(kind: &str) -> bool {
    matches!(kind, "raw_string_literal" | "interpreted_string_literal")
}

fn is_large_data_literal(node: Node<'_>, _src: &[u8]) -> bool {
    if node.kind() != "literal_value" {
        return false;
    }
    let span = node
        .end_position()
        .row
        .saturating_sub(node.start_position().row);
    if span < 12 {
        return false;
    }
    !contains_function_or_call(node)
}

fn contains_function_or_call(node: Node<'_>) -> bool {
    let mut stack = vec![node];
    while let Some(cur) = stack.pop() {
        if matches!(cur.kind(), "func_literal" | "call_expression") {
            return true;
        }
        let mut cursor = cur.walk();
        for child in cur.named_children(&mut cursor) {
            stack.push(child);
        }
    }
    false
}

fn extract_imports(decl: Node<'_>, src: &[u8], out: &mut Vec<GoImport>) {
    let mut cursor = decl.walk();
    for child in decl.named_children(&mut cursor) {
        if child.kind() == "import_spec" {
            push_import_spec(child, src, out);
        } else if child.kind() == "import_spec_list" {
            let mut inner = child.walk();
            for spec in child.named_children(&mut inner) {
                if spec.kind() == "import_spec" {
                    push_import_spec(spec, src, out);
                }
            }
        }
    }
}

fn push_import_spec(spec: Node<'_>, src: &[u8], out: &mut Vec<GoImport>) {
    let Some(path_node) = spec.child_by_field_name("path") else {
        return;
    };
    let path = unquote_go_string(node_text(path_node, src));
    if path.is_empty() {
        return;
    }
    let line = node_line(spec);
    let name_node = spec.child_by_field_name("name");
    let (explicit_alias, local_name, is_blank, is_dot) = match name_node {
        Some(n) => match n.kind() {
            "blank_identifier" => (None, "_".to_string(), true, false),
            "dot" => (None, ".".to_string(), false, true),
            _ => {
                let alias = node_text(n, src).to_string();
                (Some(alias.clone()), alias, false, false)
            }
        },
        None => (None, default_import_alias(&path), false, false),
    };
    out.push(GoImport {
        path,
        explicit_alias,
        local_name,
        is_blank,
        is_dot,
        line,
    });
}

fn default_import_alias(import_path: &str) -> String {
    let segs: Vec<&str> = import_path.split('/').collect();
    let Some(&last) = segs.last() else {
        return String::new();
    };
    // Strip Go semantic major version suffix (`/v2`, `/v3`, ...).
    if is_major_version_segment(last) && segs.len() >= 2 {
        return segs[segs.len() - 2].to_string();
    }
    last.to_string()
}

fn is_major_version_segment(seg: &str) -> bool {
    let Some(rest) = seg.strip_prefix('v') else {
        return false;
    };
    !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit())
}

fn extract_type_decl(decl: Node<'_>, src: &[u8], facts: &mut GoFileFacts) {
    let mut cursor = decl.walk();
    for child in decl.named_children(&mut cursor) {
        if child.kind() != "type_spec" {
            continue;
        }
        extract_type_spec(child, src, facts);
    }
}

fn extract_type_spec(spec: Node<'_>, src: &[u8], facts: &mut GoFileFacts) {
    let Some(name_node) = spec.child_by_field_name("name") else {
        return;
    };
    let Some(type_node) = spec.child_by_field_name("type") else {
        return;
    };
    let name = node_text(name_node, src).to_string();
    let exported = is_exported(&name);
    let line = node_line(spec);

    if type_node.kind() == "struct_type" {
        let fields = extract_struct_fields(type_node, src);
        for field in &fields {
            if let Some(tref) = &field.type_ref {
                facts.type_edges.push(GoTypeEdge {
                    from_type: name.clone(),
                    to_pkg: tref.pkg_alias.clone(),
                    to_type: tref.type_name.clone(),
                    line: field.line,
                });
            }
        }
        facts.structs.push(GoStruct {
            name,
            exported,
            line,
            fields,
        });
    } else if type_node.kind() == "interface_type" {
        let (members, is_callback_only) = extract_interface_members(type_node, src);
        facts.interfaces.push(GoInterface {
            name,
            exported,
            line,
            members,
            is_callback_only,
        });
    }
}

fn extract_struct_fields(struct_node: Node<'_>, src: &[u8]) -> Vec<GoField> {
    let Some(list) = first_named_of_kind(struct_node, "field_declaration_list") else {
        return Vec::new();
    };
    let mut fields = Vec::new();
    let mut cursor = list.walk();
    for child in list.named_children(&mut cursor) {
        if child.kind() != "field_declaration" {
            continue;
        }
        push_field_decl(child, src, &mut fields);
    }
    fields
}

fn push_field_decl(field_decl: Node<'_>, src: &[u8], out: &mut Vec<GoField>) {
    let Some(type_node) = field_decl.child_by_field_name("type") else {
        return;
    };
    let type_text = normalize_ws(node_text(type_node, src));
    let type_ref = extract_named_type_ref(type_node, src);
    let is_callable = is_callable_type_node(type_node, &type_text);
    let is_primitive = is_primitive_go_type(type_node, src);
    let line = node_line(field_decl);

    let mut names = Vec::new();
    let mut cursor = field_decl.walk();
    for child in field_decl.children_by_field_name("name", &mut cursor) {
        names.push(node_text(child, src).to_string());
    }
    if names.is_empty() {
        // Embedded field: field name is the embedded type's unqualified identifier.
        if let Some(tref) = &type_ref {
            out.push(GoField {
                name: tref.type_name.clone(),
                exported: is_exported(&tref.type_name),
                type_text,
                type_ref: Some(tref.clone()),
                is_callable,
                is_primitive,
                line,
            });
        }
        return;
    }
    for name in names {
        out.push(GoField {
            exported: is_exported(&name),
            name,
            type_text: type_text.clone(),
            type_ref: type_ref.clone(),
            is_callable,
            is_primitive,
            line,
        });
    }
}

fn extract_interface_members(iface: Node<'_>, src: &[u8]) -> (Vec<String>, bool) {
    let mut members = Vec::new();
    let mut method_count = 0usize;
    let mut embedded_count = 0usize;
    let mut cursor = iface.walk();
    for child in iface.named_children(&mut cursor) {
        match child.kind() {
            "method_elem" => {
                method_count += 1;
                let name = child
                    .child_by_field_name("name")
                    .map(|n| node_text(n, src))
                    .unwrap_or("");
                let params = child
                    .child_by_field_name("parameters")
                    .map(|n| normalize_ws(node_text(n, src)))
                    .unwrap_or_default();
                let result = child
                    .child_by_field_name("result")
                    .map(|n| normalize_ws(node_text(n, src)))
                    .unwrap_or_default();
                members.push(format!("{name}{params}->{result}"));
            }
            "type_elem" => {
                embedded_count += 1;
                members.push(format!("embed:{}", normalize_ws(node_text(child, src))));
            }
            _ => {}
        }
    }
    let is_callback_only = method_count == 1 && embedded_count == 0;
    (members, is_callback_only)
}

fn extract_pkg_var_decl(
    decl: Node<'_>,
    src: &[u8],
    facts: &mut GoFileFacts,
    pkg_var_types: &mut FxHashMap<String, (Option<String>, String)>,
) {
    let mut cursor = decl.walk();
    for child in decl.named_children(&mut cursor) {
        if child.kind() == "var_spec" {
            push_pkg_var_spec(child, src, facts, pkg_var_types);
        } else if child.kind() == "var_spec_list" {
            let mut inner = child.walk();
            for spec in child.named_children(&mut inner) {
                if spec.kind() == "var_spec" {
                    push_pkg_var_spec(spec, src, facts, pkg_var_types);
                }
            }
        }
    }
}

fn push_pkg_var_spec(
    spec: Node<'_>,
    src: &[u8],
    facts: &mut GoFileFacts,
    pkg_var_types: &mut FxHashMap<String, (Option<String>, String)>,
) {
    let type_ref = spec
        .child_by_field_name("type")
        .and_then(|t| extract_named_type_ref(t, src));
    let values = collect_expr_list(spec.child_by_field_name("value"));
    let mut cursor = spec.walk();
    let names: Vec<Node<'_>> = spec.children_by_field_name("name", &mut cursor).collect();
    for (idx, name_node) in names.iter().enumerate() {
        let name = node_text(*name_node, src).to_string();
        if name == "_" {
            continue;
        }
        let val_node = values.get(idx).copied();
        let inferred = type_ref
            .clone()
            .or_else(|| val_node.and_then(|v| infer_expr_type(v, src)));
        if let Some(tref) = inferred {
            pkg_var_types.insert(name.clone(), (tref.pkg_alias, tref.type_name));
        }
        let is_sentinel_err = is_sentinel_error_var(&name, val_node, src);
        facts.package_vars.push(GoPackageVar {
            exported: is_exported(&name),
            name,
            line: node_line(*name_node),
            is_sentinel_err,
        });
    }
}

fn is_sentinel_error_var(name: &str, value: Option<Node<'_>>, src: &[u8]) -> bool {
    if !name.starts_with("Err") {
        return false;
    }
    let Some(val) = value else {
        return false;
    };
    let text = normalize_ws(node_text(val, src));
    text.starts_with("errors.New(")
        || text.starts_with("fmt.Errorf(")
        || text.contains("errors.New(")
}

fn extract_func_decl(
    decl: Node<'_>,
    src: &[u8],
    import_aliases: &FxHashSet<String>,
    pkg_var_types: &FxHashMap<String, (Option<String>, String)>,
    facts: &mut GoFileFacts,
) {
    let Some(name_node) = decl.child_by_field_name("name") else {
        return;
    };
    let name = node_text(name_node, src).to_string();
    let exported = is_exported(&name);
    let line = node_line(decl);
    let params = decl
        .child_by_field_name("parameters")
        .map(|p| extract_params(p, src))
        .unwrap_or_default();
    let is_http_handler = is_http_handler_signature(decl, &params, src);
    let body = decl.child_by_field_name("body");
    let forward_target_pkg =
        body.and_then(|b| detect_forward_call(b, &params, import_aliases, src));

    if let Some(body_node) = body {
        let locals = seed_locals(&params, None, pkg_var_types);
        scan_body_facts(body_node, src, None, &locals, import_aliases, facts);
    }

    facts.funcs.push(GoFunc {
        name,
        receiver_type: None,
        exported,
        line,
        params,
        is_http_handler,
        is_forward: forward_target_pkg.is_some(),
        forward_target_pkg,
    });
}

fn extract_method_decl(
    decl: Node<'_>,
    src: &[u8],
    import_aliases: &FxHashSet<String>,
    pkg_var_types: &FxHashMap<String, (Option<String>, String)>,
    facts: &mut GoFileFacts,
) {
    let Some(name_node) = decl.child_by_field_name("name") else {
        return;
    };
    let name = node_text(name_node, src).to_string();
    let exported = is_exported(&name);
    let line = node_line(decl);
    let recv_info = decl
        .child_by_field_name("receiver")
        .and_then(|r| extract_receiver(r, src));
    let receiver_type = recv_info.as_ref().map(|(_, ty)| ty.clone());
    let params = decl
        .child_by_field_name("parameters")
        .map(|p| extract_params(p, src))
        .unwrap_or_default();
    let is_http_handler = is_http_handler_signature(decl, &params, src);
    let body = decl.child_by_field_name("body");
    let forward_target_pkg =
        body.and_then(|b| detect_forward_call(b, &params, import_aliases, src));

    if let Some(owner) = &receiver_type {
        for param in &params {
            if let Some(tref) = &param.type_ref {
                facts.type_edges.push(GoTypeEdge {
                    from_type: owner.clone(),
                    to_pkg: tref.pkg_alias.clone(),
                    to_type: tref.type_name.clone(),
                    line,
                });
            }
        }
    }

    if let Some(body_node) = body {
        let locals = seed_locals(&params, recv_info.as_ref(), pkg_var_types);
        scan_body_facts(
            body_node,
            src,
            receiver_type.as_deref(),
            &locals,
            import_aliases,
            facts,
        );
    }

    facts.funcs.push(GoFunc {
        name,
        receiver_type,
        exported,
        line,
        params,
        is_http_handler,
        is_forward: forward_target_pkg.is_some(),
        forward_target_pkg,
    });
}

fn extract_receiver(recv_list: Node<'_>, src: &[u8]) -> Option<(Option<String>, String)> {
    let mut cursor = recv_list.walk();
    for child in recv_list.named_children(&mut cursor) {
        if child.kind() != "parameter_declaration" {
            continue;
        }
        let type_node = child.child_by_field_name("type")?;
        let tref = extract_named_type_ref(type_node, src)?;
        let recv_name = child
            .child_by_field_name("name")
            .map(|n| node_text(n, src).to_string());
        return Some((recv_name, tref.type_name));
    }
    None
}

fn extract_params(param_list: Node<'_>, src: &[u8]) -> Vec<GoParam> {
    let mut out = Vec::new();
    let mut cursor = param_list.walk();
    for child in param_list.named_children(&mut cursor) {
        if !matches!(
            child.kind(),
            "parameter_declaration" | "variadic_parameter_declaration"
        ) {
            continue;
        }
        let Some(type_node) = child.child_by_field_name("type") else {
            continue;
        };
        let type_text = normalize_ws(node_text(type_node, src));
        let type_ref = extract_named_type_ref(type_node, src);
        let is_primitive = is_primitive_go_type(type_node, src);

        let mut names = Vec::new();
        let mut nc = child.walk();
        for name_node in child.children_by_field_name("name", &mut nc) {
            names.push(node_text(name_node, src).to_string());
        }
        if names.is_empty() {
            out.push(GoParam {
                name: None,
                type_text,
                type_ref,
                is_primitive,
            });
            continue;
        }
        for name in names {
            out.push(GoParam {
                name: Some(name),
                type_text: type_text.clone(),
                type_ref: type_ref.clone(),
                is_primitive,
            });
        }
    }
    out
}

fn is_http_handler_signature(decl: Node<'_>, params: &[GoParam], src: &[u8]) -> bool {
    if let Some(res) = decl.child_by_field_name("result") {
        let rtext = normalize_ws(node_text(res, src));
        if rtext == "http.Handler" || rtext == "http.HandlerFunc" {
            return true;
        }
    }
    params.len() == 2
        && params[0].type_text == "http.ResponseWriter"
        && params[1].type_text == "*http.Request"
}

fn detect_forward_call(
    body: Node<'_>,
    params: &[GoParam],
    import_aliases: &FxHashSet<String>,
    src: &[u8],
) -> Option<String> {
    let container = first_named_of_kind(body, "statement_list").unwrap_or(body);
    let mut stmts = Vec::new();
    let mut cursor = container.walk();
    for child in container.named_children(&mut cursor) {
        if child.kind() != "comment" {
            stmts.push(child);
        }
    }
    if stmts.len() != 1 {
        return None;
    }
    let call = extract_single_call(stmts[0])?;
    let func_node = call.child_by_field_name("function")?;
    if func_node.kind() != "selector_expression" {
        return None;
    }
    let operand = func_node.child_by_field_name("operand")?;
    let op_text = node_text(operand, src);
    let target_pkg = if import_aliases.contains(op_text) {
        op_text.to_string()
    } else {
        // Forwarding via a struct field (e.g. `s.inner.Do(a, b)`) is also a pass-through.
        if operand.kind() != "selector_expression" {
            return None;
        }
        normalize_ws(op_text)
    };
    let args = call.child_by_field_name("arguments")?;
    if !args_only_forward_params(args, params, src) {
        return None;
    }
    Some(target_pkg)
}

fn extract_single_call(stmt: Node<'_>) -> Option<Node<'_>> {
    match stmt.kind() {
        "call_expression" => Some(stmt),
        "expression_statement" => {
            let mut c = stmt.walk();
            stmt.named_children(&mut c)
                .find(|n| n.kind() == "call_expression")
        }
        "return_statement" => {
            let exprs = first_named_of_kind(stmt, "expression_list")?;
            let mut c = exprs.walk();
            let children: Vec<Node<'_>> = exprs.named_children(&mut c).collect();
            if children.len() == 1 && children[0].kind() == "call_expression" {
                Some(children[0])
            } else {
                None
            }
        }
        _ => None,
    }
}

fn args_only_forward_params(args: Node<'_>, params: &[GoParam], src: &[u8]) -> bool {
    let param_names: FxHashSet<&str> = params.iter().filter_map(|p| p.name.as_deref()).collect();
    let mut cursor = args.walk();
    for arg in args.named_children(&mut cursor) {
        if arg.kind() == "comment" {
            continue;
        }
        if arg.kind() != "identifier" {
            return false;
        }
        if !param_names.contains(node_text(arg, src)) {
            return false;
        }
    }
    true
}

fn seed_locals(
    params: &[GoParam],
    recv_info: Option<&(Option<String>, String)>,
    pkg_var_types: &FxHashMap<String, (Option<String>, String)>,
) -> FxHashMap<String, (Option<String>, String)> {
    let mut locals = pkg_var_types.clone();
    if let Some((Some(rname), rtype)) = recv_info {
        locals.insert(rname.clone(), (None, rtype.clone()));
    }
    for param in params {
        if let (Some(pname), Some(tref)) = (&param.name, &param.type_ref) {
            locals.insert(
                pname.clone(),
                (tref.pkg_alias.clone(), tref.type_name.clone()),
            );
        }
    }
    locals
}

fn scan_body_facts(
    body: Node<'_>,
    src: &[u8],
    owner_type: Option<&str>,
    initial_locals: &FxHashMap<String, (Option<String>, String)>,
    import_aliases: &FxHashSet<String>,
    facts: &mut GoFileFacts,
) {
    let mut locals = initial_locals.clone();
    let mut stack = vec![body];
    while let Some(node) = stack.pop() {
        match node.kind() {
            "short_var_declaration" => {
                record_short_var_types(node, src, &mut locals);
            }
            "var_spec" => {
                record_local_var_spec(node, src, &mut locals);
            }
            "assignment_statement" => {
                record_assignment_writes(node, src, owner_type, &locals, import_aliases, facts);
            }
            "inc_statement" | "dec_statement" => {
                let mut c = node.walk();
                if let Some(target) = node.named_children(&mut c).next() {
                    record_write_lhs(target, src, owner_type, &locals, import_aliases, facts);
                }
            }
            "call_expression" => {
                record_call_facts(node, src, owner_type, &locals, import_aliases, facts);
            }
            "composite_literal" => {
                record_composite_type_edge(node, src, owner_type, facts);
            }
            _ => {}
        }
        let mut cursor = node.walk();
        let children: Vec<Node<'_>> = node.named_children(&mut cursor).collect();
        for child in children.into_iter().rev() {
            stack.push(child);
        }
    }
}

fn record_short_var_types(
    node: Node<'_>,
    src: &[u8],
    locals: &mut FxHashMap<String, (Option<String>, String)>,
) {
    let lhs = collect_expr_list(node.child_by_field_name("left"));
    let rhs = collect_expr_list(node.child_by_field_name("right"));
    for (idx, lnode) in lhs.iter().enumerate() {
        if lnode.kind() != "identifier" {
            continue;
        }
        let Some(rnode) = rhs.get(idx).copied() else {
            continue;
        };
        if let Some(tref) = infer_expr_type(rnode, src) {
            locals.insert(
                node_text(*lnode, src).to_string(),
                (tref.pkg_alias, tref.type_name),
            );
        }
    }
}

fn record_local_var_spec(
    spec: Node<'_>,
    src: &[u8],
    locals: &mut FxHashMap<String, (Option<String>, String)>,
) {
    let type_ref = spec
        .child_by_field_name("type")
        .and_then(|t| extract_named_type_ref(t, src));
    let values = collect_expr_list(spec.child_by_field_name("value"));
    let mut cursor = spec.walk();
    let names: Vec<Node<'_>> = spec.children_by_field_name("name", &mut cursor).collect();
    for (idx, n) in names.iter().enumerate() {
        let inferred = type_ref
            .clone()
            .or_else(|| values.get(idx).and_then(|v| infer_expr_type(*v, src)));
        if let Some(tref) = inferred {
            locals.insert(
                node_text(*n, src).to_string(),
                (tref.pkg_alias, tref.type_name),
            );
        }
    }
}

fn record_assignment_writes(
    node: Node<'_>,
    src: &[u8],
    owner_type: Option<&str>,
    locals: &FxHashMap<String, (Option<String>, String)>,
    import_aliases: &FxHashSet<String>,
    facts: &mut GoFileFacts,
) {
    for lhs in collect_expr_list(node.child_by_field_name("left")) {
        record_write_lhs(lhs, src, owner_type, locals, import_aliases, facts);
    }
}

fn record_write_lhs(
    lhs: Node<'_>,
    src: &[u8],
    owner_type: Option<&str>,
    locals: &FxHashMap<String, (Option<String>, String)>,
    import_aliases: &FxHashSet<String>,
    facts: &mut GoFileFacts,
) {
    let target = unwrap_index_lhs(lhs);
    if target.kind() == "selector_expression" {
        let Some(operand) = target.child_by_field_name("operand") else {
            return;
        };
        let Some(field) = target.child_by_field_name("field") else {
            return;
        };
        let op_text = node_text(operand, src);
        let field_name = node_text(field, src).to_string();
        let line = node_line(target);
        if operand.kind() == "identifier"
            && let Some((pkg, ty)) = locals.get(op_text)
        {
            facts.field_writes.push(GoFieldWrite {
                owner_type: owner_type.map(str::to_string),
                target_pkg: pkg.clone(),
                target_type: ty.clone(),
                field_name,
                line,
            });
            return;
        }
        if operand.kind() == "identifier"
            && (import_aliases.contains(op_text) || is_exported(&field_name))
        {
            facts.var_writes.push(GoVarWrite {
                target_pkg: Some(op_text.to_string()),
                var_name: field_name,
                line,
            });
        }
        return;
    }
    if target.kind() == "identifier" {
        let name = node_text(target, src);
        if is_exported(name) {
            facts.var_writes.push(GoVarWrite {
                target_pkg: None,
                var_name: name.to_string(),
                line: node_line(target),
            });
        }
    }
}

fn unwrap_index_lhs(mut node: Node<'_>) -> Node<'_> {
    while node.kind() == "index_expression" {
        let Some(op) = node.child_by_field_name("operand") else {
            break;
        };
        node = op;
    }
    node
}

fn record_call_facts(
    call: Node<'_>,
    src: &[u8],
    owner_type: Option<&str>,
    locals: &FxHashMap<String, (Option<String>, String)>,
    import_aliases: &FxHashSet<String>,
    facts: &mut GoFileFacts,
) {
    let Some(func_node) = call.child_by_field_name("function") else {
        return;
    };
    if func_node.kind() != "selector_expression" {
        return;
    }
    let Some(operand) = func_node.child_by_field_name("operand") else {
        return;
    };
    let Some(method_node) = func_node.child_by_field_name("field") else {
        return;
    };
    let method_name = node_text(method_node, src);
    let line = node_line(call);

    // Mutating method call on a package-level var (`pkg.GlobalMap.Store(...)` / `pkg.Mu.Lock()`).
    if operand.kind() == "selector_expression"
        && let Some(pkg_node) = operand.child_by_field_name("operand")
        && let Some(var_node) = operand.child_by_field_name("field")
        && pkg_node.kind() == "identifier"
        && !locals.contains_key(node_text(pkg_node, src))
        && (import_aliases.contains(node_text(pkg_node, src))
            || is_exported(node_text(var_node, src)))
        && is_mutating_var_method(method_name)
    {
        facts.var_writes.push(GoVarWrite {
            target_pkg: Some(node_text(pkg_node, src).to_string()),
            var_name: node_text(var_node, src).to_string(),
            line,
        });
    }

    // Method call on a typed receiver creates a `tangle` edge from `owner_type`.
    if let Some(owner) = owner_type
        && operand.kind() == "identifier"
        && let Some((pkg, ty)) = locals.get(node_text(operand, src))
    {
        facts.type_edges.push(GoTypeEdge {
            from_type: owner.to_string(),
            to_pkg: pkg.clone(),
            to_type: ty.clone(),
            line,
        });
    }
}

fn is_mutating_var_method(name: &str) -> bool {
    matches!(
        name,
        "Set"
            | "Store"
            | "Delete"
            | "Swap"
            | "Add"
            | "Put"
            | "Push"
            | "Pop"
            | "Clear"
            | "Reset"
            | "Write"
            | "Append"
            | "Register"
    )
}

fn record_composite_type_edge(
    node: Node<'_>,
    src: &[u8],
    owner_type: Option<&str>,
    facts: &mut GoFileFacts,
) {
    let Some(owner) = owner_type else {
        return;
    };
    let Some(ty_node) = node.child_by_field_name("type") else {
        return;
    };
    if let Some(tref) = extract_named_type_ref(ty_node, src) {
        facts.type_edges.push(GoTypeEdge {
            from_type: owner.to_string(),
            to_pkg: tref.pkg_alias,
            to_type: tref.type_name,
            line: node_line(node),
        });
    }
}

fn infer_expr_type(expr: Node<'_>, src: &[u8]) -> Option<GoTypeRef> {
    match expr.kind() {
        "unary_expression" => {
            let op = expr.child_by_field_name("operand")?;
            infer_expr_type(op, src)
        }
        "composite_literal" => {
            let ty = expr.child_by_field_name("type")?;
            extract_named_type_ref(ty, src)
        }
        "call_expression" => {
            let func = expr.child_by_field_name("function")?;
            if func.kind() == "identifier" && node_text(func, src) == "new" {
                let args = expr.child_by_field_name("arguments")?;
                let mut c = args.walk();
                let first = args.named_children(&mut c).next()?;
                return extract_named_type_ref(first, src);
            }
            if func.kind() == "selector_expression" {
                let pkg = func.child_by_field_name("operand")?;
                let name = func.child_by_field_name("field")?;
                let fname = node_text(name, src);
                if pkg.kind() == "identifier"
                    && let Some(ty_name) = fname.strip_prefix("New")
                    && !ty_name.is_empty()
                {
                    return Some(GoTypeRef {
                        pkg_alias: Some(node_text(pkg, src).to_string()),
                        type_name: ty_name.to_string(),
                        line: node_line(expr),
                    });
                }
            }
            None
        }
        _ => None,
    }
}

fn extract_named_type_ref(mut node: Node<'_>, src: &[u8]) -> Option<GoTypeRef> {
    loop {
        match node.kind() {
            "pointer_type" | "slice_type" | "array_type" | "channel_type" => {
                let mut c = node.walk();
                node = node.named_children(&mut c).last()?;
            }
            "generic_type" => {
                node = node.child_by_field_name("type")?;
            }
            "type_identifier" | "identifier" => {
                let name = node_text(node, src);
                if is_builtin_go_ident(name) {
                    return None;
                }
                return Some(GoTypeRef {
                    pkg_alias: None,
                    type_name: name.to_string(),
                    line: node_line(node),
                });
            }
            "qualified_type" => {
                let pkg = node.child_by_field_name("package")?;
                let name = node.child_by_field_name("name")?;
                return Some(GoTypeRef {
                    pkg_alias: Some(node_text(pkg, src).to_string()),
                    type_name: node_text(name, src).to_string(),
                    line: node_line(node),
                });
            }
            _ => return None,
        }
    }
}

fn is_callable_type_node(type_node: Node<'_>, type_text: &str) -> bool {
    if type_node.kind() == "function_type" || type_text.starts_with("func(") {
        return true;
    }
    type_text.ends_with("Handler")
        || type_text.ends_with("HandlerFunc")
        || type_text.ends_with("Callback")
        || type_text.ends_with("Func")
}

fn is_primitive_go_type(mut node: Node<'_>, src: &[u8]) -> bool {
    while matches!(node.kind(), "pointer_type" | "slice_type" | "array_type") {
        let mut c = node.walk();
        let Some(next) = node.named_children(&mut c).last() else {
            return true;
        };
        node = next;
    }
    match node.kind() {
        "type_identifier" => is_builtin_go_ident(node_text(node, src)),
        "qualified_type" => {
            let text = normalize_ws(node_text(node, src));
            matches!(
                text.as_str(),
                "context.Context"
                    | "time.Duration"
                    | "time.Time"
                    | "io.Reader"
                    | "io.Writer"
                    | "io.Closer"
                    | "sync.Mutex"
                    | "sync.RWMutex"
                    | "sync.WaitGroup"
                    | "sync.Once"
                    | "atomic.Bool"
                    | "atomic.Int32"
                    | "atomic.Int64"
                    | "atomic.Uint32"
                    | "atomic.Uint64"
            )
        }
        "map_type" | "channel_type" | "function_type" => true,
        _ => false,
    }
}

fn is_builtin_go_ident(name: &str) -> bool {
    matches!(
        name,
        "any"
            | "bool"
            | "byte"
            | "comparable"
            | "complex64"
            | "complex128"
            | "error"
            | "float32"
            | "float64"
            | "int"
            | "int8"
            | "int16"
            | "int32"
            | "int64"
            | "rune"
            | "string"
            | "uint"
            | "uint8"
            | "uint16"
            | "uint32"
            | "uint64"
            | "uintptr"
    )
}

pub fn is_exported(name: &str) -> bool {
    name.chars().next().is_some_and(char::is_uppercase)
}

fn collect_expr_list(opt: Option<Node<'_>>) -> Vec<Node<'_>> {
    let Some(node) = opt else {
        return Vec::new();
    };
    if node.kind() != "expression_list" {
        return vec![node];
    }
    let mut c = node.walk();
    node.named_children(&mut c).collect()
}

fn first_named_of_kind<'a>(node: Node<'a>, kind: &str) -> Option<Node<'a>> {
    let mut c = node.walk();
    node.named_children(&mut c).find(|n| n.kind() == kind)
}

fn node_text<'a>(node: Node<'_>, src: &'a [u8]) -> &'a str {
    std::str::from_utf8(&src[node.byte_range()]).unwrap_or("")
}

fn node_line(node: Node<'_>) -> u32 {
    u32::try_from(node.start_position().row + 1).unwrap_or(u32::MAX)
}

fn normalize_ws(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn unquote_go_string(raw: &str) -> String {
    if raw.len() >= 2 && raw.starts_with('"') && raw.ends_with('"') {
        return raw[1..raw.len() - 1].to_string();
    }
    if raw.len() >= 2 && raw.starts_with('`') && raw.ends_with('`') {
        return raw[1..raw.len() - 1].to_string();
    }
    raw.to_string()
}
