use crate::boolean_chains::{BooleanChainSite, collect_boolean_chains};
use crate::extract_body::{
    CallableBody, analyze_class_body, analyze_component, analyze_file_body, count_hooks_in_body,
    extract_forward_candidate, extract_inject_call, is_callable_expr, is_data_statement,
    unwrap_component_expr, wrapped_component_ident,
};
use crate::facts::*;
use crate::magic_numbers::extract_atomics_facts;
use crate::sfc::{extract_sfc_script, is_sfc_path};
use crate::string_domains::{StripOptimizerMetadata, extract_domain_branches};
use oxc_allocator::Allocator;
use oxc_ast::ast::*;
use oxc_ast_visit::{Visit, VisitMut};
use oxc_parser::{Parser, ParserReturn};
use oxc_semantic::{Semantic, SemanticBuilder};
use oxc_span::{GetSpan, SourceType, Span};
use rustc_hash::{FxHashMap, FxHashSet};
use std::fs;
use std::path::Path;
use structure_lint_core::engine::ScanError;

const DI_PACKAGES: &[&str] = &["@nestjs/common", "@angular/core", "tsyringe", "inversify"];
const DATA_CLASS_DECORATORS: &[&str] = &[
    "Entity",
    "ChildEntity",
    "ViewEntity",
    "Embeddable",
    "Table",
    "Schema",
    "ObjectType",
    "InputType",
    "ArgsType",
];
const STATE_RUNES: &[&str] = &["$state", "$derived", "$props", "$bindable"];
const COLLECTIONS: &[&str] = &["Array", "Map", "Set", "WeakMap", "WeakSet"];

pub struct LineIndex {
    starts: Vec<u32>,
    source_len: usize,
}

impl LineIndex {
    pub fn new(source: &str) -> Self {
        let mut starts = vec![0u32];
        for (idx, b) in source.bytes().enumerate() {
            if b == b'\n' {
                starts.push(u32::try_from(idx + 1).expect("file fits in u32"));
            }
        }
        Self {
            starts,
            source_len: source.len(),
        }
    }

    /// 1-based line number for byte offset.
    pub fn line_of(&self, offset: u32) -> u32 {
        match self.starts.binary_search(&offset) {
            Ok(idx) => u32::try_from(idx + 1).unwrap_or(1),
            Err(idx) => u32::try_from(idx).unwrap_or(1),
        }
    }

    pub fn line_is_blank(&self, source: &str, line_zero_based: usize) -> bool {
        let Some(&start) = self.starts.get(line_zero_based) else {
            return true;
        };
        let end = self
            .starts
            .get(line_zero_based + 1)
            .map(|&v| v as usize)
            .unwrap_or(self.source_len);
        source[start as usize..end].trim().is_empty()
    }
}

/// Reads a TS/JS file, or the script of a `.vue`, `.svelte` or `.astro` file, with its source type.
fn read_source(abs_path: &Path, rel_path: &str) -> Result<(String, SourceType), ScanError> {
    let raw = read_raw(abs_path, rel_path)?;
    script_source(abs_path, rel_path, raw)
}

fn read_raw(abs_path: &Path, rel_path: &str) -> Result<String, ScanError> {
    fs::read_to_string(abs_path)
        .map_err(|err| ScanError::Setup(format!("cannot read {rel_path}: {err}")))
}

fn script_source(
    abs_path: &Path,
    rel_path: &str,
    raw: String,
) -> Result<(String, SourceType), ScanError> {
    if is_sfc_path(rel_path) {
        let extracted = extract_sfc_script(rel_path, &raw)?;
        return Ok((extracted.code, extracted.source_type));
    }
    let st = SourceType::from_path(abs_path).unwrap_or_else(|_| SourceType::ts());
    Ok((raw, st))
}

/// Parses `source_text`, failing closed on any diagnostic.
fn parse_source<'a>(
    allocator: &'a Allocator,
    source_text: &'a str,
    source_type: SourceType,
    rel_path: &str,
) -> Result<ParserReturn<'a>, ScanError> {
    let parsed = Parser::new(allocator, source_text, source_type).parse();
    if parsed.fatal_error || !parsed.diagnostics.is_empty() {
        let first = parsed
            .diagnostics
            .first()
            .map(|e| e.to_string())
            .unwrap_or_else(|| "syntax error".to_string());
        return Err(ScanError::Setup(format!(
            "parse error in {rel_path}: {first}"
        )));
    }
    Ok(parsed)
}

/// Extracts only the boolean chains of a file that the other rules don't read, such as a test.
/// `None` when the file doesn't parse: test fixtures often hold invalid code on purpose.
pub fn extract_boolean_chains(
    abs_path: &Path,
    rel_path: &str,
) -> Result<Option<Vec<BooleanChainSite>>, ScanError> {
    let raw = read_raw(abs_path, rel_path)?;
    let Ok((source_text, source_type)) = script_source(abs_path, rel_path, raw) else {
        return Ok(None);
    };
    let allocator = Allocator::default();
    let Ok(parsed) = parse_source(&allocator, &source_text, source_type, rel_path) else {
        return Ok(None);
    };
    let lines = LineIndex::new(&source_text);
    Ok(Some(collect_boolean_chains(&parsed.program, &lines)))
}

pub fn extract_file(
    abs_path: &Path,
    rel_path: &str,
    package_dir: &str,
    component_files: bool,
) -> Result<FileFacts, ScanError> {
    let sfc = is_sfc_path(rel_path);
    let (source_text, source_type) = read_source(abs_path, rel_path)?;
    let allocator = Allocator::default();
    let mut parsed = parse_source(&allocator, &source_text, source_type, rel_path)?;

    StripOptimizerMetadata.visit_program(&mut parsed.program);
    let semantic = SemanticBuilder::new().build(&parsed.program).semantic;
    let lines = LineIndex::new(&source_text);
    let is_jsx = source_type.is_jsx();
    let is_js = source_type.is_javascript();

    let mut facts = FileFacts {
        abs_path: abs_path.to_path_buf(),
        rel_path: rel_path.to_string(),
        package_dir: package_dir.to_string(),
        is_module: false,
        is_jsx,
        is_sfc: sfc,
        is_js,
        has_di_forward_ref_import: false,
        has_angular_import: false,
        is_server_actions: is_use_server(&parsed.program),
        code_lines: count_code_lines(&parsed.program, &source_text, &lines),
        imports: Vec::new(),
        local_decls: FxHashMap::default(),
        local_type_decls: FxHashSet::default(),
        local_exports: FxHashMap::default(),
        type_only_local_exports: FxHashSet::default(),
        default_export_local: None,
        default_type_export: None,
        classes: Vec::new(),
        interfaces: FxHashMap::default(),
        type_shapes: Vec::new(),
        module_states: FxHashMap::default(),
        top_level_fn_count: 0,
        top_level_forwards: Vec::new(),
        hooks: Vec::new(),
        forward_refs: Vec::new(),
        components: Vec::new(),
        class_refs: Vec::new(),
        field_mutations: Vec::new(),
        state_mutations: Vec::new(),
        fn_return_types: FxHashMap::default(),
        component_wrappers: FxHashMap::default(),
        string_domains: Default::default(),
        magic_numbers: Default::default(),
        boolean_chains: collect_boolean_chains(&parsed.program, &lines),
        component_file: None,
    };

    let literal_spans = collect_literal_spans(&parsed.program);
    extract_top_level(
        &parsed.program,
        &source_text,
        &lines,
        &semantic,
        &literal_spans,
        &mut facts,
    );
    if component_files {
        facts.component_file =
            crate::component_files::check(&parsed.program, &lines, &semantic, &facts).map(Box::new);
    }
    analyze_file_body(&parsed.program, &source_text, &lines, &semantic, &mut facts);
    let (string_domains, branch_sites) =
        extract_domain_branches(&parsed.program, &source_text, &lines);
    facts.string_domains = string_domains;
    facts.magic_numbers = extract_atomics_facts(
        &parsed.program,
        &source_text,
        &lines,
        &semantic,
        branch_sites,
    );
    if !facts.is_module {
        facts.type_shapes.clear();
    }

    Ok(facts)
}

fn is_use_server(program: &Program<'_>) -> bool {
    program
        .directives
        .first()
        .is_some_and(|d| d.directive.as_str() == "use server")
}

fn is_symbol_value_used(semantic: &Semantic<'_>, sym_id: Option<oxc_semantic::SymbolId>) -> bool {
    let Some(id) = sym_id else {
        return false;
    };
    semantic
        .scoping()
        .get_resolved_references(id)
        .any(|reference| reference.is_value())
}

fn collect_literal_spans(program: &Program<'_>) -> Vec<(usize, usize)> {
    struct LiteralSpanCollector {
        spans: Vec<(usize, usize)>,
    }
    impl<'a> Visit<'a> for LiteralSpanCollector {
        fn visit_string_literal(&mut self, it: &StringLiteral<'a>) {
            self.spans
                .push((it.span.start as usize, it.span.end as usize));
        }
        fn visit_template_element(&mut self, it: &TemplateElement<'a>) {
            self.spans
                .push((it.span.start as usize, it.span.end as usize));
        }
    }
    let mut collector = LiteralSpanCollector { spans: Vec::new() };
    collector.visit_program(program);
    collector.spans.sort_unstable();
    collector.spans
}

fn extract_top_level(
    program: &Program<'_>,
    source: &str,
    lines: &LineIndex,
    semantic: &Semantic<'_>,
    literal_spans: &[(usize, usize)],
    facts: &mut FileFacts,
) {
    let metadata_used = collect_decorator_metadata_type_names(program);
    for stmt in &program.body {
        record_top_level_statement(
            stmt,
            source,
            lines,
            semantic,
            literal_spans,
            &metadata_used,
            facts,
        );
    }
}

fn record_top_level_statement(
    stmt: &Statement<'_>,
    source: &str,
    lines: &LineIndex,
    semantic: &Semantic<'_>,
    literal_spans: &[(usize, usize)],
    metadata_used: &FxHashSet<String>,
    facts: &mut FileFacts,
) {
    match stmt {
        Statement::ImportDeclaration(imp) => {
            facts.is_module = true;
            record_import(imp, lines, semantic, metadata_used, facts);
        }
        Statement::ExportDeclaration(exp) => {
            facts.is_module = true;
            record_declaration(
                &exp.declaration,
                source,
                lines,
                semantic,
                literal_spans,
                Some(true),
                facts,
            );
        }
        Statement::ExportNamedDeclaration(exp) => {
            facts.is_module = true;
            record_export_named(exp, facts);
        }
        Statement::ExportFromDeclaration(exp) => {
            facts.is_module = true;
            record_export_from(exp, lines, facts);
        }
        Statement::ExportAllDeclaration(exp) => {
            facts.is_module = true;
            record_export_all(exp, lines, facts);
        }
        Statement::ExportDefaultDeclaration(exp) => {
            facts.is_module = true;
            record_export_default(exp, source, lines, semantic, literal_spans, facts);
        }
        Statement::TSImportEqualsDeclaration(imp_eq) => {
            facts.is_module = true;
            record_ts_import_equals(imp_eq, lines, semantic, metadata_used, facts);
        }
        _ => record_non_module_statement(stmt, source, lines, semantic, literal_spans, facts),
    }
}

fn record_ts_import_equals(
    imp_eq: &TSImportEqualsDeclaration<'_>,
    lines: &LineIndex,
    semantic: &Semantic<'_>,
    metadata_used: &FxHashSet<String>,
    facts: &mut FileFacts,
) {
    let TSModuleReference::ExternalModuleReference(ext) = &imp_eq.module_reference else {
        return;
    };
    let local = imp_eq.id.name.to_string();
    let is_val = is_symbol_value_used(semantic, imp_eq.id.symbol_id.get());
    facts.imports.push(ImportSpec {
        specifier: ext.expression.value.display().to_string(),
        line: lines.line_of(imp_eq.span.start),
        is_type_only: imp_eq.import_kind.is_type(),
        is_side_effect_only: false,
        is_reexport: false,
        is_export_all: false,
        is_dynamic_require: false,
        bindings: vec![ImportedBinding {
            local: local.clone(),
            imported: "*".to_string(),
            kind: BindingKind::CommonJsRequire,
            is_type_only: imp_eq.import_kind.is_type(),
            used_as_value: is_val,
            used_in_decorator_metadata: metadata_used.contains(&local),
        }],
    });
}

fn record_non_module_statement(
    stmt: &Statement<'_>,
    source: &str,
    lines: &LineIndex,
    semantic: &Semantic<'_>,
    literal_spans: &[(usize, usize)],
    facts: &mut FileFacts,
) {
    if let Some(decl) = stmt.as_declaration() {
        record_declaration(decl, source, lines, semantic, literal_spans, None, facts);
    }
}

fn record_import(
    imp: &ImportDeclaration<'_>,
    lines: &LineIndex,
    semantic: &Semantic<'_>,
    metadata_used: &FxHashSet<String>,
    facts: &mut FileFacts,
) {
    let spec = imp.source.value.display().to_string();
    if spec == "@angular/core" {
        facts.has_angular_import = true;
    }
    let is_di = DI_PACKAGES.contains(&spec.as_str());
    let mut bindings = Vec::new();
    let Some(specifiers) = &imp.specifiers else {
        facts.imports.push(ImportSpec {
            specifier: spec,
            line: lines.line_of(imp.span.start),
            is_type_only: imp.import_kind.is_type(),
            is_side_effect_only: true,
            is_reexport: false,
            is_export_all: false,
            is_dynamic_require: false,
            bindings,
        });
        return;
    };

    for item in specifiers {
        match item {
            ImportDeclarationSpecifier::ImportSpecifier(s) => {
                let imported = s.imported.name().to_string();
                let local = s.local.name.to_string();
                if is_di && imported == "forwardRef" {
                    facts.has_di_forward_ref_import = true;
                }
                let type_only = imp.import_kind.is_type() || s.import_kind.is_type();
                bindings.push(ImportedBinding {
                    used_as_value: is_symbol_value_used(semantic, s.local.symbol_id.get()),
                    used_in_decorator_metadata: metadata_used.contains(&local),
                    local,
                    imported,
                    kind: BindingKind::Named,
                    is_type_only: type_only,
                });
            }
            ImportDeclarationSpecifier::ImportDefaultSpecifier(s) => {
                let local = s.local.name.to_string();
                bindings.push(ImportedBinding {
                    used_as_value: is_symbol_value_used(semantic, s.local.symbol_id.get()),
                    used_in_decorator_metadata: metadata_used.contains(&local),
                    local,
                    imported: "default".to_string(),
                    kind: BindingKind::Named,
                    is_type_only: imp.import_kind.is_type(),
                });
            }
            ImportDeclarationSpecifier::ImportNamespaceSpecifier(s) => {
                let local = s.local.name.to_string();
                bindings.push(ImportedBinding {
                    used_as_value: is_symbol_value_used(semantic, s.local.symbol_id.get()),
                    used_in_decorator_metadata: metadata_used.contains(&local),
                    local,
                    imported: "*".to_string(),
                    kind: BindingKind::Namespace,
                    is_type_only: imp.import_kind.is_type(),
                });
            }
        }
    }

    // Keep declaration-level `import type` distinct from `import { type T }` so
    // `verbatimModuleSyntax: true` preserves the emitted `import {} from "..."` runtime edge.
    facts.imports.push(ImportSpec {
        specifier: spec,
        line: lines.line_of(imp.span.start),
        is_type_only: imp.import_kind.is_type(),
        is_side_effect_only: bindings.is_empty(),
        is_reexport: false,
        is_export_all: false,
        is_dynamic_require: false,
        bindings,
    });
}

fn record_export_named(exp: &ExportNamedDeclaration<'_>, facts: &mut FileFacts) {
    for s in &exp.specifiers {
        let local = s.local.name().to_string();
        let exported = s.exported.name().to_string();
        facts.local_exports.insert(exported.clone(), local.clone());
        if exp.export_kind.is_type() || s.export_kind.is_type() {
            facts.type_only_local_exports.insert(exported.clone());
        }
        if let Some(decl) = facts.local_decls.get_mut(&local) {
            decl.exported_as.push(exported);
        }
    }
}

fn record_export_from(exp: &ExportFromDeclaration<'_>, lines: &LineIndex, facts: &mut FileFacts) {
    let mut bindings = Vec::new();
    for s in &exp.specifiers {
        let type_only = exp.export_kind.is_type() || s.export_kind.is_type();
        bindings.push(ImportedBinding {
            local: s.exported.name().to_string(),
            imported: s.local.name().to_string(),
            kind: BindingKind::Named,
            is_type_only: type_only,
            used_as_value: !type_only,
            used_in_decorator_metadata: false,
        });
    }
    let all_type_only = exp.export_kind.is_type()
        || (!bindings.is_empty() && bindings.iter().all(|b| b.is_type_only));
    facts.imports.push(ImportSpec {
        specifier: exp.source.value.display().to_string(),
        line: lines.line_of(exp.span.start),
        is_type_only: all_type_only,
        is_side_effect_only: false,
        is_reexport: true,
        is_export_all: false,
        is_dynamic_require: false,
        bindings,
    });
}

fn record_export_all(exp: &ExportAllDeclaration<'_>, lines: &LineIndex, facts: &mut FileFacts) {
    let type_only = exp.export_kind.is_type();
    let (is_export_all, bindings) = match &exp.exported {
        Some(exported) => (
            false,
            vec![ImportedBinding {
                local: exported.name().to_string(),
                imported: "*".to_string(),
                kind: BindingKind::Namespace,
                is_type_only: type_only,
                used_as_value: !type_only,
                used_in_decorator_metadata: false,
            }],
        ),
        None => (true, Vec::new()),
    };
    facts.imports.push(ImportSpec {
        specifier: exp.source.value.display().to_string(),
        line: lines.line_of(exp.span.start),
        is_type_only: type_only,
        is_side_effect_only: false,
        is_reexport: true,
        is_export_all,
        is_dynamic_require: false,
        bindings,
    });
}

fn record_export_default(
    exp: &ExportDefaultDeclaration<'_>,
    source: &str,
    lines: &LineIndex,
    semantic: &Semantic<'_>,
    literal_spans: &[(usize, usize)],
    facts: &mut FileFacts,
) {
    match &exp.declaration {
        ExportDefaultDeclarationKind::FunctionDeclaration(func) => {
            record_default_function(func, source, lines, semantic, facts);
        }
        ExportDefaultDeclarationKind::ClassDeclaration(class) => {
            record_default_class(class, source, lines, semantic, facts);
        }
        ExportDefaultDeclarationKind::TSInterfaceDeclaration(iface) => {
            record_default_interface(iface, source, literal_spans, lines, facts);
        }
        _ => record_export_default_expr(&exp.declaration, lines, semantic, facts),
    }
}

fn record_default_function(
    func: &Function<'_>,
    source: &str,
    lines: &LineIndex,
    semantic: &Semantic<'_>,
    facts: &mut FileFacts,
) {
    let name = func
        .id
        .as_ref()
        .map(|id| id.name.to_string())
        .unwrap_or_else(|| default_component_name(&facts.rel_path));
    if let Some(id) = &func.id {
        facts.default_export_local = Some(id.name.to_string());
        record_local_decl(
            &id.name,
            DeclKind::Function,
            lines.line_of(func.span.start),
            false,
            facts,
        );
    }
    record_function_facts(&name, func, source, lines, semantic, true, facts);
}

fn record_default_class(
    class: &Class<'_>,
    source: &str,
    lines: &LineIndex,
    semantic: &Semantic<'_>,
    facts: &mut FileFacts,
) {
    if let Some(id) = &class.id {
        let name = id.name.to_string();
        facts.default_export_local = Some(name.clone());
        facts.default_type_export = Some(crate::facts::DefaultTypeExport::Local(name));
        record_class(class, source, lines, semantic, false, facts);
        return;
    }
    let members = collect_anonymous_class_members(class);
    facts.default_type_export = Some(crate::facts::DefaultTypeExport::AnonymousClass(members));
}

fn collect_anonymous_class_members(class: &Class<'_>) -> FxHashSet<String> {
    let mut members = FxHashSet::default();
    for el in &class.body.body {
        collect_anonymous_class_element(el, &mut members);
    }
    members
}

fn collect_anonymous_class_element(el: &ClassElement<'_>, members: &mut FxHashSet<String>) {
    if let ClassElement::MethodDefinition(m) = el
        && m.kind == MethodDefinitionKind::Constructor
    {
        collect_public_ctor_param_properties(&m.value.params.items, members);
        return;
    }
    if let Some(name) = anonymous_class_element_name(el) {
        members.insert(name);
    }
}

fn collect_public_ctor_param_properties(
    params: &[FormalParameter<'_>],
    members: &mut FxHashSet<String>,
) {
    for param in params {
        if !param.has_modifier() || is_non_public_accessibility(param.accessibility) {
            continue;
        }
        if let Some(name) = binding_ident_name(&param.pattern) {
            members.insert(name);
        }
    }
}

fn anonymous_class_element_name(el: &ClassElement<'_>) -> Option<String> {
    match el {
        ClassElement::MethodDefinition(m)
            if !m.r#static
                && m.kind != MethodDefinitionKind::Constructor
                && !is_non_public_accessibility(m.accessibility) =>
        {
            property_key_name(&m.key)
        }
        ClassElement::PropertyDefinition(p)
            if !p.r#static && !is_non_public_accessibility(p.accessibility) =>
        {
            property_key_name(&p.key)
        }
        ClassElement::AccessorProperty(p)
            if !p.r#static && !is_non_public_accessibility(p.accessibility) =>
        {
            property_key_name(&p.key)
        }
        _ => None,
    }
}

fn is_non_public_accessibility(acc: Option<TSAccessibility>) -> bool {
    matches!(
        acc,
        Some(TSAccessibility::Private | TSAccessibility::Protected)
    )
}

fn record_default_interface(
    iface: &TSInterfaceDeclaration<'_>,
    source: &str,
    literal_spans: &[(usize, usize)],
    lines: &LineIndex,
    facts: &mut FileFacts,
) {
    let name = iface.id.name.to_string();
    let line = lines.line_of(iface.span.start);
    facts.default_export_local = Some(name.clone());
    facts.default_type_export = Some(crate::facts::DefaultTypeExport::Local(name.clone()));
    record_local_decl(&name, DeclKind::Interface, line, false, facts);
    if !iface.declare {
        record_interface(iface, source, literal_spans, line, facts);
    }
}

fn record_export_default_expr(
    decl: &ExportDefaultDeclarationKind<'_>,
    lines: &LineIndex,
    semantic: &Semantic<'_>,
    facts: &mut FileFacts,
) {
    let Some(expr) = decl.as_expression() else {
        return;
    };
    if let Expression::Identifier(id) = expr {
        facts.default_type_export =
            Some(crate::facts::DefaultTypeExport::Local(id.name.to_string()));
    }
    if let Some(ident) = wrapped_component_ident(expr) {
        facts.default_export_local = Some(ident.clone());
        facts
            .component_wrappers
            .insert("default".to_string(), ident);
    }
    if let Some(wrapped) = unwrap_component_expr(expr) {
        let display = default_component_name(&facts.rel_path);
        record_wrapped_component("default", &display, wrapped, lines, semantic, facts);
    }
}

fn default_component_name(rel_path: &str) -> String {
    let base = rel_path.rsplit('/').next().unwrap_or(rel_path);
    let stem = base.split('.').next().unwrap_or(base);
    let mut chars = stem.chars();
    match chars.next() {
        Some(first) => format!("{}{}", first.to_ascii_uppercase(), chars.as_str()),
        None => "Default".to_string(),
    }
}

fn record_local_decl(name: &str, kind: DeclKind, line: u32, exported: bool, facts: &mut FileFacts) {
    if kind.is_type_decl() {
        facts.local_type_decls.insert(name.to_string());
    }
    let entry = facts
        .local_decls
        .entry(name.to_string())
        .or_insert_with(|| LocalDecl {
            name: name.to_string(),
            kind,
            line,
            exported_as: Vec::new(),
        });
    if exported {
        entry.exported_as.push(name.to_string());
        facts
            .local_exports
            .insert(name.to_string(), name.to_string());
    }
}

fn record_destructured_exports(pat: &BindingPattern<'_>, line: u32, facts: &mut FileFacts) {
    match pat {
        BindingPattern::BindingIdentifier(id) => {
            record_local_decl(id.name.as_str(), DeclKind::Variable, line, true, facts);
        }
        BindingPattern::ObjectPattern(obj) => {
            for prop in &obj.properties {
                record_destructured_exports(&prop.value, line, facts);
            }
            if let Some(rest) = &obj.rest {
                record_destructured_exports(&rest.argument, line, facts);
            }
        }
        BindingPattern::ArrayPattern(arr) => {
            for el in arr.elements.iter().flatten() {
                record_destructured_exports(el, line, facts);
            }
            if let Some(rest) = &arr.rest {
                record_destructured_exports(&rest.argument, line, facts);
            }
        }
        BindingPattern::AssignmentPattern(assign) => {
            record_destructured_exports(&assign.left, line, facts);
        }
    }
}

fn record_declaration(
    decl: &Declaration<'_>,
    source: &str,
    lines: &LineIndex,
    semantic: &Semantic<'_>,
    literal_spans: &[(usize, usize)],
    exported: Option<bool>,
    facts: &mut FileFacts,
) {
    let is_exported = exported.unwrap_or(false);
    match decl {
        Declaration::FunctionDeclaration(func) => {
            if let Some(id) = &func.id {
                let name = id.name.to_string();
                record_local_decl(
                    &name,
                    DeclKind::Function,
                    lines.line_of(func.span.start),
                    is_exported,
                    facts,
                );
                record_function_facts(&name, func, source, lines, semantic, false, facts);
            }
        }
        Declaration::ClassDeclaration(class) => {
            record_class(class, source, lines, semantic, is_exported, facts);
        }
        Declaration::VariableDeclaration(var_decl) => {
            for d in &var_decl.declarations {
                let line = lines.line_of(d.span.start);
                if let BindingPattern::BindingIdentifier(id) = &d.id {
                    let name = id.name.to_string();
                    record_local_decl(&name, DeclKind::Variable, line, is_exported, facts);
                    if let Some(init) = &d.init {
                        record_var_initializer(&name, line, init, source, lines, semantic, facts);
                    }
                    continue;
                }
                if is_exported {
                    record_destructured_exports(&d.id, line, facts);
                }
            }
        }
        Declaration::TSInterfaceDeclaration(iface) => {
            let name = iface.id.name.to_string();
            let line = lines.line_of(iface.span.start);
            record_local_decl(&name, DeclKind::Interface, line, is_exported, facts);
            if !iface.declare {
                record_interface(iface, source, literal_spans, line, facts);
            }
        }
        Declaration::TSTypeAliasDeclaration(alias) => {
            let name = alias.id.name.to_string();
            let line = lines.line_of(alias.span.start);
            record_local_decl(&name, DeclKind::TypeAlias, line, is_exported, facts);
            if !alias.declare {
                record_type_alias(alias, source, literal_spans, line, facts);
            }
        }
        Declaration::TSEnumDeclaration(en) => {
            let name = en.id.name.to_string();
            let line = lines.line_of(en.span.start);
            let kind = if en.r#const {
                DeclKind::ConstEnum
            } else {
                DeclKind::Enum
            };
            record_local_decl(&name, kind, line, is_exported, facts);
            if !en.declare {
                record_enum_shape(en, source, literal_spans, line, facts);
            }
        }
        _ => {}
    }
}

fn record_function_facts(
    name: &str,
    func: &Function<'_>,
    source: &str,
    lines: &LineIndex,
    semantic: &Semantic<'_>,
    is_default: bool,
    facts: &mut FileFacts,
) {
    if let Some(ret) = &func.return_type
        && let Some(ty) = extract_primary_type_name(&ret.type_annotation)
    {
        facts.fn_return_types.insert(name.to_string(), ty);
    }

    if let Some(body) = &func.body {
        facts.top_level_fn_count += 1;
        if let Some(fwd) = extract_forward_candidate(
            name,
            &func.params,
            Some(body),
            None,
            lines.line_of(func.span.start),
            false,
            false,
            &facts.rel_path,
            facts.is_server_actions,
            source,
        ) {
            facts.top_level_forwards.push(fwd);
        }
        let callable = CallableBody::Block(body);
        record_hooks_if_applicable(name, lines.line_of(func.span.start), callable, facts);
        if facts.is_jsx && (is_default || starts_uppercase(name)) {
            let comp_id = if is_default { "default" } else { name };
            if let Some(comp) = analyze_component(
                comp_id,
                name,
                lines.line_of(func.span.start),
                &func.params,
                callable,
                None,
                lines,
                semantic,
            ) {
                facts.components.push(comp);
            }
        }
    }
}

fn record_var_initializer(
    name: &str,
    line: u32,
    init: &Expression<'_>,
    source: &str,
    lines: &LineIndex,
    semantic: &Semantic<'_>,
    facts: &mut FileFacts,
) {
    let unwrapped_init = unwrap_ts_expr(init);
    match unwrapped_init {
        Expression::ArrowFunctionExpression(arrow) => {
            facts.top_level_fn_count += 1;
            if let Some(ret) = &arrow.return_type
                && let Some(ty) = extract_primary_type_name(&ret.type_annotation)
            {
                facts.fn_return_types.insert(name.to_string(), ty);
            }
            if let Some(fwd) = extract_forward_candidate(
                name,
                &arrow.params,
                arrow.body.as_function_body(),
                arrow.body.as_expression(),
                line,
                false,
                false,
                &facts.rel_path,
                facts.is_server_actions,
                source,
            ) {
                facts.top_level_forwards.push(fwd);
            }
            let callable = CallableBody::from_arrow(&arrow.body);
            record_hooks_if_applicable(name, line, callable, facts);
            if facts.is_jsx
                && starts_uppercase(name)
                && let Some(comp) = analyze_component(
                    name,
                    name,
                    line,
                    &arrow.params,
                    callable,
                    None,
                    lines,
                    semantic,
                )
            {
                facts.components.push(comp);
            }
            return;
        }
        Expression::FunctionExpression(func) => {
            facts.top_level_fn_count += 1;
            if let Some(ret) = &func.return_type
                && let Some(ty) = extract_primary_type_name(&ret.type_annotation)
            {
                facts.fn_return_types.insert(name.to_string(), ty);
            }
            if let Some(body) = &func.body {
                if let Some(fwd) = extract_forward_candidate(
                    name,
                    &func.params,
                    Some(body),
                    None,
                    line,
                    false,
                    false,
                    &facts.rel_path,
                    facts.is_server_actions,
                    source,
                ) {
                    facts.top_level_forwards.push(fwd);
                }
                let callable = CallableBody::Block(body);
                record_hooks_if_applicable(name, line, callable, facts);
                if facts.is_jsx
                    && starts_uppercase(name)
                    && let Some(comp) = analyze_component(
                        name,
                        name,
                        line,
                        &func.params,
                        callable,
                        None,
                        lines,
                        semantic,
                    )
                {
                    facts.components.push(comp);
                }
            }
            return;
        }
        _ => {}
    }

    if let Some(wrapped) = unwrap_component_expr(init) {
        if starts_uppercase(name) || is_hook_name(name) {
            record_wrapped_component(name, name, wrapped, lines, semantic, facts);
        }
    } else if let Some(inner_ident) = wrapped_component_ident(init) {
        facts
            .component_wrappers
            .insert(name.to_string(), inner_ident);
    }

    if let Some(is_collection) = classify_mutable_state_init(unwrapped_init) {
        facts.module_states.insert(
            name.to_string(),
            ModuleStateDecl {
                name: name.to_string(),
                line,
                is_collection,
            },
        );
    }
}

fn record_wrapped_component(
    comp_id: &str,
    display_name: &str,
    wrapped: &Expression<'_>,
    lines: &LineIndex,
    semantic: &Semantic<'_>,
    facts: &mut FileFacts,
) {
    match wrapped {
        Expression::ArrowFunctionExpression(arrow) => {
            let line = lines.line_of(arrow.span.start);
            let callable = CallableBody::from_arrow(&arrow.body);
            record_hooks_if_applicable(display_name, line, callable, facts);
            if facts.is_jsx
                && let Some(comp) = analyze_component(
                    comp_id,
                    display_name,
                    line,
                    &arrow.params,
                    callable,
                    None,
                    lines,
                    semantic,
                )
            {
                facts.components.push(comp);
            }
        }
        Expression::FunctionExpression(func) => {
            let Some(body) = &func.body else {
                return;
            };
            let line = lines.line_of(func.span.start);
            let callable = CallableBody::Block(body);
            record_hooks_if_applicable(display_name, line, callable, facts);
            if facts.is_jsx
                && let Some(comp) = analyze_component(
                    comp_id,
                    display_name,
                    line,
                    &func.params,
                    callable,
                    None,
                    lines,
                    semantic,
                )
            {
                facts.components.push(comp);
            }
        }
        _ => {}
    }
}

fn classify_mutable_state_init(expr: &Expression<'_>) -> Option<bool> {
    match expr {
        Expression::ObjectExpression(_) => Some(false),
        Expression::ArrayExpression(_) => Some(true),
        Expression::NewExpression(new_expr) => {
            let Expression::Identifier(callee) = &new_expr.callee else {
                return None;
            };
            if COLLECTIONS.contains(&callee.name.as_str()) {
                Some(true)
            } else {
                None
            }
        }
        _ => None,
    }
}

fn record_class(
    class: &Class<'_>,
    source: &str,
    lines: &LineIndex,
    semantic: &Semantic<'_>,
    is_exported: bool,
    facts: &mut FileFacts,
) {
    let Some(id) = &class.id else {
        return;
    };
    let name = id.name.to_string();
    let line = lines.line_of(class.span.start);
    record_local_decl(&name, DeclKind::Class, line, is_exported, facts);

    let is_data = class
        .decorators
        .iter()
        .any(|d| DATA_CLASS_DECORATORS.contains(&decorator_name(d).as_str()));
    let mut implements = Vec::new();
    for imp in &class.implements {
        if let Some(n) = ts_type_name_root(&imp.expression) {
            implements.push(n);
        }
    }
    let mut extends = Vec::new();
    if let Some(heritage) = &class.heritage
        && let Some(n) = expr_ident_name(&heritage.expression)
    {
        extends.push(n);
    }

    let mut methods = 0u32;
    let mut open_method_count = 0u32;
    let mut public_mutable_fields = Vec::new();
    let mut field_types = FxHashMap::default();
    let mut self_made_fields: FxHashSet<String> = FxHashSet::default();
    let mut ctor_line = None;
    let mut ctor_params = Vec::new();
    let mut inject_calls = Vec::new();
    let mut ctor_has_decorated_param = false;

    for element in &class.body.body {
        match element {
            ClassElement::PropertyDefinition(prop) => {
                let prop_name = property_key_name(&prop.key);
                let type_name = prop
                    .type_annotation
                    .as_ref()
                    .and_then(|ta| extract_primary_type_name(&ta.type_annotation));
                if let (Some(pn), Some(tn)) = (&prop_name, &type_name) {
                    field_types.insert(pn.clone(), tn.clone());
                }
                if let Some(val) = &prop.value {
                    if let Some(ic) = extract_inject_call(val, source) {
                        inject_calls.push(ic);
                    }
                    if let Expression::NewExpression(ne) = unwrap_ts_expr(val)
                        && let Some(pn) = &prop_name
                    {
                        self_made_fields.insert(pn.clone());
                        if let Some(cn) = expr_ident_name(&ne.callee) {
                            field_types.entry(pn.clone()).or_insert(cn);
                        }
                    }
                }
                let is_static = prop.r#static;
                let is_callable_init = prop.value.as_ref().is_some_and(is_callable_expr);
                if is_callable_init {
                    if !is_static {
                        methods += 1;
                    }
                    continue;
                }
                let hidden = is_static
                    || prop.readonly
                    || matches!(
                        prop.accessibility,
                        Some(TSAccessibility::Private | TSAccessibility::Protected)
                    )
                    || matches!(prop.key, PropertyKey::PrivateIdentifier(_));
                let is_rune = prop.value.as_ref().is_some_and(is_state_rune_call);
                if !hidden
                    && prop.decorators.is_empty()
                    && !is_rune
                    && let Some(pn) = prop_name
                {
                    let is_callable_type = prop
                        .type_annotation
                        .as_ref()
                        .is_some_and(|ta| is_callable_ts_type(&ta.type_annotation));
                    let is_collection_type = prop
                        .type_annotation
                        .as_ref()
                        .is_some_and(|ta| is_collection_ts_type(&ta.type_annotation))
                        || prop
                            .value
                            .as_ref()
                            .and_then(|v| classify_mutable_state_init(unwrap_ts_expr(v)))
                            .unwrap_or(false);
                    public_mutable_fields.push(ClassFieldInfo {
                        name: pn.clone(),
                        line: lines.line_of(prop.span.start),
                        type_name,
                        is_callable_type,
                        is_collection_type,
                        is_self_made_new: self_made_fields.contains(&pn),
                    });
                }
            }
            ClassElement::MethodDefinition(method) => {
                if method.kind == MethodDefinitionKind::Constructor {
                    ctor_line = Some(lines.line_of(method.span.start));
                    for param in &method.value.params.items {
                        if !param.decorators.is_empty() {
                            ctor_has_decorated_param = true;
                        }
                        let param_name = binding_ident_name(&param.pattern);
                        let p_type = param
                            .type_annotation
                            .as_ref()
                            .and_then(|ta| extract_primary_type_name(&ta.type_annotation));
                        let is_obj_lit = param.type_annotation.as_ref().is_some_and(|ta| {
                            matches!(ta.type_annotation, TSType::TSTypeLiteral(_))
                        });
                        ctor_params.push(CtorParamInfo {
                            name: param_name.clone().unwrap_or_default(),
                            type_name: p_type.clone(),
                            is_decorated: !param.decorators.is_empty(),
                            is_object_type_literal: is_obj_lit,
                        });
                        if param.accessibility.is_some() || param.readonly {
                            if let (Some(pn), Some(tn)) = (&param_name, &p_type) {
                                field_types.insert(pn.clone(), tn.clone());
                            }
                            let hidden = param.readonly
                                || matches!(
                                    param.accessibility,
                                    Some(TSAccessibility::Private | TSAccessibility::Protected)
                                );
                            if !hidden && let Some(pn) = param_name {
                                let is_callable_type = param
                                    .type_annotation
                                    .as_ref()
                                    .is_some_and(|ta| is_callable_ts_type(&ta.type_annotation));
                                let is_collection_type = param
                                    .type_annotation
                                    .as_ref()
                                    .is_some_and(|ta| is_collection_ts_type(&ta.type_annotation));
                                public_mutable_fields.push(ClassFieldInfo {
                                    name: pn,
                                    line: lines.line_of(param.span.start),
                                    type_name: p_type,
                                    is_callable_type,
                                    is_collection_type,
                                    is_self_made_new: false,
                                });
                            }
                        }
                    }
                    if let Some(body) = &method.value.body {
                        collect_ctor_assignments(
                            body,
                            source,
                            &mut self_made_fields,
                            &mut field_types,
                            &mut inject_calls,
                        );
                    }
                } else if matches!(
                    method.kind,
                    MethodDefinitionKind::Method | MethodDefinitionKind::Set
                ) && !method.r#static
                    && !(is_data && !method.decorators.is_empty())
                {
                    methods += 1;
                }
            }
            _ => {}
        }
    }

    let mut method_forwards = Vec::new();
    for element in &class.body.body {
        let ClassElement::MethodDefinition(method) = element else {
            continue;
        };
        if method.kind != MethodDefinitionKind::Method
            || method.r#static
            || matches!(
                method.accessibility,
                Some(TSAccessibility::Private | TSAccessibility::Protected)
            )
            || matches!(method.key, PropertyKey::PrivateIdentifier(_))
        {
            continue;
        }
        let Some(m_name) = property_key_name(&method.key) else {
            continue;
        };
        open_method_count += 1;
        if !method.decorators.is_empty() {
            continue;
        }
        if let Some(body) = &method.value.body
            && let Some(mut fwd) = extract_forward_candidate(
                &format!("{name}.{m_name}"),
                &method.value.params,
                Some(body),
                None,
                lines.line_of(method.span.start),
                true,
                false,
                &facts.rel_path,
                facts.is_server_actions,
                source,
            )
        {
            fwd.method_name = Some(m_name);
            if let Some(field) = &fwd.this_field {
                fwd.self_made_new = self_made_fields.contains(field);
            }
            method_forwards.push(fwd);
        }
    }

    let is_injected_class = (!class.decorators.is_empty() && !is_data) || ctor_has_decorated_param;

    analyze_class_body(
        &name,
        class,
        &field_types,
        lines,
        semantic,
        &mut facts.class_refs,
    );

    facts.classes.push(ClassDeclInfo {
        name,
        line,
        is_data,
        is_injected_class,
        methods,
        public_mutable_fields,
        field_types,
        implements,
        extends,
        ctor_line,
        ctor_params,
        inject_calls,
        open_method_count,
        method_forwards,
    });
}

fn collect_ctor_assignments(
    body: &FunctionBody<'_>,
    source: &str,
    self_made_fields: &mut FxHashSet<String>,
    field_types: &mut FxHashMap<String, String>,
    inject_calls: &mut Vec<InjectCallInfo>,
) {
    for stmt in &body.statements {
        let Statement::ExpressionStatement(es) = stmt else {
            continue;
        };
        let Expression::AssignmentExpression(assign) = &es.expression else {
            continue;
        };
        if let Some(ic) = extract_inject_call(&assign.right, source) {
            inject_calls.push(ic);
        }
        if let AssignmentTarget::StaticMemberExpression(member) = &assign.left
            && matches!(member.object, Expression::ThisExpression(_))
        {
            let field = member.property.name.to_string();
            if let Expression::NewExpression(ne) = unwrap_ts_expr(&assign.right) {
                self_made_fields.insert(field.clone());
                if let Some(cn) = expr_ident_name(&ne.callee) {
                    field_types.entry(field).or_insert(cn);
                }
            }
        }
    }
}

fn record_interface(
    iface: &TSInterfaceDeclaration<'_>,
    source: &str,
    literal_spans: &[(usize, usize)],
    line: u32,
    facts: &mut FileFacts,
) {
    let (members, mut parts, is_callback_only) =
        collect_signature_members(&iface.body.body, source, literal_spans);

    let mut extends = Vec::new();
    let mut heritage_parts = Vec::new();
    for h in &iface.extends {
        heritage_parts.push(normalize_type_text(h.span, source, literal_spans));
        if let Some(n) = ts_type_name_root(&h.type_name) {
            extends.push(n);
        }
    }

    facts.interfaces.insert(
        iface.id.name.to_string(),
        InterfaceDeclInfo {
            name: iface.id.name.to_string(),
            members,
            extends,
            utilities: Vec::new(),
            is_callback_only,
        },
    );

    if !parts.is_empty() {
        parts.sort();
        let params = iface
            .type_parameters
            .as_ref()
            .map(|tp| {
                tp.params
                    .iter()
                    .map(|p| normalize_type_text(p.span, source, literal_spans))
                    .collect::<Vec<_>>()
                    .join(",")
            })
            .unwrap_or_default();
        let head = if heritage_parts.is_empty() {
            "interface ".to_string()
        } else {
            format!("interface extends {}", heritage_parts.join(", "))
        };
        facts.type_shapes.push(TypeShapeInfo {
            name: iface.id.name.to_string(),
            line,
            shape: format!("{head}<{params}>{}", parts.join(";")),
            member_count: u32::try_from(parts.len()).unwrap_or(0),
        });
    }
}

fn collect_signature_members(
    sigs: &[TSSignature<'_>],
    source: &str,
    literal_spans: &[(usize, usize)],
) -> (FxHashSet<String>, Vec<String>, bool) {
    let mut members = FxHashSet::default();
    let mut parts = Vec::with_capacity(sigs.len());
    let mut all_callable = !sigs.is_empty();
    for sig in sigs {
        parts.push(normalize_type_text(sig.span(), source, literal_spans));
        record_single_signature(sig, &mut members, &mut all_callable);
    }
    (members, parts, all_callable)
}

fn record_single_signature(
    sig: &TSSignature<'_>,
    members: &mut FxHashSet<String>,
    all_callable: &mut bool,
) {
    if let Some(name) = signature_member_name(sig) {
        members.insert(name);
    }
    if !is_callable_signature(sig) {
        *all_callable = false;
    }
}

fn is_callable_signature(sig: &TSSignature<'_>) -> bool {
    match sig {
        TSSignature::TSCallSignatureDeclaration(_) | TSSignature::TSMethodSignature(_) => true,
        TSSignature::TSPropertySignature(p) => p
            .type_annotation
            .as_ref()
            .is_some_and(|ta| is_callable_ts_type(&ta.type_annotation)),
        _ => false,
    }
}

fn record_type_alias(
    alias: &TSTypeAliasDeclaration<'_>,
    source: &str,
    literal_spans: &[(usize, usize)],
    line: u32,
    facts: &mut FileFacts,
) {
    let (head, mut parts) = match &alias.type_annotation {
        TSType::TSTypeLiteral(lit) => {
            let (members, parts, is_callback_only) =
                collect_signature_members(&lit.members, source, literal_spans);
            facts.interfaces.insert(
                alias.id.name.to_string(),
                InterfaceDeclInfo {
                    name: alias.id.name.to_string(),
                    members,
                    extends: Vec::new(),
                    utilities: Vec::new(),
                    is_callback_only,
                },
            );
            ("interface ", parts)
        }
        TSType::TSUnionType(u) => (
            "union",
            u.types
                .iter()
                .map(|t| normalize_type_text(t.span(), source, literal_spans))
                .collect(),
        ),
        TSType::TSFunctionType(_) => {
            facts.interfaces.insert(
                alias.id.name.to_string(),
                InterfaceDeclInfo {
                    name: alias.id.name.to_string(),
                    members: FxHashSet::default(),
                    extends: Vec::new(),
                    utilities: Vec::new(),
                    is_callback_only: true,
                },
            );
            return;
        }
        TSType::TSIntersectionType(_)
        | TSType::TSTypeReference(_)
        | TSType::TSParenthesizedType(_) => {
            record_type_alias_contract(alias, facts);
            return;
        }
        _ => return,
    };

    if parts.is_empty() {
        return;
    }
    parts.sort();
    let params = alias
        .type_parameters
        .as_ref()
        .map(|tp| {
            tp.params
                .iter()
                .map(|p| normalize_type_text(p.span, source, literal_spans))
                .collect::<Vec<_>>()
                .join(",")
        })
        .unwrap_or_default();
    facts.type_shapes.push(TypeShapeInfo {
        name: alias.id.name.to_string(),
        line,
        shape: format!("{head}<{params}>{}", parts.join(";")),
        member_count: u32::try_from(parts.len()).unwrap_or(0),
    });
}

#[derive(Default)]
struct ContractAccum {
    members: FxHashSet<String>,
    extends: Vec<String>,
    utilities: Vec<UtilityContractBranch>,
}

fn record_type_alias_contract(alias: &TSTypeAliasDeclaration<'_>, facts: &mut FileFacts) {
    let type_params: FxHashSet<String> = alias
        .type_parameters
        .as_ref()
        .map(|tp| tp.params.iter().map(|p| p.name.name.to_string()).collect())
        .unwrap_or_default();
    let mut acc = ContractAccum::default();
    collect_contract_type_info(&alias.type_annotation, &type_params, &mut acc);
    if acc.members.is_empty() && acc.extends.is_empty() && acc.utilities.is_empty() {
        return;
    }
    let name = alias.id.name.to_string();
    facts.interfaces.insert(
        name.clone(),
        InterfaceDeclInfo {
            name,
            members: acc.members,
            extends: acc.extends,
            utilities: acc.utilities,
            is_callback_only: false,
        },
    );
}

fn collect_contract_type_info(
    ty: &TSType<'_>,
    type_params: &FxHashSet<String>,
    acc: &mut ContractAccum,
) {
    match ty {
        TSType::TSParenthesizedType(paren) => {
            collect_contract_type_info(&paren.type_annotation, type_params, acc);
        }
        TSType::TSIntersectionType(inter) => {
            collect_intersection_contract(&inter.types, type_params, acc);
        }
        TSType::TSTypeLiteral(lit) => {
            collect_type_literal_member_names(lit, &mut acc.members);
        }
        TSType::TSTypeReference(tr) => {
            collect_type_ref_contract(tr, type_params, acc);
        }
        _ => {}
    }
}

fn collect_intersection_contract(
    branches: &[TSType<'_>],
    type_params: &FxHashSet<String>,
    acc: &mut ContractAccum,
) {
    for branch in branches {
        collect_contract_type_info(branch, type_params, acc);
    }
}

fn collect_type_literal_member_names(
    lit: &oxc_ast::ast::TSTypeLiteral<'_>,
    members: &mut FxHashSet<String>,
) {
    for sig in &lit.members {
        if let Some(name) = signature_member_name(sig) {
            members.insert(name);
        }
    }
}

fn signature_member_name(sig: &TSSignature<'_>) -> Option<String> {
    match sig {
        TSSignature::TSMethodSignature(ms) => property_key_name(&ms.key),
        TSSignature::TSPropertySignature(ps) => property_key_name(&ps.key),
        _ => None,
    }
}

fn collect_type_ref_contract(
    tr: &oxc_ast::ast::TSTypeReference<'_>,
    type_params: &FxHashSet<String>,
    acc: &mut ContractAccum,
) {
    let TSTypeName::IdentifierReference(ident) = &tr.type_name else {
        return;
    };
    let name = ident.name.as_str();
    if type_params.contains(name) {
        return;
    }
    if matches!(name, "Readonly" | "Partial" | "Required") {
        collect_utility_ref_contract(name, tr, type_params, acc);
        return;
    }
    acc.extends.push(name.to_string());
}

fn collect_utility_ref_contract(
    name: &str,
    tr: &oxc_ast::ast::TSTypeReference<'_>,
    type_params: &FxHashSet<String>,
    acc: &mut ContractAccum,
) {
    let Some(args) = &tr.type_arguments else {
        acc.extends.push(name.to_string());
        return;
    };
    if args.params.len() != 1 {
        acc.extends.push(name.to_string());
        return;
    }
    let mut inner = ContractAccum::default();
    collect_contract_type_info(&args.params[0], type_params, &mut inner);
    acc.utilities.push(UtilityContractBranch {
        name: name.to_string(),
        members: inner.members,
        extends: inner.extends,
        utilities: inner.utilities,
    });
}

fn record_enum_shape(
    en: &TSEnumDeclaration<'_>,
    source: &str,
    literal_spans: &[(usize, usize)],
    line: u32,
    facts: &mut FileFacts,
) {
    if en.body.members.is_empty() {
        return;
    }
    let mut parts: Vec<String> = en
        .body
        .members
        .iter()
        .map(|m| normalize_type_text(m.span, source, literal_spans))
        .collect();
    parts.sort();
    facts.type_shapes.push(TypeShapeInfo {
        name: en.id.name.to_string(),
        line,
        shape: format!("enum<>{}", parts.join(";")),
        member_count: u32::try_from(parts.len()).unwrap_or(0),
    });
}

fn record_hooks_if_applicable(
    name: &str,
    line: u32,
    body: CallableBody<'_>,
    facts: &mut FileFacts,
) {
    if !is_hook_name(name) && !(facts.is_jsx && starts_uppercase(name)) {
        return;
    }
    let (state, effects) = count_hooks_in_body(body);
    if state + effects > 0 {
        facts.hooks.push(HookCountInfo {
            name: name.to_string(),
            line,
            state,
            effects,
        });
    }
}

fn collect_decorator_metadata_type_names(program: &Program<'_>) -> FxHashSet<String> {
    let mut out = FxHashSet::default();
    for stmt in &program.body {
        let class = match stmt {
            Statement::ClassDeclaration(c) => Some(c.as_ref()),
            Statement::ExportDeclaration(e) => match &e.declaration {
                Declaration::ClassDeclaration(c) => Some(c.as_ref()),
                _ => None,
            },
            Statement::ExportDefaultDeclaration(e) => match &e.declaration {
                ExportDefaultDeclarationKind::ClassDeclaration(c) => Some(c.as_ref()),
                _ => None,
            },
            _ => None,
        };
        let Some(cls) = class else {
            continue;
        };
        let class_decorated = !cls.decorators.is_empty();
        for elem in &cls.body.body {
            match elem {
                ClassElement::MethodDefinition(m) => {
                    let has_param_dec = m
                        .value
                        .params
                        .items
                        .iter()
                        .any(|p| !p.decorators.is_empty());
                    let decorated = if m.kind == MethodDefinitionKind::Constructor {
                        class_decorated || has_param_dec
                    } else {
                        !m.decorators.is_empty() || has_param_dec
                    };
                    if decorated {
                        for p in &m.value.params.items {
                            if let Some(ta) = &p.type_annotation
                                && let Some(ty) = extract_primary_type_name(&ta.type_annotation)
                            {
                                out.insert(ty);
                            }
                        }
                    }
                }
                ClassElement::PropertyDefinition(p) if !p.decorators.is_empty() => {
                    if let Some(ta) = &p.type_annotation
                        && let Some(ty) = extract_primary_type_name(&ta.type_annotation)
                    {
                        out.insert(ty);
                    }
                }
                _ => {}
            }
        }
    }
    out
}

fn count_code_lines(program: &Program<'_>, source: &str, lines: &LineIndex) -> u32 {
    let mut comment_ranges: Vec<(usize, usize)> = program
        .comments
        .iter()
        .map(|c| (c.span.start as usize, c.span.end as usize))
        .collect();
    comment_ranges.sort_unstable();

    let mut coded: FxHashSet<u32> = FxHashSet::default();
    for stmt in &program.body {
        if is_data_statement(stmt, source) {
            continue;
        }
        let span = stmt.span();
        if span.start >= span.end {
            continue;
        }
        let first = lines.line_of(span.start) as usize;
        let last = lines.line_of(span.end.saturating_sub(1)) as usize;
        for line_no in first..=last {
            if line_has_code_outside_comments(
                source,
                lines,
                line_no.saturating_sub(1),
                &comment_ranges,
            ) {
                coded.insert(u32::try_from(line_no).unwrap_or(0));
            }
        }
    }
    u32::try_from(coded.len()).unwrap_or(0)
}

fn line_has_code_outside_comments(
    source: &str,
    lines: &LineIndex,
    line_zero: usize,
    comments: &[(usize, usize)],
) -> bool {
    let Some(&raw_start) = lines.starts.get(line_zero) else {
        return false;
    };
    let start = raw_start as usize;
    let end = lines
        .starts
        .get(line_zero + 1)
        .map(|&v| v as usize)
        .unwrap_or(source.len());
    let mut pos = start;
    let idx = comments.partition_point(|&(_, c_end)| c_end <= start);
    for &(c_start, c_end) in &comments[idx..] {
        if c_start >= end {
            break;
        }
        if c_start > pos && !source[pos..c_start].trim().is_empty() {
            return true;
        }
        pos = pos.max(c_end);
        if pos >= end {
            return false;
        }
    }
    pos < end && !source[pos..end].trim().is_empty()
}

pub fn unwrap_ts_expr<'b, 'a>(mut expr: &'b Expression<'a>) -> &'b Expression<'a> {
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

pub fn extract_primary_type_name(ty: &TSType<'_>) -> Option<String> {
    match ty {
        TSType::TSTypeReference(tr) => ts_type_name_root(&tr.type_name),
        TSType::TSUnionType(u) => {
            let non_null: Vec<&TSType<'_>> = u
                .types
                .iter()
                .filter(|t| !matches!(t, TSType::TSNullKeyword(_) | TSType::TSUndefinedKeyword(_)))
                .collect();
            if non_null.len() == 1 {
                extract_primary_type_name(non_null[0])
            } else {
                None
            }
        }
        TSType::TSParenthesizedType(p) => extract_primary_type_name(&p.type_annotation),
        _ => None,
    }
}

pub fn is_callable_ts_type(ty: &TSType<'_>) -> bool {
    match ty {
        TSType::TSFunctionType(_) => true,
        TSType::TSTypeReference(tr) => {
            ts_type_name_root(&tr.type_name).is_some_and(|n| n == "Function")
        }
        TSType::TSUnionType(u) => u.types.iter().any(is_callable_ts_type),
        TSType::TSParenthesizedType(p) => is_callable_ts_type(&p.type_annotation),
        _ => false,
    }
}

pub fn is_collection_ts_type(ty: &TSType<'_>) -> bool {
    match ty {
        TSType::TSArrayType(_) => true,
        TSType::TSTypeReference(tr) => {
            ts_type_name_root(&tr.type_name).is_some_and(|n| COLLECTIONS.contains(&n.as_str()))
        }
        TSType::TSUnionType(u) => u.types.iter().any(is_collection_ts_type),
        TSType::TSParenthesizedType(p) => is_collection_ts_type(&p.type_annotation),
        _ => false,
    }
}

pub fn ts_type_name_root(name: &TSTypeName<'_>) -> Option<String> {
    match name {
        TSTypeName::IdentifierReference(id) => Some(id.name.to_string()),
        TSTypeName::QualifiedName(q) => Some(q.right.name.to_string()),
        TSTypeName::ThisExpression(_) => None,
    }
}

pub fn expr_ident_name(expr: &Expression<'_>) -> Option<String> {
    match unwrap_ts_expr(expr) {
        Expression::Identifier(id) => Some(id.name.to_string()),
        Expression::StaticMemberExpression(m) => Some(m.property.name.to_string()),
        _ => None,
    }
}

pub fn property_key_name(key: &PropertyKey<'_>) -> Option<String> {
    match key {
        PropertyKey::StaticIdentifier(id) => Some(id.name.to_string()),
        PropertyKey::StringLiteral(s) => Some(s.value.display().to_string()),
        _ => None,
    }
}

pub fn binding_ident_name(pat: &BindingPattern<'_>) -> Option<String> {
    match pat {
        BindingPattern::BindingIdentifier(id) => Some(id.name.to_string()),
        BindingPattern::AssignmentPattern(a) => binding_ident_name(&a.left),
        _ => None,
    }
}

fn decorator_name(d: &Decorator<'_>) -> String {
    let target = match &d.expression {
        Expression::CallExpression(call) => &call.callee,
        other => other,
    };
    expr_ident_name(target).unwrap_or_default()
}

fn is_state_rune_call(expr: &Expression<'_>) -> bool {
    let Expression::CallExpression(call) = unwrap_ts_expr(expr) else {
        return false;
    };
    let root = match &call.callee {
        Expression::Identifier(id) => id.name.as_str(),
        Expression::StaticMemberExpression(m) => match &m.object {
            Expression::Identifier(id) => id.name.as_str(),
            _ => return false,
        },
        _ => return false,
    };
    STATE_RUNES.contains(&root)
}

/// Collapses whitespace outside Oxc-parsed string and template literal spans while preserving
/// exact literal contents (including nested template literal types such as `` `${`show  all`}` ``).
fn normalize_type_text(span: Span, source: &str, literal_spans: &[(usize, usize)]) -> String {
    let start = span.start as usize;
    let end = (span.end as usize).min(source.len());
    if start >= end {
        return String::new();
    }
    let mut out = String::with_capacity(end - start);
    let mut pending_space = false;
    let mut pos = start;
    let first = literal_spans.partition_point(|&(_, lit_end)| lit_end <= start);

    for &(lit_start, lit_end) in &literal_spans[first..] {
        if lit_start >= end {
            break;
        }
        let seg_start = lit_start.max(pos);
        let seg_end = lit_end.min(end);
        if seg_start > pos {
            append_collapsed_text(&source[pos..seg_start], &mut out, &mut pending_space);
        }
        if seg_end > seg_start {
            if pending_space && !out.is_empty() {
                out.push(' ');
            }
            pending_space = false;
            out.push_str(&source[seg_start..seg_end]);
            pos = seg_end;
        }
    }
    if pos < end {
        append_collapsed_text(&source[pos..end], &mut out, &mut pending_space);
    }

    out.trim_end_matches([';', ',']).trim().to_string()
}

fn append_collapsed_text(text: &str, out: &mut String, pending_space: &mut bool) {
    for ch in text.chars() {
        if ch.is_whitespace() {
            *pending_space = true;
            continue;
        }
        if *pending_space && !out.is_empty() {
            out.push(' ');
        }
        *pending_space = false;
        out.push(ch);
    }
}

pub fn starts_uppercase(s: &str) -> bool {
    s.chars().next().is_some_and(|c| c.is_ascii_uppercase())
}

pub fn is_hook_name(s: &str) -> bool {
    s.strip_prefix("use")
        .is_some_and(|rest| rest.chars().next().is_some_and(|c| c.is_ascii_uppercase()))
}
