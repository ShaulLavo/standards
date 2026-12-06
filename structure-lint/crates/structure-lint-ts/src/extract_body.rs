use crate::extract::{
    LineIndex, binding_ident_name, expr_ident_name, extract_primary_type_name, starts_uppercase,
    unwrap_ts_expr,
};
use crate::facts::*;
use oxc_ast::ast::*;
use oxc_ast_visit::{Visit, walk};
use oxc_semantic::Semantic;
use oxc_span::GetSpan;
use rustc_hash::FxHashMap;

const STATE_HOOKS: &[&str] = &["useState", "useReducer", "createSignal", "createStore"];
const EFFECT_HOOKS: &[&str] = &[
    "useEffect",
    "useLayoutEffect",
    "useInsertionEffect",
    "createEffect",
];
const MUTATORS: &[&str] = &[
    "push",
    "pop",
    "shift",
    "unshift",
    "splice",
    "sort",
    "reverse",
    "fill",
    "copyWithin",
    "set",
    "add",
    "delete",
    "clear",
];
const REACT_OWN_ATTR: &[&str] = &["key", "ref"];
const HTTP_VERBS: &[&str] = &["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
const FRAMEWORK_ENTRY: &[&str] = &[
    "loader",
    "action",
    "clientLoader",
    "clientAction",
    "meta",
    "links",
    "headers",
    "load",
    "handle",
    "generateMetadata",
    "generateStaticParams",
    "getServerSideProps",
    "getStaticProps",
    "getStaticPaths",
    "middleware",
];

pub fn is_callable_expr(expr: &Expression<'_>) -> bool {
    matches!(
        unwrap_ts_expr(expr),
        Expression::ArrowFunctionExpression(_)
            | Expression::FunctionExpression(_)
            | Expression::Identifier(_)
    )
}

pub fn unwrap_component_expr<'a>(expr: &'a Expression<'a>) -> Option<&'a Expression<'a>> {
    let mut cur = expr;
    for _ in 0..4 {
        cur = unwrap_ts_expr(cur);
        match cur {
            Expression::ArrowFunctionExpression(_) | Expression::FunctionExpression(_) => {
                return Some(cur);
            }
            Expression::CallExpression(call) => {
                let first = call.arguments.first()?.as_expression()?;
                cur = first;
            }
            _ => return None,
        }
    }
    None
}

pub fn wrapped_component_ident(expr: &Expression<'_>) -> Option<String> {
    let mut cur = expr;
    for _ in 0..4 {
        cur = unwrap_ts_expr(cur);
        match cur {
            Expression::Identifier(id) => return Some(id.name.to_string()),
            Expression::CallExpression(call) => {
                let first = call.arguments.first()?.as_expression()?;
                cur = first;
            }
            _ => return None,
        }
    }
    None
}

pub fn extract_inject_call(expr: &Expression<'_>, source: &str) -> Option<InjectCallInfo> {
    let Expression::CallExpression(call) = unwrap_ts_expr(expr) else {
        return None;
    };
    let callee_name = match &call.callee {
        Expression::Identifier(id) => id.name.as_str(),
        Expression::StaticMemberExpression(m) => m.property.name.as_str(),
        _ => return None,
    };
    if callee_name != "inject" {
        return None;
    }
    let first_arg = call.arguments.first()?.as_expression()?;
    let token_name = expr_ident_name(first_arg);
    let display = source
        .get(call.span.start as usize..call.span.end as usize)
        .unwrap_or("inject(...)")
        .to_string();
    Some(InjectCallInfo {
        display,
        token_name,
    })
}

#[allow(
    clippy::too_many_arguments,
    reason = "forward candidate extraction matches function and method AST shapes"
)]
pub fn extract_forward_candidate(
    display_name: &str,
    params: &FormalParameters<'_>,
    body: Option<&FunctionBody<'_>>,
    direct_expr: Option<&Expression<'_>>,
    line: u32,
    is_method: bool,
    has_decorators: bool,
    rel_path: &str,
    is_server_actions: bool,
    source: &str,
) -> Option<ForwardCandidate> {
    if has_decorators || params.rest.is_some() {
        return None;
    }
    if params
        .items
        .iter()
        .any(|p| matches!(p.pattern, BindingPattern::AssignmentPattern(_)))
    {
        return None;
    }
    if params.items.is_empty() && !is_method {
        return None;
    }

    let mut expr = if let Some(e) = direct_expr {
        e
    } else {
        let block = body?;
        if block.statements.len() != 1 {
            return None;
        }
        match &block.statements[0] {
            Statement::ReturnStatement(r) => r.argument.as_ref()?,
            Statement::ExpressionStatement(es) => &es.expression,
            _ => return None,
        }
    };

    loop {
        expr = unwrap_ts_expr(expr);
        if let Expression::AwaitExpression(aw) = expr {
            expr = &aw.argument;
            continue;
        }
        break;
    }

    let Expression::CallExpression(call) = expr else {
        return None;
    };
    if call.type_arguments.is_some() || call.arguments.len() != params.items.len() {
        return None;
    }

    for (param, arg) in params.items.iter().zip(call.arguments.iter()) {
        let BindingPattern::BindingIdentifier(p_id) = &param.pattern else {
            return None;
        };
        let Some(Expression::Identifier(a_id)) = arg.as_expression() else {
            return None;
        };
        if p_id.name != a_id.name {
            return None;
        }
    }

    if let Expression::StaticMemberExpression(m) = &call.callee
        && matches!(m.object, Expression::Super(_))
    {
        return None;
    }

    let (callee_root, this_field) = extract_callee_root(&call.callee)?;
    if params.items.is_empty() {
        let _field = this_field.as_ref()?;
        let method_leaf = display_name.rsplit('.').next().unwrap_or(display_name);
        let Expression::StaticMemberExpression(m) = &call.callee else {
            return None;
        };
        if m.property.name.as_str() != method_leaf {
            return None;
        }
    }

    let callee_text = source
        .get(call.callee.span().start as usize..call.callee.span().end as usize)
        .unwrap_or(&callee_root)
        .to_string();

    let is_framework_entry = is_server_actions || is_route_framework_entry(rel_path, display_name);
    Some(ForwardCandidate {
        name: display_name.to_string(),
        line,
        callee_root,
        callee_text,
        this_field,
        self_made_new: false,
        method_name: None,
        is_framework_entry,
    })
}

fn extract_callee_root(callee: &Expression<'_>) -> Option<(String, Option<String>)> {
    let mut cur = callee;
    let mut prev_member: Option<&str> = None;
    while let Expression::StaticMemberExpression(m) = cur {
        prev_member = Some(m.property.name.as_str());
        cur = &m.object;
    }
    match cur {
        Expression::Identifier(id) => Some((id.name.to_string(), None)),
        Expression::ThisExpression(_) => {
            let field = prev_member?.to_string();
            Some(("this".to_string(), Some(field)))
        }
        _ => None,
    }
}

fn is_route_framework_entry(rel_path: &str, name: &str) -> bool {
    let file_name = rel_path.rsplit('/').next().unwrap_or(rel_path);
    let is_route_file = file_name.starts_with("route.") || file_name.starts_with('+');
    if is_route_file && HTTP_VERBS.contains(&name) {
        return true;
    }
    let wrapped = format!("/{rel_path}");
    let in_route_home = wrapped.contains("/routes/")
        || wrapped.contains("/pages/")
        || wrapped.contains("/app/")
        || file_name.starts_with("middleware.")
        || file_name.starts_with("hooks.server.")
        || file_name.starts_with("hooks.client.");
    in_route_home && FRAMEWORK_ENTRY.contains(&name)
}

#[derive(Clone, Copy)]
pub enum CallableBody<'a> {
    Block(&'a FunctionBody<'a>),
    Expr(&'a Expression<'a>),
}

impl<'a> CallableBody<'a> {
    pub fn from_arrow(body: &'a ArrowFunctionBody<'a>) -> Self {
        match body.as_function_body() {
            Some(block) => Self::Block(block),
            None => Self::Expr(body.as_expression().expect("arrow body is block or expr")),
        }
    }
}

pub fn count_hooks_in_body(body: CallableBody<'_>) -> (u32, u32) {
    struct HookCounter {
        state: u32,
        effects: u32,
        depth: u32,
    }
    impl<'a> Visit<'a> for HookCounter {
        fn visit_function(&mut self, it: &Function<'a>, flags: oxc_syntax::scope::ScopeFlags) {
            self.depth += 1;
            let _ = (it, flags);
            self.depth -= 1;
        }
        fn visit_arrow_function_expression(&mut self, _it: &ArrowFunctionExpression<'a>) {}
        fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
            let name = match &call.callee {
                Expression::Identifier(id) => Some(id.name.as_str()),
                Expression::StaticMemberExpression(m) => Some(m.property.name.as_str()),
                _ => None,
            };
            if let Some(n) = name {
                if STATE_HOOKS.contains(&n) {
                    self.state += 1;
                } else if EFFECT_HOOKS.contains(&n) {
                    self.effects += 1;
                }
            }
            walk::walk_call_expression(self, call);
        }
    }
    let mut counter = HookCounter {
        state: 0,
        effects: 0,
        depth: 0,
    };
    match body {
        CallableBody::Block(block) => counter.visit_function_body(block),
        CallableBody::Expr(expr) => counter.visit_expression(expr),
    }
    (counter.state, counter.effects)
}

pub fn is_data_statement(stmt: &Statement<'_>, _source: &str) -> bool {
    match stmt {
        Statement::TSEnumDeclaration(_) => true,
        Statement::ExportDeclaration(e) => match &e.declaration {
            Declaration::TSEnumDeclaration(_) => true,
            Declaration::VariableDeclaration(v) => v
                .declarations
                .iter()
                .all(|d| d.init.as_ref().is_some_and(is_plain_data)),
            _ => false,
        },
        Statement::ExportDefaultDeclaration(e) => {
            e.declaration.as_expression().is_some_and(is_plain_data)
        }
        Statement::VariableDeclaration(v) => v
            .declarations
            .iter()
            .all(|d| d.init.as_ref().is_some_and(is_plain_data)),
        Statement::ExpressionStatement(es) => match &es.expression {
            Expression::AssignmentExpression(a) => is_plain_data(&a.right),
            Expression::CallExpression(_) => {
                is_plain_data(&es.expression) && is_mostly_data(&es.expression)
            }
            _ => false,
        },
        _ => false,
    }
}

fn is_plain_data(expr: &Expression<'_>) -> bool {
    let e = unwrap_ts_expr(expr);
    match e {
        Expression::StringLiteral(_) | Expression::TemplateLiteral(_) => true,
        Expression::ObjectExpression(_)
        | Expression::ArrayExpression(_)
        | Expression::TaggedTemplateExpression(_) => is_mostly_data(e),
        Expression::NewExpression(ne) => {
            !ne.arguments.is_empty()
                && ne
                    .arguments
                    .iter()
                    .all(|a| a.as_expression().is_some_and(is_plain_data))
        }
        Expression::CallExpression(call) => {
            if let Expression::StaticMemberExpression(m) = &call.callee
                && is_plain_data(&m.object)
            {
                return is_mostly_data(e);
            }
            !call.arguments.is_empty()
                && call
                    .arguments
                    .iter()
                    .all(|a| a.as_expression().is_some_and(is_plain_data))
        }
        _ => false,
    }
}

fn is_mostly_data(expr: &Expression<'_>) -> bool {
    struct CodeSpanCounter {
        code_bytes: u32,
    }
    impl<'a> Visit<'a> for CodeSpanCounter {
        fn visit_function(&mut self, it: &Function<'a>, _flags: oxc_syntax::scope::ScopeFlags) {
            self.code_bytes += it.span.end.saturating_sub(it.span.start);
        }
        fn visit_arrow_function_expression(&mut self, it: &ArrowFunctionExpression<'a>) {
            self.code_bytes += it.span.end.saturating_sub(it.span.start);
        }
        fn visit_class(&mut self, it: &Class<'a>) {
            self.code_bytes += it.span.end.saturating_sub(it.span.start);
        }
    }
    let span = expr.span();
    let total = span.end.saturating_sub(span.start);
    let mut counter = CodeSpanCounter { code_bytes: 0 };
    counter.visit_expression(expr);
    counter.code_bytes.saturating_mul(5) < total
}

#[allow(
    clippy::too_many_arguments,
    reason = "component analysis inspects params, body, and line index"
)]
pub fn analyze_component(
    comp_id: &str,
    display_name: &str,
    line: u32,
    params: &FormalParameters<'_>,
    body: CallableBody<'_>,
    _unused: Option<()>,
    lines: &LineIndex,
    _semantic: &Semantic<'_>,
) -> Option<ComponentDeclInfo> {
    let first = params.items.first()?;
    let mut local_to_prop: FxHashMap<String, String> = FxHashMap::default();
    let mut bag_name: Option<String> = None;
    let mut props: FxHashMap<String, PropUsage> = FxHashMap::default();
    let mut default_exprs: Vec<&Expression<'_>> = Vec::new();

    match &first.pattern {
        BindingPattern::ObjectPattern(obj) => {
            if obj.rest.is_some() {
                return None;
            }
            for prop in &obj.properties {
                let key = property_key_name(&prop.key)?;
                match &prop.value {
                    BindingPattern::BindingIdentifier(id) => {
                        local_to_prop.insert(id.name.to_string(), key);
                    }
                    BindingPattern::AssignmentPattern(ap) => {
                        if let Some(id) = binding_ident_name(&ap.left) {
                            local_to_prop.insert(id, key.clone());
                        }
                        default_exprs.push(&ap.right);
                        // Default parameter consumes the prop.
                        props
                            .entry(key)
                            .or_insert_with(|| PropUsage {
                                line: lines.line_of(prop.span.start),
                                used: true,
                                passes: Vec::new(),
                            })
                            .used = true;
                    }
                    _ => {
                        // Deep destructuring consumes the prop.
                        props
                            .entry(key)
                            .or_insert_with(|| PropUsage {
                                line: lines.line_of(prop.span.start),
                                used: true,
                                passes: Vec::new(),
                            })
                            .used = true;
                    }
                }
            }
        }
        BindingPattern::BindingIdentifier(id) => {
            bag_name = Some(id.name.to_string());
        }
        _ => return None,
    }

    struct PropVisitor<'b> {
        local_to_prop: FxHashMap<String, String>,
        bag_name: Option<String>,
        props: FxHashMap<String, PropUsage>,
        has_jsx: bool,
        opaque: bool,
        lines: &'b LineIndex,
        current_jsx_tag: Option<String>,
        current_jsx_attr: Option<String>,
    }

    impl<'b> PropVisitor<'b> {
        fn record_use(&mut self, prop: &str, span_start: u32, in_direct_jsx_attr: bool) {
            let entry = self
                .props
                .entry(prop.to_string())
                .or_insert_with(|| PropUsage {
                    line: self.lines.line_of(span_start),
                    used: false,
                    passes: Vec::new(),
                });
            if in_direct_jsx_attr
                && let (Some(tag), Some(attr)) = (&self.current_jsx_tag, &self.current_jsx_attr)
                && starts_uppercase(tag)
                && !REACT_OWN_ATTR.contains(&attr.as_str())
                && (!is_event_attr(attr) || same_callback(prop, attr))
            {
                entry.passes.push(PropPass {
                    child_tag: tag.clone(),
                    attr: attr.clone(),
                    line: self.lines.line_of(span_start),
                });
                return;
            }
            entry.used = true;
        }
        fn visit_jsx_attr<'a>(&mut self, attr: &JSXAttribute<'a>) {
            let attr_name = match &attr.name {
                JSXAttributeName::Identifier(id) => Some(id.name.to_string()),
                _ => None,
            };
            let prev_attr = std::mem::replace(&mut self.current_jsx_attr, attr_name);
            let Some(JSXAttributeValue::ExpressionContainer(ec)) = &attr.value else {
                self.current_jsx_attr = prev_attr;
                return;
            };
            if self.try_record_direct_jsx_pass(ec) {
                self.current_jsx_attr = prev_attr;
                return;
            }
            self.current_jsx_attr = None;
            self.visit_jsx_expression_container(ec);
            self.current_jsx_attr = prev_attr;
        }

        fn try_record_direct_jsx_pass(&mut self, ec: &JSXExpressionContainer<'_>) -> bool {
            let Some(expr) = ec.expression.as_expression() else {
                return false;
            };
            if let Expression::Identifier(id) = expr
                && let Some(prop) = self.local_to_prop.get(id.name.as_str()).cloned()
            {
                self.record_use(&prop, id.span.start, true);
                return true;
            }
            if let Expression::StaticMemberExpression(m) = expr
                && let Expression::Identifier(obj) = &m.object
                && self.bag_name.as_deref() == Some(obj.name.as_str())
            {
                let prop = m.property.name.to_string();
                self.record_use(&prop, m.span.start, true);
                return true;
            }
            false
        }
    }

    impl<'a, 'b> Visit<'a> for PropVisitor<'b> {
        fn visit_jsx_opening_element(&mut self, el: &JSXOpeningElement<'a>) {
            self.has_jsx = true;
            let tag = match &el.name {
                JSXElementName::Identifier(id) => Some(id.name.to_string()),
                JSXElementName::IdentifierReference(id) => Some(id.name.to_string()),
                _ => None,
            };
            let prev_tag = self.current_jsx_tag.replace(tag.unwrap_or_default());
            for attr in &el.attributes {
                match attr {
                    JSXAttributeItem::Attribute(a) => self.visit_jsx_attr(a),
                    JSXAttributeItem::SpreadAttribute(sp) => {
                        self.current_jsx_attr = None;
                        self.visit_jsx_spread_attribute(sp);
                    }
                }
            }
            self.current_jsx_tag = prev_tag;
        }

        fn visit_jsx_fragment(&mut self, frag: &JSXFragment<'a>) {
            self.has_jsx = true;
            walk::walk_jsx_fragment(self, frag);
        }

        fn visit_variable_declarator(&mut self, decl: &VariableDeclarator<'a>) {
            if let Some(Expression::Identifier(init_id)) = &decl.init
                && self.bag_name.as_deref() == Some(init_id.name.as_str())
                && let BindingPattern::ObjectPattern(obj) = &decl.id
            {
                if obj.rest.is_some() {
                    self.opaque = true;
                }
                for prop in &obj.properties {
                    let Some(key) = property_key_name(&prop.key) else {
                        continue;
                    };
                    if let BindingPattern::BindingIdentifier(id) = &prop.value {
                        self.local_to_prop.insert(id.name.to_string(), key);
                    } else {
                        self.props
                            .entry(key)
                            .or_insert_with(|| PropUsage {
                                line: self.lines.line_of(prop.span.start),
                                used: true,
                                passes: Vec::new(),
                            })
                            .used = true;
                    }
                }
                return;
            }
            walk::walk_variable_declarator(self, decl);
        }

        fn visit_static_member_expression(&mut self, m: &StaticMemberExpression<'a>) {
            if let Expression::Identifier(obj) = &m.object
                && self.bag_name.as_deref() == Some(obj.name.as_str())
            {
                let prop = m.property.name.to_string();
                self.record_use(&prop, m.span.start, false);
                return;
            }
            walk::walk_static_member_expression(self, m);
        }

        fn visit_identifier_reference(&mut self, id: &IdentifierReference<'a>) {
            if self.bag_name.as_deref() == Some(id.name.as_str()) {
                self.opaque = true;
                return;
            }
            if let Some(prop) = self.local_to_prop.get(id.name.as_str()).cloned() {
                self.record_use(&prop, id.span.start, false);
            }
        }
    }

    let mut visitor = PropVisitor {
        local_to_prop,
        bag_name,
        props,
        has_jsx: false,
        opaque: false,
        lines,
        current_jsx_tag: None,
        current_jsx_attr: None,
    };
    for expr in default_exprs {
        visitor.visit_expression(expr);
    }
    match body {
        CallableBody::Block(block) => visitor.visit_function_body(block),
        CallableBody::Expr(expr) => visitor.visit_expression(expr),
    }
    if !visitor.has_jsx || visitor.opaque {
        return None;
    }
    Some(ComponentDeclInfo {
        id: comp_id.to_string(),
        name: display_name.to_string(),
        line,
        props: visitor.props,
    })
}

fn is_event_attr(attr: &str) -> bool {
    attr.strip_prefix("on")
        .is_some_and(|rest| rest.chars().next().is_some_and(|c| c.is_ascii_uppercase()))
}

fn callback_words(name: &str) -> Vec<&str> {
    let stripped = name
        .strip_prefix("on")
        .or_else(|| name.strip_prefix("handle"))
        .filter(|rest| rest.chars().next().is_some_and(|c| c.is_ascii_uppercase()))
        .unwrap_or(name);
    let mut words = Vec::new();
    let mut start = 0usize;
    for (idx, ch) in stripped.char_indices() {
        if idx > 0 && ch.is_ascii_uppercase() {
            words.push(&stripped[start..idx]);
            start = idx;
        }
    }
    if start < stripped.len() {
        words.push(&stripped[start..]);
    }
    words
}

fn same_callback(prop: &str, attr: &str) -> bool {
    let from = callback_words(prop);
    let to = callback_words(attr);
    let mut at = 0usize;
    for word in &from {
        if at < to.len() && *word == to[at] {
            at += 1;
        }
    }
    at == to.len() && (to.len() > 1 || from.len() == 1)
}

fn property_key_name(key: &PropertyKey<'_>) -> Option<String> {
    match key {
        PropertyKey::StaticIdentifier(id) => Some(id.name.to_string()),
        PropertyKey::StringLiteral(s) => Some(s.value.display().to_string()),
        _ => None,
    }
}

/// Walks a class body to collect value references and annotated-receiver method calls to other classes.
/// Distinguishes pure `new Partner(...)` / `register(new Partner(...))` inside `static` methods as `StaticWiring`.
pub fn analyze_class_body(
    class_name: &str,
    class: &Class<'_>,
    field_types: &FxHashMap<String, String>,
    lines: &LineIndex,
    _semantic: &Semantic<'_>,
    out: &mut Vec<ClassRefSite>,
) {
    struct ClassBodyVisitor<'a> {
        from_class: &'a str,
        field_types: &'a FxHashMap<String, String>,
        local_types: FxHashMap<String, String>,
        in_static_method: bool,
        lines: &'a LineIndex,
        out: &'a mut Vec<ClassRefSite>,
    }

    impl<'ast, 'a> Visit<'ast> for ClassBodyVisitor<'a> {
        fn visit_ts_type(&mut self, _it: &TSType<'ast>) {
            // Skip type-only positions; value/receiver calls are collected below.
        }

        fn visit_method_definition(&mut self, m: &MethodDefinition<'ast>) {
            let prev_static = self.in_static_method;
            let saved_locals = self.local_types.clone();
            self.in_static_method = m.r#static;
            for p in &m.value.params.items {
                if let (Some(name), Some(ty)) = (
                    binding_ident_name(&p.pattern),
                    p.type_annotation
                        .as_ref()
                        .and_then(|ta| extract_primary_type_name(&ta.type_annotation)),
                ) {
                    self.local_types.insert(name, ty);
                }
            }
            if let Some(body) = &m.value.body {
                self.visit_function_body(body);
            }
            self.local_types = saved_locals;
            self.in_static_method = prev_static;
        }

        fn visit_variable_declarator(&mut self, d: &VariableDeclarator<'ast>) {
            if let Some(name) = binding_ident_name(&d.id) {
                if let Some(ta) = &d.type_annotation
                    && let Some(ty) = extract_primary_type_name(&ta.type_annotation)
                {
                    self.local_types.insert(name, ty);
                } else if let Some(init) = &d.init
                    && let Expression::NewExpression(ne) = unwrap_ts_expr(init)
                    && let Some(ty) = expr_ident_name(&ne.callee)
                {
                    self.local_types.insert(name, ty);
                }
            }
            walk::walk_variable_declarator(self, d);
        }

        fn visit_new_expression(&mut self, ne: &NewExpression<'ast>) {
            if let Some(target) = expr_ident_name(&ne.callee)
                && target != self.from_class
            {
                let kind = if self.in_static_method {
                    ClassRefKind::StaticWiring
                } else {
                    ClassRefKind::Value
                };
                self.out.push(ClassRefSite {
                    from_class: self.from_class.to_string(),
                    target_ident: target,
                    line: self.lines.line_of(ne.span.start),
                    kind,
                });
            }
            for arg in &ne.arguments {
                self.visit_argument(arg);
            }
        }

        fn visit_call_expression(&mut self, call: &CallExpression<'ast>) {
            if let Expression::StaticMemberExpression(m) = &call.callee {
                // `this.partner.method(...)` or `localPartner.method(...)`
                let receiver_ty = match unwrap_ts_expr(&m.object) {
                    Expression::StaticMemberExpression(inner)
                        if matches!(inner.object, Expression::ThisExpression(_)) =>
                    {
                        self.field_types.get(inner.property.name.as_str()).cloned()
                    }
                    Expression::Identifier(id) => self.local_types.get(id.name.as_str()).cloned(),
                    _ => None,
                };
                if let Some(target) = receiver_ty
                    && target != self.from_class
                {
                    self.out.push(ClassRefSite {
                        from_class: self.from_class.to_string(),
                        target_ident: target,
                        line: self.lines.line_of(call.span.start),
                        kind: ClassRefKind::Value,
                    });
                }
            }
            walk::walk_call_expression(self, call);
        }

        fn visit_identifier_reference(&mut self, id: &IdentifierReference<'ast>) {
            if id.name.as_str() != self.from_class && starts_uppercase(id.name.as_str()) {
                self.out.push(ClassRefSite {
                    from_class: self.from_class.to_string(),
                    target_ident: id.name.to_string(),
                    line: self.lines.line_of(id.span.start),
                    kind: ClassRefKind::Value,
                });
            }
        }
    }

    let mut visitor = ClassBodyVisitor {
        from_class: class_name,
        field_types,
        local_types: FxHashMap::default(),
        in_static_method: false,
        lines,
        out,
    };
    for elem in &class.body.body {
        visitor.visit_class_element(elem);
    }
}

/// Walks the full file to collect top-level `require()` / awaited `import()`, `forwardRef()`,
/// external field mutations (`obj.field = ...`, `obj.items.push(...)`), and module-state writes.
pub fn analyze_file_body(
    program: &Program<'_>,
    source: &str,
    lines: &LineIndex,
    semantic: &Semantic<'_>,
    facts: &mut FileFacts,
) {
    struct FileBodyVisitor<'a> {
        source: &'a str,
        lines: &'a LineIndex,
        semantic: &'a Semantic<'a>,
        facts: &'a mut FileFacts,
        fn_depth: u32,
        await_depth: u32,
        current_class: Option<String>,
        local_types: FxHashMap<String, String>,
        local_factories: FxHashMap<String, String>,
        class_field_types: FxHashMap<String, String>,
    }

    impl<'a> FileBodyVisitor<'a> {
        fn resolve_receiver(&self, expr: &Expression<'_>) -> Option<ReceiverHint> {
            match unwrap_ts_expr(expr) {
                Expression::Identifier(id) => {
                    if let Some(ty) = self.local_types.get(id.name.as_str()) {
                        return Some(ReceiverHint::Type(ty.clone()));
                    }
                    self.local_factories
                        .get(id.name.as_str())
                        .cloned()
                        .map(ReceiverHint::Factory)
                }
                Expression::StaticMemberExpression(m)
                    if matches!(m.object, Expression::ThisExpression(_)) =>
                {
                    self.class_field_types
                        .get(m.property.name.as_str())
                        .cloned()
                        .map(ReceiverHint::Type)
                }
                _ => None,
            }
        }

        fn record_state_write(
            &mut self,
            expr: &Expression<'_>,
            line: u32,
            via_collection_mutator: bool,
        ) {
            let Some(root_ref) = root_identifier_ref_of(expr) else {
                return;
            };
            if !is_root_scope_binding(self.semantic, root_ref) {
                return;
            }
            self.facts.state_mutations.push(StateMutationSite {
                state_ident: root_ref.name.to_string(),
                line,
                via_collection_mutator,
            });
        }

        fn record_static_member_write(&mut self, m: &StaticMemberExpression<'_>, line: u32) {
            if matches!(m.object, Expression::ThisExpression(_)) {
                return;
            }
            if let Some(receiver) = self.resolve_receiver(&m.object) {
                self.facts.field_mutations.push(FieldMutationSite {
                    receiver,
                    field_name: m.property.name.to_string(),
                    line,
                    via_collection_mutator: false,
                });
            }
            self.record_state_write(&m.object, line, false);
        }

        fn record_computed_member_write(&mut self, m: &ComputedMemberExpression<'_>, line: u32) {
            let obj = unwrap_ts_expr(&m.object);
            if let Expression::StringLiteral(key) = unwrap_ts_expr(&m.expression)
                && !matches!(obj, Expression::ThisExpression(_))
                && let Some(receiver) = self.resolve_receiver(obj)
            {
                self.facts.field_mutations.push(FieldMutationSite {
                    receiver,
                    field_name: key.value.display().to_string(),
                    line,
                    via_collection_mutator: false,
                });
            } else if let Expression::StaticMemberExpression(inner) = obj
                && !matches!(inner.object, Expression::ThisExpression(_))
                && let Some(receiver) = self.resolve_receiver(&inner.object)
            {
                self.facts.field_mutations.push(FieldMutationSite {
                    receiver,
                    field_name: inner.property.name.to_string(),
                    line,
                    via_collection_mutator: false,
                });
            }
            self.record_state_write(&m.object, line, false);
        }

        fn infer_var_receiver(&self, d: &VariableDeclarator<'_>) -> Option<ReceiverHint> {
            if let Some(ta) = &d.type_annotation
                && let Some(ty) = extract_primary_type_name(&ta.type_annotation)
            {
                return Some(ReceiverHint::Type(ty));
            }
            let init = d.init.as_ref()?;
            if let Expression::TSAsExpression(as_e) = init
                && let Some(ty) = extract_primary_type_name(&as_e.type_annotation)
            {
                return Some(ReceiverHint::Type(ty));
            }
            match unwrap_ts_expr(init) {
                Expression::NewExpression(ne) => {
                    expr_ident_name(&ne.callee).map(ReceiverHint::Type)
                }
                Expression::CallExpression(call) => self.infer_call_receiver(call),
                _ => None,
            }
        }

        fn infer_call_receiver(&self, call: &CallExpression<'_>) -> Option<ReceiverHint> {
            let Expression::Identifier(callee_id) = unwrap_ts_expr(&call.callee) else {
                return None;
            };
            if !is_root_scope_binding(self.semantic, callee_id) {
                return None;
            }
            let fn_name = callee_id.name.as_str();
            if let Some(ret_ty) = self.facts.fn_return_types.get(fn_name) {
                return Some(ReceiverHint::Type(ret_ty.clone()));
            }
            Some(ReceiverHint::Factory(fn_name.to_string()))
        }

        fn record_write_target(&mut self, expr: &Expression<'_>, line: u32) {
            match unwrap_ts_expr(expr) {
                Expression::StaticMemberExpression(m) => self.record_static_member_write(m, line),
                Expression::ComputedMemberExpression(m) => {
                    self.record_computed_member_write(m, line);
                }
                _ => {}
            }
        }

        fn bind_param_types(&mut self, params: &FormalParameters<'_>) {
            for p in &params.items {
                let Some(name) = binding_ident_name(&p.pattern) else {
                    continue;
                };
                self.local_factories.remove(&name);
                if let Some(ty) = p
                    .type_annotation
                    .as_ref()
                    .and_then(|ta| extract_primary_type_name(&ta.type_annotation))
                {
                    self.local_types.insert(name, ty);
                } else {
                    self.local_types.remove(&name);
                }
            }
        }
    }

    impl<'ast, 'a> Visit<'ast> for FileBodyVisitor<'a> {
        fn visit_class(&mut self, cls: &Class<'ast>) {
            let prev_cls = self.current_class.take();
            let prev_fields = std::mem::take(&mut self.class_field_types);
            if let Some(id) = &cls.id {
                let name = id.name.to_string();
                if let Some(info) = self.facts.classes.iter().find(|c| c.name == name) {
                    self.class_field_types = info.field_types.clone();
                }
                self.current_class = Some(name);
            }
            walk::walk_class(self, cls);
            self.current_class = prev_cls;
            self.class_field_types = prev_fields;
        }

        fn visit_function(&mut self, f: &Function<'ast>, flags: oxc_syntax::scope::ScopeFlags) {
            self.fn_depth += 1;
            let saved_types = self.local_types.clone();
            let saved_factories = self.local_factories.clone();
            self.bind_param_types(&f.params);
            walk::walk_function(self, f, flags);
            self.local_types = saved_types;
            self.local_factories = saved_factories;
            self.fn_depth -= 1;
        }

        fn visit_arrow_function_expression(&mut self, f: &ArrowFunctionExpression<'ast>) {
            self.fn_depth += 1;
            let saved_types = self.local_types.clone();
            let saved_factories = self.local_factories.clone();
            self.bind_param_types(&f.params);
            walk::walk_arrow_function_expression(self, f);
            self.local_types = saved_types;
            self.local_factories = saved_factories;
            self.fn_depth -= 1;
        }

        fn visit_await_expression(&mut self, aw: &AwaitExpression<'ast>) {
            self.await_depth += 1;
            walk::walk_await_expression(self, aw);
            self.await_depth -= 1;
        }

        fn visit_variable_declarator(&mut self, d: &VariableDeclarator<'ast>) {
            if let Some(name) = binding_ident_name(&d.id) {
                self.local_types.remove(&name);
                self.local_factories.remove(&name);
                match self.infer_var_receiver(d) {
                    Some(ReceiverHint::Type(ty)) => {
                        self.local_types.insert(name, ty);
                    }
                    Some(ReceiverHint::Factory(fn_name)) => {
                        self.local_factories.insert(name, fn_name);
                    }
                    None => {}
                }
            }
            walk::walk_variable_declarator(self, d);
        }

        fn visit_import_expression(&mut self, imp: &ImportExpression<'ast>) {
            if self.fn_depth == 0
                && self.await_depth > 0
                && let Expression::StringLiteral(s) = &imp.source
            {
                self.facts.imports.push(ImportSpec {
                    specifier: s.value.display().to_string(),
                    line: self.lines.line_of(imp.span.start),
                    is_type_only: false,
                    is_side_effect_only: true,
                    is_reexport: false,
                    is_export_all: false,
                    is_dynamic_require: true,
                    bindings: Vec::new(),
                });
            }
            walk::walk_import_expression(self, imp);
        }

        fn visit_call_expression(&mut self, call: &CallExpression<'ast>) {
            // Top-level `require("...")`
            if self.fn_depth == 0
                && let Expression::Identifier(id) = &call.callee
                && id.name == "require"
                && call.arguments.len() == 1
                && let Some(Expression::StringLiteral(s)) = call.arguments[0].as_expression()
            {
                self.facts.is_module = true;
                self.facts.imports.push(ImportSpec {
                    specifier: s.value.display().to_string(),
                    line: self.lines.line_of(call.span.start),
                    is_type_only: false,
                    is_side_effect_only: true,
                    is_reexport: false,
                    is_export_all: false,
                    is_dynamic_require: true,
                    bindings: Vec::new(),
                });
            }

            // NestJS / Angular `forwardRef(() => Target)`
            if self.facts.has_di_forward_ref_import
                && let Expression::Identifier(id) = &call.callee
                && id.name == "forwardRef"
                && let Some(arg) = call.arguments.first().and_then(|a| a.as_expression())
                && let Some((target_text, target_ident)) =
                    extract_forward_ref_target(arg, self.source)
            {
                let owner = self.current_class.clone().unwrap_or_else(|| {
                    self.facts
                        .rel_path
                        .rsplit('/')
                        .next()
                        .unwrap_or(&self.facts.rel_path)
                        .to_string()
                });
                if target_text != owner {
                    self.facts.forward_refs.push(ForwardRefSite {
                        line: self.lines.line_of(call.span.start),
                        owner,
                        target_name: target_text,
                        target_ident,
                    });
                }
            }

            // Collection mutator calls: `obj.field.push(...)` or `sharedMap.set(...)`
            if let Expression::StaticMemberExpression(m) = &call.callee
                && MUTATORS.contains(&m.property.name.as_str())
            {
                let line = self.lines.line_of(call.span.start);
                if let Expression::StaticMemberExpression(inner) = unwrap_ts_expr(&m.object)
                    && !matches!(inner.object, Expression::ThisExpression(_))
                    && let Some(receiver) = self.resolve_receiver(&inner.object)
                {
                    self.facts.field_mutations.push(FieldMutationSite {
                        receiver,
                        field_name: inner.property.name.to_string(),
                        line,
                        via_collection_mutator: true,
                    });
                }
                self.record_state_write(&m.object, line, true);
            }

            walk::walk_call_expression(self, call);
        }

        fn visit_assignment_expression(&mut self, assign: &AssignmentExpression<'ast>) {
            if !is_callable_expr(&assign.right) {
                let line = self.lines.line_of(assign.span.start);
                match &assign.left {
                    AssignmentTarget::StaticMemberExpression(m) => {
                        self.record_static_member_write(m, line);
                    }
                    AssignmentTarget::ComputedMemberExpression(m) => {
                        self.record_computed_member_write(m, line);
                    }
                    _ => {}
                }
            }
            walk::walk_assignment_expression(self, assign);
        }

        fn visit_update_expression(&mut self, u: &UpdateExpression<'ast>) {
            let line = self.lines.line_of(u.span.start);
            match &u.argument {
                SimpleAssignmentTarget::StaticMemberExpression(m) => {
                    self.record_static_member_write(m, line);
                }
                SimpleAssignmentTarget::ComputedMemberExpression(m) => {
                    self.record_computed_member_write(m, line);
                }
                _ => {}
            }
            walk::walk_update_expression(self, u);
        }

        fn visit_unary_expression(&mut self, u: &UnaryExpression<'ast>) {
            if u.operator == UnaryOperator::Delete {
                self.record_write_target(&u.argument, self.lines.line_of(u.span.start));
            }
            walk::walk_unary_expression(self, u);
        }
    }

    let mut visitor = FileBodyVisitor {
        source,
        lines,
        semantic,
        facts,
        fn_depth: 0,
        await_depth: 0,
        current_class: None,
        local_types: FxHashMap::default(),
        local_factories: FxHashMap::default(),
        class_field_types: FxHashMap::default(),
    };
    visitor.visit_program(program);
}

fn root_identifier_ref_of<'a>(expr: &'a Expression<'a>) -> Option<&'a IdentifierReference<'a>> {
    let mut cur = unwrap_ts_expr(expr);
    loop {
        match cur {
            Expression::StaticMemberExpression(m) => cur = unwrap_ts_expr(&m.object),
            Expression::ComputedMemberExpression(m) => cur = unwrap_ts_expr(&m.object),
            Expression::Identifier(id) => return Some(id),
            _ => return None,
        }
    }
}

fn is_root_scope_binding(semantic: &Semantic<'_>, id: &IdentifierReference<'_>) -> bool {
    let Some(ref_id) = id.reference_id.get() else {
        return false;
    };
    let scoping = semantic.scoping();
    let Some(sym_id) = scoping.get_reference(ref_id).symbol_id() else {
        return false;
    };
    scoping.symbol_scope_id(sym_id) == scoping.root_scope_id()
}

fn extract_forward_ref_target(
    arg: &Expression<'_>,
    source: &str,
) -> Option<(String, Option<String>)> {
    let returned = match unwrap_ts_expr(arg) {
        Expression::ArrowFunctionExpression(arrow) => {
            if let Some(expr) = arrow.body.as_expression() {
                expr
            } else if let Some(block) = arrow.body.as_function_body()
                && block.statements.len() == 1
            {
                let Statement::ReturnStatement(r) = &block.statements[0] else {
                    return None;
                };
                r.argument.as_ref()?
            } else {
                arg
            }
        }
        Expression::FunctionExpression(func) => {
            let body = func.body.as_ref()?;
            if body.statements.len() == 1 {
                let Statement::ReturnStatement(r) = &body.statements[0] else {
                    return None;
                };
                r.argument.as_ref()?
            } else {
                arg
            }
        }
        other => other,
    };
    let span = returned.span();
    let text = source
        .get(span.start as usize..span.end as usize)?
        .trim()
        .to_string();
    let ident = match unwrap_ts_expr(returned) {
        Expression::Identifier(id) => Some(id.name.to_string()),
        _ => None,
    };
    Some((text, ident))
}
