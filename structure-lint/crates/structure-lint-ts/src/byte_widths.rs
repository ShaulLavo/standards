//! Byte-width literal detection for `magic-byte-width`.
//!
//! An element conversion (`offset / 4`, `index * 8`, `addr >>> 2`) hard-codes the byte size of an
//! element. The walk descends only through `+`/`-`, parentheses, TS casts, conditional arms and
//! `Math.ceil`/`Math.floor`/`Math.trunc` arguments, so the literal has to feed the index or size
//! directly; the caller decides which expressions are index or size contexts.

use crate::extract::unwrap_ts_expr;
use crate::magic_numbers::is_unbound_ident;
use oxc_ast::ast::*;
use oxc_semantic::Semantic;
use oxc_span::{GetSpan, Span};

const WIDTH_SELECT_ARMS: [f64; 2] = [4.0, 8.0];
const ELEMENT_WIDTHS: &[u64] = &[2, 4, 8];
const MIN_WIDTH_SHIFT: u64 = 1;
const MAX_WIDTH_SHIFT: u64 = 3;
const ROUNDING_MATH_FNS: &[&str] = &["ceil", "floor", "trunc"];
const BYTE_SIZE_NAME_SUFFIXES: &[&str] = &["BYTES", "Bytes", "bytes", "byteLength"];

/// Pushes the span of every byte-width literal that scales `expr` between bytes and elements.
pub(crate) fn collect_width_operands(
    expr: &Expression<'_>,
    semantic: &Semantic<'_>,
    out: &mut Vec<Span>,
) {
    match unwrap_ts_expr(expr) {
        Expression::BinaryExpression(bin) => collect_from_binary(bin, semantic, out),
        Expression::ConditionalExpression(cond) => {
            collect_width_operands(&cond.consequent, semantic, out);
            collect_width_operands(&cond.alternate, semantic, out);
        }
        Expression::CallExpression(call) if is_rounding_math_call(call, semantic) => {
            for arg in &call.arguments {
                if let Some(arg) = arg.as_expression() {
                    collect_width_operands(arg, semantic, out);
                }
            }
        }
        _ => {}
    }
}

fn collect_from_binary(bin: &BinaryExpression<'_>, semantic: &Semantic<'_>, out: &mut Vec<Span>) {
    let op = bin.operator;
    if matches!(op, BinaryOperator::Addition | BinaryOperator::Subtraction) {
        collect_width_operands(&bin.left, semantic, out);
        collect_width_operands(&bin.right, semantic, out);
        return;
    }
    let Some(scale) = ScaleOp::from_operator(op) else {
        return;
    };
    collect_scale_operand(&bin.right, &bin.left, scale, semantic, out);
    if scale == ScaleOp::Shift {
        collect_width_operands(&bin.left, semantic, out);
        return;
    }
    collect_scale_operand(&bin.left, &bin.right, scale, semantic, out);
}

fn collect_scale_operand(
    operand: &Expression<'_>,
    other: &Expression<'_>,
    scale: ScaleOp,
    semantic: &Semantic<'_>,
    out: &mut Vec<Span>,
) {
    if is_width_operand(operand, other, scale) {
        out.push(unwrap_ts_expr(operand).span());
        return;
    }
    collect_width_operands(operand, semantic, out);
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ScaleOp {
    Multiply,
    Divide,
    Shift,
}

impl ScaleOp {
    fn from_operator(op: BinaryOperator) -> Option<Self> {
        match op {
            BinaryOperator::Multiplication => Some(Self::Multiply),
            BinaryOperator::Division => Some(Self::Divide),
            BinaryOperator::ShiftLeft
            | BinaryOperator::ShiftRight
            | BinaryOperator::ShiftRightZeroFill => Some(Self::Shift),
            _ => None,
        }
    }
}

fn is_width_operand(operand: &Expression<'_>, other: &Expression<'_>, scale: ScaleOp) -> bool {
    let Some(value) = small_uint_literal(operand) else {
        return false;
    };
    match scale {
        ScaleOp::Shift => (MIN_WIDTH_SHIFT..=MAX_WIDTH_SHIFT).contains(&value),
        ScaleOp::Divide => ELEMENT_WIDTHS.contains(&value),
        ScaleOp::Multiply => ELEMENT_WIDTHS.contains(&value) && !is_byte_count(other),
    }
}

/// A literal or a `*BYTES`-style name on the other side of `*` makes the product a byte count
/// (`count * 4` stays flagged, `4 * WORD_BYTES` and `65 * 4` do not).
fn is_byte_count(expr: &Expression<'_>) -> bool {
    let name = match unwrap_ts_expr(expr) {
        Expression::NumericLiteral(_) => return true,
        Expression::Identifier(ident) => ident.name.as_str(),
        Expression::StaticMemberExpression(member) => member.property.name.as_str(),
        _ => return false,
    };
    BYTE_SIZE_NAME_SUFFIXES
        .iter()
        .any(|suffix| name.ends_with(suffix))
}

/// Number literals only: Atomics indexes, view offsets and lengths, and buffer sizes reject BigInt.
fn small_uint_literal(expr: &Expression<'_>) -> Option<u64> {
    let Expression::NumericLiteral(lit) = unwrap_ts_expr(expr) else {
        return None;
    };
    (lit.value.fract() == 0.0 && lit.value >= 0.0).then_some(lit.value as u64)
}

fn is_rounding_math_call(call: &CallExpression<'_>, semantic: &Semantic<'_>) -> bool {
    let Expression::StaticMemberExpression(member) = unwrap_ts_expr(&call.callee) else {
        return false;
    };
    let Expression::Identifier(object) = unwrap_ts_expr(&member.object) else {
        return false;
    };
    is_unbound_ident(object, "Math", semantic)
        && ROUNDING_MATH_FNS.contains(&member.property.name.as_str())
}

/// `width === 8 ? 8 : 4`-style selection between the two common element widths. It belongs to
/// `magic-byte-width` wherever it appears, so `magic-atomic-literal` skips its arms.
pub(crate) fn is_width_select(cond: &ConditionalExpression<'_>) -> bool {
    let (Expression::NumericLiteral(yes), Expression::NumericLiteral(no)) = (
        unwrap_ts_expr(&cond.consequent),
        unwrap_ts_expr(&cond.alternate),
    ) else {
        return false;
    };
    yes.value != no.value
        && WIDTH_SELECT_ARMS.contains(&yes.value)
        && WIDTH_SELECT_ARMS.contains(&no.value)
}
