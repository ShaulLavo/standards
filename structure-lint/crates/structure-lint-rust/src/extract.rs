use crate::cfg::TargetProfile;
use rustc_hash::{FxHashMap, FxHashSet};
use std::fs;
use std::path::Path;
use structure_lint_core::discover::{has_generated_header_str, normalize_rel_path};
use structure_lint_core::engine::{CollectMode, ScanError};
use syn::spanned::Spanned;
use syn::visit::{self, Visit};
use syn::{
    Arm, Attribute, BinOp, Expr, ExprAssign, ExprBinary, ExprCall, ExprMacro, ExprMethodCall,
    Field, FieldPat, FieldValue, Fields, FnArg, ForeignItem, GenericArgument, GenericParam,
    ImplItem, ImplItemFn, Item, ItemEnum, ItemFn, ItemImpl, ItemMacro, ItemMod, ItemStatic,
    ItemStruct, ItemUse, Pat, PathArguments, ReturnType, StaticMutability, Stmt, TraitItem, Type,
    UseTree, Variant, Visibility,
};

const RUST_STDLIB_VALUES: &[&str] = &[
    "bool",
    "char",
    "str",
    "i8",
    "i16",
    "i32",
    "i64",
    "i128",
    "isize",
    "u8",
    "u16",
    "u32",
    "u64",
    "u128",
    "usize",
    "f32",
    "f64",
    "String",
    "Vec",
    "VecDeque",
    "LinkedList",
    "HashMap",
    "HashSet",
    "BTreeMap",
    "BTreeSet",
    "BinaryHeap",
    "FxHashMap",
    "FxHashSet",
    "IndexMap",
    "IndexSet",
    "SmallVec",
    "CompactString",
    "PathBuf",
    "Path",
    "OsString",
    "OsStr",
    "CString",
    "CStr",
    "Duration",
    "Instant",
    "SystemTime",
    "Cow",
    "PhantomData",
    "Range",
    "RangeInclusive",
    "Bytes",
    "BytesMut",
    "Value",
    "Url",
    "Uuid",
    "Regex",
    "GlobSet",
    "AtomicBool",
    "AtomicI8",
    "AtomicI16",
    "AtomicI32",
    "AtomicI64",
    "AtomicIsize",
    "AtomicU8",
    "AtomicU16",
    "AtomicU32",
    "AtomicU64",
    "AtomicUsize",
    "AtomicPtr",
    "NonZeroU8",
    "NonZeroU16",
    "NonZeroU32",
    "NonZeroU64",
    "NonZeroUsize",
    "NonZeroI32",
    "NonZeroI64",
];

const COLLECTION_MUTATORS: &[&str] = &[
    "push",
    "pop",
    "insert",
    "remove",
    "clear",
    "extend",
    "retain",
    "drain",
    "sort",
    "sort_by",
    "sort_by_key",
    "sort_unstable",
    "swap",
    "swap_remove",
    "append",
    "truncate",
    "entry",
    "set",
];

const INTERIOR_MUT_TYPES: &[&str] = &[
    "Mutex",
    "RwLock",
    "RefCell",
    "Cell",
    "OnceLock",
    "LazyLock",
    "OnceCell",
    "Lazy",
    "DashMap",
    "AtomicBool",
    "AtomicI8",
    "AtomicI16",
    "AtomicI32",
    "AtomicI64",
    "AtomicIsize",
    "AtomicU8",
    "AtomicU16",
    "AtomicU32",
    "AtomicU64",
    "AtomicUsize",
    "AtomicPtr",
];

const STATIC_WRITE_METHODS: &[&str] = &[
    "store",
    "swap",
    "fetch_add",
    "fetch_sub",
    "fetch_and",
    "fetch_or",
    "fetch_xor",
    "fetch_max",
    "fetch_min",
    "fetch_update",
    "compare_exchange",
    "compare_exchange_weak",
    "set",
    "write",
    "try_write",
    "borrow_mut",
    "try_borrow_mut",
    "get_mut",
    "push",
    "pop",
    "insert",
    "remove",
    "clear",
    "extend",
    "retain",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ItemVis {
    Crate,
    Private,
    Super,
    In(Vec<String>),
}

impl ItemVis {
    pub fn is_cross_module(&self) -> bool {
        !matches!(self, ItemVis::Private)
    }
}

#[derive(Debug, Clone)]
pub struct FlatUse {
    pub segments: Vec<String>,
    pub leading_colon: bool,
    pub alias: Option<String>,
    pub is_glob: bool,
    pub vis: ItemVis,
    pub line: u32,
}

#[derive(Debug, Clone)]
pub struct ExternalModDecl {
    pub name: String,
    pub path_attr: Option<String>,
    pub vis: ItemVis,
    pub line: u32,
}

#[derive(Debug, Clone)]
pub struct InlineModData {
    pub name: String,
    pub path_attr: Option<String>,
    pub vis: ItemVis,
    pub line: u32,
    pub module: ExtractedModule,
}

#[derive(Debug, Clone)]
pub struct SimpleType {
    pub leading_colon: bool,
    pub path: Vec<String>,
    pub args: Vec<SimpleType>,
}

#[derive(Debug, Clone)]
pub struct ApiTypeSite {
    pub line: u32,
    pub owner: String,
    pub types: Vec<SimpleType>,
}

#[derive(Debug, Clone)]
pub struct ExtractedField {
    pub name: String,
    pub is_pub: bool,
    pub line: u32,
    pub type_path: Option<Vec<String>>,
    pub raw_type_name: String,
    pub is_trait_object: bool,
    pub is_std_value: bool,
}

#[derive(Debug, Clone)]
pub struct ExtractedStruct {
    pub name: String,
    pub line: u32,
    pub is_repr_c: bool,
    pub is_copy: bool,
    pub is_serde_dto_candidate: bool,
    pub fields: Vec<ExtractedField>,
    pub shape: Option<(u32, String)>,
}

#[derive(Debug, Clone)]
pub struct ExtractedEnum {
    pub name: String,
    pub line: u32,
    pub is_repr_c: bool,
    pub shape: Option<(u32, String)>,
}

#[derive(Debug, Clone)]
pub struct ExtractedStatic {
    pub name: String,
    pub line: u32,
}

#[derive(Debug, Clone)]
pub struct CtorParam {
    pub type_path: Option<Vec<String>>,
    pub raw_type_name: String,
    pub is_trait_object: bool,
    pub is_std_value: bool,
}

#[derive(Debug, Clone)]
pub enum ForwardTarget {
    CallPath { path: Vec<String>, display: String },
    SelfFieldMethod { field: String, method: String },
}

#[derive(Debug, Clone)]
pub struct ForwardCandidate {
    pub name: String,
    pub line: u32,
    pub target: ForwardTarget,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum ReceiverRef {
    TypePath(Vec<String>),
    SelfField {
        owner_path: Vec<String>,
        field: String,
    },
}

#[derive(Debug, Clone)]
pub struct FieldWriteSite {
    pub receiver: ReceiverRef,
    pub field: String,
    pub line: u32,
}

#[derive(Debug, Clone)]
pub struct StaticWriteSite {
    pub path: Vec<String>,
    pub line: u32,
}

#[derive(Debug, Clone)]
pub struct TypeRefSite {
    pub owner_path: Vec<String>,
    pub target_path: Vec<String>,
    pub line: u32,
    pub is_non_wiring: bool,
}

#[derive(Debug, Clone)]
pub struct ExtractedImpl {
    pub self_ty_path: Vec<String>,
    pub is_trait_impl: bool,
    pub trait_impl_path: Option<(bool, Vec<String>)>,
    pub active_method_count: u32,
    pub has_mutating_method: bool,
    pub ctor_line: Option<u32>,
    pub ctor_params: Vec<CtorParam>,
    pub pub_method_count: usize,
    pub forwards: Vec<ForwardCandidate>,
}

#[derive(Debug, Clone, Default)]
pub struct ModRuleFacts {
    pub structs: Vec<ExtractedStruct>,
    pub enums: Vec<ExtractedEnum>,
    pub traits: Vec<String>,
    pub mutable_statics: Vec<ExtractedStatic>,
    pub impls: Vec<ExtractedImpl>,
    pub pub_api_types: Vec<ApiTypeSite>,
    pub free_pub_fn_count: usize,
    pub free_forwards: Vec<ForwardCandidate>,
    pub field_writes: Vec<FieldWriteSite>,
    pub static_writes: Vec<StaticWriteSite>,
    pub type_refs: Vec<TypeRefSite>,
}

#[derive(Debug, Clone, Default)]
pub struct ScopedBlock {
    pub parent: Option<usize>,
    pub uses: Vec<FlatUse>,
    pub paths: Vec<(Vec<String>, u32)>,
}

#[derive(Debug, Clone, Default)]
pub struct ExtractedModule {
    pub external_mods: Vec<ExternalModDecl>,
    pub inline_mods: Vec<InlineModData>,
    pub opaque_includes: u32,
    pub has_item_opaque_include: bool,
    pub local_defs: Vec<String>,
    pub local_type_defs: Vec<(String, ItemVis)>,
    pub local_macros: Vec<String>,
    pub external_aliases: Vec<String>,
    pub has_macro_item: bool,
    pub uses: Vec<FlatUse>,
    pub block_scopes: Vec<ScopedBlock>,
    pub qualified_paths: Vec<(Vec<String>, u32)>,
    pub rule_facts: ModRuleFacts,
}

#[derive(Debug, Clone)]
pub struct ExtractedFile {
    pub rel_path: String,
    pub is_generated: bool,
    pub is_active: bool,
    pub code_lines: u32,
    pub root_module: ExtractedModule,
}

pub fn extract_rust_file(
    root: &Path,
    abs_path: &Path,
    profile: &TargetProfile,
    mode: CollectMode,
) -> Result<ExtractedFile, ScanError> {
    let rel_path = normalize_rel_path(root, abs_path)
        .map_err(|err| ScanError::Setup(err.to_string()))?
        .unwrap_or_else(|| abs_path.to_string_lossy().replace('\\', "/"));
    let source = fs::read_to_string(abs_path)
        .map_err(|err| ScanError::Setup(format!("{rel_path}: cannot read Rust file: {err}")))?;
    let syntax = syn::parse_file(&source)
        .map_err(|err| ScanError::Setup(format!("{rel_path}: Rust syntax error: {err}")))?;
    let is_generated = has_generated_header_str(&source);
    if !profile.is_item_active(&syntax.attrs) {
        return Ok(ExtractedFile {
            rel_path,
            is_generated,
            is_active: false,
            code_lines: 0,
            root_module: ExtractedModule::default(),
        });
    }
    let code_lines = if is_generated {
        0
    } else {
        compute_code_lines(&source, &syntax, profile)
    };
    let collect_rules = mode == CollectMode::Full && !is_generated;
    let root_module = extract_module_items(&syntax.items, profile, collect_rules);
    Ok(ExtractedFile {
        rel_path,
        is_generated,
        is_active: true,
        code_lines,
        root_module,
    })
}

fn extract_module_items(
    items: &[Item],
    profile: &TargetProfile,
    collect_rules: bool,
) -> ExtractedModule {
    let mut out = ExtractedModule::default();

    for item in items {
        if !profile.is_item_active(item_attrs(item)) {
            continue;
        }
        extract_single_item(item, profile, collect_rules, &mut out);
    }

    dedup_module_vectors(&mut out);
    out
}

fn dedup_module_vectors(out: &mut ExtractedModule) {
    dedup_qualified_paths(&mut out.qualified_paths);
    for scope in &mut out.block_scopes {
        dedup_qualified_paths(&mut scope.paths);
    }
    dedup_type_refs(&mut out.rule_facts.type_refs);
    dedup_field_writes(&mut out.rule_facts.field_writes);
    dedup_static_writes(&mut out.rule_facts.static_writes);
}

fn dedup_qualified_paths(paths: &mut Vec<(Vec<String>, u32)>) {
    if paths.is_empty() {
        return;
    }
    let mut min_lines: FxHashMap<Vec<String>, u32> = FxHashMap::default();
    for (segs, line) in paths.drain(..) {
        min_lines
            .entry(segs)
            .and_modify(|l| *l = (*l).min(line))
            .or_insert(line);
    }
    *paths = min_lines.into_iter().collect();
    paths.sort();
}

fn dedup_type_refs(refs: &mut Vec<TypeRefSite>) {
    if refs.is_empty() {
        return;
    }
    let mut map: FxHashMap<(Vec<String>, Vec<String>), (u32, bool)> = FxHashMap::default();
    for tr in refs.drain(..) {
        map.entry((tr.owner_path, tr.target_path))
            .and_modify(|(line, non_wiring)| {
                *line = (*line).min(tr.line);
                *non_wiring |= tr.is_non_wiring;
            })
            .or_insert((tr.line, tr.is_non_wiring));
    }
    *refs = map
        .into_iter()
        .map(
            |((owner_path, target_path), (line, is_non_wiring))| TypeRefSite {
                owner_path,
                target_path,
                line,
                is_non_wiring,
            },
        )
        .collect();
}

fn dedup_field_writes(writes: &mut Vec<FieldWriteSite>) {
    if writes.is_empty() {
        return;
    }
    let mut min_lines: FxHashMap<(ReceiverRef, String), u32> = FxHashMap::default();
    for fw in writes.drain(..) {
        min_lines
            .entry((fw.receiver, fw.field))
            .and_modify(|l| *l = (*l).min(fw.line))
            .or_insert(fw.line);
    }
    *writes = min_lines
        .into_iter()
        .map(|((receiver, field), line)| FieldWriteSite {
            receiver,
            field,
            line,
        })
        .collect();
}

fn dedup_static_writes(writes: &mut Vec<StaticWriteSite>) {
    if writes.is_empty() {
        return;
    }
    let mut min_lines: FxHashMap<Vec<String>, u32> = FxHashMap::default();
    for sw in writes.drain(..) {
        min_lines
            .entry(sw.path)
            .and_modify(|l| *l = (*l).min(sw.line))
            .or_insert(sw.line);
    }
    *writes = min_lines
        .into_iter()
        .map(|(path, line)| StaticWriteSite { path, line })
        .collect();
}

fn extract_single_item(
    item: &Item,
    profile: &TargetProfile,
    collect_rules: bool,
    out: &mut ExtractedModule,
) {
    match item {
        Item::Mod(item_mod) => extract_mod_item(item_mod, profile, collect_rules, out),
        Item::Use(item_use) => {
            flatten_item_use(item_use, &parse_item_vis(&item_use.vis), &mut out.uses);
        }
        Item::ExternCrate(ec) => record_extern_crate(ec, out),
        Item::Struct(s) => extract_struct_item(item, s, profile, collect_rules, out),
        Item::Enum(e) => extract_enum_item(item, e, profile, collect_rules, out),
        Item::Union(u) => {
            let name = strip_raw_ident(&u.ident.to_string());
            out.local_defs.push(name.clone());
            out.local_type_defs.push((name, parse_item_vis(&u.vis)));
            collect_paths_and_includes(item, profile, out);
        }
        Item::Trait(t) => extract_trait_item(item, t, profile, collect_rules, out),
        Item::TraitAlias(t) => {
            let name = strip_raw_ident(&t.ident.to_string());
            out.local_defs.push(name.clone());
            out.local_type_defs.push((name, parse_item_vis(&t.vis)));
            collect_paths_and_includes(item, profile, out);
        }
        Item::Type(t) => {
            let name = strip_raw_ident(&t.ident.to_string());
            out.local_defs.push(name.clone());
            out.local_type_defs.push((name, parse_item_vis(&t.vis)));
            collect_paths_and_includes(item, profile, out);
        }
        Item::Fn(f) => extract_fn_item(item, f, profile, collect_rules, out),
        Item::Const(c) => {
            out.local_defs.push(strip_raw_ident(&c.ident.to_string()));
            collect_paths_and_includes(item, profile, out);
        }
        Item::Static(st) => extract_static_item(item, st, profile, collect_rules, out),
        Item::Impl(item_impl) => extract_impl_item(item, item_impl, profile, collect_rules, out),
        Item::Macro(mac) => extract_macro_item(mac, out),
        Item::ForeignMod(fm) => {
            record_foreign_items(fm, profile, out);
            collect_paths_and_includes(item, profile, out);
        }
        _ => {}
    }
}

fn record_extern_crate(ec: &syn::ItemExternCrate, out: &mut ExtractedModule) {
    let bind = ec
        .rename
        .as_ref()
        .map(|(_, alias)| strip_raw_ident(&alias.to_string()))
        .unwrap_or_else(|| strip_raw_ident(&ec.ident.to_string()));
    out.external_aliases.push(bind);
}

fn extract_struct_item(
    item: &Item,
    s: &ItemStruct,
    profile: &TargetProfile,
    collect_rules: bool,
    out: &mut ExtractedModule,
) {
    let name = strip_raw_ident(&s.ident.to_string());
    out.local_defs.push(name.clone());
    out.local_type_defs.push((name, parse_item_vis(&s.vis)));
    collect_paths_and_includes(item, profile, out);
    if collect_rules {
        extract_struct_facts(s, profile, &mut out.rule_facts);
    }
}

fn extract_enum_item(
    item: &Item,
    e: &ItemEnum,
    profile: &TargetProfile,
    collect_rules: bool,
    out: &mut ExtractedModule,
) {
    let name = strip_raw_ident(&e.ident.to_string());
    out.local_defs.push(name.clone());
    out.local_type_defs.push((name, parse_item_vis(&e.vis)));
    collect_paths_and_includes(item, profile, out);
    if collect_rules {
        extract_enum_facts(e, profile, &mut out.rule_facts);
    }
}

fn extract_trait_item(
    item: &Item,
    t: &syn::ItemTrait,
    profile: &TargetProfile,
    collect_rules: bool,
    out: &mut ExtractedModule,
) {
    let name = strip_raw_ident(&t.ident.to_string());
    out.local_defs.push(name.clone());
    out.local_type_defs
        .push((name.clone(), parse_item_vis(&t.vis)));
    if collect_rules {
        out.rule_facts.traits.push(name);
    }
    collect_paths_and_includes(item, profile, out);
}

fn extract_fn_item(
    item: &Item,
    f: &ItemFn,
    profile: &TargetProfile,
    collect_rules: bool,
    out: &mut ExtractedModule,
) {
    out.local_defs
        .push(strip_raw_ident(&f.sig.ident.to_string()));
    collect_paths_and_includes(item, profile, out);
    if collect_rules {
        extract_free_fn_facts(f, profile, &mut out.rule_facts);
    }
}

fn extract_static_item(
    item: &Item,
    st: &ItemStatic,
    profile: &TargetProfile,
    collect_rules: bool,
    out: &mut ExtractedModule,
) {
    out.local_defs.push(strip_raw_ident(&st.ident.to_string()));
    collect_paths_and_includes(item, profile, out);
    if collect_rules {
        extract_static_facts(st, &mut out.rule_facts);
    }
}

fn extract_impl_item(
    item: &Item,
    item_impl: &ItemImpl,
    profile: &TargetProfile,
    collect_rules: bool,
    out: &mut ExtractedModule,
) {
    collect_paths_and_includes(item, profile, out);
    if collect_rules {
        extract_impl_facts(item_impl, profile, &mut out.rule_facts);
    }
}

fn extract_macro_item(mac: &ItemMacro, out: &mut ExtractedModule) {
    if is_include_macro_path(&mac.mac.path) {
        out.opaque_includes = out.opaque_includes.saturating_add(1);
        out.has_item_opaque_include = true;
    }
    if let Some(ident) = &mac.ident {
        let name = strip_raw_ident(&ident.to_string());
        out.local_macros.push(name.clone());
        out.local_defs.push(name);
        return;
    }
    out.has_macro_item = true;
}

fn extract_mod_item(
    item_mod: &ItemMod,
    profile: &TargetProfile,
    collect_rules: bool,
    out: &mut ExtractedModule,
) {
    let eff = profile.effective_attrs(&item_mod.attrs);
    if !eff.is_active {
        return;
    }
    let name = strip_raw_ident(&item_mod.ident.to_string());
    let vis = parse_item_vis(&item_mod.vis);
    let line = u32::try_from(item_mod.ident.span().start().line).unwrap_or(1);

    if let Some((_, inner_items)) = &item_mod.content {
        let sub = extract_module_items(inner_items, profile, collect_rules);
        out.inline_mods.push(InlineModData {
            name,
            path_attr: eff.path,
            vis,
            line,
            module: sub,
        });
        return;
    }

    out.external_mods.push(ExternalModDecl {
        name,
        path_attr: eff.path,
        vis,
        line,
    });
}

fn collect_paths_and_includes(item: &Item, profile: &TargetProfile, out: &mut ExtractedModule) {
    let mut visitor = ItemGraphVisitor {
        profile,
        cur_block: None,
        out,
    };
    visitor.visit_item(item);
}

struct ItemGraphVisitor<'a> {
    profile: &'a TargetProfile,
    cur_block: Option<usize>,
    out: &'a mut ExtractedModule,
}

impl<'ast> Visit<'ast> for ItemGraphVisitor<'_> {
    fn visit_item(&mut self, item: &'ast Item) {
        if !self.profile.is_item_active(item_attrs(item)) {
            return;
        }
        if matches!(item, Item::Mod(_)) {
            return;
        }
        if let Item::Use(item_use) = item {
            if let Some(scope_idx) = self.cur_block {
                flatten_item_use(
                    item_use,
                    &ItemVis::Private,
                    &mut self.out.block_scopes[scope_idx].uses,
                );
            }
            return;
        }
        visit::visit_item(self, item);
    }

    fn visit_block(&mut self, block: &'ast syn::Block) {
        if !block_has_active_use(block, self.profile) {
            visit::visit_block(self, block);
            return;
        }
        let prev = self.cur_block;
        let idx = self.out.block_scopes.len();
        self.out.block_scopes.push(ScopedBlock {
            parent: prev,
            uses: Vec::new(),
            paths: Vec::new(),
        });
        self.cur_block = Some(idx);
        visit::visit_block(self, block);
        self.cur_block = prev;
    }

    fn visit_impl_item(&mut self, item: &'ast ImplItem) {
        if !self.profile.is_item_active(impl_item_attrs(item)) {
            return;
        }
        visit::visit_impl_item(self, item);
    }

    fn visit_trait_item(&mut self, item: &'ast TraitItem) {
        if !self.profile.is_item_active(trait_item_attrs(item)) {
            return;
        }
        visit::visit_trait_item(self, item);
    }

    fn visit_foreign_item(&mut self, item: &'ast ForeignItem) {
        if !self.profile.is_item_active(foreign_item_attrs(item)) {
            return;
        }
        visit::visit_foreign_item(self, item);
    }

    fn visit_arm(&mut self, arm: &'ast Arm) {
        if !self.profile.is_item_active(&arm.attrs) {
            return;
        }
        visit::visit_arm(self, arm);
    }

    fn visit_field(&mut self, field: &'ast Field) {
        if !self.profile.is_item_active(&field.attrs) {
            return;
        }
        visit::visit_field(self, field);
    }

    fn visit_field_value(&mut self, fv: &'ast FieldValue) {
        if !self.profile.is_item_active(&fv.attrs) {
            return;
        }
        visit::visit_field_value(self, fv);
    }

    fn visit_field_pat(&mut self, fp: &'ast FieldPat) {
        if !self.profile.is_item_active(&fp.attrs) {
            return;
        }
        visit::visit_field_pat(self, fp);
    }

    fn visit_variant(&mut self, variant: &'ast Variant) {
        if !self.profile.is_item_active(&variant.attrs) {
            return;
        }
        visit::visit_variant(self, variant);
    }

    fn visit_fn_arg(&mut self, arg: &'ast FnArg) {
        if !self.profile.is_item_active(fn_arg_attrs(arg)) {
            return;
        }
        visit::visit_fn_arg(self, arg);
    }

    fn visit_generic_param(&mut self, param: &'ast GenericParam) {
        if !self.profile.is_item_active(generic_param_attrs(param)) {
            return;
        }
        visit::visit_generic_param(self, param);
    }

    fn visit_item_macro(&mut self, node: &'ast ItemMacro) {
        if is_include_macro_path(&node.mac.path) {
            self.out.opaque_includes = self.out.opaque_includes.saturating_add(1);
        }
        visit::visit_item_macro(self, node);
    }

    fn visit_expr_macro(&mut self, node: &'ast ExprMacro) {
        if !self.profile.is_item_active(&node.attrs) {
            return;
        }
        if is_include_macro_path(&node.mac.path) {
            self.out.opaque_includes = self.out.opaque_includes.saturating_add(1);
        }
        visit::visit_expr_macro(self, node);
    }

    fn visit_expr(&mut self, expr: &'ast Expr) {
        if let Some(attrs) = expr_attrs(expr)
            && !self.profile.is_item_active(attrs)
        {
            return;
        }
        visit::visit_expr(self, expr);
    }

    fn visit_stmt(&mut self, stmt: &'ast Stmt) {
        if !is_stmt_active(stmt, self.profile) {
            return;
        }
        if let Stmt::Macro(mac) = stmt
            && is_include_macro_path(&mac.mac.path)
        {
            self.out.opaque_includes = self.out.opaque_includes.saturating_add(1);
        }
        visit::visit_stmt(self, stmt);
    }

    fn visit_path(&mut self, path: &'ast syn::Path) {
        if path.leading_colon.is_none() && path.segments.len() >= 2 && is_mod_prefix_path(path) {
            let line = u32::try_from(path.span().start().line).unwrap_or(1);
            let target = match self.cur_block {
                Some(idx) => &mut self.out.block_scopes[idx].paths,
                None => &mut self.out.qualified_paths,
            };
            target.push((path_to_segs(path), line));
        }
        visit::visit_path(self, path);
    }
}

fn block_has_active_use(block: &syn::Block, profile: &TargetProfile) -> bool {
    block.stmts.iter().any(|stmt| {
        matches!(stmt, Stmt::Item(Item::Use(item_use)) if profile.is_item_active(&item_use.attrs))
    })
}

fn is_mod_prefix_path(path: &syn::Path) -> bool {
    let first = path.segments[0].ident.to_string();
    let clean = first.strip_prefix("r#").unwrap_or(&first);
    if matches!(clean, "std" | "core" | "alloc") {
        return false;
    }
    matches!(clean, "crate" | "super" | "self")
        || clean
            .as_bytes()
            .first()
            .is_some_and(|b| b.is_ascii_lowercase() || *b == b'_')
}

fn extract_struct_facts(s: &ItemStruct, profile: &TargetProfile, facts: &mut ModRuleFacts) {
    let eff = profile.effective_attrs(&s.attrs);
    let name = strip_raw_ident(&s.ident.to_string());
    let line = u32::try_from(s.ident.span().start().line).unwrap_or(1);
    let is_serde = eff
        .derives
        .iter()
        .any(|d| d == "Serialize" || d == "Deserialize");
    let is_copy = eff.derives.iter().any(|d| d == "Copy");
    let is_pub_struct = is_cross_module_vis(&s.vis);

    let ctx = StructFieldCtx {
        struct_name: &name,
        struct_line: line,
        is_pub_struct,
        profile,
    };
    let mut fields = Vec::new();
    let mut shape_parts = Vec::new();
    let is_tuple = matches!(&s.fields, Fields::Unnamed(_));

    match &s.fields {
        Fields::Named(named) => {
            collect_struct_fields(
                named.named.iter(),
                &ctx,
                &mut fields,
                &mut shape_parts,
                &mut facts.pub_api_types,
            );
        }
        Fields::Unnamed(unnamed) => {
            collect_struct_fields(
                unnamed.unnamed.iter(),
                &ctx,
                &mut fields,
                &mut shape_parts,
                &mut facts.pub_api_types,
            );
        }
        Fields::Unit => {}
    }

    let shape = build_struct_shape(is_tuple, shape_parts);
    facts.structs.push(ExtractedStruct {
        name,
        line,
        is_repr_c: eff.has_repr_c,
        is_copy,
        is_serde_dto_candidate: is_serde,
        fields,
        shape,
    });
}

fn build_struct_shape(is_tuple: bool, mut parts: Vec<String>) -> Option<(u32, String)> {
    if parts.is_empty() {
        return None;
    }
    let count = u32::try_from(parts.len()).unwrap_or(0);
    if is_tuple {
        return Some((count, format!("tuple:({})", parts.join(","))));
    }
    parts.sort();
    Some((count, format!("struct:{}", parts.join(";"))))
}

struct StructFieldCtx<'a> {
    struct_name: &'a str,
    struct_line: u32,
    is_pub_struct: bool,
    profile: &'a TargetProfile,
}

fn collect_struct_fields<'a>(
    iter: impl Iterator<Item = &'a Field>,
    ctx: &StructFieldCtx<'_>,
    fields: &mut Vec<ExtractedField>,
    shape_parts: &mut Vec<String>,
    pub_api_types: &mut Vec<ApiTypeSite>,
) {
    for (idx, field) in iter.enumerate() {
        if !ctx.profile.is_item_active(&field.attrs) {
            continue;
        }
        let (fname, fline) = match &field.ident {
            Some(ident) => (
                strip_raw_ident(&ident.to_string()),
                u32::try_from(ident.span().start().line).unwrap_or(ctx.struct_line),
            ),
            None => (
                idx.to_string(),
                u32::try_from(field.ty.span().start().line).unwrap_or(ctx.struct_line),
            ),
        };
        let is_pub_field = is_cross_module_vis(&field.vis);
        if ctx.is_pub_struct && is_pub_field {
            record_pub_field_api_types(ctx.struct_name, &fname, fline, &field.ty, pub_api_types);
        }
        let (type_path, raw_type_name, is_trait_object, is_std_value) =
            analyze_type_for_facts(&field.ty);
        if field.ident.is_some() {
            shape_parts.push(format!("{fname}:{}", normalize_type_str(&field.ty)));
        } else {
            shape_parts.push(normalize_type_str(&field.ty));
        }
        fields.push(ExtractedField {
            name: fname,
            is_pub: is_pub_field,
            line: fline,
            type_path,
            raw_type_name,
            is_trait_object,
            is_std_value,
        });
    }
}

fn record_pub_field_api_types(
    struct_name: &str,
    field_name: &str,
    line: u32,
    ty: &Type,
    pub_api_types: &mut Vec<ApiTypeSite>,
) {
    let mut api_types = Vec::new();
    collect_simple_types(ty, &mut api_types);
    if !api_types.is_empty() {
        pub_api_types.push(ApiTypeSite {
            line,
            owner: format!("{struct_name}.{field_name}"),
            types: api_types,
        });
    }
}

fn extract_enum_facts(e: &ItemEnum, profile: &TargetProfile, facts: &mut ModRuleFacts) {
    let eff = profile.effective_attrs(&e.attrs);
    let name = strip_raw_ident(&e.ident.to_string());
    let line = u32::try_from(e.ident.span().start().line).unwrap_or(1);
    let mut parts: Vec<String> = e
        .variants
        .iter()
        .filter(|v| profile.is_item_active(&v.attrs))
        .map(|v| {
            format!(
                "{}:{}",
                strip_raw_ident(&v.ident.to_string()),
                normalize_fields_str(&v.fields, profile)
            )
        })
        .collect();
    let shape = if parts.is_empty() {
        None
    } else {
        parts.sort();
        Some((
            u32::try_from(parts.len()).unwrap_or(0),
            format!("enum:{}", parts.join(";")),
        ))
    };
    facts.enums.push(ExtractedEnum {
        name,
        line,
        is_repr_c: eff.has_repr_c,
        shape,
    });
}

fn extract_static_facts(st: &ItemStatic, facts: &mut ModRuleFacts) {
    if !is_cross_module_vis(&st.vis) {
        return;
    }
    let is_mut = !matches!(st.mutability, StaticMutability::None);
    if !is_mut && !type_has_interior_mutability(&st.ty) {
        return;
    }
    facts.mutable_statics.push(ExtractedStatic {
        name: strip_raw_ident(&st.ident.to_string()),
        line: u32::try_from(st.ident.span().start().line).unwrap_or(1),
    });
}

fn extract_free_fn_facts(func: &ItemFn, profile: &TargetProfile, facts: &mut ModRuleFacts) {
    let fname = strip_raw_ident(&func.sig.ident.to_string());
    let fline = u32::try_from(func.sig.ident.span().start().line).unwrap_or(1);
    let is_ffi = func.sig.abi.is_some();

    if is_cross_module_vis(&func.vis) && !is_ffi {
        facts.free_pub_fn_count += 1;
        collect_sig_api_types(&func.sig, &fname, fline, &mut facts.pub_api_types);
        if let Some(target) = detect_forward_target(&func.sig, &func.block, false) {
            facts.free_forwards.push(ForwardCandidate {
                name: fname,
                line: fline,
                target,
            });
        }
    }

    extract_body_facts(&func.sig, &func.block, None, false, profile, facts);
}

fn extract_impl_facts(item_impl: &ItemImpl, profile: &TargetProfile, facts: &mut ModRuleFacts) {
    let Type::Path(tp) = &*item_impl.self_ty else {
        return;
    };
    let self_ty_path = path_to_segs(&tp.path);
    if self_ty_path.is_empty() {
        return;
    }
    let is_trait_impl = item_impl.trait_.is_some();
    let trait_impl_path = item_impl
        .trait_
        .as_ref()
        .map(|(_, path, _)| (path.leading_colon.is_some(), path_to_segs(path)));

    let owner_label = self_ty_path.last().cloned().unwrap_or_default();
    let mut active_method_count = 0u32;
    let mut has_mutating_method = false;
    let mut impl_acc = ImplAccum {
        self_ty_path: &self_ty_path,
        owner_label: &owner_label,
        is_trait_impl,
        ctor_line: None,
        ctor_params: Vec::new(),
        pub_method_count: 0,
        forwards: Vec::new(),
    };

    for impl_item in &item_impl.items {
        let ImplItem::Fn(method) = impl_item else {
            continue;
        };
        if !profile.is_item_active(&method.attrs) {
            continue;
        }
        active_method_count += 1;
        if method_takes_mut_self(&method.sig) {
            has_mutating_method = true;
        }
        process_extracted_impl_method(method, &mut impl_acc, profile, facts);
    }

    let ImplAccum {
        ctor_line,
        ctor_params,
        pub_method_count,
        forwards,
        ..
    } = impl_acc;

    facts.impls.push(ExtractedImpl {
        self_ty_path,
        is_trait_impl,
        trait_impl_path,
        active_method_count,
        has_mutating_method,
        ctor_line,
        ctor_params,
        pub_method_count,
        forwards,
    });
}

struct ImplAccum<'a> {
    self_ty_path: &'a [String],
    owner_label: &'a str,
    is_trait_impl: bool,
    ctor_line: Option<u32>,
    ctor_params: Vec<CtorParam>,
    pub_method_count: usize,
    forwards: Vec<ForwardCandidate>,
}

fn process_extracted_impl_method(
    method: &ImplItemFn,
    acc: &mut ImplAccum<'_>,
    profile: &TargetProfile,
    facts: &mut ModRuleFacts,
) {
    let mname = strip_raw_ident(&method.sig.ident.to_string());
    let mline = u32::try_from(method.sig.ident.span().start().line).unwrap_or(1);
    let is_ffi = method.sig.abi.is_some();

    if !acc.is_trait_impl && mname == "new" {
        let params = extract_ctor_params(&method.sig);
        if params.len() > acc.ctor_params.len() {
            acc.ctor_line = Some(mline);
            acc.ctor_params = params;
        }
    }

    if !acc.is_trait_impl && is_cross_module_vis(&method.vis) && !is_ffi {
        acc.pub_method_count += 1;
        let label = format!("{}::{mname}", acc.owner_label);
        collect_sig_api_types(&method.sig, &label, mline, &mut facts.pub_api_types);
        if let Some(target) = detect_forward_target(&method.sig, &method.block, true) {
            acc.forwards.push(ForwardCandidate {
                name: label,
                line: mline,
                target,
            });
        }
    }

    let is_static_fn = !method_takes_any_self(&method.sig);
    let is_pure_wiring = is_static_fn && is_pure_static_wiring_body(&method.block);
    collect_sig_type_refs(
        &method.sig,
        acc.self_ty_path,
        !is_pure_wiring,
        &mut facts.type_refs,
    );
    extract_body_facts(
        &method.sig,
        &method.block,
        Some(acc.self_ty_path),
        is_pure_wiring,
        profile,
        facts,
    );
}

fn is_pure_static_wiring_body(block: &syn::Block) -> bool {
    let Some(expr) = extract_single_body_expr(block) else {
        return false;
    };
    is_pure_construction_expr(expr)
}

fn is_pure_construction_expr(expr: &Expr) -> bool {
    match unwrap_expr(expr) {
        Expr::Struct(s) => is_pure_struct_expr(s),
        Expr::Call(call) => is_constructor_call(call),
        _ => false,
    }
}

fn is_pure_struct_expr(s: &syn::ExprStruct) -> bool {
    s.fields.iter().all(|f| is_simple_wiring_arg(&f.expr))
        && s.rest.as_deref().is_none_or(is_simple_wiring_arg)
}

fn is_constructor_call(call: &ExprCall) -> bool {
    let Expr::Path(p) = &*call.func else {
        return false;
    };
    let Some(last) = p.path.segments.last() else {
        return false;
    };
    let fname = strip_raw_ident(&last.ident.to_string());
    if !matches!(fname.as_str(), "new" | "default" | "from" | "with_capacity") {
        return false;
    }
    call.args.iter().all(is_simple_wiring_arg)
}

fn is_simple_wiring_arg(expr: &Expr) -> bool {
    match unwrap_expr(expr) {
        Expr::Path(_) | Expr::Lit(_) => true,
        Expr::Struct(s) => is_pure_struct_expr(s),
        Expr::Call(c) => is_constructor_call(c),
        _ => false,
    }
}

fn extract_ctor_params(sig: &syn::Signature) -> Vec<CtorParam> {
    let mut out = Vec::new();
    for arg in &sig.inputs {
        let FnArg::Typed(pt) = arg else {
            continue;
        };
        let (type_path, raw_type_name, is_trait_object, is_std_value) =
            analyze_type_for_facts(&pt.ty);
        out.push(CtorParam {
            type_path,
            raw_type_name,
            is_trait_object,
            is_std_value,
        });
    }
    out
}

fn collect_sig_type_refs(
    sig: &syn::Signature,
    owner_path: &[String],
    is_non_wiring: bool,
    out: &mut Vec<TypeRefSite>,
) {
    let mut v = SigTypeVisitor {
        owner_path,
        is_non_wiring,
        out,
    };
    v.visit_signature(sig);
}

struct SigTypeVisitor<'a> {
    owner_path: &'a [String],
    is_non_wiring: bool,
    out: &'a mut Vec<TypeRefSite>,
}

impl<'ast> Visit<'ast> for SigTypeVisitor<'_> {
    fn visit_type_path(&mut self, tp: &'ast syn::TypePath) {
        if tp.path.leading_colon.is_none() && is_candidate_type_path(&tp.path) {
            let line = u32::try_from(tp.path.span().start().line).unwrap_or(1);
            self.out.push(TypeRefSite {
                owner_path: self.owner_path.to_vec(),
                target_path: path_to_segs(&tp.path),
                line,
                is_non_wiring: self.is_non_wiring,
            });
        }
        visit::visit_type_path(self, tp);
    }
}

fn is_candidate_type_path(path: &syn::Path) -> bool {
    let Some(last) = path.segments.last() else {
        return false;
    };
    let name = last.ident.to_string();
    let clean = name.strip_prefix("r#").unwrap_or(&name);
    if !clean.as_bytes().first().is_some_and(u8::is_ascii_uppercase) {
        return false;
    }
    !matches!(
        clean,
        "Self"
            | "Option"
            | "Result"
            | "Some"
            | "None"
            | "Ok"
            | "Err"
            | "Vec"
            | "String"
            | "Box"
            | "Arc"
            | "Rc"
            | "HashMap"
            | "HashSet"
            | "BTreeMap"
            | "BTreeSet"
            | "FxHashMap"
            | "FxHashSet"
            | "PathBuf"
            | "Path"
            | "Cow"
            | "PhantomData"
            | "Mutex"
            | "RwLock"
            | "RefCell"
            | "Cell"
            | "OnceLock"
            | "LazyLock"
    )
}

fn extract_body_facts(
    sig: &syn::Signature,
    block: &syn::Block,
    owner_path: Option<&[String]>,
    is_pure_wiring: bool,
    profile: &TargetProfile,
    facts: &mut ModRuleFacts,
) {
    let mut locals: FxHashMap<String, ReceiverRef> = FxHashMap::default();
    let mut local_names: FxHashSet<String> = FxHashSet::default();
    for arg in &sig.inputs {
        let FnArg::Typed(pt) = arg else {
            continue;
        };
        let Some(var) = simple_pat_ident(&pt.pat) else {
            continue;
        };
        local_names.insert(var.clone());
        if let Some(tpath) = extract_primary_type_path(&pt.ty) {
            locals.insert(var, ReceiverRef::TypePath(tpath));
        }
    }
    if let Some(owner) = owner_path {
        locals.insert("self".to_string(), ReceiverRef::TypePath(owner.to_vec()));
        local_names.insert("self".to_string());
    }

    let mut visitor = BodyFactVisitor {
        profile,
        owner_path,
        is_pure_wiring,
        locals,
        local_names,
        locked_static_locals: FxHashMap::default(),
        facts,
    };
    visitor.visit_block(block);
}

struct BodyFactVisitor<'a> {
    profile: &'a TargetProfile,
    owner_path: Option<&'a [String]>,
    is_pure_wiring: bool,
    locals: FxHashMap<String, ReceiverRef>,
    local_names: FxHashSet<String>,
    locked_static_locals: FxHashMap<String, Vec<String>>,
    facts: &'a mut ModRuleFacts,
}

impl<'ast> Visit<'ast> for BodyFactVisitor<'_> {
    fn visit_item(&mut self, _item: &'ast Item) {}

    fn visit_block(&mut self, block: &'ast syn::Block) {
        let has_local = block.stmts.iter().any(|s| matches!(s, Stmt::Local(_)));
        if !has_local {
            visit::visit_block(self, block);
            return;
        }
        let saved_names = self.local_names.clone();
        let saved_locals = self.locals.clone();
        let saved_guards = self.locked_static_locals.clone();
        visit::visit_block(self, block);
        self.local_names = saved_names;
        self.locals = saved_locals;
        self.locked_static_locals = saved_guards;
    }

    fn visit_arm(&mut self, arm: &'ast Arm) {
        if !self.profile.is_item_active(&arm.attrs) {
            return;
        }
        let saved = self.save_bindings();
        self.visit_pat(&arm.pat);
        self.shadow_pattern_bindings(&arm.pat);
        if let Some((_, guard)) = &arm.guard {
            self.visit_expr(guard);
        }
        self.visit_expr(&arm.body);
        self.restore_bindings(saved);
    }

    fn visit_expr_for_loop(&mut self, node: &'ast syn::ExprForLoop) {
        self.visit_expr(&node.expr);
        let saved = self.save_bindings();
        self.visit_pat(&node.pat);
        self.shadow_pattern_bindings(&node.pat);
        self.visit_block(&node.body);
        self.restore_bindings(saved);
    }

    fn visit_expr_if(&mut self, node: &'ast syn::ExprIf) {
        let saved = self.save_bindings();
        self.visit_cond_with_let_chains(&node.cond);
        self.visit_block(&node.then_branch);
        self.restore_bindings(saved);
        if let Some((_, else_branch)) = &node.else_branch {
            self.visit_expr(else_branch);
        }
    }

    fn visit_expr_while(&mut self, node: &'ast syn::ExprWhile) {
        let saved = self.save_bindings();
        self.visit_cond_with_let_chains(&node.cond);
        self.visit_block(&node.body);
        self.restore_bindings(saved);
    }

    fn visit_expr_closure(&mut self, node: &'ast syn::ExprClosure) {
        let saved = self.save_bindings();
        for pat in &node.inputs {
            self.visit_pat(pat);
            self.shadow_pattern_bindings(pat);
        }
        self.visit_return_type(&node.output);
        self.visit_expr(&node.body);
        self.restore_bindings(saved);
    }

    fn visit_field_value(&mut self, fv: &'ast FieldValue) {
        if !self.profile.is_item_active(&fv.attrs) {
            return;
        }
        visit::visit_field_value(self, fv);
    }

    fn visit_field_pat(&mut self, fp: &'ast FieldPat) {
        if !self.profile.is_item_active(&fp.attrs) {
            return;
        }
        visit::visit_field_pat(self, fp);
    }

    fn visit_stmt(&mut self, stmt: &'ast Stmt) {
        if !is_stmt_active(stmt, self.profile) {
            return;
        }
        if let Stmt::Local(local) = stmt {
            self.visit_local_stmt(local);
            return;
        }
        visit::visit_stmt(self, stmt);
    }

    fn visit_expr(&mut self, expr: &'ast Expr) {
        if let Some(attrs) = expr_attrs(expr)
            && !self.profile.is_item_active(attrs)
        {
            return;
        }
        visit::visit_expr(self, expr);
    }

    fn visit_expr_assign(&mut self, node: &'ast ExprAssign) {
        let line = u32::try_from(node.span().start().line).unwrap_or(1);
        self.check_mutation_lhs(&node.left, line);
        visit::visit_expr_assign(self, node);
    }

    fn visit_expr_binary(&mut self, node: &'ast ExprBinary) {
        if is_compound_assign(&node.op) {
            let line = u32::try_from(node.span().start().line).unwrap_or(1);
            self.check_mutation_lhs(&node.left, line);
        }
        visit::visit_expr_binary(self, node);
    }

    fn visit_expr_method_call(&mut self, node: &'ast ExprMethodCall) {
        let line = u32::try_from(node.method.span().start().line).unwrap_or(1);
        let method = strip_raw_ident(&node.method.to_string());
        self.check_method_mutation(&node.receiver, &method, line);
        self.check_method_tangle(&node.receiver, line);
        visit::visit_expr_method_call(self, node);
    }

    fn visit_path(&mut self, path: &'ast syn::Path) {
        if let Some(owner) = self.owner_path
            && path.leading_colon.is_none()
            && is_candidate_type_path(path)
        {
            let line = u32::try_from(path.span().start().line).unwrap_or(1);
            self.facts.type_refs.push(TypeRefSite {
                owner_path: owner.to_vec(),
                target_path: path_to_segs(path),
                line,
                is_non_wiring: !self.is_pure_wiring,
            });
        }
        visit::visit_path(self, path);
    }
}

type SavedBodyBindings = (
    FxHashSet<String>,
    FxHashMap<String, ReceiverRef>,
    FxHashMap<String, Vec<String>>,
);

impl BodyFactVisitor<'_> {
    fn save_bindings(&self) -> SavedBodyBindings {
        (
            self.local_names.clone(),
            self.locals.clone(),
            self.locked_static_locals.clone(),
        )
    }

    fn restore_bindings(&mut self, saved: SavedBodyBindings) {
        self.local_names = saved.0;
        self.locals = saved.1;
        self.locked_static_locals = saved.2;
    }

    fn visit_local_stmt(&mut self, local: &syn::Local) {
        if let Some(init) = &local.init {
            self.visit_expr(&init.expr);
            if let Some((_, diverge)) = &init.diverge {
                self.visit_expr(diverge);
            }
        }
        self.visit_pat(&local.pat);
        self.record_local(local);
    }

    fn shadow_pattern_bindings(&mut self, pat: &Pat) {
        let mut names = Vec::new();
        collect_pat_bound_idents(pat, self.profile, &mut names);
        for name in names {
            self.local_names.insert(name.clone());
            self.locals.remove(&name);
            self.locked_static_locals.remove(&name);
        }
    }

    fn visit_cond_with_let_chains(&mut self, expr: &Expr) {
        if let Some(attrs) = expr_attrs(expr)
            && !self.profile.is_item_active(attrs)
        {
            return;
        }
        match unwrap_expr(expr) {
            Expr::Binary(bin) if matches!(bin.op, BinOp::And(_)) => {
                self.visit_cond_with_let_chains(&bin.left);
                self.visit_cond_with_let_chains(&bin.right);
            }
            Expr::Let(expr_let) => {
                self.visit_expr(&expr_let.expr);
                self.visit_pat(&expr_let.pat);
                self.shadow_pattern_bindings(&expr_let.pat);
            }
            _ => self.visit_expr(expr),
        }
    }

    fn record_local(&mut self, local: &syn::Local) {
        let (var_name, annotated_ty) = match &local.pat {
            Pat::Type(pt) => (simple_pat_ident(&pt.pat), Some(&*pt.ty)),
            other => (simple_pat_ident(other), None),
        };
        let Some(name) = var_name else {
            self.shadow_pattern_bindings(&local.pat);
            return;
        };
        self.local_names.insert(name.clone());
        let locked = local
            .init
            .as_ref()
            .and_then(|init| find_locked_static_path(&init.expr));
        match locked {
            Some(static_path) => {
                self.locked_static_locals.insert(name.clone(), static_path);
            }
            None => {
                self.locked_static_locals.remove(&name);
            }
        }
        if let Some(ty) = annotated_ty
            && let Some(tpath) = extract_primary_type_path(ty)
        {
            self.locals.insert(name, ReceiverRef::TypePath(tpath));
            return;
        }
        if let Some(init) = &local.init
            && let Some(recv) = self.infer_receiver(&init.expr)
        {
            self.locals.insert(name, recv);
            return;
        }
        self.locals.remove(&name);
    }

    fn infer_receiver(&self, expr: &Expr) -> Option<ReceiverRef> {
        match expr {
            Expr::Struct(s) if s.path.leading_colon.is_none() => {
                Some(ReceiverRef::TypePath(path_to_segs(&s.path)))
            }
            Expr::Call(c) => infer_assoc_call_receiver(c),
            Expr::Path(p) => {
                let id = p.path.get_ident()?;
                self.locals.get(&strip_raw_ident(&id.to_string())).cloned()
            }
            Expr::Field(f) => self.infer_field_receiver(f),
            Expr::Reference(r) => self.infer_receiver(&r.expr),
            Expr::Paren(p) => self.infer_receiver(&p.expr),
            Expr::Try(t) => self.infer_receiver(&t.expr),
            Expr::Await(a) => self.infer_receiver(&a.base),
            _ => None,
        }
    }

    fn infer_field_receiver(&self, f: &syn::ExprField) -> Option<ReceiverRef> {
        let fname = member_name(&f.member)?;
        let Expr::Path(p) = unwrap_expr(&f.base) else {
            return None;
        };
        if !p.path.is_ident("self") {
            return None;
        }
        let owner = self.owner_path?;
        Some(ReceiverRef::SelfField {
            owner_path: owner.to_vec(),
            field: fname,
        })
    }

    fn check_mutation_lhs(&mut self, lhs: &Expr, line: u32) {
        match lhs {
            Expr::Field(f) => self.record_field_lhs(f, line),
            Expr::Path(p) if p.path.leading_colon.is_none() => self.record_path_lhs(&p.path, line),
            Expr::Unary(u) if matches!(u.op, syn::UnOp::Deref(_)) => {
                self.record_deref_lhs(&u.expr, line);
            }
            Expr::Index(idx) => self.check_mutation_lhs(&idx.expr, line),
            Expr::Paren(p) => self.check_mutation_lhs(&p.expr, line),
            _ => {}
        }
    }

    fn record_field_lhs(&mut self, f: &syn::ExprField, line: u32) {
        if let Some(path) = self.resolve_guard_root(&f.base) {
            self.facts
                .static_writes
                .push(StaticWriteSite { path, line });
            return;
        }
        let Some(field) = member_name(&f.member) else {
            return;
        };
        if let Some(receiver) = self.infer_receiver(&f.base) {
            self.facts.field_writes.push(FieldWriteSite {
                receiver,
                field,
                line,
            });
        }
    }

    fn record_path_lhs(&mut self, path: &syn::Path, line: u32) {
        let is_local = path
            .get_ident()
            .is_some_and(|id| self.local_names.contains(&strip_raw_ident(&id.to_string())));
        if !is_local {
            self.facts.static_writes.push(StaticWriteSite {
                path: path_to_segs(path),
                line,
            });
        }
    }

    fn record_deref_lhs(&mut self, inner: &Expr, line: u32) {
        if let Some(path) = self.resolve_guard_or_locked_static(inner) {
            self.facts
                .static_writes
                .push(StaticWriteSite { path, line });
            return;
        }
        self.check_mutation_lhs(inner, line);
    }

    fn resolve_guard_root(&self, expr: &Expr) -> Option<Vec<String>> {
        let mut cur = expr;
        loop {
            if let Some(path) = self.resolve_guard_or_locked_static(cur) {
                return Some(path);
            }
            match cur {
                Expr::Field(f) => cur = &f.base,
                Expr::Index(idx) => cur = &idx.expr,
                Expr::Paren(p) => cur = &p.expr,
                Expr::Reference(r) => cur = &r.expr,
                Expr::Unary(u) if matches!(u.op, syn::UnOp::Deref(_)) => cur = &u.expr,
                _ => return None,
            }
        }
    }

    fn resolve_guard_or_locked_static(&self, expr: &Expr) -> Option<Vec<String>> {
        if let Some(path) = find_locked_static_path(expr) {
            return Some(path);
        }
        let Expr::Path(p) = unwrap_expr(expr) else {
            return None;
        };
        let id = p.path.get_ident()?;
        self.locked_static_locals
            .get(&strip_raw_ident(&id.to_string()))
            .cloned()
    }

    fn check_method_mutation(&mut self, receiver: &Expr, method: &str, line: u32) {
        if COLLECTION_MUTATORS.contains(&method)
            && let Expr::Field(f) = unwrap_expr(receiver)
            && let Some(field) = member_name(&f.member)
            && let Some(recv) = self.infer_receiver(&f.base)
        {
            self.facts.field_writes.push(FieldWriteSite {
                receiver: recv,
                field,
                line,
            });
        }
        if !STATIC_WRITE_METHODS.contains(&method) {
            return;
        }
        if let Some(path) = self.resolve_guard_root(receiver) {
            self.facts
                .static_writes
                .push(StaticWriteSite { path, line });
            return;
        }
        if let Some(path) = find_static_path(receiver)
            && !(path.len() == 1 && self.local_names.contains(&path[0]))
        {
            self.facts
                .static_writes
                .push(StaticWriteSite { path, line });
        }
    }

    fn check_method_tangle(&mut self, receiver: &Expr, line: u32) {
        let Some(owner) = self.owner_path else {
            return;
        };
        if let Some(ReceiverRef::TypePath(tpath)) = self.infer_receiver(receiver) {
            self.facts.type_refs.push(TypeRefSite {
                owner_path: owner.to_vec(),
                target_path: tpath,
                line,
                is_non_wiring: true,
            });
        }
    }
}

fn infer_assoc_call_receiver(call: &ExprCall) -> Option<ReceiverRef> {
    let Expr::Path(p) = &*call.func else {
        return None;
    };
    if p.path.leading_colon.is_some() || p.path.segments.len() < 2 {
        return None;
    }
    let mut segs = path_to_segs(&p.path);
    segs.pop();
    Some(ReceiverRef::TypePath(segs))
}

fn find_static_path(expr: &Expr) -> Option<Vec<String>> {
    match unwrap_expr(expr) {
        Expr::Path(p) if p.path.leading_colon.is_none() => Some(path_to_segs(&p.path)),
        Expr::MethodCall(mc) => find_static_path(&mc.receiver),
        Expr::Try(t) => find_static_path(&t.expr),
        Expr::Await(a) => find_static_path(&a.base),
        _ => None,
    }
}

fn find_locked_static_path(expr: &Expr) -> Option<Vec<String>> {
    match unwrap_expr(expr) {
        Expr::MethodCall(mc) => find_locked_method_call_static(mc),
        Expr::Try(t) => find_locked_static_path(&t.expr),
        Expr::Await(a) => find_locked_static_path(&a.base),
        _ => None,
    }
}

fn find_locked_method_call_static(mc: &ExprMethodCall) -> Option<Vec<String>> {
    let m = strip_raw_ident(&mc.method.to_string());
    if matches!(
        m.as_str(),
        "lock" | "write" | "try_write" | "borrow_mut" | "try_borrow_mut"
    ) {
        return find_static_path(&mc.receiver);
    }
    if matches!(m.as_str(), "unwrap" | "expect") {
        return find_locked_static_path(&mc.receiver);
    }
    None
}

fn detect_forward_target(
    sig: &syn::Signature,
    block: &syn::Block,
    allow_self_field: bool,
) -> Option<ForwardTarget> {
    let expr = extract_single_body_expr(block)?;
    let params: FxHashSet<String> = sig
        .inputs
        .iter()
        .filter_map(|arg| match arg {
            FnArg::Typed(pt) => simple_pat_ident(&pt.pat),
            FnArg::Receiver(_) => None,
        })
        .collect();

    match expr {
        Expr::Call(call) => detect_call_forward(call, &params),
        Expr::MethodCall(mc) if allow_self_field => detect_self_field_forward(mc, &params),
        _ => None,
    }
}

fn detect_call_forward(call: &ExprCall, params: &FxHashSet<String>) -> Option<ForwardTarget> {
    if !args_forward_params(&call.args, params) {
        return None;
    }
    let Expr::Path(p) = &*call.func else {
        return None;
    };
    if p.path.leading_colon.is_some() {
        return None;
    }
    let segs = path_to_segs(&p.path);
    let display = segs.join("::");
    Some(ForwardTarget::CallPath {
        path: segs,
        display,
    })
}

fn detect_self_field_forward(
    mc: &ExprMethodCall,
    params: &FxHashSet<String>,
) -> Option<ForwardTarget> {
    if !args_forward_params(&mc.args, params) {
        return None;
    }
    let Expr::Field(f) = unwrap_expr(&mc.receiver) else {
        return None;
    };
    let Expr::Path(p) = unwrap_expr(&f.base) else {
        return None;
    };
    if !p.path.is_ident("self") {
        return None;
    }
    let field = member_name(&f.member)?;
    let method = strip_raw_ident(&mc.method.to_string());
    Some(ForwardTarget::SelfFieldMethod { field, method })
}

fn extract_single_body_expr(block: &syn::Block) -> Option<&Expr> {
    if block.stmts.len() != 1 {
        return None;
    }
    let Stmt::Expr(raw, _) = &block.stmts[0] else {
        return None;
    };
    Some(unwrap_forwarding_expr(raw))
}

fn unwrap_forwarding_expr(mut expr: &Expr) -> &Expr {
    loop {
        match step_forwarding_expr(expr) {
            Some(next) => expr = next,
            None => return expr,
        }
    }
}

fn step_forwarding_expr(expr: &Expr) -> Option<&Expr> {
    match expr {
        Expr::Return(r) => r.expr.as_deref(),
        Expr::Try(t) => Some(&t.expr),
        Expr::Await(a) => Some(&a.base),
        Expr::Paren(p) => Some(&p.expr),
        Expr::Group(g) => Some(&g.expr),
        Expr::MethodCall(mc)
            if matches!(mc.method.to_string().as_str(), "into" | "clone") && mc.args.is_empty() =>
        {
            Some(&mc.receiver)
        }
        _ => None,
    }
}

fn args_forward_params(
    args: &syn::punctuated::Punctuated<Expr, syn::Token![,]>,
    params: &FxHashSet<String>,
) -> bool {
    if args.is_empty() && !params.is_empty() {
        return false;
    }
    args.iter().all(|arg| expr_is_forwarded_param(arg, params))
}

fn expr_is_forwarded_param(expr: &Expr, params: &FxHashSet<String>) -> bool {
    match expr {
        Expr::Path(p) => p
            .path
            .get_ident()
            .is_some_and(|id| params.contains(&strip_raw_ident(&id.to_string()))),
        Expr::Reference(r) => expr_is_forwarded_param(&r.expr, params),
        Expr::Paren(p) => expr_is_forwarded_param(&p.expr, params),
        Expr::MethodCall(mc)
            if matches!(mc.method.to_string().as_str(), "into" | "clone" | "as_ref")
                && mc.args.is_empty() =>
        {
            expr_is_forwarded_param(&mc.receiver, params)
        }
        _ => false,
    }
}

fn collect_sig_api_types(
    sig: &syn::Signature,
    owner: &str,
    fallback_line: u32,
    out: &mut Vec<ApiTypeSite>,
) {
    for arg in &sig.inputs {
        let FnArg::Typed(pt) = arg else {
            continue;
        };
        let mut types = Vec::new();
        collect_simple_types(&pt.ty, &mut types);
        if !types.is_empty() {
            out.push(ApiTypeSite {
                line: u32::try_from(pt.ty.span().start().line).unwrap_or(fallback_line),
                owner: owner.to_string(),
                types,
            });
        }
    }
    if let ReturnType::Type(_, ret) = &sig.output {
        let mut types = Vec::new();
        collect_simple_types(ret, &mut types);
        if !types.is_empty() {
            out.push(ApiTypeSite {
                line: u32::try_from(ret.span().start().line).unwrap_or(fallback_line),
                owner: owner.to_string(),
                types,
            });
        }
    }
}

fn collect_simple_types(ty: &Type, out: &mut Vec<SimpleType>) {
    match ty {
        Type::Path(tp) => out.extend(type_path_to_simple(tp)),
        Type::Reference(r) => collect_simple_types(&r.elem, out),
        Type::Slice(s) => collect_simple_types(&s.elem, out),
        Type::Array(a) => collect_simple_types(&a.elem, out),
        Type::Paren(p) => collect_simple_types(&p.elem, out),
        Type::Group(g) => collect_simple_types(&g.elem, out),
        Type::Tuple(t) => collect_tuple_simple_types(&t.elems, out),
        _ => {}
    }
}

fn collect_tuple_simple_types(
    elems: &syn::punctuated::Punctuated<Type, syn::Token![,]>,
    out: &mut Vec<SimpleType>,
) {
    for elem in elems {
        collect_simple_types(elem, out);
    }
}

fn type_path_to_simple(tp: &syn::TypePath) -> Option<SimpleType> {
    let last = tp.path.segments.last()?;
    let mut args = Vec::new();
    if let PathArguments::AngleBracketed(ab) = &last.arguments {
        collect_angle_arg_simple_types(&ab.args, &mut args);
    }
    Some(SimpleType {
        leading_colon: tp.path.leading_colon.is_some(),
        path: path_to_segs(&tp.path),
        args,
    })
}

fn collect_angle_arg_simple_types(
    args: &syn::punctuated::Punctuated<GenericArgument, syn::Token![,]>,
    out: &mut Vec<SimpleType>,
) {
    for arg in args {
        if let GenericArgument::Type(inner) = arg {
            collect_simple_types(inner, out);
        }
    }
}

fn type_has_interior_mutability(ty: &Type) -> bool {
    match ty {
        Type::Path(tp) => type_path_has_interior_mutability(tp),
        Type::Reference(r) => type_has_interior_mutability(&r.elem),
        Type::Array(a) => type_has_interior_mutability(&a.elem),
        Type::Tuple(t) => t.elems.iter().any(type_has_interior_mutability),
        _ => false,
    }
}

fn type_path_has_interior_mutability(tp: &syn::TypePath) -> bool {
    let Some(last) = tp.path.segments.last() else {
        return false;
    };
    let ident = strip_raw_ident(&last.ident.to_string());
    if INTERIOR_MUT_TYPES.contains(&ident.as_str()) {
        return true;
    }
    let PathArguments::AngleBracketed(ab) = &last.arguments else {
        return false;
    };
    ab.args.iter().any(
        |arg| matches!(arg, GenericArgument::Type(inner) if type_has_interior_mutability(inner)),
    )
}

fn analyze_type_for_facts(ty: &Type) -> (Option<Vec<String>>, String, bool, bool) {
    let unwrapped = unwrap_wrapper_type(ty);
    match unwrapped {
        Type::TraitObject(_) | Type::ImplTrait(_) => {
            (None, normalize_type_str(unwrapped), true, false)
        }
        Type::Path(tp) => analyze_path_for_facts(tp),
        _ => (None, normalize_type_str(unwrapped), false, true),
    }
}

fn analyze_path_for_facts(tp: &syn::TypePath) -> (Option<Vec<String>>, String, bool, bool) {
    let last = tp
        .path
        .segments
        .last()
        .map(|s| strip_raw_ident(&s.ident.to_string()))
        .unwrap_or_default();
    let is_std = RUST_STDLIB_VALUES.contains(&last.as_str());
    let path = tp
        .path
        .leading_colon
        .is_none()
        .then(|| path_to_segs(&tp.path));
    (path, last, false, is_std)
}

fn extract_primary_type_path(ty: &Type) -> Option<Vec<String>> {
    let Type::Path(tp) = unwrap_wrapper_type(ty) else {
        return None;
    };
    if tp.path.leading_colon.is_some() {
        return None;
    }
    Some(path_to_segs(&tp.path))
}

fn unwrap_wrapper_type(mut ty: &Type) -> &Type {
    loop {
        match step_wrapper_type(ty) {
            Some(next) => ty = next,
            None => return ty,
        }
    }
}

fn step_wrapper_type(ty: &Type) -> Option<&Type> {
    match ty {
        Type::Reference(r) => Some(&r.elem),
        Type::Paren(p) => Some(&p.elem),
        Type::Group(g) => Some(&g.elem),
        Type::Path(tp) => unwrap_smart_ptr_inner(tp),
        _ => None,
    }
}

fn unwrap_smart_ptr_inner(tp: &syn::TypePath) -> Option<&Type> {
    let last = tp.path.segments.last()?;
    let ident = strip_raw_ident(&last.ident.to_string());
    if !matches!(
        ident.as_str(),
        "Arc" | "Rc" | "Box" | "Option" | "Mutex" | "RwLock" | "RefCell" | "Cell" | "Pin"
    ) {
        return None;
    }
    let PathArguments::AngleBracketed(ab) = &last.arguments else {
        return None;
    };
    match ab.args.first()? {
        GenericArgument::Type(inner) => Some(inner),
        _ => None,
    }
}

fn flatten_item_use(item_use: &ItemUse, vis: &ItemVis, out: &mut Vec<FlatUse>) {
    let line = u32::try_from(item_use.span().start().line).unwrap_or(1);
    let leading_colon = item_use.leading_colon.is_some();
    let mut prefix = Vec::new();
    flatten_use_tree(&item_use.tree, &mut prefix, leading_colon, vis, line, out);
}

fn flatten_use_tree(
    tree: &UseTree,
    prefix: &mut Vec<String>,
    leading_colon: bool,
    vis: &ItemVis,
    line: u32,
    out: &mut Vec<FlatUse>,
) {
    match tree {
        UseTree::Path(p) => {
            prefix.push(strip_raw_ident(&p.ident.to_string()));
            flatten_use_tree(&p.tree, prefix, leading_colon, vis, line, out);
            prefix.pop();
        }
        UseTree::Name(n) => {
            let mut segments = prefix.clone();
            segments.push(strip_raw_ident(&n.ident.to_string()));
            out.push(FlatUse {
                segments,
                leading_colon,
                alias: None,
                is_glob: false,
                vis: vis.clone(),
                line,
            });
        }
        UseTree::Rename(r) => {
            let mut segments = prefix.clone();
            segments.push(strip_raw_ident(&r.ident.to_string()));
            let raw_alias = strip_raw_ident(&r.rename.to_string());
            let alias = (raw_alias != "_").then_some(raw_alias);
            out.push(FlatUse {
                segments,
                leading_colon,
                alias,
                is_glob: false,
                vis: vis.clone(),
                line,
            });
        }
        UseTree::Glob(_) => {
            out.push(FlatUse {
                segments: prefix.clone(),
                leading_colon,
                alias: None,
                is_glob: true,
                vis: vis.clone(),
                line,
            });
        }
        UseTree::Group(g) => {
            flatten_use_group(&g.items, prefix, leading_colon, vis, line, out);
        }
    }
}

fn flatten_use_group(
    items: &syn::punctuated::Punctuated<UseTree, syn::Token![,]>,
    prefix: &mut Vec<String>,
    leading_colon: bool,
    vis: &ItemVis,
    line: u32,
    out: &mut Vec<FlatUse>,
) {
    for item in items {
        flatten_use_tree(item, prefix, leading_colon, vis, line, out);
    }
}

fn record_foreign_items(
    fm: &syn::ItemForeignMod,
    profile: &TargetProfile,
    out: &mut ExtractedModule,
) {
    for fi in &fm.items {
        record_single_foreign_item(fi, profile, out);
    }
}

fn record_single_foreign_item(
    fi: &ForeignItem,
    profile: &TargetProfile,
    out: &mut ExtractedModule,
) {
    if !profile.is_item_active(foreign_item_attrs(fi)) {
        return;
    }
    match fi {
        ForeignItem::Fn(f) => out
            .local_defs
            .push(strip_raw_ident(&f.sig.ident.to_string())),
        ForeignItem::Static(s) => out.local_defs.push(strip_raw_ident(&s.ident.to_string())),
        ForeignItem::Type(t) => {
            let name = strip_raw_ident(&t.ident.to_string());
            out.local_defs.push(name.clone());
            out.local_type_defs.push((name, parse_item_vis(&t.vis)));
        }
        _ => {}
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct ExcludedSpan {
    start_line: usize,
    start_col: usize,
    end_line: usize,
    end_col: usize,
}

fn compute_code_lines(source: &str, syntax: &syn::File, profile: &TargetProfile) -> u32 {
    let mut excluded: Vec<ExcludedSpan> = Vec::new();
    let mut visitor = ExcludedLineVisitor {
        profile,
        excluded: &mut excluded,
    };
    visitor.visit_file(syntax);
    excluded.sort_unstable();
    let parse_source = strip_bom_and_shebang(source, syntax.shebang.is_some());
    count_active_source_lines(parse_source, &excluded)
}

fn strip_bom_and_shebang(source: &str, has_shebang: bool) -> &str {
    let source = source.strip_prefix('\u{feff}').unwrap_or(source);
    if !has_shebang {
        return source;
    }
    match source.find('\n') {
        Some(idx) => &source[idx..],
        None => "",
    }
}

struct ExcludedLineVisitor<'a> {
    profile: &'a TargetProfile,
    excluded: &'a mut Vec<ExcludedSpan>,
}

impl ExcludedLineVisitor<'_> {
    fn push_span(&mut self, span: proc_macro2::Span) {
        let start = span.start();
        let end = span.end();
        self.excluded.push(ExcludedSpan {
            start_line: start.line,
            start_col: start.column,
            end_line: end.line,
            end_col: end.column,
        });
    }
}

impl<'ast> Visit<'ast> for ExcludedLineVisitor<'_> {
    fn visit_item(&mut self, item: &'ast Item) {
        if !self.profile.is_item_active(item_attrs(item)) || is_data_table_item(item) {
            self.push_span(item.span());
            return;
        }
        visit::visit_item(self, item);
    }

    fn visit_impl_item(&mut self, item: &'ast ImplItem) {
        if !self.profile.is_item_active(impl_item_attrs(item)) {
            self.push_span(item.span());
            return;
        }
        visit::visit_impl_item(self, item);
    }

    fn visit_trait_item(&mut self, item: &'ast TraitItem) {
        if !self.profile.is_item_active(trait_item_attrs(item)) {
            self.push_span(item.span());
            return;
        }
        visit::visit_trait_item(self, item);
    }

    fn visit_foreign_item(&mut self, item: &'ast ForeignItem) {
        if !self.profile.is_item_active(foreign_item_attrs(item)) {
            self.push_span(item.span());
            return;
        }
        visit::visit_foreign_item(self, item);
    }

    fn visit_field(&mut self, field: &'ast Field) {
        if !self.profile.is_item_active(&field.attrs) {
            self.push_span(field.span());
            return;
        }
        visit::visit_field(self, field);
    }

    fn visit_field_value(&mut self, fv: &'ast FieldValue) {
        if !self.profile.is_item_active(&fv.attrs) {
            self.push_span(fv.span());
            return;
        }
        visit::visit_field_value(self, fv);
    }

    fn visit_field_pat(&mut self, fp: &'ast FieldPat) {
        if !self.profile.is_item_active(&fp.attrs) {
            self.push_span(fp.span());
            return;
        }
        visit::visit_field_pat(self, fp);
    }

    fn visit_variant(&mut self, variant: &'ast Variant) {
        if !self.profile.is_item_active(&variant.attrs) {
            self.push_span(variant.span());
            return;
        }
        visit::visit_variant(self, variant);
    }

    fn visit_fn_arg(&mut self, arg: &'ast FnArg) {
        if !self.profile.is_item_active(fn_arg_attrs(arg)) {
            self.push_span(arg.span());
            return;
        }
        visit::visit_fn_arg(self, arg);
    }

    fn visit_generic_param(&mut self, param: &'ast GenericParam) {
        if !self.profile.is_item_active(generic_param_attrs(param)) {
            self.push_span(param.span());
            return;
        }
        visit::visit_generic_param(self, param);
    }

    fn visit_arm(&mut self, arm: &'ast Arm) {
        if !self.profile.is_item_active(&arm.attrs) {
            self.push_span(arm.span());
            return;
        }
        visit::visit_arm(self, arm);
    }

    fn visit_stmt(&mut self, stmt: &'ast Stmt) {
        if !is_stmt_active(stmt, self.profile) {
            self.push_span(stmt.span());
            return;
        }
        visit::visit_stmt(self, stmt);
    }

    fn visit_expr(&mut self, expr: &'ast Expr) {
        if let Some(attrs) = expr_attrs(expr)
            && !self.profile.is_item_active(attrs)
        {
            self.push_span(expr.span());
            return;
        }
        visit::visit_expr(self, expr);
    }
}

fn collect_pat_bound_idents(pat: &Pat, profile: &TargetProfile, out: &mut Vec<String>) {
    match pat {
        Pat::Ident(pi) => collect_ident_pat(pi, profile, out),
        Pat::Type(pt) => collect_pat_bound_idents(&pt.pat, profile, out),
        Pat::Reference(pr) => collect_pat_bound_idents(&pr.pat, profile, out),
        Pat::Paren(pp) => collect_pat_bound_idents(&pp.pat, profile, out),
        Pat::Tuple(pt) => collect_pat_list_idents(&pt.elems, profile, out),
        Pat::TupleStruct(pts) => collect_pat_list_idents(&pts.elems, profile, out),
        Pat::Slice(ps) => collect_pat_list_idents(&ps.elems, profile, out),
        Pat::Or(po) => collect_pat_list_idents(&po.cases, profile, out),
        Pat::Struct(ps) => collect_struct_pat_idents(&ps.fields, profile, out),
        _ => {}
    }
}

fn collect_ident_pat(pi: &syn::PatIdent, profile: &TargetProfile, out: &mut Vec<String>) {
    out.push(strip_raw_ident(&pi.ident.to_string()));
    if let Some((_, sub)) = &pi.subpat {
        collect_pat_bound_idents(sub, profile, out);
    }
}

fn collect_pat_list_idents<P>(
    items: &syn::punctuated::Punctuated<Pat, P>,
    profile: &TargetProfile,
    out: &mut Vec<String>,
) {
    for pat in items {
        collect_pat_bound_idents(pat, profile, out);
    }
}

fn collect_struct_pat_idents(
    fields: &syn::punctuated::Punctuated<FieldPat, syn::Token![,]>,
    profile: &TargetProfile,
    out: &mut Vec<String>,
) {
    for fp in fields {
        if profile.is_item_active(&fp.attrs) {
            collect_pat_bound_idents(&fp.pat, profile, out);
        }
    }
}

fn is_data_table_item(item: &Item) -> bool {
    let (expr, span) = match item {
        Item::Const(c) => (&*c.expr, c.span()),
        Item::Static(s) => (&*s.expr, s.span()),
        _ => return false,
    };
    let line_span = span.end().line.saturating_sub(span.start().line) + 1;
    line_span >= 12 && is_static_data_expr(expr)
}

fn is_static_data_expr(expr: &Expr) -> bool {
    match expr {
        Expr::Array(_) | Expr::Tuple(_) | Expr::Struct(_) | Expr::Lit(_) | Expr::Macro(_) => true,
        Expr::Reference(r) => is_static_data_expr(&r.expr),
        Expr::Group(g) => is_static_data_expr(&g.expr),
        Expr::Paren(p) => is_static_data_expr(&p.expr),
        _ => false,
    }
}

fn count_active_source_lines(source: &str, excluded: &[ExcludedSpan]) -> u32 {
    let Ok(tokens) = source.parse::<proc_macro2::TokenStream>() else {
        return 0;
    };
    let source_lines: Vec<&str> = source.lines().collect();
    let mut active_lines: FxHashSet<usize> = FxHashSet::default();
    collect_active_token_lines(tokens, &source_lines, excluded, &mut active_lines);
    u32::try_from(active_lines.len()).unwrap_or(u32::MAX)
}

fn collect_active_token_lines(
    stream: proc_macro2::TokenStream,
    source_lines: &[&str],
    excluded: &[ExcludedSpan],
    active_lines: &mut FxHashSet<usize>,
) {
    let mut iter = stream.into_iter().peekable();
    let mut prev_excluded = false;
    while let Some(tt) = iter.next() {
        if skip_doc_comment_attr(&tt, &mut iter, source_lines) {
            continue;
        }
        let span = tt.span();
        if is_span_excluded(span, excluded) {
            prev_excluded = true;
            continue;
        }
        if prev_excluded && is_trailing_delimiter_token(&tt) {
            prev_excluded = false;
            continue;
        }
        prev_excluded = false;
        record_active_token(tt, source_lines, excluded, active_lines);
    }
}

fn record_active_token(
    tt: proc_macro2::TokenTree,
    source_lines: &[&str],
    excluded: &[ExcludedSpan],
    active_lines: &mut FxHashSet<usize>,
) {
    let proc_macro2::TokenTree::Group(group) = tt else {
        record_span_lines(tt.span(), active_lines);
        return;
    };
    record_span_lines(group.span_open(), active_lines);
    collect_active_token_lines(group.stream(), source_lines, excluded, active_lines);
    record_span_lines(group.span_close(), active_lines);
}

fn skip_doc_comment_attr(
    tt: &proc_macro2::TokenTree,
    iter: &mut std::iter::Peekable<proc_macro2::token_stream::IntoIter>,
    source_lines: &[&str],
) -> bool {
    let proc_macro2::TokenTree::Punct(p) = tt else {
        return false;
    };
    if p.as_char() != '#' || !starts_at_slash(p.span(), source_lines) {
        return false;
    }
    if matches!(iter.peek(), Some(proc_macro2::TokenTree::Punct(bang)) if bang.as_char() == '!') {
        iter.next();
    }
    if matches!(iter.peek(), Some(proc_macro2::TokenTree::Group(_))) {
        iter.next();
    }
    true
}

fn starts_at_slash(span: proc_macro2::Span, source_lines: &[&str]) -> bool {
    let pos = span.start();
    let Some(line) = pos.line.checked_sub(1).and_then(|i| source_lines.get(i)) else {
        return false;
    };
    line.chars().nth(pos.column) == Some('/')
}

fn is_trailing_delimiter_token(tt: &proc_macro2::TokenTree) -> bool {
    matches!(tt, proc_macro2::TokenTree::Punct(p) if matches!(p.as_char(), ',' | ';'))
}

fn is_span_excluded(span: proc_macro2::Span, excluded: &[ExcludedSpan]) -> bool {
    let start = span.start();
    let pos = (start.line, start.column);
    let idx = excluded.partition_point(|sp| (sp.start_line, sp.start_col) <= pos);
    let Some(prev) = idx.checked_sub(1).and_then(|i| excluded.get(i)) else {
        return false;
    };
    pos < (prev.end_line, prev.end_col)
}

fn record_span_lines(span: proc_macro2::Span, active_lines: &mut FxHashSet<usize>) {
    let start_line = span.start().line;
    let end_line = span.end().line;
    for line in start_line..=end_line {
        active_lines.insert(line);
    }
}

fn is_include_macro_path(path: &syn::Path) -> bool {
    path.segments
        .last()
        .is_some_and(|seg| seg.ident == "include")
}

fn method_takes_any_self(sig: &syn::Signature) -> bool {
    sig.inputs
        .first()
        .is_some_and(|arg| matches!(arg, FnArg::Receiver(_)))
}

fn method_takes_mut_self(sig: &syn::Signature) -> bool {
    sig.inputs
        .first()
        .is_some_and(|arg| matches!(arg, FnArg::Receiver(r) if r.mutability.is_some()))
}

fn parse_item_vis(vis: &Visibility) -> ItemVis {
    match vis {
        Visibility::Public(_) => ItemVis::Crate,
        Visibility::Inherited => ItemVis::Private,
        Visibility::Restricted(r) => parse_restricted_vis(&r.path),
    }
}

fn parse_restricted_vis(path: &syn::Path) -> ItemVis {
    let segs = path_to_segs(path);
    match segs.as_slice() {
        [s] if s == "crate" => ItemVis::Crate,
        [s] if s == "self" => ItemVis::Private,
        [s] if s == "super" => ItemVis::Super,
        _ => ItemVis::In(segs),
    }
}

fn is_cross_module_vis(vis: &Visibility) -> bool {
    match vis {
        Visibility::Public(_) => true,
        Visibility::Restricted(r) => !r.path.is_ident("self"),
        Visibility::Inherited => false,
    }
}

fn simple_pat_ident(pat: &Pat) -> Option<String> {
    match pat {
        Pat::Ident(pi) => Some(strip_raw_ident(&pi.ident.to_string())),
        Pat::Reference(pr) => simple_pat_ident(&pr.pat),
        Pat::Paren(pp) => simple_pat_ident(&pp.pat),
        _ => None,
    }
}

fn member_name(member: &syn::Member) -> Option<String> {
    match member {
        syn::Member::Named(id) => Some(strip_raw_ident(&id.to_string())),
        syn::Member::Unnamed(_) => None,
    }
}

fn unwrap_expr(mut expr: &Expr) -> &Expr {
    loop {
        match expr {
            Expr::Paren(p) => expr = &p.expr,
            Expr::Group(g) => expr = &g.expr,
            Expr::Reference(r) => expr = &r.expr,
            _ => return expr,
        }
    }
}

fn is_compound_assign(op: &BinOp) -> bool {
    matches!(
        op,
        BinOp::AddAssign(_)
            | BinOp::SubAssign(_)
            | BinOp::MulAssign(_)
            | BinOp::DivAssign(_)
            | BinOp::RemAssign(_)
            | BinOp::BitXorAssign(_)
            | BinOp::BitAndAssign(_)
            | BinOp::BitOrAssign(_)
            | BinOp::ShlAssign(_)
            | BinOp::ShrAssign(_)
    )
}

fn is_stmt_active(stmt: &Stmt, profile: &TargetProfile) -> bool {
    match stmt {
        Stmt::Local(local) => profile.is_item_active(&local.attrs),
        Stmt::Item(item) => profile.is_item_active(item_attrs(item)),
        Stmt::Macro(mac) => profile.is_item_active(&mac.attrs),
        Stmt::Expr(expr, _) => expr_attrs(expr).is_none_or(|a| profile.is_item_active(a)),
    }
}

fn trait_item_attrs(item: &TraitItem) -> &[Attribute] {
    match item {
        TraitItem::Const(i) => &i.attrs,
        TraitItem::Fn(i) => &i.attrs,
        TraitItem::Type(i) => &i.attrs,
        TraitItem::Macro(i) => &i.attrs,
        _ => &[],
    }
}

fn foreign_item_attrs(item: &ForeignItem) -> &[Attribute] {
    match item {
        ForeignItem::Fn(i) => &i.attrs,
        ForeignItem::Static(i) => &i.attrs,
        ForeignItem::Type(i) => &i.attrs,
        ForeignItem::Macro(i) => &i.attrs,
        _ => &[],
    }
}

fn fn_arg_attrs(arg: &FnArg) -> &[Attribute] {
    match arg {
        FnArg::Receiver(r) => &r.attrs,
        FnArg::Typed(pt) => &pt.attrs,
    }
}

fn generic_param_attrs(param: &GenericParam) -> &[Attribute] {
    match param {
        GenericParam::Lifetime(l) => &l.attrs,
        GenericParam::Type(t) => &t.attrs,
        GenericParam::Const(c) => &c.attrs,
    }
}

fn expr_attrs(expr: &Expr) -> Option<&[Attribute]> {
    match expr {
        Expr::Array(e) => Some(&e.attrs),
        Expr::Assign(e) => Some(&e.attrs),
        Expr::Async(e) => Some(&e.attrs),
        Expr::Await(e) => Some(&e.attrs),
        Expr::Binary(e) => Some(&e.attrs),
        Expr::Block(e) => Some(&e.attrs),
        Expr::Break(e) => Some(&e.attrs),
        Expr::Call(e) => Some(&e.attrs),
        Expr::Cast(e) => Some(&e.attrs),
        Expr::Closure(e) => Some(&e.attrs),
        Expr::Const(e) => Some(&e.attrs),
        Expr::Continue(e) => Some(&e.attrs),
        Expr::Field(e) => Some(&e.attrs),
        Expr::ForLoop(e) => Some(&e.attrs),
        Expr::Group(e) => Some(&e.attrs),
        Expr::If(e) => Some(&e.attrs),
        Expr::Index(e) => Some(&e.attrs),
        Expr::Let(e) => Some(&e.attrs),
        Expr::Lit(e) => Some(&e.attrs),
        Expr::Loop(e) => Some(&e.attrs),
        Expr::Macro(e) => Some(&e.attrs),
        Expr::Match(e) => Some(&e.attrs),
        Expr::MethodCall(e) => Some(&e.attrs),
        Expr::Paren(e) => Some(&e.attrs),
        Expr::Path(e) => Some(&e.attrs),
        Expr::Range(e) => Some(&e.attrs),
        Expr::Reference(e) => Some(&e.attrs),
        Expr::Repeat(e) => Some(&e.attrs),
        Expr::Return(e) => Some(&e.attrs),
        Expr::Struct(e) => Some(&e.attrs),
        Expr::Try(e) => Some(&e.attrs),
        Expr::TryBlock(e) => Some(&e.attrs),
        Expr::Tuple(e) => Some(&e.attrs),
        Expr::Unary(e) => Some(&e.attrs),
        Expr::Unsafe(e) => Some(&e.attrs),
        Expr::While(e) => Some(&e.attrs),
        Expr::Yield(e) => Some(&e.attrs),
        _ => None,
    }
}

fn normalize_fields_str(fields: &Fields, profile: &TargetProfile) -> String {
    match fields {
        Fields::Unit => "unit".to_string(),
        Fields::Unnamed(u) => normalize_unnamed_fields(u, profile),
        Fields::Named(n) => normalize_named_fields(n, profile),
    }
}

fn normalize_unnamed_fields(u: &syn::FieldsUnnamed, profile: &TargetProfile) -> String {
    let parts: Vec<String> = u
        .unnamed
        .iter()
        .filter(|f| profile.is_item_active(&f.attrs))
        .map(|f| normalize_type_str(&f.ty))
        .collect();
    format!("({})", parts.join(","))
}

fn normalize_named_fields(n: &syn::FieldsNamed, profile: &TargetProfile) -> String {
    let mut parts: Vec<String> = n
        .named
        .iter()
        .filter(|f| profile.is_item_active(&f.attrs))
        .filter_map(format_named_field)
        .collect();
    parts.sort();
    format!("{{{}}}", parts.join(","))
}

fn format_named_field(field: &Field) -> Option<String> {
    let id = field.ident.as_ref()?;
    Some(format!(
        "{}:{}",
        strip_raw_ident(&id.to_string()),
        normalize_type_str(&field.ty)
    ))
}

fn normalize_type_str(ty: &Type) -> String {
    match ty {
        Type::Path(tp) => normalize_type_path(tp),
        Type::Reference(r) => normalize_ref_type(r),
        Type::Slice(s) => format!("[{}]", normalize_type_str(&s.elem)),
        Type::Array(a) => format!("[{};_]", normalize_type_str(&a.elem)),
        Type::Tuple(t) => normalize_tuple_type(t),
        Type::TraitObject(_) => "dyn".to_string(),
        Type::ImplTrait(_) => "impl".to_string(),
        _ => "_".to_string(),
    }
}

fn normalize_ref_type(r: &syn::TypeReference) -> String {
    let m = if r.mutability.is_some() { "mut " } else { "" };
    format!("&{m}{}", normalize_type_str(&r.elem))
}

fn normalize_tuple_type(t: &syn::TypeTuple) -> String {
    let inner: Vec<String> = t.elems.iter().map(normalize_type_str).collect();
    format!("({})", inner.join(","))
}

fn normalize_type_path(tp: &syn::TypePath) -> String {
    let Some(seg) = tp.path.segments.last() else {
        return String::new();
    };
    let name = strip_raw_ident(&seg.ident.to_string());
    let PathArguments::AngleBracketed(ab) = &seg.arguments else {
        return name;
    };
    let inner: Vec<String> = ab
        .args
        .iter()
        .filter_map(|arg| match arg {
            GenericArgument::Type(t) => Some(normalize_type_str(t)),
            _ => None,
        })
        .collect();
    if inner.is_empty() {
        name
    } else {
        format!("{name}<{}>", inner.join(","))
    }
}

fn path_to_segs(path: &syn::Path) -> Vec<String> {
    path.segments
        .iter()
        .map(|s| strip_raw_ident(&s.ident.to_string()))
        .collect()
}

pub fn strip_raw_ident(raw: &str) -> String {
    raw.strip_prefix("r#").unwrap_or(raw).to_string()
}

pub fn item_attrs(item: &Item) -> &[Attribute] {
    match item {
        Item::Const(i) => &i.attrs,
        Item::Enum(i) => &i.attrs,
        Item::ExternCrate(i) => &i.attrs,
        Item::Fn(i) => &i.attrs,
        Item::ForeignMod(i) => &i.attrs,
        Item::Impl(i) => &i.attrs,
        Item::Macro(i) => &i.attrs,
        Item::Mod(i) => &i.attrs,
        Item::Static(i) => &i.attrs,
        Item::Struct(i) => &i.attrs,
        Item::Trait(i) => &i.attrs,
        Item::TraitAlias(i) => &i.attrs,
        Item::Type(i) => &i.attrs,
        Item::Union(i) => &i.attrs,
        Item::Use(i) => &i.attrs,
        _ => &[],
    }
}

pub fn impl_item_attrs(item: &ImplItem) -> &[Attribute] {
    match item {
        ImplItem::Const(i) => &i.attrs,
        ImplItem::Fn(i) => &i.attrs,
        ImplItem::Type(i) => &i.attrs,
        ImplItem::Macro(i) => &i.attrs,
        _ => &[],
    }
}
