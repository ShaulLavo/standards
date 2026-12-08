use crate::string_domains::{binary_op, normalize_target, unwrap_parens};
use num_bigint::BigInt;
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::{BTreeMap, BTreeSet};
use tree_sitter::Node;

const MIN_BRANCH_DISTINCT_LITERALS: usize = 3;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GoNumericBranchSite {
    pub line: u32,
    pub raw: String,
    pub context: &'static str,
}

#[derive(Debug, Clone, Default)]
pub struct GoMagicNumberFacts {
    pub branch_sites: BTreeMap<(u32, u32), GoNumericBranchSite>,
}

#[derive(Debug, Clone)]
struct ExtractedGoInt {
    value: BigInt,
    span: (u32, u32),
    line: u32,
    raw: String,
}

pub fn extract_go_magic_numbers(root: Node<'_>, src: &[u8]) -> GoMagicNumberFacts {
    let mut ctx = Extractor {
        src,
        facts: GoMagicNumberFacts::default(),
        visited_bools: FxHashSet::default(),
        visited_ifs: FxHashSet::default(),
    };
    ctx.walk(root);
    ctx.facts
}

struct Extractor<'a> {
    src: &'a [u8],
    facts: GoMagicNumberFacts,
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
        let mut distinct: BTreeSet<BigInt> = BTreeSet::new();
        let mut lits: Vec<ExtractedGoInt> = Vec::new();
        let mut cursor = sw.walk();
        for child in sw.named_children(&mut cursor) {
            if child.kind() != "expression_case" {
                continue;
            }
            let Some(expr_list) = child.child_by_field_name("value") else {
                continue;
            };
            self.collect_case_ints(expr_list, &mut distinct, &mut lits);
        }
        if distinct.len() >= MIN_BRANCH_DISTINCT_LITERALS {
            self.record_branch_sites(&lits, "switch");
        }
    }

    fn collect_case_ints(
        &self,
        expr_list: Node<'_>,
        distinct: &mut BTreeSet<BigInt>,
        lits: &mut Vec<ExtractedGoInt>,
    ) {
        let mut cursor = expr_list.walk();
        for expr in expr_list.named_children(&mut cursor) {
            let Some(num) = extract_int_literal(expr, self.src) else {
                continue;
            };
            distinct.insert(num.value.clone());
            lits.push(num);
        }
    }

    fn inspect_if_chain(&mut self, start: Node<'_>) {
        if !self.visited_ifs.insert(start.id()) {
            return;
        }
        let mut segment: Vec<(Node<'_>, ExtractedGoInt)> = Vec::new();
        let mut cur = Some(start);
        while let Some(if_node) = cur {
            self.visited_ifs.insert(if_node.id());
            // Split on ANY initializer (`else if x := f(); ...` or `else if state = next; ...`).
            if !segment.is_empty() && if_node.child_by_field_name("initializer").is_some() {
                self.record_target_clusters(&segment, "if-else");
                segment.clear();
            }
            if let Some(cond) = if_node.child_by_field_name("condition")
                && let Some(pair) = extract_eq_int_cmp(cond, self.src)
            {
                segment.push(pair);
            }
            cur = if_node
                .child_by_field_name("alternative")
                .filter(|alt| alt.kind() == "if_statement");
        }
        self.record_target_clusters(&segment, "if-else");
    }

    fn inspect_binary(&mut self, bin: Node<'_>) {
        let Some(op) = binary_op(bin, self.src) else {
            return;
        };
        if (op == "||" || op == "&&") && self.visited_bools.insert(bin.id()) {
            let mut candidates: Vec<(Node<'_>, ExtractedGoInt)> = Vec::new();
            self.collect_bool_chain(bin, op, &mut candidates);
            self.record_target_clusters(&candidates, "logical");
        }
    }

    fn collect_bool_chain<'tree>(
        &mut self,
        root: Node<'tree>,
        chain_op: &str,
        candidates: &mut Vec<(Node<'tree>, ExtractedGoInt)>,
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
                && let Some(pair) = extract_int_cmp_nodes(inner, self.src)
            {
                candidates.push(pair);
            }
        }
    }

    fn record_target_clusters(
        &mut self,
        candidates: &[(Node<'_>, ExtractedGoInt)],
        context: &'static str,
    ) {
        if candidates.len() < MIN_BRANCH_DISTINCT_LITERALS {
            return;
        }
        let mut by_target: FxHashMap<String, (BTreeSet<BigInt>, Vec<ExtractedGoInt>)> =
            FxHashMap::default();
        for (target_node, num) in candidates {
            let Some(key) = normalize_target(*target_node, self.src) else {
                continue;
            };
            let entry = by_target.entry(key).or_default();
            entry.0.insert(num.value.clone());
            entry.1.push(num.clone());
        }
        for (distinct, lits) in by_target.into_values() {
            if distinct.len() >= MIN_BRANCH_DISTINCT_LITERALS {
                self.record_branch_sites(&lits, context);
            }
        }
    }

    fn record_branch_sites(&mut self, lits: &[ExtractedGoInt], context: &'static str) {
        for lit in lits {
            self.facts
                .branch_sites
                .entry(lit.span)
                .or_insert_with(|| GoNumericBranchSite {
                    line: lit.line,
                    raw: lit.raw.clone(),
                    context,
                });
        }
    }
}

fn extract_eq_int_cmp<'tree>(
    cond: Node<'tree>,
    src: &[u8],
) -> Option<(Node<'tree>, ExtractedGoInt)> {
    let inner = unwrap_parens(cond);
    if inner.kind() != "binary_expression" {
        return None;
    }
    let op = binary_op(inner, src)?;
    if op != "==" && op != "!=" {
        return None;
    }
    extract_int_cmp_nodes(inner, src)
}

fn extract_int_cmp_nodes<'tree>(
    bin: Node<'tree>,
    src: &[u8],
) -> Option<(Node<'tree>, ExtractedGoInt)> {
    let left = bin.child_by_field_name("left")?;
    let right = bin.child_by_field_name("right")?;
    let left_int = extract_int_literal(left, src);
    let right_int = extract_int_literal(right, src);
    match (left_int, right_int) {
        (None, Some(num)) => Some((left, num)),
        (Some(num), None) => Some((right, num)),
        _ => None,
    }
}

fn extract_int_literal(node: Node<'_>, src: &[u8]) -> Option<ExtractedGoInt> {
    let outer = unwrap_parens(node);
    let mut cur = outer;
    let mut neg = false;
    while cur.kind() == "unary_expression" {
        let op = cur.child_by_field_name("operator")?.utf8_text(src).ok()?;
        match op {
            "-" => neg = !neg,
            "+" => {}
            _ => return None,
        }
        cur = unwrap_parens(cur.child_by_field_name("operand")?);
    }
    if cur.kind() != "int_literal" {
        return None;
    }
    let lit_text = cur.utf8_text(src).ok()?;
    let value = parse_go_int_literal(lit_text, neg)?;
    let raw = outer.utf8_text(src).ok()?.trim().to_string();
    let span = (
        u32::try_from(outer.start_byte()).expect("byte offset fits in u32"),
        u32::try_from(outer.end_byte()).expect("byte offset fits in u32"),
    );
    let line = u32::try_from(outer.start_position().row + 1).expect("line fits in u32");
    Some(ExtractedGoInt {
        value,
        span,
        line,
        raw,
    })
}

/// Parses a Go `int_literal` into a canonical arbitrary-precision `BigInt`, handling
/// `0x`/`0X`, `0b`/`0B`, `0o`/`0O`, legacy leading-zero octal (`010 == 8`), and `_` separators.
pub(crate) fn parse_go_int_literal(raw: &str, neg: bool) -> Option<BigInt> {
    let cleaned: String = raw.chars().filter(|&c| c != '_').collect();
    if cleaned.is_empty() {
        return None;
    }
    let (radix, digits) = if let Some(rest) = cleaned
        .strip_prefix("0x")
        .or_else(|| cleaned.strip_prefix("0X"))
    {
        (16, rest)
    } else if let Some(rest) = cleaned
        .strip_prefix("0b")
        .or_else(|| cleaned.strip_prefix("0B"))
    {
        (2, rest)
    } else if let Some(rest) = cleaned
        .strip_prefix("0o")
        .or_else(|| cleaned.strip_prefix("0O"))
    {
        (8, rest)
    } else if cleaned.len() > 1 && cleaned.starts_with('0') {
        (8, &cleaned[1..])
    } else {
        (10, cleaned.as_str())
    };
    if digits.is_empty() {
        return None;
    }
    let val = BigInt::parse_bytes(digits.as_bytes(), radix)?;
    Some(if neg { -val } else { val })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_go_integer_bases_and_legacy_octal() {
        assert_eq!(parse_go_int_literal("0", false), Some(BigInt::from(0)));
        assert_eq!(parse_go_int_literal("0", true), Some(BigInt::from(0)));
        assert_eq!(parse_go_int_literal("010", false), Some(BigInt::from(8)));
        assert_eq!(parse_go_int_literal("0_10", false), Some(BigInt::from(8)));
        assert_eq!(parse_go_int_literal("0o10", false), Some(BigInt::from(8)));
        assert_eq!(parse_go_int_literal("0x10", false), Some(BigInt::from(16)));
        assert_eq!(
            parse_go_int_literal("0b1010", true),
            Some(BigInt::from(-10))
        );
        // Arbitrary precision beyond i128
        let huge = "1000000000000000000000000000000000000000000000";
        assert_eq!(
            parse_go_int_literal(huge, false).map(|v| v.to_string()),
            Some(huge.to_string())
        );
    }
}
