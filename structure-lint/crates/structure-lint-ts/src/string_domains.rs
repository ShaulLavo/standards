use crate::extract::LineIndex;
use oxc_ast::ast::*;
use oxc_ast_visit::{Visit, walk};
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

struct DomainVisitor<'a> {
    lines: &'a LineIndex,
    facts: TsStringDomainFacts,
    visited_logicals: FxHashSet<u32>,
    visited_ifs: FxHashSet<u32>,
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
        if self.visited_ifs.insert(stmt.span.start) {
            let mut candidates: Vec<(&Expression<'a>, String)> = Vec::new();
            let mut cur = Some(stmt);
            while let Some(if_stmt) = cur {
                self.visited_ifs.insert(if_stmt.span.start);
                self.collect_if_condition_cmps(&if_stmt.test, &mut candidates);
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
            && self.visited_logicals.insert(expr.span.start)
        {
            let mut candidates: Vec<(&Expression<'a>, String)> = Vec::new();
            self.collect_logical_chain(expr, expr.operator, &mut candidates);
            self.record_target_clusters(&candidates);
        }
        walk::walk_logical_expression(self, expr);
    }
}

impl DomainVisitor<'_> {
    fn collect_if_condition_cmps<'b, 'a>(
        &mut self,
        cond: &'b Expression<'a>,
        out: &mut Vec<(&'b Expression<'a>, String)>,
    ) {
        let inner = unwrap_parens(cond);
        match inner {
            Expression::BinaryExpression(bin) if is_eq_op(bin.operator) => {
                if let Some((target, val, _)) = extract_str_cmp(bin) {
                    out.push((target, val));
                }
            }
            Expression::LogicalExpression(log) if log.operator == LogicalOperator::Or => {
                self.visited_logicals.insert(log.span.start);
                self.collect_logical_chain(log, LogicalOperator::Or, out);
            }
            _ => {}
        }
    }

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
                    self.visited_logicals.insert(log.span.start);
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

    fn record_target_clusters(&mut self, candidates: &[(&Expression<'_>, String)]) {
        if candidates.len() < 2 {
            return;
        }
        let mut by_target: FxHashMap<String, BTreeSet<&str>> = FxHashMap::default();
        for (target, val) in candidates {
            let Some(key) = normalize_target(target) else {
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

const MAX_TARGET_DEPTH: usize = 64;

/// Canonical structural key for a comparison target expression.
/// Ignores comments and formatting whitespace while preserving operator precedence,
/// optional chaining, call arity, and verbatim string/template literals.
fn normalize_target(expr: &Expression<'_>) -> Option<String> {
    let mut out = String::new();
    if !encode_expr(unwrap_parens(expr), &mut out, 0) || out.is_empty() {
        return None;
    }
    Some(out)
}

fn encode_expr(expr: &Expression<'_>, out: &mut String, depth: usize) -> bool {
    if depth > MAX_TARGET_DEPTH {
        return false;
    }
    match unwrap_parens(expr) {
        Expression::Identifier(id) => {
            let _ = write!(out, "id:{}", id.name);
            true
        }
        Expression::ThisExpression(_) => {
            out.push_str("this");
            true
        }
        Expression::Super(_) => {
            out.push_str("super");
            true
        }
        Expression::StringLiteral(lit) => {
            let Some(s) = lit.value.as_str() else {
                return false;
            };
            let _ = write!(out, "str:{}:{s}", s.len());
            true
        }
        Expression::NumericLiteral(num) => {
            let _ = write!(out, "num:{}", num.value.to_bits());
            true
        }
        Expression::BooleanLiteral(b) => {
            let _ = write!(out, "bool:{}", b.value);
            true
        }
        Expression::NullLiteral(_) => {
            out.push_str("null");
            true
        }
        Expression::BigIntLiteral(bi) => {
            let _ = write!(out, "bigint:{}", bi.value);
            true
        }
        Expression::TemplateLiteral(tpl) => encode_template(tpl, out, depth + 1),
        Expression::StaticMemberExpression(m) => {
            out.push_str(if m.optional { "(?. " } else { "(. " });
            if !encode_expr(&m.object, out, depth + 1) {
                return false;
            }
            let _ = write!(out, " {})", m.property.name);
            true
        }
        Expression::ComputedMemberExpression(m) => {
            out.push_str(if m.optional { "(?.[] " } else { "([] " });
            if !encode_expr(&m.object, out, depth + 1) {
                return false;
            }
            out.push(' ');
            if !encode_expr(&m.expression, out, depth + 1) {
                return false;
            }
            out.push(')');
            true
        }
        Expression::PrivateFieldExpression(m) => {
            out.push_str(if m.optional { "(?.# " } else { "(.# " });
            if !encode_expr(&m.object, out, depth + 1) {
                return false;
            }
            let _ = write!(out, " {})", m.field.name);
            true
        }
        Expression::ChainExpression(chain) => {
            out.push_str("(? ");
            if !encode_chain_element(&chain.expression, out, depth + 1) {
                return false;
            }
            out.push(')');
            true
        }
        Expression::CallExpression(call) => encode_call(call, out, depth + 1),
        Expression::NewExpression(ne) => encode_new(ne, out, depth + 1),
        Expression::BinaryExpression(bin) => {
            let _ = write!(out, "(bin {} ", bin.operator.as_str());
            if !encode_expr(&bin.left, out, depth + 1) {
                return false;
            }
            out.push(' ');
            if !encode_expr(&bin.right, out, depth + 1) {
                return false;
            }
            out.push(')');
            true
        }
        Expression::LogicalExpression(log) => {
            let _ = write!(out, "(log {} ", log.operator.as_str());
            if !encode_expr(&log.left, out, depth + 1) {
                return false;
            }
            out.push(' ');
            if !encode_expr(&log.right, out, depth + 1) {
                return false;
            }
            out.push(')');
            true
        }
        Expression::UnaryExpression(un) => {
            let _ = write!(out, "(un {} ", un.operator.as_str());
            if !encode_expr(&un.argument, out, depth + 1) {
                return false;
            }
            out.push(')');
            true
        }
        Expression::ConditionalExpression(cond) => {
            out.push_str("(cond ");
            if !encode_expr(&cond.test, out, depth + 1) {
                return false;
            }
            out.push(' ');
            if !encode_expr(&cond.consequent, out, depth + 1) {
                return false;
            }
            out.push(' ');
            if !encode_expr(&cond.alternate, out, depth + 1) {
                return false;
            }
            out.push(')');
            true
        }
        Expression::AwaitExpression(aw) => {
            out.push_str("(await ");
            if !encode_expr(&aw.argument, out, depth + 1) {
                return false;
            }
            out.push(')');
            true
        }
        Expression::TSNonNullExpression(nn) => {
            out.push_str("(! ");
            if !encode_expr(&nn.expression, out, depth + 1) {
                return false;
            }
            out.push(')');
            true
        }
        Expression::TSAsExpression(e) => {
            out.push_str("(as ");
            if !encode_expr(&e.expression, out, depth + 1) {
                return false;
            }
            out.push(')');
            true
        }
        Expression::TSSatisfiesExpression(e) => {
            out.push_str("(satisfies ");
            if !encode_expr(&e.expression, out, depth + 1) {
                return false;
            }
            out.push(')');
            true
        }
        Expression::TSTypeAssertion(e) => {
            out.push_str("(assert ");
            if !encode_expr(&e.expression, out, depth + 1) {
                return false;
            }
            out.push(')');
            true
        }
        _ => false,
    }
}

fn encode_chain_element(el: &ChainElement<'_>, out: &mut String, depth: usize) -> bool {
    match el {
        ChainElement::CallExpression(call) => encode_call(call, out, depth),
        ChainElement::TSNonNullExpression(nn) => {
            out.push_str("(! ");
            if !encode_expr(&nn.expression, out, depth + 1) {
                return false;
            }
            out.push(')');
            true
        }
        ChainElement::StaticMemberExpression(m) => {
            out.push_str(if m.optional { "(?. " } else { "(. " });
            if !encode_expr(&m.object, out, depth + 1) {
                return false;
            }
            let _ = write!(out, " {})", m.property.name);
            true
        }
        ChainElement::ComputedMemberExpression(m) => {
            out.push_str(if m.optional { "(?.[] " } else { "([] " });
            if !encode_expr(&m.object, out, depth + 1) {
                return false;
            }
            out.push(' ');
            if !encode_expr(&m.expression, out, depth + 1) {
                return false;
            }
            out.push(')');
            true
        }
        ChainElement::PrivateFieldExpression(m) => {
            out.push_str(if m.optional { "(?.# " } else { "(.# " });
            if !encode_expr(&m.object, out, depth + 1) {
                return false;
            }
            let _ = write!(out, " {})", m.field.name);
            true
        }
    }
}

fn encode_call(call: &CallExpression<'_>, out: &mut String, depth: usize) -> bool {
    out.push_str(if call.optional { "(?.call " } else { "(call " });
    if !encode_expr(&call.callee, out, depth + 1) {
        return false;
    }
    for arg in &call.arguments {
        out.push(' ');
        if !encode_argument(arg, out, depth + 1) {
            return false;
        }
    }
    out.push(')');
    true
}

fn encode_new(ne: &NewExpression<'_>, out: &mut String, depth: usize) -> bool {
    out.push_str("(new ");
    if !encode_expr(&ne.callee, out, depth + 1) {
        return false;
    }
    for arg in &ne.arguments {
        out.push(' ');
        if !encode_argument(arg, out, depth + 1) {
            return false;
        }
    }
    out.push(')');
    true
}

fn encode_argument(arg: &Argument<'_>, out: &mut String, depth: usize) -> bool {
    match arg {
        Argument::SpreadElement(sp) => {
            out.push_str("(... ");
            if !encode_expr(&sp.argument, out, depth + 1) {
                return false;
            }
            out.push(')');
            true
        }
        _ => arg
            .as_expression()
            .is_some_and(|expr| encode_expr(expr, out, depth)),
    }
}

fn encode_template(tpl: &TemplateLiteral<'_>, out: &mut String, depth: usize) -> bool {
    out.push_str("(tpl");
    for (idx, quasi) in tpl.quasis.iter().enumerate() {
        let text = quasi
            .value
            .cooked
            .as_ref()
            .and_then(|c| c.as_str())
            .unwrap_or(quasi.value.raw.as_str());
        let _ = write!(out, " q:{}:{text}", text.len());
        if let Some(expr) = tpl.expressions.get(idx) {
            out.push(' ');
            if !encode_expr(expr, out, depth + 1) {
                return false;
            }
        }
    }
    out.push(')');
    true
}
