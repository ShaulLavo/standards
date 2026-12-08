use crate::extract::LineIndex;
use crate::magic_numbers::{ExtractedNum, NumericBranchSite, TsNumKey, extract_numeric_lit};
use oxc_ast::ast::*;
use oxc_ast_visit::{Visit, VisitMut, walk, walk_mut};
use oxc_span::ContentEq;
use oxc_syntax::operator::{BinaryOperator, LogicalOperator, UnaryOperator};
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::{BTreeMap, BTreeSet};
use std::mem::{Discriminant, discriminant};
use structure_lint_core::rules::is_domain_ident_token;

const MIN_STRING_CLUSTER_VALUES: usize = 2;
const MIN_NUMERIC_BRANCH_LITERALS: usize = 3;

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

/// Runs one shared branch traversal over `program` to extract both `scattered-string-domain`
/// facts and `magic-numeric-branch` sites. Caller must run `StripOptimizerMetadata` first.
pub fn extract_domain_branches(
    program: &Program<'_>,
    source: &str,
    lines: &LineIndex,
) -> (TsStringDomainFacts, BTreeMap<(u32, u32), NumericBranchSite>) {
    let mut visitor = BranchVisitor {
        source,
        lines,
        string_facts: TsStringDomainFacts::default(),
        branch_sites: BTreeMap::new(),
        visited_logicals: FxHashSet::default(),
        visited_ifs: FxHashSet::default(),
    };
    visitor.visit_program(program);
    (visitor.string_facts, visitor.branch_sites)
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

enum BranchCmp<'b, 'a> {
    String(&'b Expression<'a>, String),
    Numeric(&'b Expression<'a>, ExtractedNum),
}

struct BranchVisitor<'a> {
    source: &'a str,
    lines: &'a LineIndex,
    string_facts: TsStringDomainFacts,
    branch_sites: BTreeMap<(u32, u32), NumericBranchSite>,
    visited_logicals: FxHashSet<(u32, u32)>,
    visited_ifs: FxHashSet<(u32, u32)>,
}

impl<'a> Visit<'a> for BranchVisitor<'_> {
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
        let skip_str_cases = is_typeof_expr(&sw.discriminant);
        let mut str_distinct: BTreeSet<String> = BTreeSet::new();
        let mut num_distinct: BTreeSet<TsNumKey> = BTreeSet::new();
        let mut num_lits: Vec<ExtractedNum> = Vec::new();
        for case in &sw.cases {
            if let Some(test) = &case.test {
                self.classify_switch_case_test(
                    test,
                    skip_str_cases,
                    &mut str_distinct,
                    &mut num_distinct,
                    &mut num_lits,
                );
            }
            for stmt in &case.consequent {
                self.visit_statement(stmt);
            }
        }
        if str_distinct.len() >= MIN_STRING_CLUSTER_VALUES {
            self.string_facts.cluster_evidenced.extend(str_distinct);
        }
        if num_distinct.len() >= MIN_NUMERIC_BRANCH_LITERALS {
            self.record_numeric_sites(&num_lits, "switch");
        }
    }

    fn visit_if_statement(&mut self, stmt: &IfStatement<'a>) {
        if self.visited_ifs.insert(span_key(stmt.span)) {
            let mut str_cands: Vec<(&Expression<'a>, String)> = Vec::new();
            let mut num_cands: Vec<(&Expression<'a>, ExtractedNum)> = Vec::new();
            let mut cur = Some(stmt);
            while let Some(if_stmt) = cur {
                self.visited_ifs.insert(span_key(if_stmt.span));
                if let Some(cmp) = extract_direct_eq(&if_stmt.test, self.source, self.lines) {
                    push_branch_cmp(cmp, &mut str_cands, &mut num_cands);
                }
                cur = match &if_stmt.alternate {
                    Some(Statement::IfStatement(next)) => Some(next.as_ref()),
                    _ => None,
                };
            }
            self.record_string_clusters(&str_cands);
            self.record_numeric_clusters(&num_cands, "if-else");
        }
        walk::walk_if_statement(self, stmt);
    }

    fn visit_binary_expression(&mut self, bin: &BinaryExpression<'a>) {
        if is_eq_op(bin.operator)
            && let Some((_, val, start)) = extract_str_cmp(bin)
        {
            self.string_facts.discriminators.push(TsStringDisc {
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
            let mut str_cands: Vec<(&Expression<'a>, String)> = Vec::new();
            let mut num_cands: Vec<(&Expression<'a>, ExtractedNum)> = Vec::new();
            self.collect_logical_chain(expr, expr.operator, &mut str_cands, &mut num_cands);
            self.record_string_clusters(&str_cands);
            self.record_numeric_clusters(&num_cands, "logical");
        }
        walk::walk_logical_expression(self, expr);
    }
}

impl BranchVisitor<'_> {
    fn classify_switch_case_test<'a>(
        &mut self,
        test: &Expression<'a>,
        skip_str_cases: bool,
        str_distinct: &mut BTreeSet<String>,
        num_distinct: &mut BTreeSet<TsNumKey>,
        num_lits: &mut Vec<ExtractedNum>,
    ) {
        if !skip_str_cases && let Some((val, start)) = decode_eligible_string(test) {
            str_distinct.insert(val.clone());
            self.string_facts.discriminators.push(TsStringDisc {
                value: val,
                line: self.lines.line_of(start),
            });
            return;
        }
        if let Some(num) = extract_numeric_lit(test, self.source, self.lines) {
            num_distinct.insert(num.key.clone());
            num_lits.push(num);
            return;
        }
        self.visit_expression(test);
    }

    fn collect_logical_chain<'b, 'a>(
        &mut self,
        root: &'b LogicalExpression<'a>,
        chain_op: LogicalOperator,
        str_cands: &mut Vec<(&'b Expression<'a>, String)>,
        num_cands: &mut Vec<(&'b Expression<'a>, ExtractedNum)>,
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
                    if let Some(cmp) = extract_bin_cmp(bin, self.source, self.lines) {
                        push_branch_cmp(cmp, str_cands, num_cands);
                    }
                }
                _ => {}
            }
        }
    }

    fn record_string_clusters<'b, 'a>(&mut self, candidates: &[(&'b Expression<'a>, String)]) {
        if candidates.len() < MIN_STRING_CLUSTER_VALUES {
            return;
        }
        for items in group_by_target(candidates) {
            let distinct: BTreeSet<&str> = items.iter().map(|s| s.as_str()).collect();
            if distinct.len() >= MIN_STRING_CLUSTER_VALUES {
                self.string_facts
                    .cluster_evidenced
                    .extend(distinct.into_iter().map(str::to_string));
            }
        }
    }

    fn record_numeric_clusters<'b, 'a>(
        &mut self,
        candidates: &[(&'b Expression<'a>, ExtractedNum)],
        context: &'static str,
    ) {
        if candidates.len() < MIN_NUMERIC_BRANCH_LITERALS {
            return;
        }
        for items in group_by_target(candidates) {
            let distinct: BTreeSet<&TsNumKey> = items.iter().map(|n| &n.key).collect();
            if distinct.len() >= MIN_NUMERIC_BRANCH_LITERALS {
                self.record_numeric_sites(&items, context);
            }
        }
    }

    fn record_numeric_sites(&mut self, lits: &[ExtractedNum], context: &'static str) {
        for lit in lits {
            self.branch_sites
                .entry(lit.span)
                .or_insert_with(|| NumericBranchSite {
                    line: lit.line,
                    raw: lit.raw.clone(),
                    context,
                });
        }
    }
}

fn push_branch_cmp<'b, 'a>(
    cmp: BranchCmp<'b, 'a>,
    str_cands: &mut Vec<(&'b Expression<'a>, String)>,
    num_cands: &mut Vec<(&'b Expression<'a>, ExtractedNum)>,
) {
    match cmp {
        BranchCmp::String(target, val) => str_cands.push((target, val)),
        BranchCmp::Numeric(target, num) => num_cands.push((target, num)),
    }
}

/// Groups candidates by Oxc's structural AST equality (`ContentEq`) after unwrapping outer
/// parentheses, ignoring formatting/comments while preserving parser semantics.
fn group_by_target<'b, 'a, T: Clone>(candidates: &[(&'b Expression<'a>, T)]) -> Vec<Vec<T>> {
    let mut buckets: FxHashMap<TargetBucket<'a>, Vec<(&'b Expression<'a>, Vec<T>)>> =
        FxHashMap::default();
    for (target, item) in candidates {
        let expr = unwrap_parens(target);
        let group = buckets.entry(target_bucket(expr)).or_default();
        if let Some((_, items)) = group.iter_mut().find(|(rep, _)| rep.content_eq(expr)) {
            items.push(item.clone());
            continue;
        }
        group.push((expr, vec![item.clone()]));
    }
    buckets
        .into_values()
        .flatten()
        .map(|(_, items)| items)
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct TargetBucket<'a> {
    kind: Discriminant<Expression<'a>>,
    hint: Option<&'a str>,
}

fn target_bucket<'a>(expr: &Expression<'a>) -> TargetBucket<'a> {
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

fn extract_direct_eq<'b, 'a>(
    cond: &'b Expression<'a>,
    source: &str,
    lines: &LineIndex,
) -> Option<BranchCmp<'b, 'a>> {
    let Expression::BinaryExpression(bin) = unwrap_parens(cond) else {
        return None;
    };
    if !is_eq_op(bin.operator) {
        return None;
    }
    extract_bin_cmp(bin, source, lines)
}

fn extract_bin_cmp<'b, 'a>(
    bin: &'b BinaryExpression<'a>,
    source: &str,
    lines: &LineIndex,
) -> Option<BranchCmp<'b, 'a>> {
    if let Some((target, val, _)) = extract_str_cmp(bin) {
        return Some(BranchCmp::String(target, val));
    }
    let left_num = extract_numeric_lit(&bin.left, source, lines);
    let right_num = extract_numeric_lit(&bin.right, source, lines);
    match (left_num, right_num) {
        (None, Some(num)) => Some(BranchCmp::Numeric(&bin.left, num)),
        (Some(num), None) => Some(BranchCmp::Numeric(&bin.right, num)),
        _ => None,
    }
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
