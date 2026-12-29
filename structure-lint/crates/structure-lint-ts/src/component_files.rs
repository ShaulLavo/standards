//! File-local checks on declarations, independent of the prop and state analyses.
mod render;

use crate::extract::{LineIndex, is_hook_name, starts_uppercase};
use crate::extract_body::CallableBody;
use crate::facts::FileFacts;
use oxc_ast::ast::*;
use oxc_semantic::{Semantic, SymbolId};
use oxc_span::{GetSpan, Span};
use render::Render;
use rustc_hash::FxHashSet;
use structure_lint_core::model::{Finding, plural, scoped_key};
use structure_lint_core::rules::{COMPONENT_FILES, Language};

const TINY_LINES: u32 = 15;
const DEFAULT: &str = "default";

#[derive(PartialEq, Eq)]
enum Kind {
    Component,
    Hook,
    Utility,
}

struct Site<'a> {
    name: &'a str,
    symbol: Option<SymbolId>,
    line: u32,
    kind: Kind,
    tiny: bool,
    render: Render,
}

impl Site<'_> {
    fn note(&self) -> String {
        let remedy = match self.kind {
            Kind::Component => "Move this component to its own file",
            Kind::Hook => "Move this hook to its own file",
            Kind::Utility => "Move this function to a nearby utils file",
        };
        format!("Line {}. {remedy} (`{}`).", self.line, self.name)
    }
}

pub(super) fn check<'a>(
    program: &'a Program<'a>,
    lines: &LineIndex,
    semantic: &Semantic<'a>,
    facts: &FileFacts,
) -> Option<Finding> {
    let path = facts.rel_path.as_str();
    let (stem, ext) = path.rsplit_once('.')?;
    if !matches!(ext, "tsx" | "jsx" | "ts") || is_example(stem) {
        return None;
    }
    if ext == "ts" && !facts.local_decls.keys().any(|name| is_hook_name(name)) {
        return None;
    }
    let mut file = File {
        exported: exported_names(facts),
        facts,
        lines,
        semantic,
        sites: Vec::new(),
    };
    for statement in &program.body {
        file.statement(statement);
    }
    finding(path, &file.sites)
}

// Product discovery already excludes test directories and *.test.*, *.stories.*, *.fixture.*.
fn is_example(stem: &str) -> bool {
    stem.split('/')
        .any(|part| matches!(part, "stories" | "__stories__" | "fixture"))
        || stem.ends_with(".story")
        || stem.ends_with("-fixture")
        || stem.ends_with("-fixtures")
}

fn finding(path: &str, sites: &[Site<'_>]) -> Option<Finding> {
    // Prefer a list over its item, and a full component over a private helper,
    // regardless of declaration order. A hook can own a file only when it has no components.
    let primary = sites
        .iter()
        .filter(|site| site.kind == Kind::Component)
        .min_by_key(|site| (site.tiny, site.render.items.is_empty()))
        .or_else(|| sites.iter().find(|site| site.kind == Kind::Hook))?;
    let moved: Vec<_> = sites
        .iter()
        .filter(|site| {
            if std::ptr::eq(*site, primary) {
                return false;
            }
            if site.kind != Kind::Component {
                return true;
            }
            !site.tiny
                && !site
                    .symbol
                    .is_some_and(|id| primary.render.items.contains(&id))
        })
        .collect();
    let first = moved.first()?;
    Some(Finding {
        rule: COMPONENT_FILES.to_owned(),
        language: Language::Ts,
        key: scoped_key(Language::Ts, "", path.to_owned()),
        measure: u32::try_from(moved.len()).expect("declaration count fits in u32"),
        unit: "declarations".to_owned(),
        title: format!(
            "Move {} out of `{path}`",
            plural(moved.len(), "declaration", "declarations")
        ),
        at: format!("{path}:{}", first.line),
        notes: moved.iter().map(|site| site.note()).collect(),
        body: Vec::new(),
    })
}

struct File<'s, 'a> {
    facts: &'s FileFacts,
    exported: FxHashSet<&'s str>,
    lines: &'s LineIndex,
    semantic: &'s Semantic<'a>,
    sites: Vec<Site<'a>>,
}

impl<'a> File<'_, 'a> {
    fn statement(&mut self, statement: &'a Statement<'a>) {
        if let Statement::ExportDefaultDeclaration(export) = statement {
            return self.default_export(&export.declaration);
        }
        if let Statement::ExportDeclaration(export) = statement {
            return self.declaration(&export.declaration);
        }
        if let Some(decl) = statement.as_declaration() {
            self.declaration(decl);
        }
    }

    fn declaration(&mut self, decl: &'a Declaration<'a>) {
        match decl {
            Declaration::FunctionDeclaration(f) => self.function(f),
            Declaration::ClassDeclaration(class) => self.class(class),
            Declaration::VariableDeclaration(vars) => self.variables(vars),
            _ => {}
        }
    }

    fn variables(&mut self, vars: &'a VariableDeclaration<'a>) {
        for var in &vars.declarations {
            let (BindingPattern::BindingIdentifier(id), Some(init)) = (&var.id, &var.init) else {
                continue;
            };
            self.initializer(Some(id), init, var.span);
        }
    }

    fn default_export(&mut self, decl: &'a ExportDefaultDeclarationKind<'a>) {
        match decl {
            ExportDefaultDeclarationKind::FunctionDeclaration(f) => self.function(f),
            ExportDefaultDeclarationKind::ClassDeclaration(class) => self.class(class),
            _ => self.default_expression(decl),
        }
    }

    fn default_expression(&mut self, decl: &'a ExportDefaultDeclarationKind<'a>) {
        if let Some(expr) = decl.as_expression() {
            self.initializer(None, expr, decl.span());
        }
    }

    fn function(&mut self, f: &'a Function<'a>) {
        if let Some(body) = &f.body {
            self.record(
                f.id.as_ref(),
                f.span,
                Some(CallableBody::Block(body)),
                false,
            );
        }
    }

    fn class(&mut self, class: &'a Class<'a>) {
        let Some(base) = &class.heritage else {
            return;
        };
        let name = match base.expression.get_inner_expression() {
            Expression::Identifier(id) => id.name.as_str(),
            Expression::StaticMemberExpression(member) => member.property.name.as_str(),
            _ => return,
        };
        if matches!(name, "Component" | "PureComponent") {
            self.record(class.id.as_ref(), class.span, None, true);
        }
    }

    fn initializer(
        &mut self,
        id: Option<&'a BindingIdentifier<'a>>,
        expr: &'a Expression<'a>,
        span: Span,
    ) {
        let mut inner = expr.get_inner_expression();
        let mut wrapped = false;
        let mut lazy = false;
        while let Expression::CallExpression(call) = inner {
            if !matches!(call.callee_name(), Some("memo" | "forwardRef" | "lazy")) {
                return;
            }
            lazy |= call.callee_name() == Some("lazy");
            let Some(arg) = call.arguments.first().and_then(Argument::as_expression) else {
                return;
            };
            inner = arg.get_inner_expression();
            wrapped = true;
        }
        let body = match inner {
            Expression::ArrowFunctionExpression(arrow) => {
                Some(CallableBody::from_arrow(&arrow.body))
            }
            Expression::FunctionExpression(f) => f.body.as_deref().map(CallableBody::Block),
            // A wrapper around a local declaration exports the same component.
            Expression::Identifier(name)
                if wrapped
                    && (lazy || !self.facts.local_decls.contains_key(name.name.as_str())) =>
            {
                None
            }
            _ => return,
        };
        self.record(id, span, body, wrapped);
    }

    fn record(
        &mut self,
        id: Option<&'a BindingIdentifier<'a>>,
        span: Span,
        body: Option<CallableBody<'a>>,
        wrapped: bool,
    ) {
        let name = id.map_or(DEFAULT, |id| id.name.as_str());
        let mut render = Render::default();
        let candidate = self.facts.is_jsx && (id.is_none() || starts_uppercase(name));
        if candidate {
            render.inspect(body, self.semantic);
        }
        let kind = if is_hook_name(name) {
            Kind::Hook
        } else if candidate && (wrapped || render.has_output) {
            Kind::Component
        } else {
            Kind::Utility
        };
        let line = self.lines.line_of(span.start);
        let tiny = kind == Kind::Component
            && self.lines.line_of(span.end - 1) - line < TINY_LINES
            && id.is_some()
            && !self.exported.contains(name);
        self.sites.push(Site {
            name,
            symbol: id.and_then(|id| id.symbol_id.get()),
            line,
            kind,
            tiny,
            render,
        });
    }
}

// Resolve exports after the whole module is known, including export lists before
// declarations and bindings such as const Card = memo(Inner); export { Card }.
fn exported_names(facts: &FileFacts) -> FxHashSet<&str> {
    let mut names = FxHashSet::default();
    let named = facts
        .local_exports
        .iter()
        .filter(|(alias, _)| !facts.type_only_local_exports.contains(*alias))
        .map(|(_, local)| local.as_str());
    for mut name in named.chain(facts.default_export_local.as_deref()) {
        while names.insert(name) {
            let Some(inner) = facts.component_wrappers.get(name) else {
                break;
            };
            name = inner;
        }
    }
    names
}
