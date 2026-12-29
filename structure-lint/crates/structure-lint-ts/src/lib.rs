pub mod analyze;
pub mod boolean_chains;
mod byte_widths;
mod component_files;
pub mod extract;
pub mod extract_body;
pub mod facts;
pub mod magic_numbers;
pub mod projects;
pub mod sfc;
pub mod string_domains;
pub mod workspace;

use std::path::Path;
use structure_lint_core::config::Config;
use structure_lint_core::engine::{CollectMode, LanguageFrontend, ScanError};
use structure_lint_core::model::Model;
use structure_lint_core::rules::Language;

pub struct TsFrontend;

impl LanguageFrontend for TsFrontend {
    fn language(&self) -> Language {
        Language::Ts
    }

    fn owns_project(&self, root: &Path, entry: &str) -> bool {
        projects::owns_explicit_project(root, entry)
    }

    fn collect(
        &self,
        root: &Path,
        config: &Config,
        model: &mut Model,
        mode: CollectMode,
    ) -> Result<(), ScanError> {
        analyze::collect_ts(root, config, model, mode)
    }
}
