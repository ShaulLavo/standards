use rustc_hash::{FxHashMap, FxHashSet};
use std::path::Path;
use structure_lint_core::engine::CollectMode;
use tree_sitter::{Node, Parser};

#[derive(Debug, Clone)]
pub struct ZigImport {
    pub specifier: String,
    pub binding: Option<String>,
    pub member: Option<String>,
    pub is_pub: bool,
    pub line: u32,
}

#[derive(Debug, Clone)]
pub struct ZigTypeRef {
    pub pkg_alias: Option<String>,
    pub name: String,
    pub is_qualified: bool,
    pub is_callable: bool,
    pub is_primitive: bool,
    pub raw: String,
}

#[derive(Debug, Clone)]
pub struct ZigField {
    pub name: String,
    pub type_ref: Option<ZigTypeRef>,
    pub raw_type: String,
    pub default_value: Option<String>,
    pub line: u32,
}

#[derive(Debug, Clone)]
pub struct ZigParam {
    pub name: Option<String>,
    pub type_ref: Option<ZigTypeRef>,
}

#[derive(Debug, Clone)]
pub struct ZigForwardTarget {
    pub qualifier: String,
    pub member: String,
}

#[derive(Debug, Clone)]
pub struct ZigFn {
    pub name: String,
    pub owner_struct: Option<String>,
    pub owner_is_ffi: bool,
    pub is_pub: bool,
    pub is_export: bool,
    pub is_extern: bool,
    pub is_c_callconv: bool,
    pub line: u32,
    pub params: Vec<ZigParam>,
    pub return_type: Option<ZigTypeRef>,
    pub forward_target: Option<ZigForwardTarget>,
}

#[derive(Debug, Clone)]
pub struct ZigStruct {
    pub name: String,
    pub is_pub: bool,
    pub is_ffi: bool,
    pub is_file_struct: bool,
    pub line: u32,
    pub fields: Vec<ZigField>,
    pub has_methods: bool,
    pub init_params: Vec<ZigParam>,
    pub constructor_methods: FxHashSet<String>,
}

#[derive(Debug, Clone)]
pub struct ZigPubVar {
    pub name: String,
    pub line: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ZigTypeKind {
    Struct,
    Enum,
    Union,
}

#[derive(Debug, Clone)]
pub struct ZigTypeShape {
    pub name: String,
    pub kind: ZigTypeKind,
    pub tag_type: Option<String>,
    pub members: Vec<(String, String)>,
    pub line: u32,
}

#[derive(Debug, Clone)]
pub struct ZigTypeEdge {
    pub from_type: String,
    pub to_pkg: Option<String>,
    pub to_type: String,
    pub called_method: Option<String>,
    pub line: u32,
}

#[derive(Debug, Clone)]
pub struct ZigFieldWrite {
    pub target_pkg: Option<String>,
    pub target_type: String,
    pub field_name: String,
    pub line: u32,
}

#[derive(Debug, Clone)]
pub struct ZigVarWrite {
    pub target_pkg: Option<String>,
    pub var_name: String,
    pub line: u32,
}

#[derive(Debug, Clone, Default)]
pub struct ZigFileFacts {
    pub code_lines: u32,
    pub imports: Vec<ZigImport>,
    pub opaque_imports: u32,
    pub c_imports: u32,
    pub structs: Vec<ZigStruct>,
    pub pub_vars: Vec<ZigPubVar>,
    pub top_fns: Vec<ZigFn>,
    pub type_shapes: Vec<ZigTypeShape>,
    pub type_edges: Vec<ZigTypeEdge>,
    pub field_writes: Vec<ZigFieldWrite>,
    pub var_writes: Vec<ZigVarWrite>,
    pub type_aliases: Vec<(String, ZigTypeRef)>,
    pub self_aliases: FxHashSet<String>,
    pub file_struct_name: String,
}

pub fn extract_zig_file(
    source: &str,
    rel_path: &str,
    mode: CollectMode,
) -> Result<ZigFileFacts, String> {
    let mut parser = Parser::new();
    parser
        .set_language(&tree_sitter_zig::LANGUAGE.into())
        .map_err(|err| format!("failed to load tree-sitter-zig: {err}"))?;
    let (parsed_source, tree) = parse_zig_tree(&mut parser, source, rel_path)?;
    let source = parsed_source.as_ref();
    let root = tree.root_node();

    let file_struct_name = file_stem_name(rel_path);
    let mut facts = ZigFileFacts {
        file_struct_name,
        ..ZigFileFacts::default()
    };

    let mut excluded_byte_spans: Vec<(usize, usize)> = Vec::new();
    collect_excluded_byte_spans(root, source, &mut excluded_byte_spans);
    facts.code_lines = count_code_lines(source, &excluded_byte_spans);

    extract_imports_iterative(root, source, rel_path, &mut facts)?;

    if mode == CollectMode::GraphOnly {
        return Ok(facts);
    }

    extract_top_level_decls(root, source, &mut facts);
    extract_body_facts(root, source, &mut facts);

    Ok(facts)
}

fn parse_zig_tree<'a>(
    parser: &mut Parser,
    source: &'a str,
    rel_path: &str,
) -> Result<(std::borrow::Cow<'a, str>, tree_sitter::Tree), String> {
    let tree = parser
        .parse(source, None)
        .ok_or_else(|| format!("{rel_path}: failed to parse Zig source"))?;
    if !tree.root_node().has_error() {
        return Ok((std::borrow::Cow::Borrowed(source), tree));
    }
    if let Some(normalized) = normalize_empty_containers(source)
        && let Some(reparsed) = parser.parse(&normalized, None)
        && !reparsed.root_node().has_error()
    {
        return Ok((std::borrow::Cow::Owned(normalized), reparsed));
    }
    let line = find_first_error_line(tree.root_node()).unwrap_or(1);
    Err(format!("{rel_path}:{line}: Zig syntax error"))
}

/// Workaround for `tree-sitter-zig` 1.1.2 rejecting valid empty Zig containers
/// (`struct {}`, `enum {}`, `union {}`, `opaque {}`). Runs only when the initial parse
/// reports an error, inserts ` comptime {} ` before `}` on the same line (preserving all
/// line numbers and `code_lines`), and re-parses strictly fail-closed.
fn normalize_empty_containers(source: &str) -> Option<String> {
    let bytes = source.as_bytes();
    let mut inserts: Vec<usize> = Vec::new();
    let mut i = 0usize;
    let mut prev_non_ws: u8 = 0;

    while i < bytes.len() {
        let next = skip_zig_trivia_or_literal(bytes, i);
        if next > i {
            update_prev_non_ws(bytes, i, next, &mut prev_non_ws);
            i = next;
            continue;
        }
        if bytes[i].is_ascii_alphabetic() || bytes[i] == b'_' {
            let end = scan_ident_end(bytes, i);
            maybe_record_empty_container(source, bytes, i, end, prev_non_ws, &mut inserts);
            prev_non_ws = bytes[end - 1];
            i = end;
            continue;
        }
        prev_non_ws = bytes[i];
        i += 1;
    }

    if inserts.is_empty() {
        return None;
    }
    Some(apply_inline_inserts(source, &inserts, " comptime {} "))
}

fn maybe_record_empty_container(
    source: &str,
    bytes: &[u8],
    start: usize,
    end: usize,
    prev_non_ws: u8,
    inserts: &mut Vec<usize>,
) {
    if prev_non_ws == b'.' || prev_non_ws == b'@' || !is_container_keyword(&source[start..end]) {
        return;
    }
    if let Some(close_brace) = find_empty_container_close_brace(bytes, end) {
        inserts.push(close_brace);
    }
}

fn is_container_keyword(word: &str) -> bool {
    matches!(word, "struct" | "enum" | "union" | "opaque")
}

fn update_prev_non_ws(bytes: &[u8], start: usize, end: usize, prev_non_ws: &mut u8) {
    if !is_ws_or_comment_start(bytes, start) {
        *prev_non_ws = bytes[end - 1];
    }
}

fn is_ws_or_comment_start(bytes: &[u8], i: usize) -> bool {
    bytes[i].is_ascii_whitespace() || (bytes[i] == b'/' && bytes.get(i + 1) == Some(&b'/'))
}

fn skip_zig_trivia_or_literal(bytes: &[u8], i: usize) -> usize {
    let b = bytes[i];
    if b.is_ascii_whitespace() {
        return skip_ascii_ws(bytes, i);
    }
    if (b == b'/' && bytes.get(i + 1) == Some(&b'/'))
        || (b == b'\\' && bytes.get(i + 1) == Some(&b'\\'))
    {
        return skip_to_newline(bytes, i + 2);
    }
    if b == b'"' || b == b'\'' {
        return skip_quoted_literal(bytes, i, b);
    }
    if b == b'@' && bytes.get(i + 1) == Some(&b'"') {
        return skip_quoted_literal(bytes, i + 1, b'"');
    }
    i
}

fn skip_ascii_ws(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    i
}

fn skip_to_newline(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() && bytes[i] != b'\n' {
        i += 1;
    }
    i
}

fn skip_quoted_literal(bytes: &[u8], start: usize, quote: u8) -> usize {
    let mut i = start + 1;
    while i < bytes.len() {
        if bytes[i] == b'\\' {
            i = (i + 2).min(bytes.len());
            continue;
        }
        if bytes[i] == quote {
            return i + 1;
        }
        i += 1;
    }
    bytes.len()
}

fn scan_ident_end(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
        i += 1;
    }
    i
}

fn skip_ws_and_comments(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() {
        if bytes[i].is_ascii_whitespace() {
            i = skip_ascii_ws(bytes, i);
        } else if bytes[i] == b'/' && bytes.get(i + 1) == Some(&b'/') {
            i = skip_to_newline(bytes, i + 2);
        } else {
            break;
        }
    }
    i
}

fn skip_balanced_parens(bytes: &[u8], start: usize) -> Option<usize> {
    if bytes.get(start) != Some(&b'(') {
        return Some(start);
    }
    let mut depth = 1usize;
    let mut i = start + 1;
    while i < bytes.len() && depth > 0 {
        let next = skip_zig_trivia_or_literal(bytes, i);
        if next > i {
            i = next;
            continue;
        }
        if bytes[i] == b'(' {
            depth += 1;
        } else if bytes[i] == b')' {
            depth -= 1;
        }
        i += 1;
    }
    (depth == 0).then_some(i)
}

fn is_doc_comment_start(bytes: &[u8], i: usize) -> bool {
    bytes.get(i) == Some(&b'/')
        && bytes.get(i + 1) == Some(&b'/')
        && bytes.get(i + 2) == Some(&b'/')
        && bytes.get(i + 3) != Some(&b'/')
}

fn skip_empty_container_trivia(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() {
        if bytes[i].is_ascii_whitespace() {
            i = skip_ascii_ws(bytes, i);
        } else if bytes[i] == b'/'
            && bytes.get(i + 1) == Some(&b'/')
            && !is_doc_comment_start(bytes, i)
        {
            i = skip_to_newline(bytes, i + 2);
        } else {
            break;
        }
    }
    i
}

fn find_empty_container_close_brace(bytes: &[u8], after_kw: usize) -> Option<usize> {
    let after_ws = skip_ws_and_comments(bytes, after_kw);
    let after_parens = skip_balanced_parens(bytes, after_ws)?;
    let open = skip_ws_and_comments(bytes, after_parens);
    if bytes.get(open) != Some(&b'{') {
        return None;
    }
    let close = skip_empty_container_trivia(bytes, open + 1);
    (bytes.get(close) == Some(&b'}')).then_some(close)
}

fn apply_inline_inserts(source: &str, positions: &[usize], snippet: &str) -> String {
    let mut out = String::with_capacity(source.len() + positions.len() * snippet.len());
    let mut prev = 0usize;
    for &pos in positions {
        out.push_str(&source[prev..pos]);
        out.push_str(snippet);
        prev = pos;
    }
    out.push_str(&source[prev..]);
    out
}

fn file_stem_name(rel_path: &str) -> String {
    Path::new(rel_path)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("file")
        .to_string()
}

fn find_first_error_line(root: Node<'_>) -> Option<u32> {
    let mut stack = vec![root];
    while let Some(node) = stack.pop() {
        if node.is_error() || node.is_missing() {
            return Some(u32::try_from(node.start_position().row + 1).unwrap_or(1));
        }
        push_children_reversed(node, &mut stack);
    }
    None
}

fn push_children_reversed<'a>(node: Node<'a>, stack: &mut Vec<Node<'a>>) {
    let count = node.child_count();
    for i in (0..count).rev() {
        if let Some(child) = node.child(i as u32) {
            stack.push(child);
        }
    }
}

fn collect_excluded_byte_spans(root: Node<'_>, source: &str, out: &mut Vec<(usize, usize)>) {
    let mut stack = vec![root];
    while let Some(node) = stack.pop() {
        if let Some(span) = excluded_node_byte_span(node, source) {
            out.push(span);
            continue;
        }
        push_children_reversed(node, &mut stack);
    }
}

fn excluded_node_byte_span(node: Node<'_>, source: &str) -> Option<(usize, usize)> {
    let start_row = node.start_position().row;
    let end_row = node.end_position().row;
    let bytes = (node.start_byte(), node.end_byte());
    match node.kind() {
        "test_declaration" => Some(bytes),
        "multiline_string" if end_row.saturating_sub(start_row) >= 4 => Some(bytes),
        "initializer_list" if is_large_data_literal(node, source) => Some(bytes),
        _ => None,
    }
}

fn is_large_data_literal(node: Node<'_>, _source: &str) -> bool {
    let start = node.start_position().row;
    let end = node.end_position().row;
    if end.saturating_sub(start) < 4 {
        return false;
    }
    let mut cursor = node.walk();
    let mut named_count = 0usize;
    for child in node.named_children(&mut cursor) {
        if child.kind() == "comment" {
            continue;
        }
        named_count += 1;
        if !is_pure_literal_expr(child) {
            return false;
        }
    }
    named_count >= 4
}

fn is_pure_literal_expr(node: Node<'_>) -> bool {
    matches!(
        node.kind(),
        "integer"
            | "float"
            | "string"
            | "character"
            | "multiline_string"
            | "boolean"
            | "null"
            | "undefined"
            | "unary_expression"
            | "anonymous_struct_initializer"
            | "initializer_list"
    )
}

fn count_code_lines(source: &str, excluded_byte_spans: &[(usize, usize)]) -> u32 {
    if excluded_byte_spans.is_empty() {
        return count_non_blank_code_lines(source);
    }
    let mut masked = source.as_bytes().to_vec();
    for &(start, end) in excluded_byte_spans {
        mask_non_newline_bytes(&mut masked, start, end);
    }
    let masked_str = String::from_utf8_lossy(&masked);
    count_non_blank_code_lines(&masked_str)
}

fn mask_non_newline_bytes(buf: &mut [u8], start: usize, end: usize) {
    let hi = end.min(buf.len());
    for byte in &mut buf[start.min(hi)..hi] {
        if *byte != b'\n' && *byte != b'\r' {
            *byte = b' ';
        }
    }
}

fn count_non_blank_code_lines(text: &str) -> u32 {
    let mut count = 0u32;
    for raw_line in text.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with("//") {
            continue;
        }
        count += 1;
    }
    count
}

struct ImportWalkCtx<'a> {
    source: &'a str,
    rel_path: &'a str,
    handled_builtins: FxHashSet<usize>,
    facts: &'a mut ZigFileFacts,
}

fn extract_imports_iterative(
    root: Node<'_>,
    source: &str,
    rel_path: &str,
    facts: &mut ZigFileFacts,
) -> Result<(), String> {
    let mut ctx = ImportWalkCtx {
        source,
        rel_path,
        handled_builtins: FxHashSet::default(),
        facts,
    };
    let mut stack = vec![(root, true)];
    while let Some((node, parent_is_root)) = stack.pop() {
        visit_import_node(node, parent_is_root, &mut ctx, &mut stack)?;
    }
    Ok(())
}

fn visit_import_node<'a>(
    node: Node<'a>,
    parent_is_root: bool,
    ctx: &mut ImportWalkCtx<'_>,
    stack: &mut Vec<(Node<'a>, bool)>,
) -> Result<(), String> {
    let kind = node.kind();
    if kind == "test_declaration" {
        return Ok(());
    }
    if kind == "variable_declaration" && parent_is_root {
        handle_import_var_decl(node, ctx)?;
        push_children_with_flag(node, false, stack);
        return Ok(());
    }
    if kind == "builtin_function" && !ctx.handled_builtins.contains(&node.id()) {
        handle_bare_builtin_import(node, ctx.source, ctx.rel_path, ctx.facts)?;
    }
    let child_is_top = kind == "source_file";
    push_children_with_flag(node, child_is_top, stack);
    Ok(())
}

fn push_children_with_flag<'a>(node: Node<'a>, flag: bool, stack: &mut Vec<(Node<'a>, bool)>) {
    let count = node.child_count();
    for i in (0..count).rev() {
        if let Some(child) = node.child(i as u32) {
            stack.push((child, flag));
        }
    }
}

fn handle_import_var_decl(node: Node<'_>, ctx: &mut ImportWalkCtx<'_>) -> Result<(), String> {
    let Some((binding, is_pub, is_const, rhs)) = parse_var_decl_header(node, ctx.source) else {
        return Ok(());
    };
    if !is_const {
        return Ok(());
    }
    if is_this_builtin(rhs, ctx.source) {
        ctx.facts.self_aliases.insert(binding);
        ctx.handled_builtins.insert(rhs.id());
        return Ok(());
    }
    if rhs.kind() == "builtin_function" {
        return record_bound_builtin(rhs, &binding, None, is_pub, ctx);
    }
    if rhs.kind() == "field_expression" {
        return handle_member_import_rhs(rhs, &binding, is_pub, ctx);
    }
    Ok(())
}

fn handle_member_import_rhs(
    rhs: Node<'_>,
    binding: &str,
    is_pub: bool,
    ctx: &mut ImportWalkCtx<'_>,
) -> Result<(), String> {
    let Some(obj) = rhs.child_by_field_name("object") else {
        return Ok(());
    };
    let Some(member_node) = rhs.child_by_field_name("member") else {
        return Ok(());
    };
    if obj.kind() != "builtin_function" {
        return Ok(());
    }
    let member = node_text(member_node, ctx.source).to_string();
    record_bound_builtin(obj, binding, Some(member), is_pub, ctx)
}

fn record_bound_builtin(
    builtin: Node<'_>,
    binding: &str,
    member: Option<String>,
    is_pub: bool,
    ctx: &mut ImportWalkCtx<'_>,
) -> Result<(), String> {
    let Some(name) = builtin_name(builtin, ctx.source) else {
        return Ok(());
    };
    if name == "@cImport" {
        ctx.facts.c_imports = ctx.facts.c_imports.saturating_add(1);
        ctx.handled_builtins.insert(builtin.id());
        return Ok(());
    }
    if name != "@import" {
        return Ok(());
    }
    ctx.handled_builtins.insert(builtin.id());
    record_import_call(
        builtin,
        Some(binding.to_string()),
        member,
        is_pub,
        ctx.source,
        ctx.rel_path,
        ctx.facts,
    )?;
    Ok(())
}

fn handle_bare_builtin_import(
    builtin: Node<'_>,
    source: &str,
    rel_path: &str,
    facts: &mut ZigFileFacts,
) -> Result<bool, String> {
    let Some(name) = builtin_name(builtin, source) else {
        return Ok(false);
    };
    if name == "@cImport" {
        facts.c_imports = facts.c_imports.saturating_add(1);
        return Ok(false);
    }
    if name != "@import" {
        return Ok(false);
    }
    record_import_call(builtin, None, None, false, source, rel_path, facts)
}

fn record_import_call(
    builtin: Node<'_>,
    binding: Option<String>,
    member: Option<String>,
    is_pub: bool,
    source: &str,
    rel_path: &str,
    facts: &mut ZigFileFacts,
) -> Result<bool, String> {
    let line = node_line(builtin);
    let Some(arg) = first_builtin_arg(builtin) else {
        facts.opaque_imports = facts.opaque_imports.saturating_add(1);
        return Ok(false);
    };
    if arg.kind() != "string" {
        facts.opaque_imports = facts.opaque_imports.saturating_add(1);
        return Ok(false);
    }
    let raw = node_text(arg, source);
    let specifier = decode_zig_string_literal(raw)
        .map_err(|err| format!("{rel_path}:{line}: invalid @import string literal: {err}"))?;
    facts.imports.push(ZigImport {
        specifier,
        binding,
        member,
        is_pub,
        line,
    });
    Ok(true)
}

fn builtin_name<'a>(node: Node<'_>, source: &'a str) -> Option<&'a str> {
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        if child.kind() == "builtin_identifier" {
            return Some(node_text(child, source));
        }
    }
    None
}

fn is_this_builtin(node: Node<'_>, source: &str) -> bool {
    node.kind() == "builtin_function" && builtin_name(node, source) == Some("@This")
}

fn first_builtin_arg(builtin: Node<'_>) -> Option<Node<'_>> {
    let mut cursor = builtin.walk();
    let args = builtin
        .children(&mut cursor)
        .find(|c| c.kind() == "arguments")?;
    let mut arg_cursor = args.walk();
    args.named_children(&mut arg_cursor)
        .find(|c| c.kind() != "comment")
}

pub fn decode_zig_string_literal(raw: &str) -> Result<String, String> {
    let inner = raw
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .ok_or_else(|| "missing surrounding quotes".to_string())?;
    let bytes = inner.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'\\' {
            out.push(bytes[i]);
            i += 1;
            continue;
        }
        i = decode_zig_escape(bytes, i + 1, &mut out)?;
    }
    String::from_utf8(out).map_err(|_| "decoded string is not valid UTF-8".to_string())
}

fn decode_zig_escape(bytes: &[u8], pos: usize, out: &mut Vec<u8>) -> Result<usize, String> {
    let Some(&esc) = bytes.get(pos) else {
        return Err("unterminated escape sequence".to_string());
    };
    match esc {
        b'n' => out.push(b'\n'),
        b'r' => out.push(b'\r'),
        b't' => out.push(b'\t'),
        b'\\' => out.push(b'\\'),
        b'\'' => out.push(b'\''),
        b'"' => out.push(b'"'),
        b'x' => return decode_zig_hex_byte(bytes, pos + 1, out),
        b'u' => return decode_zig_unicode(bytes, pos + 1, out),
        _ => return Err(format!("unknown escape \\{}", esc as char)),
    }
    Ok(pos + 1)
}

fn decode_zig_hex_byte(bytes: &[u8], pos: usize, out: &mut Vec<u8>) -> Result<usize, String> {
    let slice = bytes
        .get(pos..pos + 2)
        .ok_or_else(|| "truncated \\x escape".to_string())?;
    let hex = std::str::from_utf8(slice).map_err(|_| "invalid \\x escape".to_string())?;
    let val = u8::from_str_radix(hex, 16).map_err(|_| "invalid hex digits in \\x".to_string())?;
    out.push(val);
    Ok(pos + 2)
}

fn decode_zig_unicode(bytes: &[u8], pos: usize, out: &mut Vec<u8>) -> Result<usize, String> {
    if bytes.get(pos) != Some(&b'{') {
        return Err("expected '{' after \\u".to_string());
    }
    let start = pos + 1;
    let rel_end = bytes[start..]
        .iter()
        .position(|&b| b == b'}')
        .ok_or_else(|| "unterminated \\u{...} escape".to_string())?;
    let hex = std::str::from_utf8(&bytes[start..start + rel_end])
        .map_err(|_| "invalid \\u escape".to_string())?;
    let cp = u32::from_str_radix(hex, 16).map_err(|_| "invalid \\u hex".to_string())?;
    let ch = char::from_u32(cp).ok_or_else(|| "invalid Unicode scalar".to_string())?;
    let mut buf = [0u8; 4];
    out.extend_from_slice(ch.encode_utf8(&mut buf).as_bytes());
    Ok(start + rel_end + 1)
}

fn extract_top_level_decls(root: Node<'_>, source: &str, facts: &mut ZigFileFacts) {
    let mut file_fields: Vec<ZigField> = Vec::new();
    let mut file_methods: Vec<ZigFn> = Vec::new();
    let mut file_init_params: Vec<ZigParam> = Vec::new();
    let mut file_constructors: FxHashSet<String> = FxHashSet::default();
    let mut cursor = root.walk();
    for child in root.children(&mut cursor) {
        extract_single_top_level_node(
            child,
            source,
            facts,
            &mut file_fields,
            &mut file_methods,
            &mut file_init_params,
            &mut file_constructors,
        );
    }

    if !file_fields.is_empty() || !facts.self_aliases.is_empty() {
        let line = file_fields.first().map_or(1, |f| f.line);
        let has_methods = !file_methods.is_empty();
        let owner = facts.file_struct_name.clone();
        record_field_type_edges(&owner, &file_fields, &mut facts.type_edges);
        for method in &file_methods {
            record_fn_signature_type_edges(&owner, method, &mut facts.type_edges);
        }
        facts.structs.push(ZigStruct {
            name: owner,
            is_pub: true,
            is_ffi: false,
            is_file_struct: true,
            line,
            fields: file_fields,
            has_methods,
            init_params: file_init_params,
            constructor_methods: file_constructors,
        });
    }
}

fn record_field_type_edges(owner: &str, fields: &[ZigField], edges: &mut Vec<ZigTypeEdge>) {
    for field in fields {
        if let Some(tref) = &field.type_ref
            && !tref.is_primitive
            && !tref.is_callable
        {
            edges.push(ZigTypeEdge {
                from_type: owner.to_string(),
                to_pkg: tref.pkg_alias.clone(),
                to_type: tref.name.clone(),
                called_method: None,
                line: field.line,
            });
        }
    }
}

fn extract_single_top_level_node(
    child: Node<'_>,
    source: &str,
    facts: &mut ZigFileFacts,
    file_fields: &mut Vec<ZigField>,
    file_methods: &mut Vec<ZigFn>,
    file_init_params: &mut Vec<ZigParam>,
    file_constructors: &mut FxHashSet<String>,
) {
    match child.kind() {
        "container_field" => push_container_field(child, source, file_fields),
        "variable_declaration" => extract_top_var_decl(child, source, facts),
        "function_declaration" => {
            extract_top_fn_decl(
                child,
                source,
                facts,
                file_methods,
                file_init_params,
                file_constructors,
            );
        }
        _ => {}
    }
}

fn push_container_field(node: Node<'_>, source: &str, out: &mut Vec<ZigField>) {
    if let Some(field) = extract_container_field(node, source) {
        out.push(field);
    }
}

fn extract_top_var_decl(node: Node<'_>, source: &str, facts: &mut ZigFileFacts) {
    if has_keyword_child(node, "extern") {
        return;
    }
    let Some((name, is_pub, is_const, rhs)) = parse_var_decl_header(node, source) else {
        return;
    };
    if !is_const {
        if is_pub {
            facts.pub_vars.push(ZigPubVar {
                name,
                line: node_line(node),
            });
        }
        return;
    }
    match rhs.kind() {
        "struct_declaration" => extract_struct_decl(&name, is_pub, rhs, source, facts),
        "enum_declaration" => extract_enum_or_union_shape(
            &name,
            ZigTypeKind::Enum,
            rhs,
            source,
            &mut facts.type_shapes,
        ),
        "union_declaration" => extract_enum_or_union_shape(
            &name,
            ZigTypeKind::Union,
            rhs,
            source,
            &mut facts.type_shapes,
        ),
        _ => record_type_alias(name, rhs, source, &mut facts.type_aliases),
    }
}

fn record_type_alias(
    name: String,
    rhs: Node<'_>,
    source: &str,
    out: &mut Vec<(String, ZigTypeRef)>,
) {
    if let Some(tref) = parse_type_ref(rhs, source) {
        out.push((name, tref));
    }
}

fn extract_top_fn_decl(
    node: Node<'_>,
    source: &str,
    facts: &mut ZigFileFacts,
    file_methods: &mut Vec<ZigFn>,
    file_init_params: &mut Vec<ZigParam>,
    file_constructors: &mut FxHashSet<String>,
) {
    let Some(func) = extract_fn_decl(node, None, false, source) else {
        return;
    };
    let is_file_method = func.params.first().is_some_and(|p| {
        p.type_ref.as_ref().is_some_and(|t| {
            !t.is_qualified
                && is_self_type_name(&t.name, &facts.file_struct_name, &facts.self_aliases)
        })
    });
    let returns_self = func.return_type.as_ref().is_some_and(|t| {
        !t.is_qualified && is_self_type_name(&t.name, &facts.file_struct_name, &facts.self_aliases)
    });
    if is_init_fn_name(&func.name) && returns_self {
        file_constructors.insert(func.name.clone());
        if func.params.len() > file_init_params.len() {
            *file_init_params = func.params.clone();
        }
    }
    if is_file_method {
        file_methods.push(func.clone());
    }
    facts.top_fns.push(func);
}

fn is_self_type_name(name: &str, struct_name: &str, self_aliases: &FxHashSet<String>) -> bool {
    name == struct_name || name == "@This()" || self_aliases.contains(name)
}

fn is_init_fn_name(name: &str) -> bool {
    name == "init" || name.starts_with("init")
}

fn extract_struct_decl(
    name: &str,
    is_pub: bool,
    struct_node: Node<'_>,
    source: &str,
    facts: &mut ZigFileFacts,
) {
    let is_ffi =
        has_keyword_child(struct_node, "extern") || has_keyword_child(struct_node, "packed");
    let local_self_aliases = collect_struct_self_aliases(struct_node, source);
    let mut fields = Vec::new();
    let mut has_methods = false;
    let mut init_params = Vec::new();
    let mut constructor_methods: FxHashSet<String> = FxHashSet::default();
    let mut members_shape: Vec<(String, String)> = Vec::new();

    let mut acc = StructAcc {
        fields: &mut fields,
        members_shape: &mut members_shape,
        self_aliases: &local_self_aliases,
        owner_is_ffi: is_ffi,
        has_methods: &mut has_methods,
        init_params: &mut init_params,
        constructor_methods: &mut constructor_methods,
    };
    let mut cursor = struct_node.walk();
    for child in struct_node.children(&mut cursor) {
        extract_struct_member_with_acc(child, name, source, &mut acc, facts);
    }

    if !members_shape.is_empty() {
        facts.type_shapes.push(ZigTypeShape {
            name: name.to_string(),
            kind: ZigTypeKind::Struct,
            tag_type: None,
            members: members_shape,
            line: node_line(struct_node),
        });
    }

    record_field_type_edges(name, &fields, &mut facts.type_edges);

    facts.structs.push(ZigStruct {
        name: name.to_string(),
        is_pub,
        is_ffi,
        is_file_struct: false,
        line: node_line(struct_node),
        fields,
        has_methods,
        init_params,
        constructor_methods,
    });
}

fn collect_struct_self_aliases(struct_node: Node<'_>, source: &str) -> FxHashSet<String> {
    let mut aliases = FxHashSet::default();
    let mut cursor = struct_node.walk();
    for child in struct_node.children(&mut cursor) {
        if child.kind() != "variable_declaration" {
            continue;
        }
        if let Some((alias, _, true, rhs)) = parse_var_decl_header(child, source)
            && is_this_builtin(rhs, source)
        {
            aliases.insert(alias);
        }
    }
    aliases
}

struct StructAcc<'a> {
    fields: &'a mut Vec<ZigField>,
    members_shape: &'a mut Vec<(String, String)>,
    self_aliases: &'a FxHashSet<String>,
    owner_is_ffi: bool,
    has_methods: &'a mut bool,
    init_params: &'a mut Vec<ZigParam>,
    constructor_methods: &'a mut FxHashSet<String>,
}

fn extract_struct_member_with_acc(
    child: Node<'_>,
    struct_name: &str,
    source: &str,
    acc: &mut StructAcc<'_>,
    facts: &mut ZigFileFacts,
) {
    match child.kind() {
        "container_field" => record_struct_field(child, source, acc),
        "function_declaration" => record_struct_method(child, struct_name, source, acc, facts),
        _ => {}
    }
}

fn record_struct_field(child: Node<'_>, source: &str, acc: &mut StructAcc<'_>) {
    let Some(field) = extract_container_field(child, source) else {
        return;
    };
    acc.members_shape
        .push((field.name.clone(), field.raw_type.clone()));
    acc.fields.push(field);
}

fn record_struct_method(
    fn_node: Node<'_>,
    struct_name: &str,
    source: &str,
    acc: &mut StructAcc<'_>,
    facts: &mut ZigFileFacts,
) {
    let Some(func) = extract_fn_decl(
        fn_node,
        Some(struct_name.to_string()),
        acc.owner_is_ffi,
        source,
    ) else {
        return;
    };
    *acc.has_methods = true;
    let returns_self = func.return_type.as_ref().is_some_and(|t| {
        !t.is_qualified && is_self_type_name(&t.name, struct_name, acc.self_aliases)
    });
    if is_init_fn_name(&func.name) && returns_self {
        acc.constructor_methods.insert(func.name.clone());
        if func.params.len() > acc.init_params.len() {
            *acc.init_params = func.params.clone();
        }
    }
    record_fn_signature_type_edges(struct_name, &func, &mut facts.type_edges);
    facts.top_fns.push(func);
}

fn record_fn_signature_type_edges(owner_name: &str, func: &ZigFn, edges: &mut Vec<ZigTypeEdge>) {
    for param in &func.params {
        if let Some(tref) = &param.type_ref
            && !tref.is_primitive
            && !tref.is_callable
        {
            edges.push(ZigTypeEdge {
                from_type: owner_name.to_string(),
                to_pkg: tref.pkg_alias.clone(),
                to_type: tref.name.clone(),
                called_method: None,
                line: func.line,
            });
        }
    }
    if let Some(ret) = &func.return_type
        && !ret.is_primitive
        && !ret.is_callable
    {
        edges.push(ZigTypeEdge {
            from_type: owner_name.to_string(),
            to_pkg: ret.pkg_alias.clone(),
            to_type: ret.name.clone(),
            called_method: None,
            line: func.line,
        });
    }
}

fn extract_enum_or_union_shape(
    name: &str,
    kind: ZigTypeKind,
    decl_node: Node<'_>,
    source: &str,
    out: &mut Vec<ZigTypeShape>,
) {
    let tag_type = extract_container_tag_type(decl_node, source);
    let mut members = Vec::new();
    let mut cursor = decl_node.walk();
    for child in decl_node.children(&mut cursor) {
        if child.kind() != "container_field" {
            continue;
        }
        if let Some(field) = extract_container_field(child, source) {
            let detail = enum_or_union_member_detail(&kind, field.default_value, field.raw_type);
            members.push((field.name, detail));
        }
    }
    if !members.is_empty() {
        out.push(ZigTypeShape {
            name: name.to_string(),
            kind,
            tag_type,
            members,
            line: node_line(decl_node),
        });
    }
}

fn enum_or_union_member_detail(
    kind: &ZigTypeKind,
    default_value: Option<String>,
    raw_type: String,
) -> String {
    if *kind == ZigTypeKind::Enum {
        return default_value.unwrap_or_default();
    }
    raw_type
}

fn extract_container_tag_type(decl_node: Node<'_>, source: &str) -> Option<String> {
    let mut depth = 0usize;
    let mut tokens: Vec<&str> = Vec::new();
    let mut cursor = decl_node.walk();
    for child in decl_node.children(&mut cursor) {
        let k = child.kind();
        if k == "{" {
            break;
        }
        if k == "(" && depth == 0 {
            depth = 1;
        } else if k == "(" {
            depth += 1;
            tokens.push("(");
        } else if k == ")" && depth == 1 {
            return (!tokens.is_empty()).then(|| tokens.join(" "));
        } else if k == ")" && depth > 1 {
            depth -= 1;
            tokens.push(")");
        } else if depth > 0 {
            collect_non_comment_tokens(child, source, &mut tokens);
        }
    }
    None
}

fn collect_non_comment_tokens<'a>(node: Node<'_>, source: &'a str, out: &mut Vec<&'a str>) {
    let mut stack = vec![node];
    while let Some(cur) = stack.pop() {
        if cur.kind() == "comment" {
            continue;
        }
        if cur.child_count() == 0 {
            push_trimmed_token(node_text(cur, source), out);
            continue;
        }
        push_children_reversed(cur, &mut stack);
    }
}

fn push_trimmed_token<'a>(raw: &'a str, out: &mut Vec<&'a str>) {
    let text = raw.trim();
    if !text.is_empty() {
        out.push(text);
    }
}

fn extract_container_field(node: Node<'_>, source: &str) -> Option<ZigField> {
    let name_node = node.child_by_field_name("name")?;
    let name = node_text(name_node, source).to_string();
    let type_node = node.child_by_field_name("type");
    let raw_type = type_node
        .map(|n| normalize_type_text(node_text(n, source)))
        .unwrap_or_default();
    let type_ref = type_node.and_then(|n| parse_type_ref(n, source));
    let default_value = extract_field_default_value(node, source);
    Some(ZigField {
        name,
        type_ref,
        raw_type,
        default_value,
        line: node_line(node),
    })
}

fn extract_field_default_value(node: Node<'_>, source: &str) -> Option<String> {
    let mut saw_eq = false;
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        if child.kind() == "=" {
            saw_eq = true;
            continue;
        }
        if saw_eq && child.is_named() && child.kind() != "comment" {
            return Some(normalize_type_text(node_text(child, source)));
        }
    }
    None
}

fn extract_fn_decl(
    node: Node<'_>,
    owner_struct: Option<String>,
    owner_is_ffi: bool,
    source: &str,
) -> Option<ZigFn> {
    let name_node = node.child_by_field_name("name")?;
    let name = node_text(name_node, source).to_string();
    let is_pub = has_keyword_child(node, "pub");
    let is_export = has_keyword_child(node, "export");
    let is_extern = has_keyword_child(node, "extern");
    let is_c_callconv = has_c_calling_convention(node, source);
    let params = extract_fn_params(node, source);
    let return_type = node
        .child_by_field_name("type")
        .and_then(|n| parse_type_ref(n, source));
    let forward_target = node
        .child_by_field_name("body")
        .and_then(|body| detect_forward_call(body, source));
    Some(ZigFn {
        name,
        owner_struct,
        owner_is_ffi,
        is_pub,
        is_export,
        is_extern,
        is_c_callconv,
        line: node_line(node),
        params,
        return_type,
        forward_target,
    })
}

fn has_c_calling_convention(fn_node: Node<'_>, source: &str) -> bool {
    let mut cursor = fn_node.walk();
    for child in fn_node.children(&mut cursor) {
        if child.kind() != "calling_convention" {
            continue;
        }
        let text = normalize_type_text(node_text(child, source));
        if text.contains("(.c)") || text.contains("(.C)") || text.contains("(.stdcall)") {
            return true;
        }
    }
    false
}

fn extract_fn_params(fn_node: Node<'_>, source: &str) -> Vec<ZigParam> {
    let mut cursor = fn_node.walk();
    let Some(params_node) = fn_node
        .children(&mut cursor)
        .find(|c| c.kind() == "parameters")
    else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut pcur = params_node.walk();
    for child in params_node.children(&mut pcur) {
        if child.kind() != "parameter" {
            continue;
        }
        let name = child
            .child_by_field_name("name")
            .map(|n| node_text(n, source).to_string());
        let type_ref = child
            .child_by_field_name("type")
            .and_then(|n| parse_type_ref(n, source));
        out.push(ZigParam { name, type_ref });
    }
    out
}

fn detect_forward_call(body: Node<'_>, source: &str) -> Option<ZigForwardTarget> {
    let mut cursor = body.walk();
    let mut stmts = Vec::new();
    for child in body.named_children(&mut cursor) {
        if child.kind() != "comment" {
            stmts.push(child);
        }
    }
    if stmts.len() != 1 {
        return None;
    }
    let expr = unwrap_single_forward_stmt(stmts[0])?;
    if expr.kind() != "call_expression" {
        return None;
    }
    let func = expr.child_by_field_name("function")?;
    if func.kind() != "field_expression" {
        return None;
    }
    let obj = func.child_by_field_name("object")?;
    let member = func.child_by_field_name("member")?;
    let qualifier = root_qualifier_name(obj, source)?;
    Some(ZigForwardTarget {
        qualifier,
        member: node_text(member, source).to_string(),
    })
}

fn unwrap_single_forward_stmt<'a>(node: Node<'a>) -> Option<Node<'a>> {
    let mut cur = node;
    while matches!(
        cur.kind(),
        "expression_statement" | "return_expression" | "try_expression"
    ) {
        cur = first_named_non_comment_child(cur)?;
    }
    Some(cur)
}

fn root_qualifier_name(node: Node<'_>, source: &str) -> Option<String> {
    let mut cur = unwrap_type_wrappers(node);
    while cur.kind() == "field_expression" {
        cur = unwrap_type_wrappers(cur.child_by_field_name("object")?);
    }
    if cur.kind() == "identifier" {
        return Some(node_text(cur, source).to_string());
    }
    None
}

fn first_named_non_comment_child(node: Node<'_>) -> Option<Node<'_>> {
    let mut cursor = node.walk();
    node.named_children(&mut cursor)
        .find(|c| c.kind() != "comment")
}

fn parse_var_decl_header<'a>(
    node: Node<'a>,
    source: &str,
) -> Option<(String, bool, bool, Node<'a>)> {
    let mut is_pub = false;
    let mut is_const = false;
    let mut is_var = false;
    let mut name: Option<String> = None;
    let mut saw_eq = false;
    let mut rhs: Option<Node<'a>> = None;

    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        let k = child.kind();
        if k == "pub" {
            is_pub = true;
        } else if k == "const" {
            is_const = true;
        } else if k == "var" {
            is_var = true;
        } else if k == "identifier" && name.is_none() && (is_const || is_var) {
            name = Some(node_text(child, source).to_string());
        } else if k == "=" {
            saw_eq = true;
        } else if saw_eq && child.is_named() && k != "comment" {
            rhs = Some(child);
            break;
        }
    }

    if !is_const && !is_var {
        return None;
    }
    Some((name?, is_pub, is_const, rhs?))
}

fn has_keyword_child(node: Node<'_>, kw: &str) -> bool {
    let mut cursor = node.walk();
    node.children(&mut cursor).any(|c| c.kind() == kw)
}

fn parse_type_ref(node: Node<'_>, source: &str) -> Option<ZigTypeRef> {
    let raw = normalize_type_text(node_text(node, source));
    let inner = unwrap_type_wrappers(node);
    if is_callable_type_node(inner, &raw) {
        return Some(ZigTypeRef {
            pkg_alias: None,
            name: raw.clone(),
            is_qualified: false,
            is_callable: true,
            is_primitive: false,
            raw,
        });
    }
    if inner.kind() == "builtin_type" {
        let name = node_text(inner, source).to_string();
        return Some(ZigTypeRef {
            pkg_alias: None,
            name,
            is_qualified: false,
            is_callable: false,
            is_primitive: true,
            raw,
        });
    }
    if is_this_builtin(inner, source) {
        return Some(ZigTypeRef {
            pkg_alias: None,
            name: "@This()".to_string(),
            is_qualified: false,
            is_callable: false,
            is_primitive: false,
            raw,
        });
    }
    if inner.kind() == "identifier" {
        let name = node_text(inner, source).to_string();
        let is_primitive = is_zig_primitive_name(&name);
        return Some(ZigTypeRef {
            pkg_alias: None,
            name,
            is_qualified: false,
            is_callable: false,
            is_primitive,
            raw,
        });
    }
    if inner.kind() == "field_expression" {
        return parse_qualified_type_ref(inner, source, raw);
    }
    None
}

fn parse_qualified_type_ref(node: Node<'_>, source: &str, raw: String) -> Option<ZigTypeRef> {
    let obj = node.child_by_field_name("object")?;
    let member = node.child_by_field_name("member")?;
    let name = node_text(member, source).to_string();
    let pkg_alias = root_qualifier_name(obj, source);
    let is_primitive = pkg_alias.as_deref() == Some("std") || is_zig_primitive_name(&name);
    Some(ZigTypeRef {
        pkg_alias,
        name,
        is_qualified: true,
        is_callable: false,
        is_primitive,
        raw,
    })
}

fn unwrap_type_wrappers(mut node: Node<'_>) -> Node<'_> {
    loop {
        let next = match node.kind() {
            "pointer_type"
            | "nullable_type"
            | "slice_type"
            | "array_type"
            | "comptime_type_expression" => last_named_non_comment_child(node),
            "error_union_type" => node
                .child_by_field_name("ok")
                .or_else(|| last_named_non_comment_child(node)),
            _ => None,
        };
        let Some(child) = next else {
            return node;
        };
        node = child;
    }
}

fn last_named_non_comment_child(node: Node<'_>) -> Option<Node<'_>> {
    let mut cursor = node.walk();
    node.named_children(&mut cursor)
        .filter(|c| c.kind() != "comment")
        .last()
}

fn is_callable_type_node(node: Node<'_>, raw: &str) -> bool {
    node.kind() == "function_signature" || raw.contains("fn(") || raw.contains("fn (")
}

fn is_zig_primitive_name(name: &str) -> bool {
    matches!(
        name,
        "void"
            | "bool"
            | "noreturn"
            | "type"
            | "anyerror"
            | "anyopaque"
            | "anytype"
            | "comptime_int"
            | "comptime_float"
            | "usize"
            | "isize"
            | "c_char"
            | "c_short"
            | "c_ushort"
            | "c_int"
            | "c_uint"
            | "c_long"
            | "c_ulong"
            | "c_longlong"
            | "c_ulonglong"
            | "c_longdouble"
            | "f16"
            | "f32"
            | "f64"
            | "f80"
            | "f128"
    ) || is_zig_int_width(name)
}

fn is_zig_int_width(name: &str) -> bool {
    let Some(rest) = name.strip_prefix('u').or_else(|| name.strip_prefix('i')) else {
        return false;
    };
    !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit())
}

fn normalize_type_text(raw: &str) -> String {
    raw.split_whitespace().collect::<Vec<_>>().join(" ")
}

struct ScopedLocals {
    current: FxHashMap<String, Option<ZigTypeRef>>,
    undo_log: Vec<(String, Option<Option<ZigTypeRef>>)>,
    checkpoints: Vec<usize>,
}

impl ScopedLocals {
    fn new() -> Self {
        Self {
            current: FxHashMap::default(),
            undo_log: Vec::new(),
            checkpoints: Vec::new(),
        }
    }

    fn push_scope(&mut self) {
        self.checkpoints.push(self.undo_log.len());
    }

    fn pop_scope(&mut self) {
        let Some(mark) = self.checkpoints.pop() else {
            return;
        };
        while self.undo_log.len() > mark {
            if let Some((name, prev)) = self.undo_log.pop() {
                restore_local(&mut self.current, name, prev);
            }
        }
    }

    fn bind(&mut self, name: String, ty: Option<ZigTypeRef>) {
        let prev = self.current.insert(name.clone(), ty);
        self.undo_log.push((name, prev));
    }

    fn is_shadowed(&self, name: &str) -> bool {
        self.current.contains_key(name)
    }

    fn get_type(&self, name: &str) -> Option<&ZigTypeRef> {
        self.current.get(name).and_then(|opt| opt.as_ref())
    }
}

fn restore_local(
    map: &mut FxHashMap<String, Option<ZigTypeRef>>,
    name: String,
    prev: Option<Option<ZigTypeRef>>,
) {
    match prev {
        Some(old) => {
            map.insert(name, old);
        }
        None => {
            map.remove(&name);
        }
    }
}

enum WalkStep<'a> {
    Visit(Node<'a>),
    PopScope,
}

fn extract_body_facts(root: Node<'_>, source: &str, facts: &mut ZigFileFacts) {
    let mut fn_entries: Vec<(Option<String>, Node<'_>)> = Vec::new();
    collect_function_nodes(root, source, &mut fn_entries);

    let import_bindings: FxHashSet<String> = facts
        .imports
        .iter()
        .filter_map(|imp| imp.binding.clone())
        .collect();

    for (owner_struct, fn_node) in fn_entries {
        scan_function_body(
            owner_struct.as_deref(),
            fn_node,
            source,
            &import_bindings,
            facts,
        );
    }
}

fn collect_function_nodes<'a>(
    root: Node<'a>,
    source: &str,
    out: &mut Vec<(Option<String>, Node<'a>)>,
) {
    let mut cursor = root.walk();
    for child in root.children(&mut cursor) {
        if child.kind() == "function_declaration" {
            out.push((None, child));
        } else if child.kind() == "variable_declaration" {
            collect_struct_fn_nodes(child, source, out);
        }
    }
}

fn collect_struct_fn_nodes<'a>(
    var_decl: Node<'a>,
    source: &str,
    out: &mut Vec<(Option<String>, Node<'a>)>,
) {
    let Some((name, _, true, rhs)) = parse_var_decl_header(var_decl, source) else {
        return;
    };
    if rhs.kind() != "struct_declaration" {
        return;
    }
    let mut cursor = rhs.walk();
    for child in rhs.children(&mut cursor) {
        if child.kind() == "function_declaration" {
            out.push((Some(name.clone()), child));
        }
    }
}

struct BodyScanCtx<'a> {
    owner_struct: Option<&'a str>,
    is_ffi_fn: bool,
    source: &'a str,
    import_bindings: &'a FxHashSet<String>,
}

fn scan_function_body(
    owner_struct: Option<&str>,
    fn_node: Node<'_>,
    source: &str,
    import_bindings: &FxHashSet<String>,
    facts: &mut ZigFileFacts,
) {
    let Some(body) = fn_node.child_by_field_name("body") else {
        return;
    };
    let is_ffi_fn =
        has_keyword_child(fn_node, "export") || has_c_calling_convention(fn_node, source);
    let mut locals = ScopedLocals::new();
    locals.push_scope();
    let params = extract_fn_params(fn_node, source);
    let effective_owner = resolve_effective_owner(owner_struct, facts);
    for param in &params {
        if let Some(name) = &param.name {
            locals.bind(name.clone(), param.type_ref.clone());
        }
    }

    let ctx = BodyScanCtx {
        owner_struct: effective_owner.as_deref(),
        is_ffi_fn,
        source,
        import_bindings,
    };
    let mut stack = vec![WalkStep::Visit(body)];
    while let Some(step) = stack.pop() {
        match step {
            WalkStep::PopScope => locals.pop_scope(),
            WalkStep::Visit(node) => process_body_node(node, &ctx, &mut locals, &mut stack, facts),
        }
    }
    locals.pop_scope();
}

fn resolve_effective_owner(explicit_owner: Option<&str>, facts: &ZigFileFacts) -> Option<String> {
    if let Some(name) = explicit_owner {
        return Some(name.to_string());
    }
    if facts.structs.iter().any(|s| s.is_file_struct) {
        return Some(facts.file_struct_name.clone());
    }
    None
}

fn process_body_node<'a>(
    node: Node<'a>,
    ctx: &BodyScanCtx<'_>,
    locals: &mut ScopedLocals,
    stack: &mut Vec<WalkStep<'a>>,
    facts: &mut ZigFileFacts,
) {
    let kind = node.kind();
    if kind == "block" {
        locals.push_scope();
        stack.push(WalkStep::PopScope);
        push_walk_children(node, stack);
        return;
    }
    if kind == "payload" {
        bind_payload_captures(node, ctx.source, locals);
        return;
    }
    if kind == "variable_declaration" {
        handle_body_var_or_assign(node, ctx, locals, facts);
        push_walk_children(node, stack);
        return;
    }
    if kind == "assignment_expression" {
        handle_assignment_expr(node, ctx, locals, facts);
        push_walk_children(node, stack);
        return;
    }
    if kind == "call_expression" {
        handle_body_call_expr(node, ctx, locals, facts);
    }
    push_walk_children(node, stack);
}

fn push_walk_children<'a>(node: Node<'a>, stack: &mut Vec<WalkStep<'a>>) {
    let count = node.child_count();
    for i in (0..count).rev() {
        if let Some(child) = node.child(i as u32) {
            stack.push(WalkStep::Visit(child));
        }
    }
}

fn bind_payload_captures(payload: Node<'_>, source: &str, locals: &mut ScopedLocals) {
    let mut cursor = payload.walk();
    for child in payload.children(&mut cursor) {
        if child.kind() == "identifier" {
            locals.bind(node_text(child, source).to_string(), None);
        }
    }
}

fn handle_body_var_or_assign(
    node: Node<'_>,
    ctx: &BodyScanCtx<'_>,
    locals: &mut ScopedLocals,
    facts: &mut ZigFileFacts,
) {
    if has_keyword_child(node, "const") || has_keyword_child(node, "var") {
        bind_local_var_decl(node, ctx.source, locals);
        return;
    }
    // `tree-sitter-zig` parses statement assignments (`x.f = 1;`, `g += 1;`) as `variable_declaration`.
    let Some((lhs, is_assign_op)) = extract_stmt_assign_lhs(node) else {
        return;
    };
    if is_assign_op {
        record_write_target(lhs, ctx, locals, facts);
    }
}

fn bind_local_var_decl(node: Node<'_>, source: &str, locals: &mut ScopedLocals) {
    let mut name: Option<String> = None;
    let mut explicit_type: Option<ZigTypeRef> = None;
    let mut saw_eq = false;
    let mut rhs: Option<Node<'_>> = None;

    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        if child.kind() == "identifier" && name.is_none() {
            name = Some(node_text(child, source).to_string());
        } else if child.kind() == "=" {
            saw_eq = true;
        } else if !saw_eq && child.is_named() && child.kind() != "comment" && name.is_some() {
            explicit_type = parse_type_ref(child, source);
        } else if saw_eq && child.is_named() && child.kind() != "comment" {
            rhs = Some(child);
            break;
        }
    }

    let Some(var_name) = name else {
        return;
    };
    if var_name == "_" {
        return;
    }
    let inferred = explicit_type.or_else(|| rhs.and_then(|r| infer_rhs_type(r, source)));
    locals.bind(var_name, inferred);
}

fn infer_rhs_type(rhs: Node<'_>, source: &str) -> Option<ZigTypeRef> {
    let expr = unwrap_try_or_addr(rhs);
    if expr.kind() == "struct_initializer" {
        let ty = first_named_non_comment_child(expr)?;
        return parse_type_ref(ty, source);
    }
    if expr.kind() == "call_expression" {
        return infer_call_ctor_type(expr, source);
    }
    None
}

fn unwrap_try_or_addr(mut node: Node<'_>) -> Node<'_> {
    while matches!(
        node.kind(),
        "try_expression" | "address_of_expression" | "parenthesized_expression"
    ) {
        let Some(inner) = first_named_non_comment_child(node) else {
            return node;
        };
        node = inner;
    }
    node
}

fn infer_call_ctor_type(call: Node<'_>, source: &str) -> Option<ZigTypeRef> {
    let func = call.child_by_field_name("function")?;
    if func.kind() != "field_expression" {
        return None;
    }
    let member = func.child_by_field_name("member")?;
    if !is_init_fn_name(node_text(member, source)) {
        return None;
    }
    let obj = func.child_by_field_name("object")?;
    parse_type_ref(obj, source)
}

fn extract_stmt_assign_lhs(node: Node<'_>) -> Option<(Node<'_>, bool)> {
    let mut lhs: Option<Node<'_>> = None;
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        if lhs.is_none() && child.is_named() && child.kind() != "comment" {
            lhs = Some(child);
            continue;
        }
        if is_assign_operator(child.kind()) {
            return Some((lhs?, true));
        }
    }
    None
}

fn is_assign_operator(kind: &str) -> bool {
    matches!(
        kind,
        "=" | "+="
            | "-="
            | "*="
            | "/="
            | "%="
            | "&="
            | "|="
            | "^="
            | "<<="
            | ">>="
            | "+%="
            | "-%="
            | "*%="
            | "+|="
            | "-|="
            | "*|="
    )
}

fn handle_assignment_expr(
    node: Node<'_>,
    ctx: &BodyScanCtx<'_>,
    locals: &ScopedLocals,
    facts: &mut ZigFileFacts,
) {
    let Some(lhs) = node.child_by_field_name("left") else {
        return;
    };
    let Some(op) = node.child_by_field_name("operator") else {
        return;
    };
    if !is_assign_operator(op.kind()) {
        return;
    }
    // Skip struct-literal `.field = val` initializers (leading dot, no object).
    if lhs.kind() == "field_expression" && lhs.child_by_field_name("object").is_none() {
        return;
    }
    record_write_target(lhs, ctx, locals, facts);
}

fn record_write_target(
    lhs: Node<'_>,
    ctx: &BodyScanCtx<'_>,
    locals: &ScopedLocals,
    facts: &mut ZigFileFacts,
) {
    let line = node_line(lhs);
    let Some((base_name, chain)) = decompose_lvalue_chain(lhs, ctx.source) else {
        return;
    };
    if chain.is_empty() {
        if !locals.is_shadowed(base_name) {
            facts.var_writes.push(ZigVarWrite {
                target_pkg: None,
                var_name: base_name.to_string(),
                line,
            });
        }
        return;
    }
    if chain.len() == 1
        && let Some(tref) = locals.get_type(base_name)
    {
        if !ctx.is_ffi_fn {
            facts.field_writes.push(ZigFieldWrite {
                target_pkg: tref.pkg_alias.clone(),
                target_type: tref.name.clone(),
                field_name: chain[0].to_string(),
                line,
            });
        }
        return;
    }
    if !locals.is_shadowed(base_name) && ctx.import_bindings.contains(base_name) {
        facts.var_writes.push(ZigVarWrite {
            target_pkg: Some(base_name.to_string()),
            var_name: chain[0].to_string(),
            line,
        });
    }
}

fn decompose_lvalue_chain<'a>(lhs: Node<'_>, source: &'a str) -> Option<(&'a str, Vec<&'a str>)> {
    let mut parts = Vec::new();
    let mut cur = lhs;
    loop {
        if cur.kind() == "dereference_expression" {
            cur = first_named_non_comment_child(cur)?;
        } else if cur.kind() == "index_expression" {
            cur = cur.child_by_field_name("object")?;
        } else if cur.kind() == "field_expression" {
            let member = cur.child_by_field_name("member")?;
            parts.push(node_text(member, source));
            cur = cur.child_by_field_name("object")?;
        } else {
            break;
        }
    }
    if cur.kind() != "identifier" {
        return None;
    }
    parts.reverse();
    Some((node_text(cur, source), parts))
}

fn unwrap_deref_expr(mut node: Node<'_>) -> Node<'_> {
    while node.kind() == "dereference_expression" {
        let Some(inner) = first_named_non_comment_child(node) else {
            return node;
        };
        node = inner;
    }
    node
}

fn handle_body_call_expr(
    call: Node<'_>,
    ctx: &BodyScanCtx<'_>,
    locals: &ScopedLocals,
    facts: &mut ZigFileFacts,
) {
    let Some(owner) = ctx.owner_struct else {
        return;
    };
    let Some(func) = call.child_by_field_name("function") else {
        return;
    };
    if func.kind() != "field_expression" {
        return;
    }
    let Some(obj) = func.child_by_field_name("object") else {
        return;
    };
    let Some(member) = func.child_by_field_name("member") else {
        return;
    };
    let member_name = node_text(member, ctx.source);
    let line = node_line(call);

    let base = unwrap_deref_expr(obj);
    if base.kind() == "identifier" {
        record_ident_call_edge(
            owner,
            node_text(base, ctx.source),
            member_name,
            line,
            ctx,
            locals,
            facts,
        );
        return;
    }
    if base.kind() == "field_expression" {
        record_qualified_static_call_edge(owner, base, member_name, line, ctx, locals, facts);
    }
}

fn record_ident_call_edge(
    owner: &str,
    base_name: &str,
    member_name: &str,
    line: u32,
    ctx: &BodyScanCtx<'_>,
    locals: &ScopedLocals,
    facts: &mut ZigFileFacts,
) {
    if let Some(tref) = locals.get_type(base_name) {
        if !tref.is_primitive && !tref.is_callable {
            facts.type_edges.push(ZigTypeEdge {
                from_type: owner.to_string(),
                to_pkg: tref.pkg_alias.clone(),
                to_type: tref.name.clone(),
                called_method: None,
                line,
            });
        }
        return;
    }
    if !locals.is_shadowed(base_name) && ctx.import_bindings.contains(base_name) {
        facts.type_edges.push(ZigTypeEdge {
            from_type: owner.to_string(),
            to_pkg: None,
            to_type: base_name.to_string(),
            called_method: Some(member_name.to_string()),
            line,
        });
    }
}

fn record_qualified_static_call_edge(
    owner: &str,
    qual: Node<'_>,
    member_name: &str,
    line: u32,
    ctx: &BodyScanCtx<'_>,
    locals: &ScopedLocals,
    facts: &mut ZigFileFacts,
) {
    let Some(pkg_node) = qual.child_by_field_name("object") else {
        return;
    };
    let Some(ty_node) = qual.child_by_field_name("member") else {
        return;
    };
    if pkg_node.kind() != "identifier" {
        return;
    }
    let pkg_name = node_text(pkg_node, ctx.source);
    if locals.is_shadowed(pkg_name) || !ctx.import_bindings.contains(pkg_name) {
        return;
    }
    facts.type_edges.push(ZigTypeEdge {
        from_type: owner.to_string(),
        to_pkg: Some(pkg_name.to_string()),
        to_type: node_text(ty_node, ctx.source).to_string(),
        called_method: Some(member_name.to_string()),
        line,
    });
}

fn node_text<'a>(node: Node<'_>, source: &'a str) -> &'a str {
    &source[node.byte_range()]
}

fn node_line(node: Node<'_>) -> u32 {
    u32::try_from(node.start_position().row + 1).unwrap_or(1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_zig_string_escapes() {
        assert_eq!(decode_zig_string_literal(r#""std""#).unwrap(), "std");
        assert_eq!(
            decode_zig_string_literal(r#""sub/\x61\u{62}.zig""#).unwrap(),
            "sub/ab.zig"
        );
        assert_eq!(
            decode_zig_string_literal(r#""a\\b\"c""#).unwrap(),
            "a\\b\"c"
        );
        assert!(decode_zig_string_literal(r#""\xZ""#).is_err());
        assert!(decode_zig_string_literal(r#""\u{110000}""#).is_err());
    }

    #[test]
    fn parses_optional_error_union_slice_and_callable_type_refs() {
        let src = r#"
const m = @import("m.zig");
pub fn check(a: ?*m.Svc, b: []const m.Svc, c: anyerror!m.Svc, cb: *const fn (u32) void) void {
    _ = a;
    _ = b;
    _ = c;
    _ = cb;
}
"#;
        let facts = extract_zig_file(src, "check.zig", CollectMode::Full).unwrap();
        let params = &facts.top_fns[0].params;
        assert_eq!(
            params[0].type_ref.as_ref().unwrap().pkg_alias.as_deref(),
            Some("m")
        );
        assert_eq!(params[0].type_ref.as_ref().unwrap().name, "Svc");
        assert_eq!(
            params[1].type_ref.as_ref().unwrap().pkg_alias.as_deref(),
            Some("m")
        );
        assert_eq!(params[1].type_ref.as_ref().unwrap().name, "Svc");
        assert_eq!(
            params[2].type_ref.as_ref().unwrap().pkg_alias.as_deref(),
            Some("m")
        );
        assert_eq!(params[2].type_ref.as_ref().unwrap().name, "Svc");
        assert!(params[3].type_ref.as_ref().unwrap().is_callable);
    }
}
