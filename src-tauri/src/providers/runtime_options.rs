//! Versioned option descriptions shared by discovery, editors and execution.
//!
//! Help describes command syntax, not a protocol. Unknown facts stay unknown;
//! only supported, sourced facts constrain values or generate arguments. This
//! module never starts a shell, emits inherited defaults, or edits saved values.
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, BTreeSet};

pub const SCHEMA_VERSION: u32 = 1;
pub const MAX_SCHEMA_BYTES: usize = 3 * 1024 * 1024;
const MAX_HELP_BYTES: usize = 2 * 1024 * 1024;
const MAX_OPTIONS: usize = 4096;
const MAX_ARGUMENTS: usize = 512;
const MAX_ARGUMENT_BYTES: usize = 32_768;
const MAX_VALUES_BYTES: usize = 131_072;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Certainty {
    #[default]
    Unknown,
    Documented,
    Verified,
    UserConfirmed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Source {
    Help {
        document: String,
        start_line: u32,
        end_line: u32,
    },
    Adapter {
        id: String,
        revision: String,
    },
    User {
        note: String,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Fact<T> {
    pub value: Option<T>,
    pub certainty: Certainty,
    pub source: Option<Source>,
}

impl<T> Default for Fact<T> {
    fn default() -> Self {
        Self {
            value: None,
            certainty: Certainty::Unknown,
            source: None,
        }
    }
}

impl<T> Fact<T> {
    /// An unconfirmed interpretation may be retained for display, but cannot
    /// become a validation rule, runtime default or launch instruction.
    pub fn supported(&self) -> Option<&T> {
        (self.certainty != Certainty::Unknown)
            .then_some(self.value.as_ref())
            .flatten()
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SchemaBinding {
    pub engine: String,
    pub runtime: String,
    pub fingerprint: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RawHelp {
    pub id: String,
    pub scope: Vec<String>,
    pub stream: HelpStream,
    pub text: String,
    pub truncated: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HelpStream {
    Stdout,
    Stderr,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ValueKind {
    Boolean,
    Integer,
    Number,
    Text,
    Tokens,
    Json,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Arity {
    pub min: u16,
    /// None means a documented variable number of values, not unknown arity.
    pub max: Option<u16>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ValueStyle {
    #[default]
    Separate,
    Equals,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Spelling {
    pub flag: String,
    #[serde(default)]
    pub style: ValueStyle,
    /// Explicit paired boolean semantics, never guessed from an option name.
    #[serde(default)]
    pub polarity: Option<bool>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Target {
    Launch,
    Request,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ManagedBinding {
    Model,
    Host,
    Port,
    Authentication,
    Discovery,
    /// Spelled by the registered entry point's fixed prefix (for example a
    /// serving layer's `--engine strata`); re-setting it would launch
    /// something other than what was registered and probed.
    EntryPoint,
    /// Reserved by the engine's adapter metadata because the app owns that
    /// behavior (model lifecycle, tool servers).
    Reserved,
}

/// Bounds remain inclusive for schemas saved before exclusivity was recorded.
/// Open endpoints use their exact value, not an arbitrary positive epsilon.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NumericRange {
    pub min: Option<f64>,
    pub max: Option<f64>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub min_exclusive: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub max_exclusive: bool,
    /// Explicit control values accepted in addition to the ordinary range.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sentinel_values: Vec<f64>,
}

impl NumericRange {
    pub fn contains(&self, number: f64) -> bool {
        number.is_finite()
            && (self.sentinel_values.contains(&number)
                || self.min.is_none_or(|min| {
                    if self.min_exclusive {
                        number > min
                    } else {
                        number >= min
                    }
                }) && self.max.is_none_or(|max| {
                    if self.max_exclusive {
                        number < max
                    } else {
                        number <= max
                    }
                }))
    }

    pub fn valid(&self) -> bool {
        self.min.is_none_or(f64::is_finite)
            && self.max.is_none_or(f64::is_finite)
            && self.sentinel_values.len() <= 128
            && self.sentinel_values.iter().all(|value| value.is_finite())
            && (!self.min_exclusive || self.min.is_some())
            && (!self.max_exclusive || self.max.is_some())
            && match (self.min, self.max) {
                (Some(min), Some(max)) => {
                    min < max || min == max && !self.min_exclusive && !self.max_exclusive
                }
                _ => true,
            }
    }
}

/// A wrapper keeps a documented JSON null distinct from an unknown default.
/// `Option<Value>` alone would deserialize both as None.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RuntimeDefault {
    pub literal: Value,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum BenchmarkRole {
    #[serde(rename = "context.total_tokens")]
    ContextTotalTokens,
    #[serde(rename = "context.per_sequence_tokens")]
    ContextPerSequenceTokens,
    #[serde(rename = "context.per_request_kv_tokens")]
    ContextPerRequestKvTokens,
    #[serde(rename = "concurrency.capacity")]
    ConcurrencyCapacity,
}

impl BenchmarkRole {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ContextTotalTokens => "context.total_tokens",
            Self::ContextPerSequenceTokens => "context.per_sequence_tokens",
            Self::ContextPerRequestKvTokens => "context.per_request_kv_tokens",
            Self::ConcurrencyCapacity => "concurrency.capacity",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OptionDefinition {
    /// Unique within the schema; the same flag in another subcommand gets a
    /// different key, so profiles never conflate their values.
    pub key: String,
    #[serde(default)]
    pub scope: Vec<String>,
    #[serde(default)]
    pub spellings: Vec<Spelling>,
    #[serde(default)]
    pub position: Option<u16>,
    #[serde(default)]
    pub kind: Fact<ValueKind>,
    #[serde(default)]
    pub arity: Fact<Arity>,
    #[serde(default)]
    pub repeatable: Fact<bool>,
    #[serde(default)]
    pub choices: Fact<Vec<Value>>,
    #[serde(default)]
    pub range: Fact<NumericRange>,
    #[serde(default)]
    pub unit: Fact<String>,
    #[serde(default)]
    pub runtime_default: Fact<RuntimeDefault>,
    #[serde(default)]
    pub group: String,
    #[serde(default)]
    pub help: String,
    pub target: Target,
    /// A request field requires protocol/adapter metadata, never help alone.
    #[serde(default)]
    pub request_field: Fact<String>,
    #[serde(default)]
    pub restart_required: Fact<bool>,
    #[serde(default)]
    pub sensitive: Fact<bool>,
    #[serde(default)]
    pub local_path: Fact<bool>,
    #[serde(default)]
    pub benchmark_public: Fact<bool>,
    #[serde(default)]
    pub benchmark_name: Fact<String>,
    #[serde(default)]
    pub benchmark_role: Fact<BenchmarkRole>,
    #[serde(default)]
    pub managed: Option<ManagedBinding>,
    #[serde(default)]
    pub raw_spans: Vec<Source>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Predicate {
    pub key: String,
    /// None tests an explicit occurrence. A value tests a single-value
    /// occurrence, so a dependency can apply to true without applying to false.
    /// An absent field means None; an explicit JSON `null` is refused while
    /// parsing instead of silently becoming an occurrence test.
    #[serde(
        default,
        deserialize_with = "explicit_operand",
        skip_serializing_if = "Option::is_none"
    )]
    pub equals: Option<Value>,
}

pub(crate) fn explicit_operand<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Value>, D::Error> {
    match Value::deserialize(deserializer)? {
        Value::Null => Err(serde::de::Error::custom(
            "a null constraint operand is not supported; omit `equals` to test an occurrence",
        )),
        value => Ok(Some(value)),
    }
}

/// Operands compare by the option's documented type, so `1` and `1.0` are the
/// same number while `"true"` never equals `true`.
fn same_operand(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(a), Value::Number(b)) => {
            let integer = |number: &serde_json::Number| {
                number
                    .as_i64()
                    .map(i128::from)
                    .or_else(|| number.as_u64().map(i128::from))
            };
            let integer_float = |integer: i128, number: &serde_json::Number| {
                const U64_UPPER_EXCLUSIVE: f64 = (1_u128 << 64) as f64;
                number.as_f64().is_some_and(|float| {
                    // i128 holds every signed/unsigned JSON integer. Check the
                    // float's integral domain before casting, including the
                    // exclusive u64 upper bound, so no saturating cast can match.
                    float.is_finite()
                        && float.fract() == 0.0
                        && (i64::MIN as f64..U64_UPPER_EXCLUSIVE).contains(&float)
                        && float as i128 == integer
                })
            };
            match (integer(a), integer(b)) {
                (Some(a), Some(b)) => a == b,
                (Some(a), None) => integer_float(a, b),
                (None, Some(b)) => integer_float(b, a),
                (None, None) => a
                    .as_f64()
                    .zip(b.as_f64())
                    .is_some_and(|(a, b)| a.is_finite() && b.is_finite() && a == b),
            }
        }
        _ => left == right,
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Relation {
    Requires { when: Predicate, other: Predicate },
    Excludes { when: Predicate, other: Predicate },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OptionSchema {
    pub schema_version: u32,
    pub binding: SchemaBinding,
    pub options: Vec<OptionDefinition>,
    #[serde(default)]
    pub constraints: Vec<Fact<Relation>>,
    #[serde(default)]
    pub raw_help: Vec<RawHelp>,
    #[serde(default)]
    pub end_of_options: Fact<bool>,
}

/// Occurrence boundaries are retained even for repeated tuples. Missing map
/// entries inherit; [[false]], [[0]], [[""]] and [[]] remain distinct.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Override {
    #[serde(default)]
    pub spelling: Option<String>,
    pub occurrences: Vec<Vec<Value>>,
}

pub type Overrides = BTreeMap<String, Override>;

/// One occurrence with the alias it is spelled with (None: the default).
/// Ordered plans validate each occurrence with its own alias; grouped
/// overrides give every occurrence the shared one.
pub(crate) type Occurrence = (Option<String>, Vec<Value>);

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct OptionIssue {
    pub key: String,
    pub message: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ResolvedOptions {
    /// Internal emission boundaries; never inferred by searching token text.
    #[serde(skip)]
    pub(crate) scope_boundaries: Vec<usize>,
    pub argv: Vec<String>,
    pub request: Map<String, Value>,
}

/// Full validation and its key index belong to this exact immutable schema.
/// The borrow keeps public schema fields unchanged until resolution ends.
pub(super) struct ValidatedSchema<'a> {
    schema: &'a OptionSchema,
    options_by_key: BTreeMap<&'a str, &'a OptionDefinition>,
}

impl ResolvedOptions {
    pub(crate) fn sections(&self, scope: &[String]) -> Result<Vec<Vec<String>>, String> {
        if self.scope_boundaries.len() != scope.len() {
            return Err("resolved scope boundaries do not match the command layout".into());
        }
        let mut start = 0;
        let mut sections = Vec::new();
        for (depth, index) in self.scope_boundaries.iter().copied().enumerate() {
            if index < start || self.argv.get(index) != Some(&scope[depth]) {
                return Err("resolved scope boundary is invalid".into());
            }
            sections.push(self.argv[start..index].to_vec());
            start = index + 1;
        }
        sections.push(self.argv[start..].to_vec());
        Ok(sections)
    }
}

fn bounded_text(value: &str, max: usize) -> bool {
    value.len() <= max && !value.contains('\0')
}

pub(crate) fn identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-/".contains(&b))
}

pub(crate) fn valid_scope(scope: &[String]) -> bool {
    scope.len() <= 8
        && scope
            .iter()
            .all(|s| identifier(s) && !s.starts_with(['-', '/']) && !s.contains('/'))
}

// Help text is immutable during one validation. Count only referenced
// documents, once per call, while retaining every fact and span check.
struct SourceValidator<'a> {
    documents: BTreeMap<&'a str, (&'a RawHelp, std::cell::OnceCell<usize>)>,
}

impl SourceValidator<'_> {
    fn source(&self, source: &Source) -> Result<(), String> {
        let valid = match source {
            Source::Help {
                document,
                start_line,
                end_line,
            } => self
                .documents
                .get(document.as_str())
                .is_some_and(|(help, lines)| {
                    *start_line > 0
                        && end_line >= start_line
                        && *end_line as usize <= *lines.get_or_init(|| help.text.lines().count())
                }),
            Source::Adapter { id, revision } => {
                identifier(id) && !revision.is_empty() && bounded_text(revision, 256)
            }
            Source::User { note } => !note.is_empty() && bounded_text(note, 1024),
        };
        valid
            .then_some(())
            .ok_or_else(|| "option fact has an invalid source or raw-help span".into())
    }

    fn fact<T>(&self, fact: &Fact<T>) -> Result<(), String> {
        if fact.certainty != Certainty::Unknown && (fact.value.is_none() || fact.source.is_none()) {
            return Err("supported option facts need a value and source".into());
        }
        if let Some(source) = &fact.source {
            self.source(source)?;
        }
        Ok(())
    }
}

impl OptionSchema {
    pub fn parse(bytes: &[u8]) -> Result<Self, String> {
        if bytes.len() > MAX_SCHEMA_BYTES {
            return Err("runtime option schema exceeds 3 MiB".into());
        }
        let schema: Self = serde_json::from_slice(bytes)
            .map_err(|e| format!("invalid runtime option schema: {e}"))?;
        schema.validate()?;
        Ok(schema)
    }

    pub(super) fn validated(&self) -> Result<ValidatedSchema<'_>, String> {
        self.validate_indexed()
            .map(|options_by_key| ValidatedSchema {
                schema: self,
                options_by_key,
            })
    }

    pub fn validate(&self) -> Result<(), String> {
        self.validate_indexed().map(|_| ())
    }

    fn validate_indexed(&self) -> Result<BTreeMap<&str, &OptionDefinition>, String> {
        if self.schema_version != SCHEMA_VERSION {
            return Err(format!(
                "unsupported runtime option schema version {}; this app supports {SCHEMA_VERSION}",
                self.schema_version
            ));
        }
        if !identifier(&self.binding.engine)
            || !identifier(&self.binding.runtime)
            || self.binding.fingerprint.len() != 64
            || !self
                .binding
                .fingerprint
                .bytes()
                .all(|b| b.is_ascii_hexdigit())
        {
            return Err("option schema needs an engine, runtime and SHA-256 fingerprint".into());
        }
        if self.options.len() > MAX_OPTIONS || self.constraints.len() > MAX_OPTIONS {
            return Err("runtime option schema exceeds its option/constraint limit".into());
        }
        if self.raw_help.iter().map(|h| h.text.len()).sum::<usize>() > MAX_HELP_BYTES {
            return Err("runtime option schema raw help exceeds 2 MiB".into());
        }
        let mut documents = BTreeMap::new();
        for help in &self.raw_help {
            if !identifier(&help.id)
                || !valid_scope(&help.scope)
                || documents
                    .insert(help.id.as_str(), (help, std::cell::OnceCell::new()))
                    .is_some()
            {
                return Err("invalid or duplicate raw-help document".into());
            }
        }
        let sources = SourceValidator { documents };
        sources.fact(&self.end_of_options)?;
        let mut options_by_key = BTreeMap::new();
        let mut flags = BTreeSet::new();
        let mut positions = BTreeSet::new();
        let mut request_fields = BTreeSet::new();
        for option in &self.options {
            if !identifier(&option.key)
                || !valid_scope(&option.scope)
                || options_by_key.insert(option.key.as_str(), option).is_some()
                || !bounded_text(&option.help, 32_768)
                || !bounded_text(&option.group, 256)
            {
                return Err("invalid or duplicate runtime option identity".into());
            }
            sources.fact(&option.kind)?;
            sources.fact(&option.arity)?;
            sources.fact(&option.repeatable)?;
            sources.fact(&option.choices)?;
            sources.fact(&option.range)?;
            sources.fact(&option.unit)?;
            sources.fact(&option.runtime_default)?;
            sources.fact(&option.request_field)?;
            sources.fact(&option.restart_required)?;
            sources.fact(&option.sensitive)?;
            sources.fact(&option.local_path)?;
            sources.fact(&option.benchmark_public)?;
            sources.fact(&option.benchmark_name)?;
            sources.fact(&option.benchmark_role)?;
            if option
                .benchmark_name
                .value
                .as_ref()
                .is_some_and(|name| !benchmark_identifier(name))
            {
                return Err(format!("{}: invalid benchmark setting name", option.key));
            }
            for span in &option.raw_spans {
                sources.source(span)?;
            }
            if let Some(arity) = option.arity.supported() {
                if arity.min > 256 || arity.max.is_some_and(|n| n < arity.min || n > 256) {
                    return Err(format!("{}: invalid arity", option.key));
                }
            }
            if let Some(choices) = option.choices.supported() {
                if choices.len() > 256
                    || choices
                        .iter()
                        .any(|v| v.is_array() || v.is_object() || v.is_null())
                {
                    return Err(format!("{}: invalid documented choices", option.key));
                }
            }
            if let Some(range) = option.range.supported() {
                if !matches!(
                    option.kind.supported(),
                    Some(ValueKind::Integer | ValueKind::Number)
                ) || !range.valid()
                    || option.kind.supported() == Some(&ValueKind::Integer)
                        && range
                            .sentinel_values
                            .iter()
                            .any(|value| value.fract() != 0.0)
                {
                    return Err(format!("{}: invalid numeric range", option.key));
                }
            }
            match option.target {
                Target::Request => {
                    let field = option.request_field.supported().ok_or_else(|| {
                        format!(
                            "{}: request fields need explicit protocol metadata",
                            option.key
                        )
                    })?;
                    if !identifier(field)
                        || !matches!(option.request_field.source, Some(Source::Adapter { .. }))
                        || !request_fields.insert(field)
                        || !option.spellings.is_empty()
                        || option.position.is_some()
                    {
                        return Err(format!("{}: invalid request mapping", option.key));
                    }
                }
                Target::Launch => {
                    if option.request_field.value.is_some()
                        || (option.position.is_some() == !option.spellings.is_empty())
                    {
                        return Err(format!("{}: choose flags or a positional slot", option.key));
                    }
                    if let Some(position) = option.position {
                        if !positions.insert((&option.scope, position)) {
                            return Err("duplicate scoped positional slot".into());
                        }
                    }
                    for spelling in &option.spellings {
                        let body = spelling.flag.trim_start_matches(['-', '/']);
                        if !spelling.flag.starts_with(['-', '/'])
                            || body.is_empty()
                            || !body
                                .bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b"_-.?".contains(&b))
                            || !flags.insert((&option.scope, &spelling.flag))
                            || (spelling.style == ValueStyle::Equals
                                && !option.arity.supported().is_some_and(|a| a.max == Some(1)))
                            || (spelling.polarity.is_some()
                                && !(option.kind.supported() == Some(&ValueKind::Boolean)
                                    && option.arity.supported().is_some_and(|a| a.max == Some(0))))
                        {
                            return Err(format!(
                                "{}: invalid or conflicting flag spelling",
                                option.key
                            ));
                        }
                    }
                }
            }
        }
        for constraint in &self.constraints {
            sources.fact(constraint)?;
            if let Some(relation) = constraint.supported() {
                let (Relation::Requires { when, other } | Relation::Excludes { when, other }) =
                    relation;
                if !options_by_key.contains_key(when.key.as_str())
                    || !options_by_key.contains_key(other.key.as_str())
                {
                    return Err("constraint refers to an unknown option".into());
                }
                // Parsing already refuses `"equals": null`; a constructed
                // Some(Null) is refused here for the same reason. An operand
                // must be a value the option could actually hold, otherwise
                // the constraint could never fire and would mean nothing.
                for predicate in [when, other] {
                    let Some(expected) = &predicate.equals else {
                        continue;
                    };
                    let option = options_by_key
                        .get(predicate.key.as_str())
                        .expect("constraint keys were checked");
                    if expected.is_null() || option.scalar(expected).is_err() {
                        return Err(format!(
                            "{}: constraint operand does not match the option's documented values",
                            predicate.key
                        ));
                    }
                }
            }
        }
        if serde_json::to_vec(self).map_err(|e| e.to_string())?.len() > MAX_SCHEMA_BYTES {
            return Err("runtime option schema exceeds 3 MiB".into());
        }
        Ok(options_by_key)
    }

    pub fn resolve(
        &self,
        selected_scope: &[String],
        overrides: &Overrides,
    ) -> Result<ResolvedOptions, Vec<OptionIssue>> {
        let occurrences = overrides
            .iter()
            .map(|(key, value)| (key.clone(), value.rows()))
            .collect();
        self.resolve_occurrences(selected_scope, &occurrences)
    }

    /// Grouped resolution where each occurrence keeps its own alias. Order
    /// across options follows the schema; `runtime_ordered` re-emits plans.
    pub(crate) fn resolve_occurrences(
        &self,
        selected_scope: &[String],
        overrides: &BTreeMap<String, Vec<Occurrence>>,
    ) -> Result<ResolvedOptions, Vec<OptionIssue>> {
        self.validated()
            .map_err(|message| {
                vec![OptionIssue {
                    key: String::new(),
                    message,
                }]
            })?
            .resolve_occurrences(selected_scope, overrides)
    }
}

impl<'a> ValidatedSchema<'a> {
    pub(super) fn option(&self, key: &str) -> Option<&'a OptionDefinition> {
        self.options_by_key.get(key).copied()
    }

    /// Resolve only against the schema that produced this validated index.
    pub(super) fn resolve_occurrences(
        &self,
        selected_scope: &[String],
        overrides: &BTreeMap<String, Vec<Occurrence>>,
    ) -> Result<ResolvedOptions, Vec<OptionIssue>> {
        let schema = self.schema;
        let options_by_key = &self.options_by_key;
        if overrides.len() > MAX_OPTIONS {
            return Err(vec![OptionIssue {
                key: String::new(),
                message: "too many saved runtime options".into(),
            }]);
        }
        if !valid_scope(selected_scope) {
            return Err(vec![OptionIssue {
                key: String::new(),
                message: "invalid selected subcommand".into(),
            }]);
        }
        let mut issues = Vec::new();
        let mut emitted = BTreeMap::new();
        let mut request = Map::new();
        for (key, value) in overrides {
            let issue = |message| OptionIssue {
                key: key.clone(),
                message,
            };
            let Some(option) = options_by_key.get(key.as_str()) else {
                issues.push(issue(
                    "saved option is absent from this schema; review the runtime change".into(),
                ));
                continue;
            };
            if !selected_scope.starts_with(&option.scope) {
                issues.push(issue(
                    "option belongs to another subcommand; its saved value was retained".into(),
                ));
                continue;
            }
            if let Some(binding) = option.managed {
                issues.push(issue(match binding {
                    ManagedBinding::EntryPoint => "this option is fixed by the registered entry point; its saved value was retained. Register another entry point to change it".into(),
                    ManagedBinding::Reserved => "the engine's adapter reserves this option for the app; its saved value was retained".into(),
                    ManagedBinding::Discovery if option.position.is_some() => "this positional's place in the launch command is not mapped; confirm its role in the reviewed help first. Its saved value was retained".into(),
                    _ => "this option is managed by the app; use its binding control".into(),
                }));
                continue;
            }
            match option.resolve_rows(value) {
                Ok(arguments) => {
                    if option.target == Target::Request {
                        let field = option.request_field.supported().expect("schema validated");
                        if value.len() != 1 || value[0].1.len() != 1 {
                            issues.push(issue(
                                "request mapping needs exactly one explicit value".into(),
                            ));
                        } else {
                            request.insert(field.clone(), value[0].1[0].clone());
                        }
                    } else {
                        emitted.insert(key, arguments);
                    }
                }
                Err(message) => issues.push(issue(message)),
            }
        }
        let matches = |predicate: &Predicate| {
            overrides.get(&predicate.key).is_some_and(|rows| {
                !rows.is_empty()
                    && predicate.equals.as_ref().is_none_or(|expected| {
                        rows.iter()
                            .any(|(_, row)| row.len() == 1 && same_operand(&row[0], expected))
                    })
            })
        };
        for constraint in &schema.constraints {
            match constraint.supported() {
                Some(Relation::Requires { when, other }) if matches(when) && !matches(other) => {
                    issues.push(OptionIssue {
                        key: when.key.clone(),
                        message: format!("requires the documented value of {}", other.key),
                    });
                }
                Some(Relation::Excludes { when, other }) if matches(when) && matches(other) => {
                    issues.push(OptionIssue {
                        key: when.key.clone(),
                        message: format!("cannot be combined with {}", other.key),
                    });
                }
                _ => {}
            }
        }
        let mut argv = Vec::new();
        let mut scope_boundaries = Vec::new();
        for depth in 0..=selected_scope.len() {
            if depth > 0 {
                scope_boundaries.push(argv.len());
                argv.push(selected_scope[depth - 1].clone());
            }
            let mut positional = Vec::new();
            for option in &schema.options {
                if option.scope != selected_scope[..depth] {
                    continue;
                }
                let Some(arguments) = emitted.remove(&option.key) else {
                    continue;
                };
                if let Some(position) = option.position {
                    positional.push((position, &option.key, arguments));
                } else {
                    argv.extend(arguments);
                }
            }
            positional.sort_by_key(|(position, _, _)| *position);
            // Omitting an earlier positional would silently bind a later saved
            // value to the wrong slot. Defaults do not prove that argv may skip it.
            // A slot whose confirmed role gives it to the launch template (a
            // binding or an entry token) is filled before user values.
            if let Some((last, _, _)) = positional.last() {
                for earlier in schema.options.iter().filter(|o| {
                    o.scope == selected_scope[..depth]
                        && o.position.is_some_and(|p| p < *last)
                        && o.managed.is_none_or(|m| m == ManagedBinding::Discovery)
                }) {
                    if !positional
                        .iter()
                        .any(|(_, key, args)| **key == earlier.key && !args.is_empty())
                    {
                        issues.push(OptionIssue {
                            key: earlier.key.clone(),
                            message:
                                "an earlier positional value must be supplied before this slot"
                                    .into(),
                        });
                    }
                }
            }
            // Only the last supplied positional may take a varying number of
            // values; otherwise the parser could not tell where it ends.
            let varying = |key: &str| {
                schema.options.iter().any(|o| {
                    o.key == key
                        && (o.repeatable.supported() == Some(&true)
                            || o.arity.supported().is_none_or(|a| a.max != Some(a.min)))
                })
            };
            if let Some((_, earlier)) = positional.split_last() {
                if let Some((_, key, _)) = earlier.iter().find(|(_, key, _)| varying(key)) {
                    issues.push(OptionIssue {
                        key: (*key).clone(),
                        message: "a positional with a varying value count must be the last positional supplied".into(),
                    });
                }
            }
            if positional
                .iter()
                .any(|(_, _, args)| args.iter().any(|s| s.starts_with('-')))
            {
                if depth != selected_scope.len() || schema.end_of_options.supported() != Some(&true)
                {
                    issues.push(OptionIssue { key: positional[0].1.clone(), message: "leading-dash positional values need an explicitly supported end-of-options delimiter".into() });
                } else {
                    argv.push("--".into());
                }
            }
            for (_, _, arguments) in positional {
                argv.extend(arguments);
            }
        }
        if argv.len() > MAX_ARGUMENTS
            || argv.iter().map(String::len).sum::<usize>() > MAX_VALUES_BYTES
        {
            issues.push(OptionIssue {
                key: String::new(),
                message: "runtime option arguments exceed their size limit".into(),
            });
        }
        if issues.is_empty() {
            Ok(ResolvedOptions {
                argv,
                request,
                scope_boundaries,
            })
        } else {
            Err(issues)
        }
    }
}

/// Wire identifiers deliberately exclude local keys, paths and flag prefixes.
pub fn benchmark_identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
}

/// One canonical spelling shared by capture and destination profile matching.
pub fn public_setting_name(option: &OptionDefinition) -> Option<&str> {
    if let Some(name) = option
        .benchmark_name
        .supported()
        .filter(|name| benchmark_identifier(name))
    {
        return Some(name);
    }
    if option.target == Target::Request {
        return option
            .request_field
            .supported()
            .filter(|name| benchmark_identifier(name))
            .map(String::as_str);
    }
    option
        .spellings
        .iter()
        .filter(|s| s.polarity != Some(false))
        .filter_map(|s| s.flag.strip_prefix("--"))
        .filter(|name| !name.starts_with("no-") && benchmark_identifier(name))
        .min()
}

/// Windows "Copy as path" and terminal drag-and-drop wrap a path in quotes
/// meant for a shell. Launch arguments never pass through a shell, so the
/// quotes would reach the engine as part of the file name. One pair of
/// matching quotes around an absolute path is removed; any other text, and a
/// path that itself contains that quote, stays literal.
pub(crate) fn unquote_pasted_path(text: &str) -> &str {
    let trimmed = text.trim();
    for quote in ['"', '\''] {
        if let Some(inner) = trimmed
            .strip_prefix(quote)
            .and_then(|rest| rest.strip_suffix(quote))
        {
            if !inner.contains(quote) && looks_like_absolute_path(inner) {
                return inner;
            }
        }
    }
    text
}

/// [`unquote_pasted_path`] for one argv token: the whole token, or the value
/// of a `--flag="C:\path"` token.
pub(crate) fn unquote_pasted_path_arg(token: &str) -> std::borrow::Cow<'_, str> {
    if let Some((flag, value)) = token.split_once('=') {
        if flag.starts_with('-') {
            let unquoted = unquote_pasted_path(value);
            return if unquoted.len() == value.len() {
                token.into()
            } else {
                format!("{flag}={unquoted}").into()
            };
        }
    }
    unquote_pasted_path(token).into()
}

fn looks_like_absolute_path(text: &str) -> bool {
    let bytes = text.as_bytes();
    text.starts_with('/')
        || text.starts_with("\\\\")
        || (bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && matches!(bytes[2], b'\\' | b'/'))
}

impl OptionDefinition {
    pub(crate) fn scalar(&self, value: &Value) -> Result<String, String> {
        let valid = match self.kind.supported() {
            Some(ValueKind::Boolean) => value.is_boolean(),
            Some(ValueKind::Integer) => value.as_i64().is_some(),
            Some(ValueKind::Number) => value.as_f64().is_some_and(f64::is_finite),
            Some(ValueKind::Json) => true,
            Some(ValueKind::Text | ValueKind::Tokens) | None => value.is_string(),
        };
        if !valid {
            return Err(
                "value does not match the documented type; unknown types accept text tokens only"
                    .into(),
            );
        }
        if self
            .choices
            .supported()
            .is_some_and(|choices| !choices.contains(value))
        {
            return Err("value is outside the documented choices".into());
        }
        if let Some(range) = self.range.supported() {
            let number = value.as_f64().ok_or("numeric range requires a number")?;
            if !range.contains(number) {
                return Err("value is outside the documented numeric range".into());
            }
        }
        let text = if self.kind.supported() == Some(&ValueKind::Json) {
            serde_json::to_string(value).map_err(|e| e.to_string())?
        } else if let Some(text) = value.as_str() {
            unquote_pasted_path(text).to_owned()
        } else {
            value.to_string()
        };
        if !bounded_text(&text, MAX_ARGUMENT_BYTES) {
            return Err("option value contains NUL or exceeds its size limit".into());
        }
        Ok(text)
    }

    /// Validate and serialize occurrences in the given order, each with its
    /// own alias.
    fn resolve_rows(&self, rows: &[Occurrence]) -> Result<Vec<String>, String> {
        if rows.len() > 128 || (rows.len() > 1 && self.repeatable.supported() != Some(&true)) {
            return Err("repetition needs explicit supported metadata".into());
        }
        let arity = if self.target == Target::Request {
            Arity {
                min: 1,
                max: Some(1),
            }
        } else {
            *self.arity.supported().ok_or("arity is unknown; confirm the value count or provide adapter metadata before generating argv")?
        };
        let mut args = Vec::new();
        for (saved_spelling, row) in rows {
            let chosen = match saved_spelling {
                Some(flag) => Some(
                    self.spellings
                        .iter()
                        .find(|s| s.flag == *flag)
                        .ok_or("saved alias is absent from this schema")?,
                ),
                None => self.spellings.first(),
            };
            if row.len() > 256 {
                return Err("too many option values".into());
            }
            if self.kind.supported() == Some(&ValueKind::Boolean) && arity.max == Some(0) {
                if row.len() != 1 {
                    return Err("a boolean switch needs an explicit true or false".into());
                }
                self.scalar(&row[0])?;
                let enabled = row[0].as_bool().expect("boolean validated");
                let spelling = if saved_spelling.is_some() {
                    chosen.filter(|s| s.polarity.unwrap_or(true) == enabled)
                } else {
                    self.spellings
                        .iter()
                        .find(|s| s.polarity.unwrap_or(true) == enabled)
                };
                if let Some(spelling) = spelling {
                    args.push(spelling.flag.clone());
                } else if !enabled
                    && self
                        .runtime_default
                        .supported()
                        .is_some_and(|v| v.literal == Value::Bool(false))
                    && saved_spelling.is_none()
                {
                    // Only a sourced false default proves omission is an opt-out.
                } else {
                    return Err(
                        "this runtime has no confirmed spelling for the explicit boolean value"
                            .into(),
                    );
                }
                continue;
            }
            if row.len() < usize::from(arity.min)
                || arity.max.is_some_and(|n| row.len() > usize::from(n))
            {
                return Err("value count does not match the documented arity".into());
            }
            let values = row
                .iter()
                .map(|v| {
                    let text = self.scalar(v)?;
                    if self.target == Target::Launch && self.sensitive.supported() != Some(&true) {
                        Ok(
                            crate::verbatim_path::strip_windows_verbatim_prefix_str(&text)
                                .into_owned(),
                        )
                    } else {
                        Ok(text)
                    }
                })
                .collect::<Result<Vec<_>, String>>()?;
            if self.target == Target::Request {
                continue;
            }
            if let Some(spelling) = chosen {
                if spelling.style == ValueStyle::Equals && !values.is_empty() {
                    args.push(format!("{}={}", spelling.flag, values[0]));
                } else {
                    if row
                        .iter()
                        .zip(&values)
                        .any(|(v, text)| v.is_string() && text.starts_with('-'))
                    {
                        return Err("a flag-like text value needs a confirmed equals spelling to keep its boundary unambiguous".into());
                    }
                    args.push(spelling.flag.clone());
                    args.extend(values);
                }
            } else {
                args.extend(values);
            }
        }
        Ok(args)
    }

    /// Validate and serialize one planned occurrence in input order.
    /// Stored profiles group rows by key; plans keep input order.
    pub(crate) fn resolve_one(
        &self,
        spelling: &Option<String>,
        values: &[Value],
    ) -> Result<Vec<String>, String> {
        self.resolve_rows(&[(spelling.clone(), values.to_vec())])
    }
}

impl Override {
    pub(crate) fn rows(&self) -> Vec<Occurrence> {
        self.occurrences
            .iter()
            .map(|row| (self.spelling.clone(), row.clone()))
            .collect()
    }
}

#[cfg(test)]
#[path = "runtime_options_tests.rs"]
mod tests;
