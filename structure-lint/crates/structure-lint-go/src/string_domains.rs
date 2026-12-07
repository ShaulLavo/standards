use crate::modfile::decode_go_string_literal;
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::BTreeSet;
use tree_sitter::Node;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GoStringDisc {
    pub value: String,
    pub line: u32,
}

#[derive(Debug, Clone, Default)]
pub struct GoStringDomainFacts {
    pub discriminators: Vec<GoStringDisc>,
    pub cluster_evidenced: FxHashSet<String>,
}

pub fn extract_string_domains(root: Node<'_>, src: &[u8], rel_path: &str) -> GoStringDomainFacts {
    let mut ctx = Extractor {
        src,
        rel_path,
        facts: GoStringDomainFacts::default(),
        visited_bools: FxHashSet::default(),
        visited_ifs: FxHashSet::default(),
    };
    ctx.walk(root);
    ctx.facts
}

struct Extractor<'a> {
    src: &'a [u8],
    rel_path: &'a str,
    facts: GoStringDomainFacts,
    visited_bools: FxHashSet<usize>,
    visited_ifs: FxHashSet<usize>,
}

impl<'a> Extractor<'a> {
    fn walk(&mut self, root: Node<'_>) {
        let mut stack: Vec<Node<'_>> = vec![root];
        while let Some(node) = stack.pop() {
            match node.kind() {
                "import_declaration" | "const_declaration" | "const_spec" | "type_declaration" => {
                    continue;
                }
                "expression_switch_statement" => self.inspect_switch(node),
                "if_statement" => self.inspect_if_chain(node),
                "binary_expression" => self.inspect_binary(node),
                _ => {}
            }
            let start = stack.len();
            let mut cursor = node.walk();
            for child in node.named_children(&mut cursor) {
                stack.push(child);
            }
            stack[start..].reverse();
        }
    }

    fn inspect_switch(&mut self, sw: Node<'_>) {
        if sw.child_by_field_name("value").is_none() {
            return;
        }
        let mut distinct: BTreeSet<String> = BTreeSet::new();
        let mut cursor = sw.walk();
        for child in sw.named_children(&mut cursor) {
            if child.kind() != "expression_case" {
                continue;
            }
            let Some(expr_list) = child.child_by_field_name("value") else {
                continue;
            };
            self.collect_case_literals(expr_list, &mut distinct);
        }
        if distinct.len() >= 2 {
            self.facts.cluster_evidenced.extend(distinct);
        }
    }

    fn collect_case_literals(&mut self, expr_list: Node<'_>, distinct: &mut BTreeSet<String>) {
        let mut cursor = expr_list.walk();
        for expr in expr_list.named_children(&mut cursor) {
            let Some((val, line)) = self.decode_eligible_string(expr) else {
                continue;
            };
            distinct.insert(val.clone());
            self.facts
                .discriminators
                .push(GoStringDisc { value: val, line });
        }
    }

    fn inspect_if_chain(&mut self, start: Node<'_>) {
        if !self.visited_ifs.insert(start.id()) {
            return;
        }
        let mut segment: Vec<(Node<'_>, String)> = Vec::new();
        let mut cur = Some(start);
        while let Some(if_node) = cur {
            self.visited_ifs.insert(if_node.id());
            if !segment.is_empty() && if_node.child_by_field_name("initializer").is_some() {
                self.record_target_clusters(&segment);
                segment.clear();
            }
            if let Some(cond) = if_node.child_by_field_name("condition")
                && let Some(pair) = self.extract_eq_cmp_target(cond)
            {
                segment.push(pair);
            }
            cur = if_node
                .child_by_field_name("alternative")
                .filter(|alt| alt.kind() == "if_statement");
        }
        self.record_target_clusters(&segment);
    }

    fn inspect_binary(&mut self, bin: Node<'_>) {
        let Some(op) = binary_op(bin, self.src) else {
            return;
        };
        if op == "==" || op == "!=" {
            if let Some((_, val, line)) = self.extract_str_cmp_nodes(bin) {
                self.facts
                    .discriminators
                    .push(GoStringDisc { value: val, line });
            }
            return;
        }
        if (op == "||" || op == "&&") && self.visited_bools.insert(bin.id()) {
            let mut candidates: Vec<(Node<'_>, String)> = Vec::new();
            self.collect_bool_chain(bin, op, &mut candidates);
            self.record_target_clusters(&candidates);
        }
    }

    fn collect_bool_chain<'tree>(
        &mut self,
        root: Node<'tree>,
        chain_op: &str,
        candidates: &mut Vec<(Node<'tree>, String)>,
    ) {
        let want_cmp = if chain_op == "||" { "==" } else { "!=" };
        let mut stack: Vec<Node<'tree>> = vec![root];
        while let Some(node) = stack.pop() {
            let inner = unwrap_parens(node);
            if inner.kind() != "binary_expression" {
                continue;
            }
            let Some(op) = binary_op(inner, self.src) else {
                continue;
            };
            if op == chain_op {
                self.visited_bools.insert(inner.id());
                if let Some(right) = inner.child_by_field_name("right") {
                    stack.push(right);
                }
                if let Some(left) = inner.child_by_field_name("left") {
                    stack.push(left);
                }
                continue;
            }
            if op == want_cmp
                && let Some((target, val, _)) = self.extract_str_cmp_nodes(inner)
            {
                candidates.push((target, val));
            }
        }
    }

    fn extract_eq_cmp_target<'tree>(&self, cond: Node<'tree>) -> Option<(Node<'tree>, String)> {
        let inner = unwrap_parens(cond);
        if inner.kind() != "binary_expression" {
            return None;
        }
        let op = binary_op(inner, self.src)?;
        if op != "==" && op != "!=" {
            return None;
        }
        let (target, val, _) = self.extract_str_cmp_nodes(inner)?;
        Some((target, val))
    }

    fn record_target_clusters(&mut self, candidates: &[(Node<'_>, String)]) {
        if candidates.len() < 2 {
            return;
        }
        let mut by_target: FxHashMap<String, BTreeSet<&str>> = FxHashMap::default();
        for (target_node, val) in candidates {
            let Some(key) = normalize_target(*target_node, self.src) else {
                continue;
            };
            by_target.entry(key).or_default().insert(val.as_str());
        }
        for vals in by_target.into_values() {
            if vals.len() >= 2 {
                self.facts
                    .cluster_evidenced
                    .extend(vals.into_iter().map(str::to_string));
            }
        }
    }

    fn extract_str_cmp_nodes<'tree>(&self, bin: Node<'tree>) -> Option<(Node<'tree>, String, u32)> {
        let left = bin.child_by_field_name("left")?;
        let right = bin.child_by_field_name("right")?;
        let left_is_str = is_string_literal(unwrap_parens(left));
        let right_is_str = is_string_literal(unwrap_parens(right));
        if left_is_str == right_is_str {
            return None;
        }
        let (lit_node, target_node) = if right_is_str {
            (right, left)
        } else {
            (left, right)
        };
        let (val, line) = self.decode_eligible_string(lit_node)?;
        Some((target_node, val, line))
    }

    fn decode_eligible_string(&self, node: Node<'_>) -> Option<(String, u32)> {
        let inner = unwrap_parens(node);
        if !is_string_literal(inner) {
            return None;
        }
        let raw = inner.utf8_text(self.src).ok()?;
        let decoded = decode_go_string_literal(raw, self.rel_path).ok()?;
        if !is_ident_token(&decoded) {
            return None;
        }
        let line = u32::try_from(inner.start_position().row + 1).expect("line fits in u32");
        Some((decoded, line))
    }
}

fn is_string_literal(node: Node<'_>) -> bool {
    matches!(
        node.kind(),
        "interpreted_string_literal" | "raw_string_literal"
    )
}

fn unwrap_parens(mut node: Node<'_>) -> Node<'_> {
    while node.kind() == "parenthesized_expression" {
        let mut cursor = node.walk();
        let inner = node
            .named_children(&mut cursor)
            .find(|child| !child.is_extra());
        let Some(next) = inner else {
            break;
        };
        node = next;
    }
    node
}

fn binary_op<'a>(bin: Node<'_>, src: &'a [u8]) -> Option<&'a str> {
    bin.child_by_field_name("operator")?.utf8_text(src).ok()
}

/// Normalizes a target expression by emitting non-extra AST tokens in order while preserving
/// verbatim literal contents (e.g., `m["a b"]` stays distinct from `m["a  b"]`).
fn normalize_target(node: Node<'_>, src: &[u8]) -> Option<String> {
    let root = unwrap_parens(node);
    let mut tokens: Vec<&str> = Vec::new();
    let mut stack: Vec<Node<'_>> = vec![root];
    while let Some(cur) = stack.pop() {
        if cur.is_extra() {
            continue;
        }
        if cur.kind() == "parenthesized_expression" {
            stack.push(unwrap_parens(cur));
            continue;
        }
        if is_atomic_literal(cur.kind()) || cur.child_count() == 0 {
            if let Ok(text) = cur.utf8_text(src)
                && !text.is_empty()
            {
                tokens.push(text);
            }
            continue;
        }
        let start = stack.len();
        let mut cursor = cur.walk();
        for child in cur.children(&mut cursor) {
            stack.push(child);
        }
        stack[start..].reverse();
    }
    if tokens.is_empty() {
        return None;
    }
    Some(tokens.join(" "))
}

fn is_atomic_literal(kind: &str) -> bool {
    matches!(
        kind,
        "interpreted_string_literal" | "raw_string_literal" | "rune_literal"
    )
}

fn is_ident_token(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.len() < 2 || bytes.len() > 48 {
        return false;
    }
    if !bytes[0].is_ascii_alphabetic() {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
}
