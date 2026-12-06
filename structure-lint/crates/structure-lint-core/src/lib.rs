pub mod config;
pub mod discover;
pub mod engine;
pub mod graph;
pub mod layout;
pub mod model;
pub mod report;
pub mod rules;

pub const TOOL_NAME: &str = "structure-lint";
pub const TOOL_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const SCHEMA_VERSION: u32 = 2;
