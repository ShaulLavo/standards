use crate::string_domains::unwrap_parens;
use num_bigint::BigInt;
use std::collections::BTreeMap;
use tree_sitter::Node;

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
pub(crate) struct ExtractedGoInt {
    pub(crate) value: BigInt,
    pub(crate) span: (u32, u32),
    pub(crate) line: u32,
    pub(crate) raw: String,
}

pub(crate) fn extract_int_literal(node: Node<'_>, src: &[u8]) -> Option<ExtractedGoInt> {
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
        let huge = "1000000000000000000000000000000000000000000000";
        assert_eq!(
            parse_go_int_literal(huge, false).map(|v| v.to_string()),
            Some(huge.to_string())
        );
    }
}
