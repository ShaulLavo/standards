use crate::facts::FileFacts;
use oxc_ast::ast::{BindingIdentifier, IdentifierReference};
use oxc_semantic::{Semantic, SymbolId};
use rustc_hash::{FxHashMap, FxHashSet};

// Only memo and forwardRef share a component with their local argument.
// A lazy loader remains a separate function. Resolve both exports and JSX
// through the same symbol chain after collecting all module declarations.
#[derive(Default)]
pub(super) struct Bindings {
    aliases: FxHashMap<SymbolId, SymbolId>,
    implementations: FxHashSet<SymbolId>,
    exported: FxHashSet<SymbolId>,
}

impl Bindings {
    pub fn link(
        &mut self,
        id: Option<&BindingIdentifier<'_>>,
        target: &IdentifierReference<'_>,
        semantic: &Semantic<'_>,
        wrapped: bool,
    ) {
        let Some(inner) = semantic
            .scoping()
            .get_reference(target.reference_id())
            .symbol_id()
        else {
            return;
        };
        if let Some(alias) = id.and_then(|id| id.symbol_id.get()) {
            self.aliases.insert(alias, inner);
        } else {
            self.exported.insert(inner);
        }
        if wrapped {
            self.implementations.insert(inner);
        }
    }

    pub fn is_implementation(&self, symbol: SymbolId) -> bool {
        self.implementations.contains(&symbol)
    }

    pub fn is_exported(&self, symbol: SymbolId) -> bool {
        self.exported.contains(&symbol)
    }

    pub fn resolve(&self, mut symbol: SymbolId) -> SymbolId {
        // Invalid, cyclic initializers must still terminate.
        for _ in 0..self.aliases.len() {
            let Some(&target) = self.aliases.get(&symbol) else {
                break;
            };
            symbol = target;
        }
        symbol
    }

    pub fn finish(&mut self, facts: &FileFacts, semantic: &Semantic<'_>) {
        let names = facts
            .local_exports
            .iter()
            .filter(|(alias, _)| !facts.type_only_local_exports.contains(*alias))
            .map(|(_, name)| name.as_str())
            .chain(facts.default_export_local.as_deref());
        for name in names {
            if let Some(symbol) = semantic.scoping().get_root_binding(name.into()) {
                self.exported.insert(symbol);
            }
        }

        self.exported = self.exported.iter().map(|&id| self.resolve(id)).collect();
        self.implementations = self
            .implementations
            .iter()
            .map(|&id| self.resolve(id))
            .collect();
    }
}
