use crate::extract::LineIndex;
use oxc_ast::ast::*;
use oxc_ast_visit::{Visit, walk};
use oxc_span::GetSpan;
use oxc_syntax::operator::{BinaryOperator, LogicalOperator, UnaryOperator};
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::BTreeSet;
use std::fmt::Write as _;
use structure_lint_core::rules::is_domain_ident_token;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TsStringDisc {
    pub value: String,
    pub line: u32,
}

#[derive(Debug, Clone, Default)]
pub struct TsStringDomainFacts {
    pub discriminators: Vec<TsStringDisc>,
    pub cluster_evidenced: FxHashSet<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SpecialSpanKind {
    Comment,
    Literal,
}

pub fn extract_string_domains(
    program: &Program<'_>,
    source: &str,
    lines: &LineIndex,
) -> TsStringDomainFacts {
    let mut visitor = DomainVisitor {
        program,
        source,
        lines,
        special_spans: None,
        facts: TsStringDomainFacts::default(),
        visited_logicals: FxHashSet::default(),
        visited_ifs: FxHashSet::default(),
    };
    visitor.visit_program(program);
    visitor.facts
}

struct DomainVisitor<'a> {
    program: &'a Program<'a>,
    source: &'a str,
    lines: &'a LineIndex,
    special_spans: Option<Vec<(usize, usize, SpecialSpanKind)>>,
    facts: TsStringDomainFacts,
    visited_logicals: FxHashSet<(u32, u32)>,
    visited_ifs: FxHashSet<(u32, u32)>,
}

impl<'a> Visit<'a> for DomainVisitor<'a> {
    fn visit_import_declaration(&mut self, _it: &ImportDeclaration<'a>) {}
    fn visit_export_named_declaration(&mut self, _it: &ExportNamedDeclaration<'a>) {}
    fn visit_export_from_declaration(&mut self, _it: &ExportFromDeclaration<'a>) {}
    fn visit_export_all_declaration(&mut self, _it: &ExportAllDeclaration<'a>) {}
    fn visit_ts_type_alias_declaration(&mut self, _it: &TSTypeAliasDeclaration<'a>) {}
    fn visit_ts_interface_declaration(&mut self, _it: &TSInterfaceDeclaration<'a>) {}
    fn visit_ts_enum_declaration(&mut self, _it: &TSEnumDeclaration<'a>) {}
    fn visit_ts_type_annotation(&mut self, _it: &TSTypeAnnotation<'a>) {}

    fn visit_switch_statement(&mut self, sw: &SwitchStatement<'a>) {
        self.visit_expression(&sw.discriminant);
        let skip_case_tests = is_typeof_expr(&sw.discriminant);
        let mut distinct: BTreeSet<String> = BTreeSet::new();
        for case in &sw.cases {
            if !skip_case_tests
                && let Some(test) = &case.test
                && let Some((val, start)) = decode_eligible_string(test)
            {
                distinct.insert(val.clone());
                self.facts.discriminators.push(TsStringDisc {
                    value: val,
                    line: self.lines.line_of(start),
                });
            } else if let Some(test) = &case.test {
                self.visit_expression(test);
            }
            for stmt in &case.consequent {
                self.visit_statement(stmt);
            }
        }
        if distinct.len() >= 2 {
            self.facts.cluster_evidenced.extend(distinct);
        }
    }

    fn visit_if_statement(&mut self, stmt: &IfStatement<'a>) {
        let key = span_key(stmt.span);
        if self.visited_ifs.insert(key) {
            let mut candidates: Vec<(&Expression<'a>, String)> = Vec::new();
            let mut cur = Some(stmt);
            while let Some(if_stmt) = cur {
                self.visited_ifs.insert(span_key(if_stmt.span));
                if let Some(pair) = extract_direct_eq_cmp(&if_stmt.test) {
                    candidates.push(pair);
                }
                cur = match &if_stmt.alternate {
                    Some(Statement::IfStatement(next)) => Some(next.as_ref()),
                    _ => None,
                };
            }
            self.record_target_clusters(&candidates);
        }
        walk::walk_if_statement(self, stmt);
    }

    fn visit_binary_expression(&mut self, bin: &BinaryExpression<'a>) {
        if is_eq_op(bin.operator)
            && let Some((_, val, start)) = extract_str_cmp(bin)
        {
            self.facts.discriminators.push(TsStringDisc {
                value: val,
                line: self.lines.line_of(start),
            });
        }
        walk::walk_binary_expression(self, bin);
    }

    fn visit_logical_expression(&mut self, expr: &LogicalExpression<'a>) {
        if matches!(expr.operator, LogicalOperator::Or | LogicalOperator::And)
            && self.visited_logicals.insert(span_key(expr.span))
        {
            let mut candidates: Vec<(&Expression<'a>, String)> = Vec::new();
            self.collect_logical_chain(expr, expr.operator, &mut candidates);
            self.record_target_clusters(&candidates);
        }
        walk::walk_logical_expression(self, expr);
    }
}

impl<'a> DomainVisitor<'a> {
    fn collect_logical_chain<'b>(
        &mut self,
        root: &'b LogicalExpression<'a>,
        chain_op: LogicalOperator,
        candidates: &mut Vec<(&'b Expression<'a>, String)>,
    ) {
        let mut stack: Vec<&'b Expression<'a>> = vec![&root.right, &root.left];
        while let Some(expr) = stack.pop() {
            let inner = unwrap_parens(expr);
            match inner {
                Expression::LogicalExpression(log) if log.operator == chain_op => {
                    self.visited_logicals.insert(span_key(log.span));
                    stack.push(&log.right);
                    stack.push(&log.left);
                }
                Expression::BinaryExpression(bin) if matches_chain_cmp(chain_op, bin.operator) => {
                    if let Some((target, val, _)) = extract_str_cmp(bin) {
                        candidates.push((target, val));
                    }
                }
                _ => {}
            }
        }
    }

    fn record_target_clusters(&mut self, candidates: &[(&Expression<'a>, String)]) {
        if candidates.len() < 2 {
            return;
        }
        let spans = self
            .special_spans
            .get_or_insert_with(|| collect_special_spans(self.program));
        let mut by_target: FxHashMap<String, BTreeSet<&str>> = FxHashMap::default();
        for (target, val) in candidates {
            let Some(key) = normalize_target(target, self.source, spans) else {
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
}

fn span_key(span: oxc_span::Span) -> (u32, u32) {
    (span.start, span.end)
}

fn is_eq_op(op: BinaryOperator) -> bool {
    matches!(
        op,
        BinaryOperator::StrictEquality
            | BinaryOperator::StrictInequality
            | BinaryOperator::Equality
            | BinaryOperator::Inequality
    )
}

fn matches_chain_cmp(chain_op: LogicalOperator, op: BinaryOperator) -> bool {
    match chain_op {
        LogicalOperator::Or => {
            matches!(
                op,
                BinaryOperator::StrictEquality | BinaryOperator::Equality
            )
        }
        LogicalOperator::And => matches!(
            op,
            BinaryOperator::StrictInequality | BinaryOperator::Inequality
        ),
        LogicalOperator::Coalesce => false,
    }
}

fn unwrap_parens<'b, 'a>(mut expr: &'b Expression<'a>) -> &'b Expression<'a> {
    while let Expression::ParenthesizedExpression(paren) = expr {
        expr = &paren.expression;
    }
    expr
}

fn is_typeof_expr(expr: &Expression<'_>) -> bool {
    matches!(
        unwrap_parens(expr),
        Expression::UnaryExpression(un) if un.operator == UnaryOperator::Typeof
    )
}

fn is_string_literal_expr(expr: &Expression<'_>) -> bool {
    match unwrap_parens(expr) {
        Expression::StringLiteral(_) => true,
        Expression::TemplateLiteral(tpl) => tpl.expressions.is_empty() && tpl.quasis.len() == 1,
        _ => false,
    }
}

fn decode_eligible_string(expr: &Expression<'_>) -> Option<(String, u32)> {
    let inner = unwrap_parens(expr);
    let (decoded, start) = match inner {
        Expression::StringLiteral(lit) => (lit.value.as_str()?, lit.span.start),
        Expression::TemplateLiteral(tpl) if tpl.expressions.is_empty() && tpl.quasis.len() == 1 => {
            let cooked = tpl.quasis[0].value.cooked.as_ref()?.as_str()?;
            (cooked, tpl.span.start)
        }
        _ => return None,
    };
    if !is_domain_ident_token(decoded) {
        return None;
    }
    Some((decoded.to_string(), start))
}

fn extract_direct_eq_cmp<'b, 'a>(cond: &'b Expression<'a>) -> Option<(&'b Expression<'a>, String)> {
    let Expression::BinaryExpression(bin) = unwrap_parens(cond) else {
        return None;
    };
    if !is_eq_op(bin.operator) {
        return None;
    }
    let (target, val, _) = extract_str_cmp(bin)?;
    Some((target, val))
}

fn extract_str_cmp<'b, 'a>(
    bin: &'b BinaryExpression<'a>,
) -> Option<(&'b Expression<'a>, String, u32)> {
    let left_is_str = is_string_literal_expr(&bin.left);
    let right_is_str = is_string_literal_expr(&bin.right);
    if left_is_str == right_is_str {
        return None;
    }
    let (lit_expr, target_expr) = if right_is_str {
        (&bin.right, &bin.left)
    } else {
        (&bin.left, &bin.right)
    };
    if is_typeof_expr(target_expr) {
        return None;
    }
    let (val, start) = decode_eligible_string(lit_expr)?;
    Some((target_expr, val, start))
}

fn collect_special_spans(program: &Program<'_>) -> Vec<(usize, usize, SpecialSpanKind)> {
    struct SpanCollector {
        spans: Vec<(usize, usize, SpecialSpanKind)>,
    }
    impl<'a> Visit<'a> for SpanCollector {
        fn visit_string_literal(&mut self, it: &StringLiteral<'a>) {
            self.push(it.span);
        }
        fn visit_template_element(&mut self, it: &TemplateElement<'a>) {
            self.push(it.span);
        }
        fn visit_reg_exp_literal(&mut self, it: &RegExpLiteral<'a>) {
            self.push(it.span);
        }
        fn visit_numeric_literal(&mut self, it: &NumericLiteral<'a>) {
            self.push(it.span);
        }
        fn visit_big_int_literal(&mut self, it: &BigIntLiteral<'a>) {
            self.push(it.span);
        }
    }
    impl SpanCollector {
        fn push(&mut self, span: oxc_span::Span) {
            if span.start < span.end {
                self.spans.push((
                    span.start as usize,
                    span.end as usize,
                    SpecialSpanKind::Literal,
                ));
            }
        }
    }

    let mut collector = SpanCollector {
        spans: program
            .comments
            .iter()
            .filter(|c| c.span.start < c.span.end)
            .map(|c| {
                (
                    c.span.start as usize,
                    c.span.end as usize,
                    SpecialSpanKind::Comment,
                )
            })
            .collect(),
    };
    collector.visit_program(program);
    collector
        .spans
        .sort_unstable_by_key(|&(start, end, _)| (start, end));
    collector.spans
}

/// Normalizes any target expression by stripping outer parentheses, skipping parsed comments,
/// preserving atomic literals verbatim (e.g. `m["a b"]`, `m["a  b"]`, and `m["a\x20b"]` remain
/// distinct), and emitting canonical code tokens in order (preserving nested grouping parentheses,
/// optional chaining, type annotations, and arbitrarily deep expressions).
fn normalize_target(
    expr: &Expression<'_>,
    source: &str,
    special_spans: &[(usize, usize, SpecialSpanKind)],
) -> Option<String> {
    let inner = unwrap_parens(expr);
    let span = inner.span();
    let start = span.start as usize;
    let end = span.end as usize;
    if start >= end || end > source.len() {
        return None;
    }
    let mut out = String::new();
    let mut cursor = start;
    let idx = special_spans.partition_point(|&(_, s_end, _)| s_end <= start);
    for &(s_start, s_end, kind) in &special_spans[idx..] {
        if s_start >= end {
            break;
        }
        if s_start > cursor {
            emit_code_tokens(&source[cursor..s_start], &mut out);
        }
        let lit_start = s_start.max(cursor);
        let lit_end = s_end.min(end);
        if kind == SpecialSpanKind::Literal && lit_start < lit_end {
            let raw = &source[lit_start..lit_end];
            push_delim(&mut out);
            let _ = write!(out, "L{}:{raw}", raw.len());
        }
        if lit_end > cursor {
            cursor = lit_end;
        }
    }
    if cursor < end {
        emit_code_tokens(&source[cursor..end], &mut out);
    }
    if out.is_empty() { None } else { Some(out) }
}

const MULTI_CHAR_OPS: &[&str] = &[
    ">>>=", "===", "!==", ">>>", "<<=", ">>=", "**=", "&&=", "||=", "??=", "...", "??", "&&", "||",
    "++", "--", "**", "<<", ">>", "<=", ">=", "==", "!=", "=>", "+=", "-=", "*=", "/=", "%=", "&=",
    "|=", "^=",
];

fn emit_code_tokens(segment: &str, out: &mut String) {
    let bytes = segment.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        let rest = &segment[i..];
        let Some(ch) = rest.chars().next() else {
            break;
        };
        if ch.is_whitespace() {
            i += ch.len_utf8();
            continue;
        }
        if is_ident_char(ch) {
            let start = i;
            i += ch.len_utf8();
            while i < bytes.len() {
                let Some(next) = segment[i..].chars().next() else {
                    break;
                };
                if !is_ident_char(next) {
                    break;
                }
                i += next.len_utf8();
            }
            push_code_token(&segment[start..i], out);
            continue;
        }
        if let Some(op) = match_multi_char_op(rest) {
            push_code_token(op, out);
            i += op.len();
            continue;
        }
        push_code_token(&segment[i..i + ch.len_utf8()], out);
        i += ch.len_utf8();
    }
}

fn match_multi_char_op(rest: &str) -> Option<&'static str> {
    if rest.starts_with("?.") && !rest.as_bytes().get(2).is_some_and(u8::is_ascii_digit) {
        return Some("?.");
    }
    MULTI_CHAR_OPS
        .iter()
        .copied()
        .find(|op| rest.starts_with(op))
}

fn is_ident_char(ch: char) -> bool {
    ch.is_alphanumeric() || ch == '_' || ch == '$'
}

fn push_code_token(tok: &str, out: &mut String) {
    push_delim(out);
    out.push_str("T:");
    out.push_str(tok);
}

fn push_delim(out: &mut String) {
    if !out.is_empty() {
        out.push(' ');
    }
}
