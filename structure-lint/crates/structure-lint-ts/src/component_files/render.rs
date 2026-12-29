use super::Bindings;
use crate::extract_body::CallableBody;
use oxc_ast::ast::*;
use oxc_ast_visit::{Visit, walk};
use oxc_semantic::{Semantic, SymbolId};
use oxc_syntax::scope::ScopeFlags;
use rustc_hash::FxHashSet;

#[derive(Default)]
pub(super) struct Render {
    pub has_output: bool,
    pub items: FxHashSet<SymbolId>,
}

impl Render {
    pub fn inspect<'a>(
        &mut self,
        body: Option<CallableBody<'a>>,
        semantic: &Semantic<'a>,
        bindings: &Bindings,
    ) {
        let mut visitor = Visitor {
            render: self,
            semantic,
            bindings,
            item: false,
        };
        if let Some(body) = body {
            visitor.body(body);
        }
    }
}

struct Visitor<'s, 'a> {
    render: &'s mut Render,
    semantic: &'s Semantic<'a>,
    bindings: &'s Bindings,
    item: bool,
}

impl Visitor<'_, '_> {
    fn body(&mut self, body: CallableBody<'_>) {
        match body {
            CallableBody::Block(block) => self.visit_function_body(block),
            CallableBody::Expr(expr) => self.returned(expr),
        }
    }

    fn returned(&mut self, expr: &Expression<'_>) {
        let expr = expr.get_inner_expression();
        if self.item {
            self.item_root(expr);
            return;
        }
        self.render.has_output |= matches!(expr, Expression::NullLiteral(_));
        self.visit_expression(expr);
    }

    // Only the item returned by the iterator qualifies. Its descendants and
    // unrelated components elsewhere in the list still need their own files.
    fn item_root(&mut self, expr: &Expression<'_>) {
        match expr.get_inner_expression() {
            Expression::JSXElement(element) => self.item_element(element),
            Expression::JSXFragment(_) => self.render.has_output = true,
            Expression::ConditionalExpression(choice) => {
                self.item_root(&choice.consequent);
                self.item_root(&choice.alternate);
            }
            Expression::LogicalExpression(logical) => self.item_root(&logical.right),
            _ => {}
        }
    }

    fn item_element(&mut self, element: &JSXElement<'_>) {
        self.render.has_output = true;
        let JSXElementName::IdentifierReference(id) = &element.opening_element.name else {
            return;
        };
        let reference = self.semantic.scoping().get_reference(id.reference_id());
        if let Some(symbol) = reference.symbol_id() {
            self.render.items.insert(self.bindings.resolve(symbol));
        }
    }

    fn callback(&mut self, expr: &Expression<'_>, item: bool) {
        let body = match expr.get_inner_expression() {
            Expression::ArrowFunctionExpression(f) => CallableBody::from_arrow(&f.body),
            Expression::FunctionExpression(f) => {
                let Some(body) = &f.body else { return };
                CallableBody::Block(body)
            }
            _ => return,
        };
        self.item = item;
        self.body(body);
        self.item = false;
    }

    fn solid_children(&mut self, element: &JSXElement<'_>) {
        let name = match &element.opening_element.name {
            JSXElementName::IdentifierReference(id) => id.name.as_str(),
            JSXElementName::MemberExpression(member) => member.property.name.as_str(),
            _ => return,
        };
        // Show and Match can wrap another iteration. Their own child is
        // ordinary render content and does not qualify as a list item.
        let item = match name {
            "For" | "Index" => true,
            "Show" | "Match" => false,
            _ => return,
        };
        for child in &element.children {
            if let JSXChild::ExpressionContainer(container) = child
                && let Some(expr) = container.expression.as_expression()
            {
                self.callback(expr, item);
            }
        }
    }
}

impl<'a> Visit<'a> for Visitor<'_, '_> {
    fn visit_function(&mut self, _: &Function<'a>, _: ScopeFlags) {}
    fn visit_arrow_function_expression(&mut self, _: &ArrowFunctionExpression<'a>) {}
    fn visit_class(&mut self, _: &Class<'a>) {}

    fn visit_return_statement(&mut self, statement: &ReturnStatement<'a>) {
        if let Some(expr) = &statement.argument {
            self.returned(expr);
        }
    }

    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if self.item {
            return;
        }
        let callback = match call.callee_name() {
            Some("map" | "flatMap") => call.arguments.first(),
            Some("from") if matches!(&call.callee, Expression::StaticMemberExpression(m) if m.object.is_specific_id("Array")) => {
                call.arguments.get(1)
            }
            _ => None,
        };
        if let Some(expr) = callback.and_then(Argument::as_expression) {
            self.callback(expr, true);
        }
        walk::walk_call_expression(self, call);
    }

    fn visit_jsx_fragment(&mut self, fragment: &JSXFragment<'a>) {
        self.render.has_output = true;
        walk::walk_jsx_fragment(self, fragment);
    }

    fn visit_jsx_element(&mut self, element: &JSXElement<'a>) {
        self.render.has_output = true;
        if !self.item {
            self.solid_children(element);
        }
        walk::walk_jsx_element(self, element);
    }
}
