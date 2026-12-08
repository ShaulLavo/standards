use crate::magic_numbers::{
    ExtractedGoInt, GoMagicNumberFacts, GoNumericBranchSite, extract_int_literal,
};
use crate::modfile::decode_go_string_literal;
use num_bigint::BigInt;
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::BTreeSet;
use structure_lint_core::rules::is_domain_ident_token;
use tree_sitter::Node;

const MIN_STRING_CLUSTER_VALUES: usize = 2;
const MIN_NUMERIC_BRANCH_LITERALS: usize = 3;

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

/// Runs one shared branch traversal over a Go syntax tree to extract both
/// `scattered-string-domain` facts and `magic-numeric-branch` sites.
pub fn extract_go_branches(
    root: Node<'_>,
    src: &[u8],
    rel_path: &str,
) -> (GoStringDomainFacts, GoMagicNumberFacts) {
    let mut ctx = BranchExtractor {
        src,
        rel_path,
        string_facts: GoStringDomainFacts::default(),
        magic_facts: GoMagicNumberFacts::default(),
        visited_bools: FxHashSet::default(),
        visited_ifs: FxHashSet::default(),
    };
    ctx.walk(root);
    (ctx.string_facts, ctx.magic_facts)
}

enum GoBranchCmp<'tree> {
    String(Node<'tree>, String),
    Numeric(Node<'tree>, ExtractedGoInt),
}

struct BranchExtractor<'a> {
    src: &'a [u8],
    rel_path: &'a str,
    string_facts: GoStringDomainFacts,
    magic_facts: GoMagicNumberFacts,
    visited_bools: FxHashSet<usize>,
    visited_ifs: FxHashSet<usize>,
}

impl<'a> BranchExtractor<'a> {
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
        let mut str_distinct: BTreeSet<String> = BTreeSet::new();
        let mut num_distinct: BTreeSet<BigInt> = BTreeSet::new();
        let mut num_lits: Vec<ExtractedGoInt> = Vec::new();
        let mut cursor = sw.walk();
        for child in sw.named_children(&mut cursor) {
            if child.kind() != "expression_case" {
                continue;
            }
            let Some(expr_list) = child.child_by_field_name("value") else {
                continue;
            };
            self.collect_case_literals(
                expr_list,
                &mut str_distinct,
                &mut num_distinct,
                &mut num_lits,
            );
        }
        if str_distinct.len() >= MIN_STRING_CLUSTER_VALUES {
            self.string_facts.cluster_evidenced.extend(str_distinct);
        }
        if num_distinct.len() >= MIN_NUMERIC_BRANCH_LITERALS {
            self.record_numeric_sites(&num_lits, "switch");
        }
    }

    fn collect_case_literals(
        &mut self,
        expr_list: Node<'_>,
        str_distinct: &mut BTreeSet<String>,
        num_distinct: &mut BTreeSet<BigInt>,
        num_lits: &mut Vec<ExtractedGoInt>,
    ) {
        let mut cursor = expr_list.walk();
        for expr in expr_list.named_children(&mut cursor) {
            if let Some((val, line)) = self.decode_eligible_string(expr) {
                str_distinct.insert(val.clone());
                self.string_facts
                    .discriminators
                    .push(GoStringDisc { value: val, line });
                continue;
            }
            if let Some(num) = extract_int_literal(expr, self.src) {
                num_distinct.insert(num.value.clone());
                num_lits.push(num);
            }
        }
    }

    fn inspect_if_chain(&mut self, start: Node<'_>) {
        if !self.visited_ifs.insert(start.id()) {
            return;
        }
        let mut str_seg: Vec<(Node<'_>, String)> = Vec::new();
        let mut num_seg: Vec<(Node<'_>, ExtractedGoInt)> = Vec::new();
        let mut cur = Some(start);
        while let Some(if_node) = cur {
            self.visited_ifs.insert(if_node.id());
            // Split on ANY initializer (`else if x := f(); ...` or `else if state = next; ...`).
            if (!str_seg.is_empty() || !num_seg.is_empty())
                && if_node.child_by_field_name("initializer").is_some()
            {
                self.record_string_clusters(&str_seg);
                self.record_numeric_clusters(&num_seg, "if-else");
                str_seg.clear();
                num_seg.clear();
            }
            if let Some(cond) = if_node.child_by_field_name("condition")
                && let Some(cmp) = self.extract_eq_cmp(cond)
            {
                push_go_cmp(cmp, &mut str_seg, &mut num_seg);
            }
            cur = if_node
                .child_by_field_name("alternative")
                .filter(|alt| alt.kind() == "if_statement");
        }
        self.record_string_clusters(&str_seg);
        self.record_numeric_clusters(&num_seg, "if-else");
    }

    fn inspect_binary(&mut self, bin: Node<'_>) {
        let Some(op) = binary_op(bin, self.src) else {
            return;
        };
        if op == "==" || op == "!=" {
            if let Some((_, val, line)) = self.extract_str_cmp_nodes(bin) {
                self.string_facts
                    .discriminators
                    .push(GoStringDisc { value: val, line });
            }
            return;
        }
        if (op == "||" || op == "&&") && self.visited_bools.insert(bin.id()) {
            let mut str_cands: Vec<(Node<'_>, String)> = Vec::new();
            let mut num_cands: Vec<(Node<'_>, ExtractedGoInt)> = Vec::new();
            self.collect_bool_chain(bin, op, &mut str_cands, &mut num_cands);
            self.record_string_clusters(&str_cands);
            self.record_numeric_clusters(&num_cands, "logical");
        }
    }

    fn collect_bool_chain<'tree>(
        &mut self,
        root: Node<'tree>,
        chain_op: &str,
        str_cands: &mut Vec<(Node<'tree>, String)>,
        num_cands: &mut Vec<(Node<'tree>, ExtractedGoInt)>,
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
                && let Some(cmp) = self.extract_bin_cmp(inner)
            {
                push_go_cmp(cmp, str_cands, num_cands);
            }
        }
    }

    fn extract_eq_cmp<'tree>(&self, cond: Node<'tree>) -> Option<GoBranchCmp<'tree>> {
        let inner = unwrap_parens(cond);
        if inner.kind() != "binary_expression" {
            return None;
        }
        let op = binary_op(inner, self.src)?;
        if op != "==" && op != "!=" {
            return None;
        }
        self.extract_bin_cmp(inner)
    }

    fn extract_bin_cmp<'tree>(&self, bin: Node<'tree>) -> Option<GoBranchCmp<'tree>> {
        if let Some((target, val, _)) = self.extract_str_cmp_nodes(bin) {
            return Some(GoBranchCmp::String(target, val));
        }
        let left = bin.child_by_field_name("left")?;
        let right = bin.child_by_field_name("right")?;
        let left_int = extract_int_literal(left, self.src);
        let right_int = extract_int_literal(right, self.src);
        match (left_int, right_int) {
            (None, Some(num)) => Some(GoBranchCmp::Numeric(left, num)),
            (Some(num), None) => Some(GoBranchCmp::Numeric(right, num)),
            _ => None,
        }
    }

    fn record_string_clusters(&mut self, candidates: &[(Node<'_>, String)]) {
        if candidates.len() < MIN_STRING_CLUSTER_VALUES {
            return;
        }
        for items in group_by_target(candidates, self.src) {
            let distinct: BTreeSet<&str> = items.iter().map(|s| s.as_str()).collect();
            if distinct.len() >= MIN_STRING_CLUSTER_VALUES {
                self.string_facts
                    .cluster_evidenced
                    .extend(distinct.into_iter().map(str::to_string));
            }
        }
    }

    fn record_numeric_clusters(
        &mut self,
        candidates: &[(Node<'_>, ExtractedGoInt)],
        context: &'static str,
    ) {
        if candidates.len() < MIN_NUMERIC_BRANCH_LITERALS {
            return;
        }
        for items in group_by_target(candidates, self.src) {
            let distinct: BTreeSet<&BigInt> = items.iter().map(|n| &n.value).collect();
            if distinct.len() >= MIN_NUMERIC_BRANCH_LITERALS {
                self.record_numeric_sites(&items, context);
            }
        }
    }

    fn record_numeric_sites(&mut self, lits: &[ExtractedGoInt], context: &'static str) {
        for lit in lits {
            self.magic_facts
                .branch_sites
                .entry(lit.span)
                .or_insert_with(|| GoNumericBranchSite {
                    line: lit.line,
                    raw: lit.raw.clone(),
                    context,
                });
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
        if !is_domain_ident_token(&decoded) {
            return None;
        }
        let line = u32::try_from(inner.start_position().row + 1).expect("line fits in u32");
        Some((decoded, line))
    }
}

fn push_go_cmp<'tree>(
    cmp: GoBranchCmp<'tree>,
    str_out: &mut Vec<(Node<'tree>, String)>,
    num_out: &mut Vec<(Node<'tree>, ExtractedGoInt)>,
) {
    match cmp {
        GoBranchCmp::String(target, val) => str_out.push((target, val)),
        GoBranchCmp::Numeric(target, num) => num_out.push((target, num)),
    }
}

fn group_by_target<T: Clone>(candidates: &[(Node<'_>, T)], src: &[u8]) -> Vec<Vec<T>> {
    let mut by_target: FxHashMap<String, Vec<T>> = FxHashMap::default();
    for (target_node, item) in candidates {
        let Some(key) = normalize_target(*target_node, src) else {
            continue;
        };
        by_target.entry(key).or_default().push(item.clone());
    }
    by_target.into_values().collect()
}

fn is_string_literal(node: Node<'_>) -> bool {
    matches!(
        node.kind(),
        "interpreted_string_literal" | "raw_string_literal"
    )
}

pub(crate) fn unwrap_parens(mut node: Node<'_>) -> Node<'_> {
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

/// Normalizes a target expression by stripping outer parentheses and emitting non-extra AST tokens
/// in order, preserving nested grouping parentheses and verbatim literal contents (e.g.,
/// `m[(i+j)*k]` stays distinct from `m[i+j*k]`, and `m["a b"]` stays distinct from `m["a  b"]`).
fn normalize_target(node: Node<'_>, src: &[u8]) -> Option<String> {
    let root = unwrap_parens(node);
    let mut tokens: Vec<&str> = Vec::new();
    let mut stack: Vec<Node<'_>> = vec![root];
    while let Some(cur) = stack.pop() {
        if cur.is_extra() {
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
