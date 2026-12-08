use crate::extract::LineIndex;
use oxc_ast::ast::*;
use oxc_ast_visit::{Visit, VisitMut, walk, walk_mut};
use oxc_span::ContentEq;
use oxc_syntax::operator::{BinaryOperator, LogicalOperator, UnaryOperator};
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::BTreeSet;
use std::mem::{Discriminant, discriminant};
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

pub fn extract_string_domains(program: &Program<'_>, lines: &LineIndex) -> TsStringDomainFacts {
    let mut visitor = DomainVisitor {
        lines,
        facts: TsStringDomainFacts::default(),
        visited_logicals: FxHashSet::default(),
        visited_ifs: FxHashSet::default(),
    };
    visitor.visit_program(program);
    visitor.facts
}

/// Clears comment-derived and optimizer-only metadata (`pure`, `pife`) so `ContentEq` compares
/// pure AST structure without splitting identical targets on `/*#__PURE__*/` or `/*@__NO_SIDE_EFFECTS__*/`.
pub(crate) struct StripOptimizerMetadata;

impl<'a> VisitMut<'a> for StripOptimizerMetadata {
    fn visit_call_expression(&mut self, it: &mut CallExpression<'a>) {
        it.pure = false;
        walk_mut::walk_call_expression(self, it);
    }

    fn visit_new_expression(&mut self, it: &mut NewExpression<'a>) {
        it.pure = false;
        walk_mut::walk_new_expression(self, it);
    }

    fn visit_function(&mut self, it: &mut Function<'a>, flags: oxc_syntax::scope::ScopeFlags) {
        it.pure = false;
        it.pife = false;
        walk_mut::walk_function(self, it, flags);
    }

    fn visit_arrow_function_expression(&mut self, it: &mut ArrowFunctionExpression<'a>) {
        it.pure = false;
        it.pife = false;
        walk_mut::walk_arrow_function_expression(self, it);
    }
}

struct DomainVisitor<'a> {
    lines: &'a LineIndex,
    facts: TsStringDomainFacts,
    visited_logicals: FxHashSet<(u32, u32)>,
    visited_ifs: FxHashSet<(u32, u32)>,
}

impl<'a> Visit<'a> for DomainVisitor<'_> {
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
        if self.visited_ifs.insert(span_key(stmt.span)) {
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

impl DomainVisitor<'_> {
    fn collect_logical_chain<'b, 'a>(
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

    /// Groups candidates by Oxc's structural AST equality (`ContentEq`) after unwrapping outer
    /// parentheses, ignoring formatting/comments while preserving parser semantics (generic types,
    /// operator precedence, ASI, optional chaining, JSX text, and decoded literal values).
    fn record_target_clusters<'b, 'a>(&mut self, candidates: &[(&'b Expression<'a>, String)]) {
        if candidates.len() < 2 {
            return;
        }
        let mut buckets: FxHashMap<TargetBucket<'a>, Vec<(&'b Expression<'a>, BTreeSet<&str>)>> =
            FxHashMap::default();
        for (target, val) in candidates {
            let expr = unwrap_parens(target);
            let group = buckets.entry(target_bucket(expr)).or_default();
            if let Some((_, vals)) = group.iter_mut().find(|(rep, _)| rep.content_eq(expr)) {
                vals.insert(val.as_str());
                continue;
            }
            let mut vals = BTreeSet::new();
            vals.insert(val.as_str());
            group.push((expr, vals));
        }
        for (_, vals) in buckets.into_values().flatten() {
            if vals.len() >= 2 {
                self.facts
                    .cluster_evidenced
                    .extend(vals.into_iter().map(str::to_string));
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) struct TargetBucket<'a> {
    kind: Discriminant<Expression<'a>>,
    hint: Option<&'a str>,
}

pub(crate) fn target_bucket<'a>(expr: &Expression<'a>) -> TargetBucket<'a> {
    let hint = match expr {
        Expression::Identifier(id) => Some(id.name.as_str()),
        Expression::StaticMemberExpression(m) => Some(m.property.name.as_str()),
        Expression::PrivateFieldExpression(m) => Some(m.field.name.as_str()),
        _ => None,
    };
    TargetBucket {
        kind: discriminant(expr),
        hint,
    }
}

pub(crate) fn span_key(span: oxc_span::Span) -> (u32, u32) {
    (span.start, span.end)
}

pub(crate) fn is_eq_op(op: BinaryOperator) -> bool {
    matches!(
        op,
        BinaryOperator::StrictEquality
            | BinaryOperator::StrictInequality
            | BinaryOperator::Equality
            | BinaryOperator::Inequality
    )
}

pub(crate) fn matches_chain_cmp(chain_op: LogicalOperator, op: BinaryOperator) -> bool {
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

pub(crate) fn unwrap_parens<'b, 'a>(mut expr: &'b Expression<'a>) -> &'b Expression<'a> {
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
