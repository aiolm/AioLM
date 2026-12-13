//! Tauri IPC adapters grouped by application responsibility.

pub(crate) mod app_update;
pub(crate) mod benchmark;
pub(crate) mod benchmark_explorer;
pub(crate) mod benchmark_sharing;
pub(crate) mod chat_tools;
pub(crate) mod config;
pub(crate) mod conversations;
pub(crate) mod discover;
pub(crate) mod documents;
pub(crate) mod files;
pub(crate) mod gateway;
pub(crate) mod launch;
pub(crate) mod mcp;
pub(crate) mod model_deletion_journal;
pub(crate) mod models;
pub(crate) mod notifications;
pub(crate) mod open_targets;
pub(crate) mod personalization;
pub(crate) mod providers;
pub(crate) mod runtime_auto_cmd;
pub(crate) mod runtime_help_cmd;
pub(crate) mod runtimes;
pub(crate) mod server;
pub(crate) mod sessions;
pub(crate) mod telemetry;
