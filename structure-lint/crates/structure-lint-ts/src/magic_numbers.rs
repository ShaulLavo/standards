use crate::byte_widths::{collect_width_operands, is_width_select};
use crate::extract::{LineIndex, unwrap_ts_expr};
use crate::string_domains::{is_eq_op, span_key};
use oxc_ast::ast::*;
use oxc_ast_visit::{Visit, walk};
use oxc_semantic::{Semantic, SymbolId};
use oxc_span::{GetSpan, Span};
use oxc_syntax::operator::UnaryOperator;
use rustc_hash::FxHashMap;
use std::collections::BTreeMap;

const ATOMICS_INDEX_ARG: usize = 1;
const ATOMICS_CANDIDATE_VALUE_ARGS: &[usize] = &[2, 3];
const ATOMICS_VALUE_ARG_2: &[usize] = &[2];
const ATOMICS_VALUE_ARGS_2_3: &[usize] = &[2, 3];
const VIEW_OFFSET_ARG: usize = 1;
const VIEW_LENGTH_ARG: usize = 2;
const STORAGE_SIZE_ARG: usize = 0;
const MAX_BUFFER_CTOR_ARGS: usize = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AtomicsMethod {
    Load,
    Store,
    Exchange,
    CompareExchange,
    Wait,
    WaitAsync,
    And,
    Or,
    Xor,
    Add,
    Sub,
    Notify,
}

impl AtomicsMethod {
    pub fn from_name(name: &str) -> Option<Self> {
        match name {
            "load" => Some(Self::Load),
            "store" => Some(Self::Store),
            "exchange" => Some(Self::Exchange),
            "compareExchange" => Some(Self::CompareExchange),
            "wait" => Some(Self::Wait),
            "waitAsync" => Some(Self::WaitAsync),
            "and" => Some(Self::And),
            "or" => Some(Self::Or),
            "xor" => Some(Self::Xor),
            "add" => Some(Self::Add),
            "sub" => Some(Self::Sub),
            "notify" => Some(Self::Notify),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Load => "load",
            Self::Store => "store",
            Self::Exchange => "exchange",
            Self::CompareExchange => "compareExchange",
            Self::Wait => "wait",
            Self::WaitAsync => "waitAsync",
            Self::And => "and",
            Self::Or => "or",
            Self::Xor => "xor",
            Self::Add => "add",
            Self::Sub => "sub",
            Self::Notify => "notify",
        }
    }

    pub fn value_arg_positions(self) -> &'static [usize] {
        match self {
            Self::Store
            | Self::Exchange
            | Self::Wait
            | Self::WaitAsync
            | Self::And
            | Self::Or
            | Self::Xor => ATOMICS_VALUE_ARG_2,
            Self::CompareExchange => ATOMICS_VALUE_ARGS_2_3,
            Self::Load | Self::Add | Self::Sub | Self::Notify => &[],
        }
    }

    pub fn is_return_cmp_eligible(self) -> bool {
        matches!(self, Self::Load | Self::Exchange | Self::CompareExchange)
    }
}

/// A typed-array, `DataView` or `(Shared)ArrayBuffer` constructor whose byte-unit arguments
/// `magic-byte-width` inspects.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum BufferCtor {
    /// Typed arrays and `DataView`: `(buffer, byteOffset, length)`.
    View,
    /// `ArrayBuffer` and `SharedArrayBuffer`: `(byteLength)`.
    Storage,
}

impl BufferCtor {
    pub fn from_global_name(name: &str) -> Option<Self> {
        match name {
            "Int8Array" | "Uint8Array" | "Uint8ClampedArray" | "Int16Array" | "Uint16Array"
            | "Int32Array" | "Uint32Array" | "Float16Array" | "Float32Array" | "Float64Array"
            | "BigInt64Array" | "BigUint64Array" | "DataView" => Some(Self::View),
            "ArrayBuffer" | "SharedArrayBuffer" => Some(Self::Storage),
            _ => None,
        }
    }

    /// Names the constructor argument at `arg_index` when it is a byte offset, length or size.
    pub fn byte_arg_label(self, arg_index: usize) -> Option<&'static str> {
        match (self, arg_index) {
            (Self::View, VIEW_OFFSET_ARG) => Some("view byte offset"),
            (Self::View, VIEW_LENGTH_ARG) => Some("view length"),
            (Self::Storage, STORAGE_SIZE_ARG) => Some("buffer size"),
            _ => None,
        }
    }
}

/// A global intrinsic the magic-number rules recognize, directly or through a captured alias.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Intrinsic {
    Atomics(AtomicsMethod),
    Buffer(BufferCtor),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LocalIntrinsicAlias {
    Direct(Intrinsic),
    RootIdent(String),
    NamespaceMember { local_ns: String, member: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IntrinsicRef {
    Direct(Intrinsic),
    RootIdent(String),
    NamespaceMember { local_ns: String, member: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AtomicsSiteKind {
    ValueArg(usize),
    SlotIndex,
    ReturnCompare,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AtomicsCandidateSite {
    pub callee: IntrinsicRef,
    pub kind: AtomicsSiteKind,
    pub span: (u32, u32),
    pub line: u32,
    pub raw: String,
}

/// Where a `magic-byte-width` literal sits. Callee-bound contexts are confirmed against the
/// resolved intrinsic in the analyzer, exactly like `magic-atomic-literal` candidates.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ByteWidthContext {
    AtomicsIndex(IntrinsicRef),
    ConstructorArg {
        callee: IntrinsicRef,
        arg_index: usize,
    },
    WidthSelect,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ByteWidthCandidateSite {
    pub context: ByteWidthContext,
    pub span: (u32, u32),
    pub line: u32,
    pub raw: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NumericBranchSite {
    pub line: u32,
    pub raw: String,
    pub context: &'static str,
}

#[derive(Debug, Clone, Default)]
pub struct TsMagicNumberFacts {
    pub root_aliases: FxHashMap<String, LocalIntrinsicAlias>,
    pub atomic_candidates: Vec<AtomicsCandidateSite>,
    pub byte_width_candidates: Vec<ByteWidthCandidateSite>,
    pub branch_sites: BTreeMap<(u32, u32), NumericBranchSite>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub(crate) enum TsNumKey {
    Number(u64),
    BigInt { neg: bool, digits: String },
}

#[derive(Debug, Clone)]
pub(crate) struct ExtractedNum {
    pub(crate) key: TsNumKey,
    pub(crate) span: (u32, u32),
    pub(crate) line: u32,
    pub(crate) raw: String,
    pub(crate) is_zero: bool,
}

/// Extracts `magic-atomic-literal` alias facts and candidate sites (including runtime `enum`
/// member initializers) and packages them with the shared branch walker's `branch_sites`.
pub fn extract_atomics_facts(
    program: &Program<'_>,
    source: &str,
    lines: &LineIndex,
    semantic: &Semantic<'_>,
    branch_sites: BTreeMap<(u32, u32), NumericBranchSite>,
) -> TsMagicNumberFacts {
    let mut alias_collector = ConstAliasCollector {
        semantic,
        by_symbol: FxHashMap::default(),
        root_aliases: FxHashMap::default(),
    };
    alias_collector.visit_program(program);

    let mut visitor = AtomicsVisitor {
        source,
        lines,
        semantic,
        const_aliases: alias_collector.by_symbol,
        atomic_candidates: Vec::new(),
        byte_width_candidates: Vec::new(),
    };
    visitor.visit_program(program);

    TsMagicNumberFacts {
        root_aliases: alias_collector.root_aliases,
        atomic_candidates: visitor.atomic_candidates,
        byte_width_candidates: visitor.byte_width_candidates,
        branch_sites,
    }
}

struct ConstAliasCollector<'a, 's> {
    semantic: &'s Semantic<'a>,
    by_symbol: FxHashMap<SymbolId, LocalIntrinsicAlias>,
    root_aliases: FxHashMap<String, LocalIntrinsicAlias>,
}

impl<'a> Visit<'a> for ConstAliasCollector<'a, '_> {
    fn visit_variable_declaration(&mut self, decl: &VariableDeclaration<'a>) {
        if decl.kind == VariableDeclarationKind::Const {
            for declarator in &decl.declarations {
                self.record_const_declarator(declarator);
            }
        }
        walk::walk_variable_declaration(self, decl);
    }
}

impl<'a> ConstAliasCollector<'a, '_> {
    fn record_const_declarator(&mut self, declarator: &VariableDeclarator<'a>) {
        let Some(init) = &declarator.init else {
            return;
        };
        match &declarator.id {
            BindingPattern::BindingIdentifier(ident) => {
                let Some(alias) = self.resolve_alias_expr(init) else {
                    return;
                };
                self.insert_alias(ident, alias);
            }
            BindingPattern::ObjectPattern(obj) => {
                if !is_unbound_atomics_expr(init, self.semantic) {
                    return;
                }
                for prop in &obj.properties {
                    let key_name = match &prop.key {
                        PropertyKey::StaticIdentifier(id) => Some(id.name.as_str()),
                        PropertyKey::StringLiteral(lit) => lit.value.as_str(),
                        _ => None,
                    };
                    let Some(method) = key_name.and_then(AtomicsMethod::from_name) else {
                        continue;
                    };
                    if let BindingPattern::BindingIdentifier(ident) = &prop.value {
                        self.insert_alias(
                            ident,
                            LocalIntrinsicAlias::Direct(Intrinsic::Atomics(method)),
                        );
                    }
                }
            }
            _ => {}
        }
    }

    fn insert_alias(&mut self, ident: &BindingIdentifier<'a>, alias: LocalIntrinsicAlias) {
        let Some(sym_id) = ident.symbol_id.get() else {
            return;
        };
        let scoping = self.semantic.scoping();
        if scoping.symbol_scope_id(sym_id) == scoping.root_scope_id() {
            self.root_aliases
                .insert(ident.name.to_string(), alias.clone());
        }
        self.by_symbol.insert(sym_id, alias);
    }

    fn resolve_alias_expr(&self, expr: &Expression<'a>) -> Option<LocalIntrinsicAlias> {
        let inner = unwrap_ts_expr(expr);
        if let Some(intrinsic) = direct_intrinsic(inner, self.semantic) {
            return Some(LocalIntrinsicAlias::Direct(intrinsic));
        }
        let scoping = self.semantic.scoping();
        match inner {
            Expression::Identifier(ident) => {
                let sym_id = scoping.get_reference(ident.reference_id()).symbol_id()?;
                if let Some(existing) = self.by_symbol.get(&sym_id) {
                    return Some(existing.clone());
                }
                if scoping.symbol_scope_id(sym_id) == scoping.root_scope_id() {
                    return Some(LocalIntrinsicAlias::RootIdent(ident.name.to_string()));
                }
                None
            }
            Expression::StaticMemberExpression(member) => {
                let Expression::Identifier(ns_ident) = unwrap_ts_expr(&member.object) else {
                    return None;
                };
                let sym_id = scoping.get_reference(ns_ident.reference_id()).symbol_id()?;
                if scoping.symbol_scope_id(sym_id) != scoping.root_scope_id() {
                    return None;
                }
                Some(LocalIntrinsicAlias::NamespaceMember {
                    local_ns: ns_ident.name.to_string(),
                    member: member.property.name.to_string(),
                })
            }
            _ => None,
        }
    }
}

struct AtomicsVisitor<'a, 's> {
    source: &'a str,
    lines: &'a LineIndex,
    semantic: &'s Semantic<'a>,
    const_aliases: FxHashMap<SymbolId, LocalIntrinsicAlias>,
    atomic_candidates: Vec<AtomicsCandidateSite>,
    byte_width_candidates: Vec<ByteWidthCandidateSite>,
}

impl<'a> Visit<'a> for AtomicsVisitor<'a, '_> {
    fn visit_import_declaration(&mut self, _it: &ImportDeclaration<'a>) {}
    fn visit_export_named_declaration(&mut self, _it: &ExportNamedDeclaration<'a>) {}
    fn visit_export_from_declaration(&mut self, _it: &ExportFromDeclaration<'a>) {}
    fn visit_export_all_declaration(&mut self, _it: &ExportAllDeclaration<'a>) {}
    fn visit_ts_type_alias_declaration(&mut self, _it: &TSTypeAliasDeclaration<'a>) {}
    fn visit_ts_interface_declaration(&mut self, _it: &TSInterfaceDeclaration<'a>) {}
    fn visit_ts_type_annotation(&mut self, _it: &TSTypeAnnotation<'a>) {}

    fn visit_ts_enum_declaration(&mut self, it: &TSEnumDeclaration<'a>) {
        if it.declare {
            return;
        }
        walk::walk_ts_enum_declaration(self, it);
    }

    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if let Some(callee) = self.resolve_intrinsic_ref(&call.callee) {
            self.inspect_atomics_call(call, &callee);
        }
        walk::walk_call_expression(self, call);
    }

    fn visit_new_expression(&mut self, new_expr: &NewExpression<'a>) {
        if let Some(callee) = self.resolve_intrinsic_ref(&new_expr.callee) {
            self.inspect_buffer_ctor(new_expr, &callee);
        }
        walk::walk_new_expression(self, new_expr);
    }

    fn visit_conditional_expression(&mut self, cond: &ConditionalExpression<'a>) {
        if is_width_select(cond) {
            self.push_byte_width(ByteWidthContext::WidthSelect, cond.span);
        }
        walk::walk_conditional_expression(self, cond);
    }

    fn visit_binary_expression(&mut self, bin: &BinaryExpression<'a>) {
        if is_eq_op(bin.operator) {
            self.inspect_atomics_return_cmp(bin);
        }
        walk::walk_binary_expression(self, bin);
    }
}

impl<'a> AtomicsVisitor<'a, '_> {
    fn resolve_intrinsic_ref(&self, callee: &Expression<'a>) -> Option<IntrinsicRef> {
        let callee = unwrap_ts_expr(callee);
        if let Some(intrinsic) = direct_intrinsic(callee, self.semantic) {
            return Some(IntrinsicRef::Direct(intrinsic));
        }
        let scoping = self.semantic.scoping();
        match callee {
            Expression::Identifier(ident) => {
                let sym_id = scoping.get_reference(ident.reference_id()).symbol_id()?;
                if let Some(alias) = self.const_aliases.get(&sym_id) {
                    return Some(alias_to_callee_ref(alias));
                }
                if scoping.symbol_scope_id(sym_id) == scoping.root_scope_id() {
                    return Some(IntrinsicRef::RootIdent(ident.name.to_string()));
                }
                None
            }
            Expression::StaticMemberExpression(member) => {
                let Expression::Identifier(ns_ident) = unwrap_ts_expr(&member.object) else {
                    return None;
                };
                let sym_id = scoping.get_reference(ns_ident.reference_id()).symbol_id()?;
                if scoping.symbol_scope_id(sym_id) != scoping.root_scope_id() {
                    return None;
                }
                Some(IntrinsicRef::NamespaceMember {
                    local_ns: ns_ident.name.to_string(),
                    member: member.property.name.to_string(),
                })
            }
            _ => None,
        }
    }

    fn inspect_atomics_call(&mut self, call: &CallExpression<'a>, callee: &IntrinsicRef) {
        if matches!(callee, IntrinsicRef::Direct(Intrinsic::Buffer(_))) {
            return;
        }
        let safe_len = call
            .arguments
            .iter()
            .position(|arg| matches!(arg, Argument::SpreadElement(_)))
            .unwrap_or(call.arguments.len());

        if ATOMICS_INDEX_ARG < safe_len
            && let Some(expr) = call.arguments[ATOMICS_INDEX_ARG].as_expression()
        {
            self.collect_byte_widths(expr, ByteWidthContext::AtomicsIndex(callee.clone()));
            let mut leaves = Vec::new();
            collect_index_leaves(expr, self.source, self.lines, &mut leaves);
            for leaf in leaves {
                if !leaf.is_zero {
                    self.atomic_candidates.push(AtomicsCandidateSite {
                        callee: callee.clone(),
                        kind: AtomicsSiteKind::SlotIndex,
                        span: leaf.span,
                        line: leaf.line,
                        raw: leaf.raw,
                    });
                }
            }
        }

        let value_positions = match callee {
            IntrinsicRef::Direct(Intrinsic::Atomics(method)) => method.value_arg_positions(),
            IntrinsicRef::Direct(Intrinsic::Buffer(_)) => return,
            IntrinsicRef::RootIdent(_) | IntrinsicRef::NamespaceMember { .. } => {
                ATOMICS_CANDIDATE_VALUE_ARGS
            }
        };
        for &arg_index in value_positions {
            if arg_index >= safe_len {
                continue;
            }
            let Some(expr) = call.arguments[arg_index].as_expression() else {
                continue;
            };
            let mut leaves = Vec::new();
            collect_numeric_leaves(expr, self.source, self.lines, &mut leaves);
            for leaf in leaves {
                self.atomic_candidates.push(AtomicsCandidateSite {
                    callee: callee.clone(),
                    kind: AtomicsSiteKind::ValueArg(arg_index),
                    span: leaf.span,
                    line: leaf.line,
                    raw: leaf.raw,
                });
            }
        }
    }

    fn inspect_atomics_return_cmp(&mut self, bin: &BinaryExpression<'a>) {
        if let Some(callee) = self.resolve_call_operand(&bin.left)
            && let Some(num) = extract_numeric_lit(&bin.right, self.source, self.lines)
        {
            self.atomic_candidates.push(AtomicsCandidateSite {
                callee,
                kind: AtomicsSiteKind::ReturnCompare,
                span: num.span,
                line: num.line,
                raw: num.raw,
            });
            return;
        }
        if let Some(callee) = self.resolve_call_operand(&bin.right)
            && let Some(num) = extract_numeric_lit(&bin.left, self.source, self.lines)
        {
            self.atomic_candidates.push(AtomicsCandidateSite {
                callee,
                kind: AtomicsSiteKind::ReturnCompare,
                span: num.span,
                line: num.line,
                raw: num.raw,
            });
        }
    }

    fn resolve_call_operand(&self, expr: &Expression<'a>) -> Option<IntrinsicRef> {
        let Expression::CallExpression(call) = unwrap_ts_expr(expr) else {
            return None;
        };
        let callee = self.resolve_intrinsic_ref(&call.callee)?;
        match callee {
            IntrinsicRef::Direct(Intrinsic::Atomics(method))
                if !method.is_return_cmp_eligible() =>
            {
                None
            }
            IntrinsicRef::Direct(Intrinsic::Buffer(_)) => None,
            _ => Some(callee),
        }
    }

    fn inspect_buffer_ctor(&mut self, new_expr: &NewExpression<'a>, callee: &IntrinsicRef) {
        if matches!(callee, IntrinsicRef::Direct(Intrinsic::Atomics(_))) {
            return;
        }
        for (arg_index, arg) in new_expr
            .arguments
            .iter()
            .enumerate()
            .take(MAX_BUFFER_CTOR_ARGS)
        {
            let Some(expr) = arg.as_expression() else {
                return;
            };
            let context = ByteWidthContext::ConstructorArg {
                callee: callee.clone(),
                arg_index,
            };
            self.collect_byte_widths(expr, context);
        }
    }

    fn collect_byte_widths(&mut self, expr: &Expression<'a>, context: ByteWidthContext) {
        let mut spans = Vec::new();
        collect_width_operands(expr, self.semantic, &mut spans);
        for span in spans {
            self.push_byte_width(context.clone(), span);
        }
    }

    fn push_byte_width(&mut self, context: ByteWidthContext, span: Span) {
        let raw = self
            .source
            .get(span.start as usize..span.end as usize)
            .unwrap_or_default()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        self.byte_width_candidates.push(ByteWidthCandidateSite {
            context,
            span: span_key(span),
            line: self.lines.line_of(span.start),
            raw,
        });
    }
}

fn alias_to_callee_ref(alias: &LocalIntrinsicAlias) -> IntrinsicRef {
    match alias {
        LocalIntrinsicAlias::Direct(intrinsic) => IntrinsicRef::Direct(*intrinsic),
        LocalIntrinsicAlias::RootIdent(name) => IntrinsicRef::RootIdent(name.clone()),
        LocalIntrinsicAlias::NamespaceMember { local_ns, member } => {
            IntrinsicRef::NamespaceMember {
                local_ns: local_ns.clone(),
                member: member.clone(),
            }
        }
    }
}

pub(crate) fn is_unbound_ident(
    ident: &IdentifierReference<'_>,
    name: &str,
    semantic: &Semantic<'_>,
) -> bool {
    if ident.name.as_str() != name {
        return false;
    }
    semantic
        .scoping()
        .get_reference(ident.reference_id())
        .symbol_id()
        .is_none()
}

fn is_unbound_atomics_expr(expr: &Expression<'_>, semantic: &Semantic<'_>) -> bool {
    match unwrap_ts_expr(expr) {
        Expression::Identifier(ident) => is_unbound_ident(ident, "Atomics", semantic),
        Expression::StaticMemberExpression(member) => {
            member.property.name.as_str() == "Atomics"
                && matches!(
                    unwrap_ts_expr(&member.object),
                    Expression::Identifier(ident) if is_unbound_ident(ident, "globalThis", semantic)
                )
        }
        _ => false,
    }
}

fn direct_intrinsic(expr: &Expression<'_>, semantic: &Semantic<'_>) -> Option<Intrinsic> {
    if let Some(method) = direct_atomics_member(expr, semantic) {
        return Some(Intrinsic::Atomics(method));
    }
    direct_buffer_ctor(expr, semantic).map(Intrinsic::Buffer)
}

fn direct_buffer_ctor(expr: &Expression<'_>, semantic: &Semantic<'_>) -> Option<BufferCtor> {
    match unwrap_ts_expr(expr) {
        Expression::Identifier(ident) => {
            let ctor = BufferCtor::from_global_name(ident.name.as_str())?;
            is_unbound_ident(ident, ident.name.as_str(), semantic).then_some(ctor)
        }
        Expression::StaticMemberExpression(member) => {
            let is_global_this = matches!(
                unwrap_ts_expr(&member.object),
                Expression::Identifier(ident) if is_unbound_ident(ident, "globalThis", semantic)
            );
            if !is_global_this {
                return None;
            }
            BufferCtor::from_global_name(member.property.name.as_str())
        }
        _ => None,
    }
}

fn direct_atomics_member(expr: &Expression<'_>, semantic: &Semantic<'_>) -> Option<AtomicsMethod> {
    let Expression::StaticMemberExpression(member) = unwrap_ts_expr(expr) else {
        return None;
    };
    if !is_unbound_atomics_expr(&member.object, semantic) {
        return None;
    }
    AtomicsMethod::from_name(member.property.name.as_str())
}

fn collect_numeric_leaves(
    expr: &Expression<'_>,
    source: &str,
    lines: &LineIndex,
    out: &mut Vec<ExtractedNum>,
) {
    let inner = unwrap_ts_expr(expr);
    if let Expression::ConditionalExpression(cond) = inner {
        if is_width_select(cond) {
            return;
        }
        collect_numeric_leaves(&cond.consequent, source, lines, out);
        collect_numeric_leaves(&cond.alternate, source, lines, out);
        return;
    }
    if let Some(num) = extract_numeric_lit(inner, source, lines) {
        out.push(num);
    }
}

/// Leaves of an Atomics index: literals reached through conditional arms and `+`/`-` operands, so
/// the field index in `base + 1` counts like a bare `1`.
fn collect_index_leaves(
    expr: &Expression<'_>,
    source: &str,
    lines: &LineIndex,
    out: &mut Vec<ExtractedNum>,
) {
    let inner = unwrap_ts_expr(expr);
    if let Expression::BinaryExpression(bin) = inner
        && matches!(
            bin.operator,
            BinaryOperator::Addition | BinaryOperator::Subtraction
        )
    {
        collect_index_leaves(&bin.left, source, lines, out);
        collect_index_leaves(&bin.right, source, lines, out);
        return;
    }
    if let Expression::ConditionalExpression(cond) = inner {
        if is_width_select(cond) {
            return;
        }
        collect_index_leaves(&cond.consequent, source, lines, out);
        collect_index_leaves(&cond.alternate, source, lines, out);
        return;
    }
    if let Some(num) = extract_numeric_lit(inner, source, lines) {
        out.push(num);
    }
}

pub(crate) fn extract_numeric_lit(
    expr: &Expression<'_>,
    source: &str,
    lines: &LineIndex,
) -> Option<ExtractedNum> {
    let outer = unwrap_ts_expr(expr);
    let outer_span = outer.span();
    let mut cur = outer;
    let mut neg = false;
    while let Expression::UnaryExpression(un) = cur {
        match un.operator {
            UnaryOperator::UnaryNegation => neg = !neg,
            UnaryOperator::UnaryPlus => {}
            _ => return None,
        }
        cur = unwrap_ts_expr(&un.argument);
    }
    let (key, is_zero) = match cur {
        Expression::NumericLiteral(lit) => {
            let val = if neg { -lit.value } else { lit.value };
            if !val.is_finite() || val.fract() != 0.0 {
                return None;
            }
            let normalized = if val == 0.0 { 0.0_f64 } else { val };
            (TsNumKey::Number(normalized.to_bits()), normalized == 0.0)
        }
        Expression::BigIntLiteral(lit) => {
            let digits = lit.value.as_str();
            let is_zero = digits == "0";
            (
                TsNumKey::BigInt {
                    neg: neg && !is_zero,
                    digits: digits.to_string(),
                },
                is_zero,
            )
        }
        _ => return None,
    };
    let raw = source
        .get(outer_span.start as usize..outer_span.end as usize)
        .unwrap_or_default()
        .trim()
        .to_string();
    Some(ExtractedNum {
        key,
        span: span_key(outer_span),
        line: lines.line_of(outer_span.start),
        raw,
        is_zero,
    })
}
