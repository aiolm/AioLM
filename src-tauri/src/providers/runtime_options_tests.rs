use super::*;
use serde_json::json;

fn known<T>(value: T) -> Fact<T> {
    Fact {
        value: Some(value),
        certainty: Certainty::Verified,
        source: Some(Source::Adapter {
            id: "test.adapter".into(),
            revision: "r1".into(),
        }),
    }
}

fn option(key: &str, kind: ValueKind, min: u16, max: Option<u16>) -> OptionDefinition {
    serde_json::from_value(json!({
        "key": key, "spellings": [{"flag":format!("--{key}")}],
        "kind": known(kind), "arity": known(Arity {min, max}), "target":"launch"
    }))
    .unwrap()
}

fn schema(options: Vec<OptionDefinition>) -> OptionSchema {
    OptionSchema {
        schema_version: SCHEMA_VERSION,
        binding: SchemaBinding {
            engine: "custom.example".into(),
            runtime: "build-a".into(),
            fingerprint: "a".repeat(64),
        },
        options,
        constraints: vec![],
        raw_help: vec![],
        end_of_options: Fact::default(),
    }
}

#[test]
fn public_setting_names_use_supported_metadata_then_ascii_positive_long_aliases() {
    let mut option = option("machine-local-key", ValueKind::Integer, 1, Some(1));
    option.spellings = ["-t", "--zeta", "--alpha", "--no-beta"]
        .into_iter()
        .map(|flag| Spelling {
            flag: flag.into(),
            style: ValueStyle::Separate,
            polarity: None,
        })
        .collect();
    assert_eq!(public_setting_name(&option), Some("alpha"));
    option.benchmark_name = Fact {
        value: Some("unconfirmed".into()),
        ..Default::default()
    };
    assert_eq!(public_setting_name(&option), Some("alpha"));
    option.benchmark_name = known("declared.name".into());
    assert_eq!(public_setting_name(&option), Some("declared.name"));
    option.benchmark_name = Fact::default();
    option.spellings.truncate(1);
    assert_eq!(public_setting_name(&option), None);
    option.target = Target::Request;
    option.request_field = known("stream_options.include_usage".into());
    assert_eq!(
        public_setting_name(&option),
        Some("stream_options.include_usage")
    );
}

fn selected(rows: &[(&str, Vec<Vec<Value>>)]) -> Overrides {
    rows.iter()
        .map(|(key, occurrences)| {
            (
                key.to_string(),
                Override {
                    spelling: None,
                    occurrences: occurrences.clone(),
                },
            )
        })
        .collect()
}

#[test]
fn versioned_schema_round_trip_refuses_future_and_unknown_contract_fields() {
    let schema = schema(vec![option("count", ValueKind::Integer, 1, Some(1))]);
    let bytes = serde_json::to_vec(&schema).unwrap();
    assert_eq!(OptionSchema::parse(&bytes).unwrap(), schema);
    let mut future = serde_json::to_value(schema).unwrap();
    future["schema_version"] = json!(SCHEMA_VERSION + 1);
    assert!(OptionSchema::parse(&serde_json::to_vec(&future).unwrap())
        .unwrap_err()
        .contains("version"));
    future["schema_version"] = json!(SCHEMA_VERSION);
    future["silently_apply_new_behavior"] = json!(true);
    assert!(OptionSchema::parse(&serde_json::to_vec(&future).unwrap()).is_err());
}

#[test]
fn runtime_defaults_are_display_data_not_implicit_overrides() {
    let mut count = option("count", ValueKind::Integer, 1, Some(1));
    count.runtime_default = known(RuntimeDefault { literal: json!(8) });
    let schema = schema(vec![count]);
    assert_eq!(
        schema.resolve(&[], &Overrides::new()).unwrap().argv,
        Vec::<String>::new()
    );
    assert_eq!(
        schema
            .resolve(&[], &selected(&[("count", vec![vec![json!(0)]])]))
            .unwrap()
            .argv,
        ["--count", "0"]
    );
}

#[test]
fn documented_json_null_default_round_trips_separately_from_unknown() {
    let mut request = option("payload", ValueKind::Json, 1, Some(1));
    request.runtime_default = known(RuntimeDefault {
        literal: Value::Null,
    });
    let schema = schema(vec![request]);
    let restored = OptionSchema::parse(&serde_json::to_vec(&schema).unwrap()).unwrap();
    assert_eq!(restored, schema);
    assert_eq!(
        restored.options[0]
            .runtime_default
            .supported()
            .unwrap()
            .literal,
        Value::Null
    );
    assert_ne!(restored.options[0].runtime_default, Fact::default());
    assert!(restored
        .resolve(&[], &Overrides::new())
        .unwrap()
        .argv
        .is_empty());
}

#[test]
fn false_zero_empty_and_absent_remain_distinct_in_saved_overrides() {
    let mut enabled = option("enabled", ValueKind::Boolean, 0, Some(0));
    enabled.spellings.push(Spelling {
        flag: "--no-enabled".into(),
        style: ValueStyle::Separate,
        polarity: Some(false),
    });
    let schema = schema(vec![
        enabled,
        option("count", ValueKind::Integer, 1, Some(1)),
        option("label", ValueKind::Text, 1, Some(1)),
    ]);
    let values = selected(&[
        ("enabled", vec![vec![json!(false)]]),
        ("count", vec![vec![json!(0)]]),
        ("label", vec![vec![json!("")]]),
    ]);
    let restored: Overrides =
        serde_json::from_slice(&serde_json::to_vec(&values).unwrap()).unwrap();
    assert_eq!(restored, values);
    assert_eq!(
        schema.resolve(&[], &restored).unwrap().argv,
        ["--no-enabled", "--count", "0", "--label", ""]
    );
    assert!(schema
        .resolve(&[], &Overrides::new())
        .unwrap()
        .argv
        .is_empty());
}

#[test]
fn explicit_alias_and_negative_switch_are_not_normalized_away() {
    let mut enabled = option("enabled", ValueKind::Boolean, 0, Some(0));
    enabled.spellings.push(Spelling {
        flag: "-E".into(),
        style: ValueStyle::Separate,
        polarity: Some(false),
    });
    let mut values = selected(&[("enabled", vec![vec![json!(false)]])]);
    values.get_mut("enabled").unwrap().spelling = Some("-E".into());
    let schema = schema(vec![enabled]);
    assert_eq!(schema.resolve(&[], &values).unwrap().argv, ["-E"]);
    values.get_mut("enabled").unwrap().spelling = Some("--enabled".into());
    assert!(schema.resolve(&[], &values).is_err());
    values.get_mut("enabled").unwrap().spelling = Some("--deleted-alias".into());
    assert!(schema.resolve(&[], &values).unwrap_err()[0]
        .message
        .contains("alias"));
}

#[test]
fn false_needs_negative_spelling_or_a_sourced_false_default() {
    let mut enabled = option("enabled", ValueKind::Boolean, 0, Some(0));
    let values = selected(&[("enabled", vec![vec![json!(false)]])]);
    assert!(schema(vec![enabled.clone()]).resolve(&[], &values).is_err());
    enabled.runtime_default = known(RuntimeDefault {
        literal: json!(false),
    });
    assert!(schema(vec![enabled])
        .resolve(&[], &values)
        .unwrap()
        .argv
        .is_empty());
}

#[test]
fn repeated_fixed_tuples_keep_occurrence_boundaries() {
    let mut pair = option("pair", ValueKind::Integer, 2, Some(2));
    pair.repeatable = known(true);
    let values = selected(&[(
        "pair",
        vec![vec![json!(1), json!(2)], vec![json!(3), json!(4)]],
    )]);
    assert_eq!(
        schema(vec![pair.clone()])
            .resolve(&[], &values)
            .unwrap()
            .argv,
        ["--pair", "1", "2", "--pair", "3", "4"]
    );
    pair.repeatable = Fact::default();
    assert!(schema(vec![pair]).resolve(&[], &values).unwrap_err()[0]
        .message
        .contains("repetition"));
    assert!(schema(vec![option("pair", ValueKind::Integer, 2, Some(2))])
        .resolve(&[], &selected(&[("pair", vec![vec![json!(1)]])]))
        .is_err());
}

#[test]
fn optional_and_variadic_arity_do_not_invent_values() {
    let schema = schema(vec![
        option("optional", ValueKind::Text, 0, Some(1)),
        option("files", ValueKind::Tokens, 1, None),
    ]);
    let values = selected(&[
        ("optional", vec![vec![]]),
        (
            "files",
            vec![vec![json!("one"), json!("two words"), json!("한글")]],
        ),
    ]);
    assert_eq!(
        schema.resolve(&[], &values).unwrap().argv,
        ["--optional", "--files", "one", "two words", "한글"]
    );
    assert!(schema
        .resolve(&[], &selected(&[("files", vec![vec![]])]))
        .is_err());
}

#[test]
fn documented_open_bounds_are_enforced_without_rounding_or_repairing_values() {
    let mut ratio = option("ratio", ValueKind::Number, 1, Some(1));
    ratio.range = known(NumericRange {
        min: Some(0.0),
        max: Some(2.0),
        min_exclusive: true,
        max_exclusive: true,
        sentinel_values: Vec::new(),
    });
    let schema = schema(vec![ratio]);
    for value in [json!(f64::from_bits(1)), json!(0.00000001), json!(1.5)] {
        let values = selected(&[("ratio", vec![vec![value.clone()]])]);
        let before = values.clone();
        let resolved = schema.resolve(&[], &values).unwrap();
        assert_eq!(resolved.argv, ["--ratio".to_string(), value.to_string()]);
        assert_eq!(values, before);
    }
    for value in [json!(0), json!(2), json!(-0.1)] {
        let values = selected(&[("ratio", vec![vec![value]])]);
        let before = values.clone();
        assert!(schema.resolve(&[], &values).is_err());
        assert_eq!(values, before);
    }
}

#[test]
fn unknown_arity_retains_value_but_refuses_to_guess_argv() {
    let mut unknown = option("new-flag", ValueKind::Text, 1, Some(1));
    unknown.arity = Fact {
        value: Some(Arity {
            min: 1,
            max: Some(1),
        }),
        ..Fact::default()
    };
    let values = selected(&[("new-flag", vec![vec![json!("retained")]])]);
    let before = values.clone();
    assert!(schema(vec![unknown]).resolve(&[], &values).unwrap_err()[0]
        .message
        .contains("arity is unknown"));
    assert_eq!(values, before);
}

#[test]
fn unknown_kind_is_text_only_and_unknown_range_is_not_a_constraint() {
    let mut unknown = option("new-flag", ValueKind::Integer, 1, Some(1));
    unknown.kind = Fact::default();
    unknown.range = Fact {
        value: Some(NumericRange {
            min: Some(1.0),
            max: Some(2.0),
            min_exclusive: false,
            max_exclusive: false,
            sentinel_values: Vec::new(),
        }),
        ..Fact::default()
    };
    let schema = schema(vec![unknown]);
    assert_eq!(
        schema
            .resolve(&[], &selected(&[("new-flag", vec![vec![json!("999")]])]))
            .unwrap()
            .argv,
        ["--new-flag", "999"]
    );
    assert!(schema
        .resolve(&[], &selected(&[("new-flag", vec![vec![json!(999)]])]))
        .is_err());
}

#[test]
fn subcommand_scopes_and_positional_slots_define_launch_order() {
    let global = option("global", ValueKind::Text, 1, Some(1));
    let mut local = option("local", ValueKind::Text, 1, Some(1));
    local.scope = vec!["serve".into()];
    let mut positional = option("model-file", ValueKind::Text, 1, Some(1));
    positional.spellings.clear();
    positional.position = Some(0);
    positional.scope = local.scope.clone();
    let schema = schema(vec![positional, local, global]);
    let values = selected(&[
        ("model-file", vec![vec![json!("models/한글 model.gguf")]]),
        ("global", vec![vec![json!("g")]]),
        ("local", vec![vec![json!("l")]]),
    ]);
    assert_eq!(
        schema.resolve(&["serve".into()], &values).unwrap().argv,
        [
            "--global",
            "g",
            "serve",
            "--local",
            "l",
            "models/한글 model.gguf"
        ]
    );
    assert!(schema
        .resolve(&["other".into()], &values)
        .unwrap_err()
        .iter()
        .any(|e| e.message.contains("another subcommand")));
}

#[test]
fn missing_earlier_positional_is_refused_instead_of_shifting_values() {
    let mut first = option("first", ValueKind::Text, 1, Some(1));
    first.spellings.clear();
    first.position = Some(0);
    let mut second = first.clone();
    second.key = "second".into();
    second.position = Some(1);
    assert!(schema(vec![first, second])
        .resolve(
            &[],
            &selected(&[("second", vec![vec![json!("must-not-bind-first")]])])
        )
        .unwrap_err()[0]
        .message
        .contains("earlier positional"));
}

#[test]
fn template_filled_slots_precede_user_positionals_and_unmapped_ones_do_not() {
    let mut model = option("model", ValueKind::Text, 1, Some(1));
    model.spellings.clear();
    model.position = Some(0);
    let mut output = model.clone();
    output.key = "output".into();
    output.position = Some(1);
    let mut extras = model.clone();
    extras.key = "extras".into();
    extras.position = Some(2);
    extras.arity.value = Some(Arity { min: 0, max: None });
    let values = selected(&[
        ("output", vec![vec![json!("out.txt")]]),
        ("extras", vec![vec![json!("x1"), json!("x2")]]),
    ]);
    // Unmapped (help-discovered) slot: still a gap, with a mapping hint.
    model.managed = Some(ManagedBinding::Discovery);
    let refused = schema(vec![model.clone(), output.clone(), extras.clone()])
        .resolve(&[], &values)
        .unwrap_err();
    assert!(refused
        .iter()
        .any(|i| i.message.contains("earlier positional")));
    let mut own = values.clone();
    own.insert(
        "model".into(),
        serde_json::from_value(json!({"occurrences":[["x"]]})).unwrap(),
    );
    assert!(schema(vec![model.clone(), output.clone(), extras.clone()])
        .resolve(&[], &own)
        .unwrap_err()
        .iter()
        .any(|i| i.key == "model" && i.message.contains("not mapped")));
    // A slot the launch template's model binding fills is occupied.
    model.managed = Some(ManagedBinding::Model);
    let resolved = schema(vec![model.clone(), output.clone(), extras.clone()])
        .resolve(&[], &values)
        .unwrap();
    assert_eq!(resolved.argv, ["out.txt", "x1", "x2"]);
    // Only the last supplied positional may take a varying value count.
    let mut first = extras.clone();
    first.position = Some(1);
    let mut last = output.clone();
    last.position = Some(2);
    let varying = selected(&[
        ("extras", vec![vec![json!("x1")]]),
        ("output", vec![vec![json!("out.txt")]]),
    ]);
    assert!(schema(vec![model, first, last])
        .resolve(&[], &varying)
        .unwrap_err()
        .iter()
        .any(|i| i.key == "extras" && i.message.contains("last positional")));
}

#[test]
fn leading_dash_text_uses_confirmed_equals_or_end_of_options() {
    let mut text = option("label", ValueKind::Text, 1, Some(1));
    let values = selected(&[("label", vec![vec![json!("--not-another-option")]])]);
    assert!(schema(vec![text.clone()]).resolve(&[], &values).is_err());
    text.spellings[0].style = ValueStyle::Equals;
    assert_eq!(
        schema(vec![text.clone()])
            .resolve(&[], &values)
            .unwrap()
            .argv,
        ["--label=--not-another-option"]
    );
    text.spellings.clear();
    text.position = Some(0);
    let mut schema = schema(vec![text]);
    assert!(schema.resolve(&[], &values).is_err());
    schema.end_of_options = known(true);
    assert_eq!(
        schema.resolve(&[], &values).unwrap().argv,
        ["--", "--not-another-option"]
    );
}

#[test]
fn arguments_remain_literal_unicode_and_shell_metacharacters() {
    let text = "C:\\合成 folder\\x\" & $(echo private); %NAME% `";
    let schema = schema(vec![
        option("label", ValueKind::Text, 1, Some(1)),
        option("count", ValueKind::Integer, 1, Some(1)),
    ]);
    assert_eq!(
        schema
            .resolve(
                &[],
                &selected(&[
                    ("label", vec![vec![json!(text)]]),
                    ("count", vec![vec![json!(-2)]])
                ])
            )
            .unwrap()
            .argv,
        ["--label", text, "--count", "-2"]
    );
    assert!(schema
        .resolve(
            &[],
            &selected(&[("label", vec![vec![json!("bad\u{0000}value")]])])
        )
        .is_err());
}

#[test]
fn managed_model_port_auth_and_discovery_never_accept_generic_overrides() {
    for managed in [
        ManagedBinding::Model,
        ManagedBinding::Host,
        ManagedBinding::Port,
        ManagedBinding::Authentication,
        ManagedBinding::Discovery,
        ManagedBinding::EntryPoint,
        ManagedBinding::Reserved,
    ] {
        let mut option = option("binding", ValueKind::Text, 1, Some(1));
        option.managed = Some(managed);
        let message = schema(vec![option])
            .resolve(
                &[],
                &selected(&[("binding", vec![vec![json!("replacement")]])]),
            )
            .unwrap_err()[0]
            .message
            .clone();
        // Each ownership says why; none accepts the replacement.
        let reason = match managed {
            ManagedBinding::EntryPoint => "fixed by the registered entry point",
            ManagedBinding::Reserved => "reserves this option for the app",
            _ => "managed by the app",
        };
        assert!(message.contains(reason), "{managed:?}: {message}");
    }
}

#[test]
fn request_fields_require_protocol_metadata_and_do_not_become_cli_flags() {
    let mut request = option("temperature", ValueKind::Number, 1, Some(1));
    request.target = Target::Request;
    request.spellings.clear();
    request.request_field = known("temperature".into());
    let schema = schema(vec![
        request.clone(),
        option("threads", ValueKind::Integer, 1, Some(1)),
    ]);
    let resolved = schema
        .resolve(
            &[],
            &selected(&[
                ("temperature", vec![vec![json!(0.25)]]),
                ("threads", vec![vec![json!(4)]]),
            ]),
        )
        .unwrap();
    assert_eq!(resolved.argv, ["--threads", "4"]);
    assert_eq!(resolved.request["temperature"], json!(0.25));
    request.request_field.source = Some(Source::User {
        note: "inferred from help".into(),
    });
    assert!(super::tests::schema(vec![request]).validate().is_err());
}

#[test]
fn sourced_constraints_and_ranges_apply_only_to_explicit_values() {
    let mut fast = option("fast", ValueKind::Boolean, 0, Some(0));
    fast.runtime_default = known(RuntimeDefault {
        literal: json!(false),
    });
    let mut count = option("count", ValueKind::Integer, 1, Some(1));
    count.range = known(NumericRange {
        min: Some(0.0),
        max: Some(16.0),
        min_exclusive: false,
        max_exclusive: false,
        sentinel_values: Vec::new(),
    });
    let mut schema = schema(vec![
        fast,
        count,
        option("mode", ValueKind::Text, 1, Some(1)),
    ]);
    schema.constraints.push(known(Relation::Requires {
        when: Predicate {
            key: "fast".into(),
            equals: Some(json!(true)),
        },
        other: Predicate {
            key: "count".into(),
            equals: None,
        },
    }));
    assert!(schema
        .resolve(&[], &selected(&[("fast", vec![vec![json!(false)]])]))
        .is_ok());
    assert!(schema
        .resolve(&[], &selected(&[("fast", vec![vec![json!(true)]])]))
        .unwrap_err()[0]
        .message
        .contains("requires"));
    assert!(schema
        .resolve(&[], &selected(&[("count", vec![vec![json!(17)]])]))
        .is_err());
    assert!(schema
        .resolve(
            &[],
            &selected(&[
                ("fast", vec![vec![json!(true)]]),
                ("count", vec![vec![json!(0)]])
            ])
        )
        .is_ok());
    schema.constraints.push(known(Relation::Excludes {
        when: Predicate {
            key: "fast".into(),
            equals: Some(json!(true)),
        },
        other: Predicate {
            key: "mode".into(),
            equals: None,
        },
    }));
    assert!(schema
        .resolve(
            &[],
            &selected(&[
                ("fast", vec![vec![json!(true)]]),
                ("count", vec![vec![json!(0)]]),
                ("mode", vec![vec![json!("slow")]])
            ])
        )
        .unwrap_err()
        .iter()
        .any(|e| e.message.contains("cannot be combined")));
}

#[test]
fn constraint_operands_round_trip_and_null_never_becomes_an_occurrence_test() {
    let mut fast = option("fast", ValueKind::Boolean, 0, Some(0));
    fast.runtime_default = known(RuntimeDefault {
        literal: json!(false),
    });
    let ratio = option("ratio", ValueKind::Number, 1, Some(1));
    let mut base = schema(vec![fast, ratio]);
    base.constraints.push(known(Relation::Requires {
        when: Predicate {
            key: "fast".into(),
            equals: Some(json!(true)),
        },
        other: Predicate {
            key: "ratio".into(),
            equals: None,
        },
    }));
    // Serialization omits an absent operand, so the schema round-trips.
    let bytes = serde_json::to_vec(&base).unwrap();
    assert!(!String::from_utf8_lossy(&bytes).contains("\"equals\":null"));
    assert_eq!(OptionSchema::parse(&bytes).unwrap(), base);
    // An explicit JSON null in a stored or adapter-provided schema is
    // refused instead of turning "requires fast == null" into "requires
    // fast to be present".
    let mut value = serde_json::to_value(&base).unwrap();
    value["constraints"][0]["value"]["when"]["equals"] = Value::Null;
    let error = OptionSchema::parse(&serde_json::to_vec(&value).unwrap()).unwrap_err();
    assert!(error.contains("null constraint operand"), "{error}");
    // Operands must be values the option can hold: a string "true" never
    // equals a boolean, so it cannot silently disable the constraint.
    let mut value = serde_json::to_value(&base).unwrap();
    value["constraints"][0]["value"]["when"]["equals"] = json!("true");
    assert!(OptionSchema::parse(&serde_json::to_vec(&value).unwrap()).is_err());
    // Numbers compare by value: a saved 1 matches a documented 1.0.
    let mut numeric = base.clone();
    numeric.constraints = vec![known(Relation::Excludes {
        when: Predicate {
            key: "ratio".into(),
            equals: Some(json!(1.0)),
        },
        other: Predicate {
            key: "fast".into(),
            equals: Some(json!(true)),
        },
    })];
    let issues = numeric
        .resolve(
            &[],
            &selected(&[
                ("ratio", vec![vec![json!(1)]]),
                ("fast", vec![vec![json!(true)]]),
            ]),
        )
        .unwrap_err();
    assert!(issues
        .iter()
        .any(|i| i.message.contains("cannot be combined")));
}

#[test]
fn raw_help_spans_and_scoped_aliases_are_validated_without_dropping_raw_text() {
    let mut first = option("global", ValueKind::Text, 1, Some(1));
    first.arity.source = Some(Source::Help {
        document: "stdout".into(),
        start_line: 2,
        end_line: 2,
    });
    let mut local = first.clone();
    local.key = "local".into();
    local.scope = vec!["serve".into()];
    let mut schema = schema(vec![first.clone(), local]);
    schema.raw_help.push(RawHelp {
        id: "stdout".into(),
        scope: vec![],
        stream: HelpStream::Stdout,
        text: "OPTIONS:\n --global VALUE   description\n unparsed unusual syntax\n".into(),
        truncated: false,
    });
    assert!(schema.validate().is_ok());
    assert!(OptionSchema::parse(&serde_json::to_vec(&schema).unwrap())
        .unwrap()
        .raw_help[0]
        .text
        .contains("unparsed"));
    schema.options.push(first);
    assert!(schema.validate().is_err());
    schema.options.pop();
    schema.options[0].arity.source = Some(Source::Help {
        document: "stdout".into(),
        start_line: 2,
        end_line: 99,
    });
    assert!(schema.validate().is_err());
}

#[test]
fn help_sources_keep_line_boundaries_error_order_and_fresh_text_between_calls() {
    let span = Source::Help {
        document: "stdout".into(),
        start_line: 2,
        end_line: 2,
    };
    let mut first = option("first", ValueKind::Text, 1, Some(1));
    first.kind.source = Some(span.clone());
    first.arity.source = Some(span.clone());
    first.raw_spans.push(span.clone());
    let mut current = schema(vec![first, option("second", ValueKind::Text, 1, Some(1))]);
    current.end_of_options = known(true);
    current.end_of_options.source = Some(span.clone());
    current.constraints.push(known(Relation::Requires {
        when: Predicate {
            key: "first".into(),
            equals: None,
        },
        other: Predicate {
            key: "second".into(),
            equals: None,
        },
    }));
    current.constraints[0].source = Some(span);
    current.raw_help.push(RawHelp {
        id: "stdout".into(),
        scope: vec![],
        stream: HelpStream::Stdout,
        text: "첫 줄\r\n둘째 λ\r\n".into(),
        truncated: false,
    });
    let original = serde_json::to_vec(&current).unwrap();
    assert_eq!(OptionSchema::parse(&original).unwrap(), current);
    assert!(current
        .resolve(&[], &Overrides::new())
        .unwrap()
        .argv
        .is_empty());
    assert_eq!(serde_json::to_vec(&current).unwrap(), original);
    let source_error = "option fact has an invalid source or raw-help span";
    current.raw_help[0].text = "한 줄\n".into();
    assert_eq!(current.validate().unwrap_err(), source_error);
    current.raw_help[0].text = "첫 줄\n둘째 λ".into();
    current.validate().unwrap();
    for (document, start_line, end_line) in [
        ("missing", 1, 1),
        ("stdout", 0, 1),
        ("stdout", 2, 1),
        ("stdout", 1, 3),
    ] {
        let mut invalid = current.clone();
        invalid.options[0].arity.source = Some(Source::Help {
            document: document.into(),
            start_line,
            end_line,
        });
        assert_eq!(invalid.validate().unwrap_err(), source_error);
    }
    let mut duplicate = current.clone();
    duplicate.raw_help.push(duplicate.raw_help[0].clone());
    duplicate.end_of_options.source = None;
    assert_eq!(
        duplicate.validate().unwrap_err(),
        "invalid or duplicate raw-help document"
    );
    let mut unsupported = current.clone();
    unsupported.options[0].kind.source = None;
    assert_eq!(
        unsupported.validate().unwrap_err(),
        "supported option facts need a value and source"
    );
    current.raw_help[0].text.clear();
    assert_eq!(current.validate().unwrap_err(), source_error);
}

#[test]
fn schema_refuses_conflicts_unsourced_facts_and_invalid_numeric_constraints() {
    let a = option("a", ValueKind::Text, 1, Some(1));
    let mut b = a.clone();
    b.key = "b".into();
    assert!(schema(vec![a.clone(), b]).validate().is_err());
    let mut unsourced = a.clone();
    unsourced.arity.source = None;
    assert!(schema(vec![unsourced]).validate().is_err());
    let mut invalid = a;
    invalid.range = known(NumericRange {
        min: Some(0.0),
        max: Some(1.0),
        min_exclusive: false,
        max_exclusive: false,
        sentinel_values: Vec::new(),
    });
    assert!(schema(vec![invalid]).validate().is_err());
}

#[test]
fn public_resolution_keeps_schema_first_and_saved_key_issue_order() {
    let mut managed = option("z", ValueKind::Text, 1, Some(1));
    managed.managed = Some(ManagedBinding::Port);
    let mut described = schema(vec![
        managed,
        option("a", ValueKind::Integer, 1, Some(1)),
        option("d", ValueKind::Text, 1, Some(1)),
    ]);
    described.constraints.push(known(Relation::Requires {
        when: Predicate {
            key: "a".into(),
            equals: None,
        },
        other: Predicate {
            key: "d".into(),
            equals: None,
        },
    }));
    let values = selected(&[
        ("z", vec![vec![json!("retained-managed")]]),
        ("m", vec![vec![json!("retained-missing")]]),
        ("a", vec![vec![json!("wrong-integer-type")]]),
    ]);
    let original_schema = described.clone();
    let original_values = values.clone();
    let issue = |key: &str, message: &str| OptionIssue {
        key: key.into(),
        message: message.into(),
    };
    assert_eq!(
        described.resolve(&[], &values).unwrap_err(),
        vec![
            issue(
                "a",
                "value does not match the documented type; unknown types accept text tokens only",
            ),
            issue(
                "m",
                "saved option is absent from this schema; review the runtime change",
            ),
            issue(
                "z",
                "this option is managed by the app; use its binding control",
            ),
            issue("a", "requires the documented value of d"),
        ]
    );
    assert_eq!(described, original_schema);
    assert_eq!(values, original_values);

    // Schema validation precedes all saved-value errors.
    described.options.push(described.options[0].clone());
    let duplicate_schema = described.clone();
    assert_eq!(
        described.resolve(&[], &values).unwrap_err(),
        vec![issue("", "invalid or duplicate runtime option identity")]
    );
    assert_eq!(described, duplicate_schema);
    assert_eq!(values, original_values);
}

#[test]
fn missing_saved_options_are_retained_and_block_launch_until_reviewed() {
    let values = selected(&[("removed", vec![vec![json!("original")]])]);
    let before = values.clone();
    assert!(schema(vec![]).resolve(&[], &values).unwrap_err()[0]
        .message
        .contains("absent from this schema"));
    assert_eq!(values, before);
}

#[test]
fn bounded_schema_and_values_refuse_oversized_inputs() {
    assert!(OptionSchema::parse(&vec![b' '; MAX_SCHEMA_BYTES + 1]).is_err());
    let schema = schema(vec![option("label", ValueKind::Text, 1, Some(1))]);
    assert!(schema
        .resolve(
            &[],
            &selected(&[(
                "label",
                vec![vec![json!("x".repeat(MAX_ARGUMENT_BYTES + 1))]]
            )])
        )
        .is_err());
}

#[test]
fn public_integer_json_contract_preserves_signed_boundaries() {
    let original = schema(vec![option("count", ValueKind::Integer, 1, Some(1))]);
    let parsed = OptionSchema::parse(&serde_json::to_vec(&original).unwrap()).unwrap();
    for integer in [
        i64::MIN,
        i64::MIN + 1,
        9_007_199_254_740_992_i64,
        9_007_199_254_740_993_i64,
        i64::MAX - 1,
        i64::MAX,
    ] {
        let literal = integer.to_string();
        let value: Value = serde_json::from_str(&literal).unwrap();
        assert_eq!(value.as_i64(), Some(integer));
        let resolved = parsed
            .resolve(&[], &selected(&[("count", vec![vec![value]])]))
            .unwrap();
        assert_eq!(resolved.argv, vec!["--count".to_owned(), literal]);
        assert!(resolved.request.is_empty());
    }
    let outside_signed_contract = json!(u64::MAX);
    assert_eq!(outside_signed_contract.as_i64(), None);
    let issues = parsed
        .resolve(
            &[],
            &selected(&[("count", vec![vec![outside_signed_contract.clone()]])]),
        )
        .unwrap_err();
    assert_eq!(issues.len(), 1);
    assert_eq!(issues[0].key, "count");
    assert_eq!(
        issues[0].message,
        "value does not match the documented type; unknown types accept text tokens only"
    );
    let mut invalid_operand = original;
    invalid_operand
        .options
        .push(option("enabled", ValueKind::Boolean, 0, Some(0)));
    invalid_operand.constraints.push(known(Relation::Requires {
        when: Predicate {
            key: "count".into(),
            equals: Some(outside_signed_contract),
        },
        other: Predicate {
            key: "enabled".into(),
            equals: None,
        },
    }));
    assert!(
        OptionSchema::parse(&serde_json::to_vec(&invalid_operand).unwrap())
            .unwrap_err()
            .contains("constraint operand does not match")
    );
}

#[test]
fn public_constraints_keep_distinct_large_i64_operands() {
    let mut failures = Vec::new();
    for (expected, actual) in [
        (9_007_199_254_740_992_i64, 9_007_199_254_740_993_i64),
        (i64::MAX, i64::MAX - 1),
        (i64::MIN, i64::MIN + 1),
    ] {
        let mut requires = schema(vec![
            option("enabled", ValueKind::Boolean, 0, Some(0)),
            option("count", ValueKind::Integer, 1, Some(1)),
        ]);
        requires.constraints.push(known(Relation::Requires {
            when: Predicate {
                key: "enabled".into(),
                equals: Some(json!(true)),
            },
            other: Predicate {
                key: "count".into(),
                equals: Some(json!(expected)),
            },
        }));
        let requires = OptionSchema::parse(&serde_json::to_vec(&requires).unwrap()).unwrap();
        let values = |count| {
            selected(&[
                ("enabled", vec![vec![json!(true)]]),
                ("count", vec![vec![json!(count)]]),
            ])
        };
        let matching = requires.resolve(&[], &values(expected)).unwrap();
        assert_eq!(
            matching.argv,
            vec![
                "--enabled".to_owned(),
                "--count".into(),
                expected.to_string()
            ]
        );
        assert!(matching.request.is_empty());
        match requires.resolve(&[], &values(actual)) {
            Err(issues) => {
                assert_eq!(issues.len(), 1);
                assert_eq!(issues[0].key, "enabled");
                assert_eq!(issues[0].message, "requires the documented value of count");
            }
            Ok(resolved) => failures.push(format!(
                "requires count=={expected} accepted distinct {actual}; argv={:?}",
                resolved.argv
            )),
        }

        let mut excludes = requires;
        excludes.constraints = vec![known(Relation::Excludes {
            when: Predicate {
                key: "count".into(),
                equals: Some(json!(expected)),
            },
            other: Predicate {
                key: "enabled".into(),
                equals: Some(json!(true)),
            },
        })];
        let excludes = OptionSchema::parse(&serde_json::to_vec(&excludes).unwrap()).unwrap();
        let matching = excludes.resolve(&[], &values(expected)).unwrap_err();
        assert_eq!(matching.len(), 1);
        assert_eq!(matching[0].key, "count");
        assert_eq!(matching[0].message, "cannot be combined with enabled");
        match excludes.resolve(&[], &values(actual)) {
            Ok(resolved) => {
                assert_eq!(
                    resolved.argv,
                    vec!["--enabled".to_owned(), "--count".into(), actual.to_string()]
                );
                assert!(resolved.request.is_empty());
            }
            Err(issues) => failures.push(format!(
                "excludes count=={expected} rejected distinct {actual}; issues={issues:?}"
            )),
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[test]
fn public_number_constraints_compare_integer_float_boundaries_exactly() {
    let cases = [
        (json!(1), json!(1.0), true),
        (json!(1), json!(1.5), false),
        (json!(-1), json!(-1.0), true),
        (json!(0), json!(-0.0), true),
        (
            json!(9_007_199_254_740_992_i64),
            json!((1_u64 << 53) as f64),
            true,
        ),
        (
            json!(9_007_199_254_740_993_i64),
            json!((1_u64 << 53) as f64),
            false,
        ),
        (json!(i64::MAX), json!(i64::MAX as f64), false),
        (json!(i64::MIN), json!(i64::MIN as f64), true),
        (json!(i64::MIN + 1), json!(i64::MIN as f64), false),
        (json!(i64::MIN), json!(i64::MIN as f64 - 2048.0), false),
        (json!(1_u64 << 63), json!(i64::MAX as f64), true),
        (json!(u64::MAX), json!(u64::MAX - 1), false),
        (json!(u64::MAX), json!(u64::MAX as f64), false),
        (
            json!(u64::MAX - 2047),
            json!((u64::MAX - 2047) as f64),
            true,
        ),
        (
            json!(u64::MAX - 2046),
            json!((u64::MAX - 2047) as f64),
            false,
        ),
        (json!(-1), json!(u64::MAX), false),
        (json!(0.5), json!(0.5), true),
        (json!(0.5), json!(0.75), false),
    ];
    for (left, right, equal) in cases {
        for (expected, actual) in [(&left, &right), (&right, &left)] {
            let mut described = schema(vec![
                option("enabled", ValueKind::Boolean, 0, Some(0)),
                option("count", ValueKind::Number, 1, Some(1)),
            ]);
            described.constraints.push(known(Relation::Requires {
                when: Predicate {
                    key: "enabled".into(),
                    equals: Some(json!(true)),
                },
                other: Predicate {
                    key: "count".into(),
                    equals: Some(expected.clone()),
                },
            }));
            let described =
                OptionSchema::parse(&serde_json::to_vec(&described).unwrap()).unwrap();
            let values = selected(&[
                ("enabled", vec![vec![json!(true)]]),
                ("count", vec![vec![actual.clone()]]),
            ]);
            let result = described.resolve(&[], &values);
            if equal {
                let resolved = result
                    .unwrap_or_else(|issues| panic!("{expected} != {actual}: {issues:?}"));
                assert_eq!(
                    resolved.argv,
                    vec!["--enabled".to_owned(), "--count".into(), actual.to_string()]
                );
                assert!(resolved.request.is_empty());
            } else {
                let issues = result.unwrap_err();
                assert_eq!(issues.len(), 1, "{expected} and {actual}");
                assert_eq!(issues[0].message, "requires the documented value of count");
            }
        }
    }
    for (expected, actual) in [(json!(true), json!("true")), (json!(1), json!("1"))] {
        let mut described = schema(vec![
            option("enabled", ValueKind::Boolean, 0, Some(0)),
            option("value", ValueKind::Json, 1, Some(1)),
        ]);
        described.constraints.push(known(Relation::Requires {
            when: Predicate {
                key: "enabled".into(),
                equals: Some(json!(true)),
            },
            other: Predicate {
                key: "value".into(),
                equals: Some(expected),
            },
        }));
        let issues = described
            .resolve(
                &[],
                &selected(&[
                    ("enabled", vec![vec![json!(true)]]),
                    ("value", vec![vec![actual]]),
                ]),
            )
            .unwrap_err();
        assert_eq!(issues.len(), 1);
        assert_eq!(issues[0].message, "requires the documented value of value");
    }
}

#[test]
fn public_sensitive_native_serialization_retains_number_and_json_argv() {
    let mut options = vec![
        option("exponent", ValueKind::Number, 1, Some(1)),
        option("integral", ValueKind::Number, 1, Some(1)),
        option("jsontext", ValueKind::Json, 1, Some(1)),
        option("jsonobject", ValueKind::Json, 1, Some(1)),
        option("jsonarray", ValueKind::Json, 1, Some(1)),
        option("inline", ValueKind::Number, 1, Some(1)),
        option("small", ValueKind::Number, 1, Some(1)),
    ];
    for option in &mut options {
        option.sensitive = known(true);
    }
    options[5].spellings[0].style = ValueStyle::Equals;
    let described = schema(options);
    let original_schema = described.clone();
    let values = selected(&[
        ("exponent", vec![vec![json!(1e30)]]),
        ("integral", vec![vec![json!(1.0)]]),
        ("jsontext", vec![vec![json!("synthetic-secret")]]),
        (
            "jsonobject",
            vec![vec![json!({"z":1,"a":[1.0,"synthetic-secret"]})]],
        ),
        (
            "jsonarray",
            vec![vec![json!([1.0, 1e30, "synthetic-secret"])]],
        ),
        ("inline", vec![vec![json!(1e30)]]),
        // The browser serializes 1e-6 as this decimal JSON literal.
        (
            "small",
            vec![vec![serde_json::from_str("0.000001").unwrap()]],
        ),
    ]);
    let original_values = serde_json::to_value(&values).unwrap();
    let resolved = described.resolve(&[], &values).unwrap();
    eprintln!(
        "NATIVE_SENSITIVE_SERIALIZATION {}",
        json!({
            "argv":resolved.argv,
            "request":resolved.request,
            "overrides":values,
            "sensitive_keys":described.options.iter().filter(|option|
                option.sensitive.supported() == Some(&true))
                .map(|option| option.key.as_str()).collect::<Vec<_>>()
        })
    );
    assert_eq!(
        resolved.argv,
        vec![
            "--exponent",
            "1e+30",
            "--integral",
            "1.0",
            "--jsontext",
            "\"synthetic-secret\"",
            "--jsonobject",
            "{\"a\":[1.0,\"synthetic-secret\"],\"z\":1}",
            "--jsonarray",
            "[1.0,1e+30,\"synthetic-secret\"]",
            "--inline=1e+30",
            "--small",
            "1e-6",
        ]
    );
    assert!(resolved.request.is_empty());
    assert_eq!(serde_json::to_value(&values).unwrap(), original_values);
    assert_eq!(described, original_schema);
}

#[test]
fn launch_option_resolution_strips_windows_verbatim_prefixes_and_preserves_sensitive_values() {
    let mut mmproj = option("mmproj", ValueKind::Text, 1, Some(1));
    mmproj.local_path = known(true);
    let mut draft = option("draft-model", ValueKind::Text, 1, Some(1));
    draft.local_path = known(true);
    draft.spellings[0].style = ValueStyle::Equals;
    let mut mtp = option("mtp-model", ValueKind::Text, 1, Some(1));
    mtp.local_path = known(true);
    let mut secret = option("secret", ValueKind::Text, 1, Some(1));
    secret.sensitive = known(true);
    let described = schema(vec![mmproj, draft, mtp, secret]);
    let values = selected(&[
        (
            "mmproj",
            vec![vec![json!(r"\\?\C:\한글 모델\mmproj dir\mmproj.gguf")]],
        ),
        (
            "draft-model",
            vec![vec![json!(r"\\?\UNC\server\share\한글 폴더\draft.gguf")]],
        ),
        (
            "mtp-model",
            vec![vec![json!(r"\\?\unc\nas\models\mtp.gguf")]],
        ),
        ("secret", vec![vec![json!(r"\\?\C:\kept-exact")]]),
    ]);
    let resolved = described.resolve(&[], &values).unwrap();
    assert_eq!(
        resolved.argv,
        vec![
            "--mmproj",
            r"C:\한글 모델\mmproj dir\mmproj.gguf",
            r"--draft-model=\\server\share\한글 폴더\draft.gguf",
            "--mtp-model",
            r"\\nas\models\mtp.gguf",
            "--secret",
            r"\\?\C:\kept-exact",
        ]
    );
}

#[test]
fn pasted_shell_quoted_paths_reach_the_engine_without_quotes() {
    // Help-parsed options rarely declare that they take a path, so the
    // value itself decides: Explorer's "Copy as path" must just work.
    let mmproj = option("mmproj", ValueKind::Text, 1, Some(1));
    let mut mtp = option("mtp-model", ValueKind::Text, 1, Some(1));
    mtp.spellings[0].style = ValueStyle::Equals;
    let label = option("label", ValueKind::Text, 1, Some(1));
    let described = schema(vec![mmproj, mtp, label]);
    let values = selected(&[
        (
            "mmproj",
            vec![vec![json!(r#""C:\한글 모델\mmproj-F32.gguf""#)]],
        ),
        (
            "mtp-model",
            vec![vec![json!("'/synthetic/models/mtp model.gguf'")]],
        ),
        ("label", vec![vec![json!(r#""quoted text""#)]]),
    ]);
    let resolved = described.resolve(&[], &values).unwrap();
    assert_eq!(
        resolved.argv,
        vec![
            "--mmproj",
            r"C:\한글 모델\mmproj-F32.gguf",
            "--mtp-model=/synthetic/models/mtp model.gguf",
            "--label",
            r#""quoted text""#,
        ]
    );
}

#[test]
fn only_one_matching_quote_pair_around_an_absolute_path_is_removed() {
    for (pasted, expected) in [
        (r#""C:\models\a.gguf""#, r"C:\models\a.gguf"),
        (r#"  "D:/models/a.gguf"  "#, "D:/models/a.gguf"),
        (r#""\\nas\share\a.gguf""#, r"\\nas\share\a.gguf"),
        (r#""\\?\C:\models\a.gguf""#, r"\\?\C:\models\a.gguf"),
        ("'/home/user/a.gguf'", "/home/user/a.gguf"),
        (r"C:\models\a.gguf", r"C:\models\a.gguf"),
        (r#""models\a.gguf""#, r#""models\a.gguf""#),
        (r#""C:\models\a.gguf'"#, r#""C:\models\a.gguf'"#),
        (r#""C:\a "b" c.gguf""#, r#""C:\a "b" c.gguf""#),
        (r#""""#, r#""""#),
        ("\"", "\""),
    ] {
        assert_eq!(unquote_pasted_path(pasted), expected, "{pasted}");
    }
    assert_eq!(
        unquote_pasted_path_arg(r#"--mmproj="C:\m\a.gguf""#),
        r"--mmproj=C:\m\a.gguf"
    );
    assert_eq!(
        unquote_pasted_path_arg(r#"--label="text""#),
        r#"--label="text""#
    );
}
