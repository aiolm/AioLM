//! Versioned external process adapters. Registrations own only their metadata;
//! executables, working directories, environments and models remain external.

mod command;
mod entrypoint;
mod inventory;
mod register;
mod store;
mod types;
mod validation;

pub use command::{
    assess, bound_launch_flags, command, compatibility, launch_prefix, option_scope_digest,
    preview_command, PreviewCommand,
};
pub use entrypoint::{
    check_draft_against_help, manifest_from_draft, provisional_manifest, DraftHelp,
    EntrypointDraft, EntrypointHelp,
};
pub use inventory::{
    availability, catalog, info, registered_manifests, registered_models, registered_models_for,
    registered_provider_ids, registration_files_current, runtime_instances, serving_metadata,
};
pub(crate) use register::{load_manifest, prepare_automatic_launch, registration_confirmation};
pub use register::{refresh, register, register_manifest};
pub(crate) use store::{check_automatic_help_files, manifest_for_help_resume};
pub use store::{manifest, remove, root};
pub use types::{
    bridge_environment, ArgBinding, AuthBinding, BoundArgument, BridgeCommand, Capabilities,
    ExternalOption, LaunchBindings, ModelBinding, Platform, ProbeResult, ProcessSpec,
    RuntimeManifest, ServingProtocol, VERSION,
};
pub(super) use validation::{numeric_range, validate_kind};
pub use validation::{option_issues, saved_option_issues, validate_manifest};

#[cfg(test)]
mod tests;
