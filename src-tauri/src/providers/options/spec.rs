//! Schema entry types and the const constructors the catalogs use.

use serde::Serialize;

#[derive(Serialize, Clone, Copy, Debug, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum OptionKind {
    Integer {
        min: i64,
        max: i64,
        #[serde(skip_serializing_if = "Option::is_none")]
        choices: Option<&'static [i64]>,
        #[serde(skip_serializing_if = "Option::is_none")]
        sentinel_values: Option<&'static [i64]>,
    },
    Number {
        min: f64,
        max: f64,
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        min_exclusive: bool,
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        max_exclusive: bool,
    },
    /// A store-true style flag; `false` emits no argument. The launcher can
    /// distinguish an explicit opt-out from an absent application default.
    Flag,
    /// A `--name/--no-name` boolean, where both values are meaningful.
    Toggle,
    Choice {
        choices: &'static [&'static str],
    },
    Text {
        max_len: usize,
    },
    /// A local file or directory chosen by the user.
    Path,
    /// A JSON object passed as one argument.
    Json,
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum OptionTarget {
    /// Part of the server command line; applies on the next start.
    Launch,
    /// Sent with each request; applies without a restart.
    Request,
}

#[derive(Serialize, Clone, Copy, Debug)]
pub struct OptionSpec {
    pub key: &'static str,
    /// Command-line flag for launch options.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub flag: Option<&'static str>,
    pub kind: OptionKind,
    pub target: OptionTarget,
    pub group: &'static str,
    /// The engine's documented default, shown as provenance; `None` when the
    /// default is derived from the model or hardware at load time.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime_default: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub help: Option<&'static str>,
}

pub(super) const fn launch(
    key: &'static str,
    flag: &'static str,
    kind: OptionKind,
    group: &'static str,
    runtime_default: Option<&'static str>,
) -> OptionSpec {
    OptionSpec {
        key,
        flag: Some(flag),
        kind,
        target: OptionTarget::Launch,
        group,
        runtime_default,
        help: None,
    }
}

pub(super) const fn request(
    key: &'static str,
    kind: OptionKind,
    group: &'static str,
    runtime_default: Option<&'static str>,
) -> OptionSpec {
    OptionSpec {
        key,
        flag: None,
        kind,
        target: OptionTarget::Request,
        group,
        runtime_default,
        help: None,
    }
}

pub(super) const I32: i64 = i32::MAX as i64;
