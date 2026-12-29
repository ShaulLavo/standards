use crate::boolean_chains::BooleanChainSite;
use crate::magic_numbers::TsMagicNumberFacts;
use crate::string_domains::TsStringDomainFacts;
use rustc_hash::{FxHashMap, FxHashSet};
use std::path::PathBuf;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeclKind {
    Class,
    Function,
    Variable,
    Enum,
    ConstEnum,
    Interface,
    TypeAlias,
}

impl DeclKind {
    pub fn is_runtime_value(self, keep_const_enums: bool) -> bool {
        match self {
            DeclKind::Class | DeclKind::Function | DeclKind::Variable | DeclKind::Enum => true,
            DeclKind::ConstEnum => keep_const_enums,
            DeclKind::Interface | DeclKind::TypeAlias => false,
        }
    }

    pub fn is_type_decl(self) -> bool {
        matches!(
            self,
            DeclKind::Class
                | DeclKind::Enum
                | DeclKind::ConstEnum
                | DeclKind::Interface
                | DeclKind::TypeAlias
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BindingKind {
    Named,
    Namespace,
    CommonJsRequire,
}

#[derive(Debug, Clone)]
pub struct ImportedBinding {
    pub local: String,
    /// `"default"`, `"*"`, or the exported identifier name.
    pub imported: String,
    pub kind: BindingKind,
    pub is_type_only: bool,
    pub used_as_value: bool,
    pub used_in_decorator_metadata: bool,
}

#[derive(Debug, Clone)]
pub struct ImportSpec {
    pub specifier: String,
    pub line: u32,
    pub is_type_only: bool,
    pub is_side_effect_only: bool,
    pub is_reexport: bool,
    pub is_export_all: bool,
    pub is_dynamic_require: bool,
    pub bindings: Vec<ImportedBinding>,
}

#[derive(Debug, Clone)]
pub struct LocalDecl {
    pub name: String,
    pub kind: DeclKind,
    pub line: u32,
    pub exported_as: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct ClassFieldInfo {
    pub name: String,
    pub line: u32,
    pub type_name: Option<String>,
    pub is_callable_type: bool,
    pub is_collection_type: bool,
    pub is_self_made_new: bool,
}

#[derive(Debug, Clone)]
pub struct ClassDeclInfo {
    pub name: String,
    pub line: u32,
    pub is_data: bool,
    pub is_injected_class: bool,
    pub methods: u32,
    pub public_mutable_fields: Vec<ClassFieldInfo>,
    /// All field type annotations (including private/readonly) for 1-hop receiver resolution.
    pub field_types: FxHashMap<String, String>,
    pub implements: Vec<String>,
    pub extends: Vec<String>,
    pub ctor_line: Option<u32>,
    pub ctor_params: Vec<CtorParamInfo>,
    pub inject_calls: Vec<InjectCallInfo>,
    pub open_method_count: u32,
    pub method_forwards: Vec<ForwardCandidate>,
}

#[derive(Debug, Clone)]
pub struct CtorParamInfo {
    pub name: String,
    pub type_name: Option<String>,
    pub is_decorated: bool,
    pub is_object_type_literal: bool,
}

#[derive(Debug, Clone)]
pub struct InjectCallInfo {
    pub display: String,
    pub token_name: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ForwardCandidate {
    pub name: String,
    pub line: u32,
    pub callee_root: String,
    pub callee_text: String,
    /// `Some(field)` when forwarding via `this.<field>.<method>(...)`.
    pub this_field: Option<String>,
    pub self_made_new: bool,
    /// Method name (when inside a class, for interface/abstract contract filtering).
    pub method_name: Option<String>,
    /// True if this is a framework route/server-action entry point.
    pub is_framework_entry: bool,
}

#[derive(Debug, Clone)]
pub struct UtilityContractBranch {
    pub name: String,
    pub members: FxHashSet<String>,
    pub extends: Vec<String>,
    pub utilities: Vec<UtilityContractBranch>,
}

#[derive(Debug, Clone)]
pub struct InterfaceDeclInfo {
    pub name: String,
    pub members: FxHashSet<String>,
    pub extends: Vec<String>,
    pub utilities: Vec<UtilityContractBranch>,
    /// True if every member is a call signature or function-typed property (handler/callback slot).
    pub is_callback_only: bool,
}

#[derive(Debug, Clone)]
pub struct TypeShapeInfo {
    pub name: String,
    pub line: u32,
    pub shape: String,
    pub member_count: u32,
}

#[derive(Debug, Clone)]
pub struct ModuleStateDecl {
    pub name: String,
    pub line: u32,
    pub is_collection: bool,
}

#[derive(Debug, Clone)]
pub struct HookCountInfo {
    pub name: String,
    pub line: u32,
    pub state: u32,
    pub effects: u32,
}

#[derive(Debug, Clone)]
pub struct ForwardRefSite {
    pub line: u32,
    pub owner: String,
    pub target_name: String,
    pub target_ident: Option<String>,
}

#[derive(Debug, Clone)]
pub struct PropPass {
    pub child_tag: String,
    pub attr: String,
    pub line: u32,
}

#[derive(Debug, Clone)]
pub struct PropUsage {
    pub line: u32,
    pub used: bool,
    pub passes: Vec<PropPass>,
}

#[derive(Debug, Clone)]
pub struct ComponentDeclInfo {
    pub id: String,
    pub name: String,
    pub line: u32,
    pub props: FxHashMap<String, PropUsage>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClassRefKind {
    /// Normal runtime value reference or method call on an annotated partner receiver.
    Value,
    /// Pure `new Partner(...)` / `register(new Partner(...))` inside a `static` method.
    StaticWiring,
}

#[derive(Debug, Clone)]
pub struct ClassRefSite {
    pub from_class: String,
    pub target_ident: String,
    pub line: u32,
    pub kind: ClassRefKind,
}

#[derive(Debug, Clone)]
pub enum ReceiverHint {
    Type(String),
    Factory(String),
}

#[derive(Debug, Clone)]
pub struct FieldMutationSite {
    pub receiver: ReceiverHint,
    pub field_name: String,
    pub line: u32,
    pub via_collection_mutator: bool,
}

#[derive(Debug, Clone)]
pub struct StateMutationSite {
    pub state_ident: String,
    pub line: u32,
    pub via_collection_mutator: bool,
}

#[derive(Debug, Clone)]
pub enum DefaultTypeExport {
    Local(String),
    AnonymousClass(FxHashSet<String>),
}

#[derive(Debug, Clone)]
pub struct FileFacts {
    pub abs_path: PathBuf,
    pub rel_path: String,
    pub package_dir: String,
    pub is_module: bool,
    pub is_jsx: bool,
    pub is_sfc: bool,
    pub is_js: bool,
    pub has_di_forward_ref_import: bool,
    pub has_angular_import: bool,
    pub is_server_actions: bool,
    pub code_lines: u32,
    pub imports: Vec<ImportSpec>,
    pub local_decls: FxHashMap<String, LocalDecl>,
    /// Local declarations that bind in TypeScript's type space (class/enum/interface/type alias).
    pub local_type_decls: FxHashSet<String>,
    /// Exported local symbol name -> original local name (for `export { a as b }`).
    pub local_exports: FxHashMap<String, String>,
    /// Export names explicitly marked type-only (`export type { a as b }`).
    pub type_only_local_exports: FxHashSet<String>,
    pub default_export_local: Option<String>,
    /// Type-space default export (`export default class`, `export default interface`, or bare `export default Ident`).
    pub default_type_export: Option<DefaultTypeExport>,
    pub classes: Vec<ClassDeclInfo>,
    pub interfaces: FxHashMap<String, InterfaceDeclInfo>,
    pub type_shapes: Vec<TypeShapeInfo>,
    pub module_states: FxHashMap<String, ModuleStateDecl>,
    pub top_level_fn_count: u32,
    pub top_level_forwards: Vec<ForwardCandidate>,
    pub hooks: Vec<HookCountInfo>,
    pub forward_refs: Vec<ForwardRefSite>,
    pub components: Vec<ComponentDeclInfo>,
    pub class_refs: Vec<ClassRefSite>,
    pub field_mutations: Vec<FieldMutationSite>,
    pub state_mutations: Vec<StateMutationSite>,
    /// Top-level function return type annotations (`fnName -> TypeName`) for 1-hop receiver resolution.
    pub fn_return_types: FxHashMap<String, String>,
    /// Wrapped component alias (e.g. `export default memo(MyComp)` -> `"MyComp"`).
    pub component_wrappers: FxHashMap<String, String>,
    pub string_domains: TsStringDomainFacts,
    pub magic_numbers: TsMagicNumberFacts,
    pub boolean_chains: Vec<BooleanChainSite>,
    pub component_file: Option<Box<structure_lint_core::model::Finding>>,
}
