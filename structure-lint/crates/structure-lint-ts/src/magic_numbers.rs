use crate::extract::LineIndex;
use crate::string_domains::{
    TargetBucket, is_eq_op, matches_chain_cmp, span_key, target_bucket, unwrap_parens,
};
use oxc_ast::ast::*;
use oxc_ast_visit::{Visit, walk};
use oxc_semantic::{Semantic, SymbolId};
use oxc_span::{ContentEq, GetSpan};
use oxc_syntax::operator::{LogicalOperator, UnaryOperator};
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::{BTreeMap, BTreeSet};

const MIN_BRANCH_DISTINCT_LITERALS: usize = 3;
const ATOMICS_INDEX_ARG: usize = 1;
const ATOMICS_CANDIDATE_VALUE_ARGS: &[usize] = &[2, 3];
const ATOMICS_VALUE_ARG_2: &[usize] = &[2];
const ATOMICS_VALUE_ARGS_2_3: &[usize] = &[2, 3];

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

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LocalAtomicsAlias {
    Direct(AtomicsMethod),
    RootIdent(String),
    NamespaceMember { local_ns: String, member: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AtomicsCalleeRef {
    Direct(AtomicsMethod),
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
    pub callee: AtomicsCalleeRef,
    pub kind: AtomicsSiteKind,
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
    pub root_aliases: FxHashMap<String, LocalAtomicsAlias>,
    /// Root-scope `const` aliases declared directly with `export const ...` (including destructuring).
    pub exported_const_aliases: FxHashSet<String>,
    pub atomic_candidates: Vec<AtomicsCandidateSite>,
    pub branch_sites: BTreeMap<(u32, u32), NumericBranchSite>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
enum TsNumKey {
    Number(u64),
    BigInt { neg: bool, digits: String },
}

#[derive(Debug, Clone)]
struct ExtractedNum {
    key: TsNumKey,
    span: (u32, u32),
    line: u32,
    raw: String,
    is_zero: bool,
}

/// Extracts candidate `magic-atomic-literal` sites, root-scope `Atomics` alias facts, and
/// `magic-numeric-branch` sites. Caller must run `StripOptimizerMetadata` on `program` first.
pub fn extract_magic_numbers(
    program: &Program<'_>,
    source: &str,
    lines: &LineIndex,
    semantic: &Semantic<'_>,
) -> TsMagicNumberFacts {
    let mut alias_collector = ConstAliasCollector {
        semantic,
        in_export_decl: false,
        by_symbol: FxHashMap::default(),
        root_aliases: FxHashMap::default(),
        exported_const_aliases: FxHashSet::default(),
    };
    alias_collector.visit_program(program);

    let mut visitor = MagicNumberVisitor {
        source,
        lines,
        semantic,
        const_aliases: alias_collector.by_symbol,
        facts: TsMagicNumberFacts {
            root_aliases: alias_collector.root_aliases,
            exported_const_aliases: alias_collector.exported_const_aliases,
            atomic_candidates: Vec::new(),
            branch_sites: BTreeMap::new(),
        },
        visited_logicals: FxHashSet::default(),
        visited_ifs: FxHashSet::default(),
    };
    visitor.visit_program(program);
    visitor.facts
}

struct ConstAliasCollector<'a, 's> {
    semantic: &'s Semantic<'a>,
    in_export_decl: bool,
    by_symbol: FxHashMap<SymbolId, LocalAtomicsAlias>,
    root_aliases: FxHashMap<String, LocalAtomicsAlias>,
    exported_const_aliases: FxHashSet<String>,
}

impl<'a> Visit<'a> for ConstAliasCollector<'a, '_> {
    fn visit_export_declaration(&mut self, exp: &ExportDeclaration<'a>) {
        let prev = self.in_export_decl;
        self.in_export_decl = true;
        walk::walk_export_declaration(self, exp);
        self.in_export_decl = prev;
    }

    fn visit_variable_declaration(&mut self, decl: &VariableDeclaration<'a>) {
        if decl.kind == VariableDeclarationKind::Const {
            for declarator in &decl.declarations {
                self.record_const_declarator(declarator);
            }
        }
        let prev = self.in_export_decl;
        self.in_export_decl = false;
        walk::walk_variable_declaration(self, decl);
        self.in_export_decl = prev;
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
                        self.insert_alias(ident, LocalAtomicsAlias::Direct(method));
                    }
                }
            }
            _ => {}
        }
    }

    fn insert_alias(&mut self, ident: &BindingIdentifier<'a>, alias: LocalAtomicsAlias) {
        let Some(sym_id) = ident.symbol_id.get() else {
            return;
        };
        let scoping = self.semantic.scoping();
        if scoping.symbol_scope_id(sym_id) == scoping.root_scope_id() {
            let name = ident.name.to_string();
            if self.in_export_decl {
                self.exported_const_aliases.insert(name.clone());
            }
            self.root_aliases.insert(name, alias.clone());
        }
        self.by_symbol.insert(sym_id, alias);
    }

    fn resolve_alias_expr(&self, expr: &Expression<'a>) -> Option<LocalAtomicsAlias> {
        let inner = unwrap_ts_expr(expr);
        if let Some(method) = direct_atomics_member(inner, self.semantic) {
            return Some(LocalAtomicsAlias::Direct(method));
        }
        let scoping = self.semantic.scoping();
        match inner {
            Expression::Identifier(ident) => {
                let sym_id = scoping.get_reference(ident.reference_id()).symbol_id()?;
                if let Some(existing) = self.by_symbol.get(&sym_id) {
                    return Some(existing.clone());
                }
                if scoping.symbol_scope_id(sym_id) == scoping.root_scope_id() {
                    return Some(LocalAtomicsAlias::RootIdent(ident.name.to_string()));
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
                Some(LocalAtomicsAlias::NamespaceMember {
                    local_ns: ns_ident.name.to_string(),
                    member: member.property.name.to_string(),
                })
            }
            _ => None,
        }
    }
}

struct MagicNumberVisitor<'a, 's> {
    source: &'a str,
    lines: &'a LineIndex,
    semantic: &'s Semantic<'a>,
    const_aliases: FxHashMap<SymbolId, LocalAtomicsAlias>,
    facts: TsMagicNumberFacts,
    visited_logicals: FxHashSet<(u32, u32)>,
    visited_ifs: FxHashSet<(u32, u32)>,
}

impl<'a> Visit<'a> for MagicNumberVisitor<'a, '_> {
    fn visit_import_declaration(&mut self, _it: &ImportDeclaration<'a>) {}
    fn visit_export_named_declaration(&mut self, _it: &ExportNamedDeclaration<'a>) {}
    fn visit_export_from_declaration(&mut self, _it: &ExportFromDeclaration<'a>) {}
    fn visit_export_all_declaration(&mut self, _it: &ExportAllDeclaration<'a>) {}
    fn visit_ts_type_alias_declaration(&mut self, _it: &TSTypeAliasDeclaration<'a>) {}
    fn visit_ts_interface_declaration(&mut self, _it: &TSInterfaceDeclaration<'a>) {}
    fn visit_ts_enum_declaration(&mut self, _it: &TSEnumDeclaration<'a>) {}
    fn visit_ts_type_annotation(&mut self, _it: &TSTypeAnnotation<'a>) {}

    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if let Some(callee) = self.resolve_atomics_callee(call) {
            self.inspect_atomics_call(call, &callee);
        }
        walk::walk_call_expression(self, call);
    }

    fn visit_binary_expression(&mut self, bin: &BinaryExpression<'a>) {
        if is_eq_op(bin.operator) {
            self.inspect_atomics_return_cmp(bin);
        }
        walk::walk_binary_expression(self, bin);
    }

    fn visit_switch_statement(&mut self, sw: &SwitchStatement<'a>) {
        self.visit_expression(&sw.discriminant);
        let mut distinct: BTreeSet<TsNumKey> = BTreeSet::new();
        let mut lits: Vec<ExtractedNum> = Vec::new();
        for case in &sw.cases {
            if let Some(test) = &case.test {
                if let Some(num) = extract_numeric_lit(test, self.source, self.lines) {
                    distinct.insert(num.key.clone());
                    lits.push(num);
                } else {
                    self.visit_expression(test);
                }
            }
            for stmt in &case.consequent {
                self.visit_statement(stmt);
            }
        }
        if distinct.len() >= MIN_BRANCH_DISTINCT_LITERALS {
            self.record_branch_sites(&lits, "switch");
        }
    }

    fn visit_if_statement(&mut self, stmt: &IfStatement<'a>) {
        if self.visited_ifs.insert(span_key(stmt.span)) {
            let mut candidates: Vec<(&Expression<'a>, ExtractedNum)> = Vec::new();
            let mut cur = Some(stmt);
            while let Some(if_stmt) = cur {
                self.visited_ifs.insert(span_key(if_stmt.span));
                if let Some(pair) = extract_direct_num_eq(&if_stmt.test, self.source, self.lines) {
                    candidates.push(pair);
                }
                cur = match &if_stmt.alternate {
                    Some(Statement::IfStatement(next)) => Some(next.as_ref()),
                    _ => None,
                };
            }
            self.record_target_clusters(&candidates, "if-else");
        }
        walk::walk_if_statement(self, stmt);
    }

    fn visit_logical_expression(&mut self, expr: &LogicalExpression<'a>) {
        if matches!(expr.operator, LogicalOperator::Or | LogicalOperator::And)
            && self.visited_logicals.insert(span_key(expr.span))
        {
            let mut candidates: Vec<(&Expression<'a>, ExtractedNum)> = Vec::new();
            self.collect_logical_chain(expr, expr.operator, &mut candidates);
            self.record_target_clusters(&candidates, "logical");
        }
        walk::walk_logical_expression(self, expr);
    }
}

impl<'a> MagicNumberVisitor<'a, '_> {
    fn resolve_atomics_callee(&self, call: &CallExpression<'a>) -> Option<AtomicsCalleeRef> {
        let callee = unwrap_ts_expr(&call.callee);
        if let Some(method) = direct_atomics_member(callee, self.semantic) {
            return Some(AtomicsCalleeRef::Direct(method));
        }
        let scoping = self.semantic.scoping();
        match callee {
            Expression::Identifier(ident) => {
                let sym_id = scoping.get_reference(ident.reference_id()).symbol_id()?;
                if let Some(alias) = self.const_aliases.get(&sym_id) {
                    return Some(alias_to_callee_ref(alias));
                }
                if scoping.symbol_scope_id(sym_id) == scoping.root_scope_id() {
                    return Some(AtomicsCalleeRef::RootIdent(ident.name.to_string()));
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
                Some(AtomicsCalleeRef::NamespaceMember {
                    local_ns: ns_ident.name.to_string(),
                    member: member.property.name.to_string(),
                })
            }
            _ => None,
        }
    }

    fn inspect_atomics_call(&mut self, call: &CallExpression<'a>, callee: &AtomicsCalleeRef) {
        let safe_len = call
            .arguments
            .iter()
            .position(|arg| matches!(arg, Argument::SpreadElement(_)))
            .unwrap_or(call.arguments.len());

        if ATOMICS_INDEX_ARG < safe_len
            && let Some(expr) = call.arguments[ATOMICS_INDEX_ARG].as_expression()
        {
            let mut leaves = Vec::new();
            collect_numeric_leaves(expr, self.source, self.lines, &mut leaves);
            for leaf in leaves {
                if !leaf.is_zero {
                    self.facts.atomic_candidates.push(AtomicsCandidateSite {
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
            AtomicsCalleeRef::Direct(method) => method.value_arg_positions(),
            AtomicsCalleeRef::RootIdent(_) | AtomicsCalleeRef::NamespaceMember { .. } => {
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
                self.facts.atomic_candidates.push(AtomicsCandidateSite {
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
            self.facts.atomic_candidates.push(AtomicsCandidateSite {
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
            self.facts.atomic_candidates.push(AtomicsCandidateSite {
                callee,
                kind: AtomicsSiteKind::ReturnCompare,
                span: num.span,
                line: num.line,
                raw: num.raw,
            });
        }
    }

    fn resolve_call_operand(&self, expr: &Expression<'a>) -> Option<AtomicsCalleeRef> {
        let Expression::CallExpression(call) = unwrap_ts_expr(expr) else {
            return None;
        };
        let callee = self.resolve_atomics_callee(call)?;
        if let AtomicsCalleeRef::Direct(method) = callee
            && !method.is_return_cmp_eligible()
        {
            return None;
        }
        Some(callee)
    }

    fn collect_logical_chain<'b>(
        &mut self,
        root: &'b LogicalExpression<'a>,
        chain_op: LogicalOperator,
        candidates: &mut Vec<(&'b Expression<'a>, ExtractedNum)>,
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
                    if let Some(pair) = extract_num_cmp(bin, self.source, self.lines) {
                        candidates.push(pair);
                    }
                }
                _ => {}
            }
        }
    }

    fn record_target_clusters<'b>(
        &mut self,
        candidates: &[(&'b Expression<'a>, ExtractedNum)],
        context: &'static str,
    ) {
        if candidates.len() < MIN_BRANCH_DISTINCT_LITERALS {
            return;
        }
        type Group<'b, 'a> = (&'b Expression<'a>, BTreeSet<TsNumKey>, Vec<ExtractedNum>);
        let mut buckets: FxHashMap<TargetBucket<'a>, Vec<Group<'b, 'a>>> = FxHashMap::default();
        for (target, num) in candidates {
            let expr = unwrap_parens(target);
            let group = buckets.entry(target_bucket(expr)).or_default();
            if let Some((_, keys, lits)) = group.iter_mut().find(|(rep, _, _)| rep.content_eq(expr))
            {
                keys.insert(num.key.clone());
                lits.push(num.clone());
                continue;
            }
            let mut keys = BTreeSet::new();
            keys.insert(num.key.clone());
            group.push((expr, keys, vec![num.clone()]));
        }
        for (_, keys, lits) in buckets.into_values().flatten() {
            if keys.len() >= MIN_BRANCH_DISTINCT_LITERALS {
                self.record_branch_sites(&lits, context);
            }
        }
    }

    fn record_branch_sites(&mut self, lits: &[ExtractedNum], context: &'static str) {
        for lit in lits {
            self.facts
                .branch_sites
                .entry(lit.span)
                .or_insert_with(|| NumericBranchSite {
                    line: lit.line,
                    raw: lit.raw.clone(),
                    context,
                });
        }
    }
}

fn alias_to_callee_ref(alias: &LocalAtomicsAlias) -> AtomicsCalleeRef {
    match alias {
        LocalAtomicsAlias::Direct(m) => AtomicsCalleeRef::Direct(*m),
        LocalAtomicsAlias::RootIdent(name) => AtomicsCalleeRef::RootIdent(name.clone()),
        LocalAtomicsAlias::NamespaceMember { local_ns, member } => {
            AtomicsCalleeRef::NamespaceMember {
                local_ns: local_ns.clone(),
                member: member.clone(),
            }
        }
    }
}

fn unwrap_ts_expr<'b, 'a>(mut expr: &'b Expression<'a>) -> &'b Expression<'a> {
    loop {
        match expr {
            Expression::ParenthesizedExpression(p) => expr = &p.expression,
            Expression::TSAsExpression(a) => expr = &a.expression,
            Expression::TSSatisfiesExpression(s) => expr = &s.expression,
            Expression::TSNonNullExpression(n) => expr = &n.expression,
            _ => return expr,
        }
    }
}

fn is_unbound_ident(ident: &IdentifierReference<'_>, name: &str, semantic: &Semantic<'_>) -> bool {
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
        collect_numeric_leaves(&cond.consequent, source, lines, out);
        collect_numeric_leaves(&cond.alternate, source, lines, out);
        return;
    }
    if let Some(num) = extract_numeric_lit(inner, source, lines) {
        out.push(num);
    }
}

fn extract_numeric_lit(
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

fn extract_direct_num_eq<'b, 'a>(
    cond: &'b Expression<'a>,
    source: &str,
    lines: &LineIndex,
) -> Option<(&'b Expression<'a>, ExtractedNum)> {
    let Expression::BinaryExpression(bin) = unwrap_parens(cond) else {
        return None;
    };
    if !is_eq_op(bin.operator) {
        return None;
    }
    extract_num_cmp(bin, source, lines)
}

fn extract_num_cmp<'b, 'a>(
    bin: &'b BinaryExpression<'a>,
    source: &str,
    lines: &LineIndex,
) -> Option<(&'b Expression<'a>, ExtractedNum)> {
    let left_num = extract_numeric_lit(&bin.left, source, lines);
    let right_num = extract_numeric_lit(&bin.right, source, lines);
    match (left_num, right_num) {
        (None, Some(num)) => Some((&bin.left, num)),
        (Some(num), None) => Some((&bin.right, num)),
        _ => None,
    }
}
