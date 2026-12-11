//! Operand counts of `&&`/`||` chains for `long-boolean-chain`.

use crate::extract::LineIndex;
use oxc_ast::ast::{Expression, LogicalExpression, LogicalOperator, Program};
use oxc_ast_visit::{Visit, walk};

/// One maximal `&&`/`||` expression: where it starts and how many operands it joins.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BooleanChainSite {
    pub line: u32,
    pub operands: u32,
}

/// Every maximal `&&`/`||` chain in `program`. Mixed `&&`/`||` and parentheses stay one chain;
/// `??`, conditionals, calls and nested functions end it, and a chain inside an operand counts on
/// its own.
pub fn collect_boolean_chains(program: &Program<'_>, lines: &LineIndex) -> Vec<BooleanChainSite> {
    let mut collector = ChainCollector {
        lines,
        sites: Vec::new(),
    };
    collector.visit_program(program);
    collector.sites
}

struct ChainCollector<'l> {
    lines: &'l LineIndex,
    sites: Vec<BooleanChainSite>,
}

impl<'a> Visit<'a> for ChainCollector<'_> {
    fn visit_logical_expression(&mut self, it: &LogicalExpression<'a>) {
        if !is_boolean_operator(it.operator) {
            walk::walk_logical_expression(self, it);
            return;
        }
        let mut operands = Vec::new();
        push_operands(&it.left, &mut operands);
        push_operands(&it.right, &mut operands);
        self.sites.push(BooleanChainSite {
            line: self.lines.line_of(it.span.start),
            operands: u32::try_from(operands.len()).expect("operand count fits in u32"),
        });
        for operand in operands {
            self.visit_expression(operand);
        }
    }
}

fn is_boolean_operator(operator: LogicalOperator) -> bool {
    matches!(operator, LogicalOperator::And | LogicalOperator::Or)
}

fn push_operands<'b, 'a>(expr: &'b Expression<'a>, out: &mut Vec<&'b Expression<'a>>) {
    match expr {
        Expression::ParenthesizedExpression(inner) => push_operands(&inner.expression, out),
        Expression::LogicalExpression(chain) if is_boolean_operator(chain.operator) => {
            push_operands(&chain.left, out);
            push_operands(&chain.right, out);
        }
        _ => out.push(expr),
    }
}
