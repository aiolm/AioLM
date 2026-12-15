use super::files::{decode, revision};
use super::front_matter::metadata;
use super::skills::skill_id;
use super::*;
use crate::error::{AppError, ErrorKind as AppErrorKind};
use std::fs;
use std::path::{Path, PathBuf};

struct Fixture {
    base: PathBuf,
    roots: Roots,
}

impl Fixture {
    /// Two roots that do not exist yet, inside a fresh temporary folder.
    fn new() -> Self {
        let base =
            std::env::temp_dir().join(format!("aiolm-personalization-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&base).unwrap();
        let roots = Roots {
            aiolm: Ok(base.join("aiolm")),
            agents: Ok(base.join("agents")),
            project: None,
        };
        Self { base, roots }
    }

    fn root(&self, source: Source) -> PathBuf {
        self.roots.get(source).unwrap().to_path_buf()
    }

    fn write(&self, source: Source, relative: &str, bytes: impl AsRef<[u8]>) -> PathBuf {
        let path = self.root(source).join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, bytes).unwrap();
        path
    }

    fn skill(&self, source: Source, folder: &str, name: &str, description: &str) {
        self.write(
            source,
            &format!("skills/{folder}/SKILL.md"),
            format!("---\nname: {name}\ndescription: {description}\n---\n# {name}\nBody.\n"),
        );
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.base);
    }
}

fn names(personalization: &ChatPersonalization) -> Vec<(&str, Source)> {
    personalization
        .skills
        .iter()
        .map(|skill| (skill.name.as_str(), skill.source))
        .collect()
}

#[test]
fn missing_roots_load_as_empty_without_warnings_or_side_effects() {
    let fixture = Fixture::new();
    let loaded = load(&fixture.roots, &[Source::Agents, Source::Aiolm]);
    assert!(loaded.warnings.is_empty(), "{:?}", loaded.warnings);
    assert!(
        loaded.skill_warnings.is_empty(),
        "{:?}",
        loaded.skill_warnings
    );
    assert!(loaded.skills.is_empty());
    let sources = loaded
        .instructions
        .iter()
        .map(|file| {
            (
                file.source,
                file.exists,
                file.content.as_str(),
                file.revision.clone(),
            )
        })
        .collect::<Vec<_>>();
    assert_eq!(
        sources,
        vec![
            (Source::Agents, false, "", None),
            (Source::Aiolm, false, "", None)
        ]
    );
    // Loading never creates a root.
    assert!(!fixture.root(Source::Aiolm).exists());
    assert!(!fixture.root(Source::Agents).exists());
}

#[test]
fn an_unresolvable_root_is_a_warning_and_the_other_root_still_loads() {
    let mut fixture = Fixture::new();
    fixture.write(Source::Aiolm, "AGENTS.md", "Use metric units.");
    fixture.roots.agents = Err(AppError::unavailable("no home folder"));
    let loaded = load(&fixture.roots, &[Source::Agents, Source::Aiolm]);
    assert_eq!(loaded.warnings, vec!["no home folder".to_string()]);
    assert_eq!(loaded.instructions.len(), 1);
    assert_eq!(loaded.instructions[0].content, "Use metric units.");
    let error = read_agents(&fixture.roots, Source::Agents).unwrap_err();
    assert_eq!(error.kind, AppErrorKind::Unavailable);
    assert_eq!(error.message, "no home folder");
}

#[test]
fn selected_instruction_files_load_once_in_fixed_order_with_exact_revisions() {
    let fixture = Fixture::new();
    let shared = b"\xEF\xBB\xBFShared rules.\r\n";
    fixture.write(Source::Agents, "AGENTS.md", shared);
    fixture.write(Source::Aiolm, "AGENTS.md", "AioLM rules.");
    type InstructionCase<'a> = (&'a [Source], &'a [(Source, &'a str)]);
    let cases: &[InstructionCase<'_>] = &[
        (&[], &[]),
        (&[Source::Agents], &[(Source::Agents, "Shared rules.\r\n")]),
        (&[Source::Aiolm], &[(Source::Aiolm, "AioLM rules.")]),
        (
            &[Source::Agents, Source::Aiolm],
            &[
                (Source::Agents, "Shared rules.\r\n"),
                (Source::Aiolm, "AioLM rules."),
            ],
        ),
        (
            &[Source::Aiolm, Source::Agents],
            &[
                (Source::Agents, "Shared rules.\r\n"),
                (Source::Aiolm, "AioLM rules."),
            ],
        ),
        (
            &[Source::Aiolm, Source::Agents, Source::Aiolm, Source::Agents],
            &[
                (Source::Agents, "Shared rules.\r\n"),
                (Source::Aiolm, "AioLM rules."),
            ],
        ),
    ];
    for &(sources, expected) in cases {
        let loaded = load(&fixture.roots, sources);
        assert!(loaded.warnings.is_empty(), "{:?}", loaded.warnings);
        assert_eq!(
            loaded
                .instructions
                .iter()
                .map(|file| (file.source, file.content.as_str()))
                .collect::<Vec<_>>(),
            expected,
            "{sources:?}"
        );
        for file in &loaded.instructions {
            assert!(file.exists);
            // The revision covers the bytes on disk, mark included.
            let bytes: &[u8] = match file.source {
                Source::Agents => shared,
                Source::Aiolm => b"AioLM rules.",
                Source::Project => unreachable!("this fixture has no project"),
            };
            assert_eq!(file.revision.as_deref(), Some(revision(bytes).as_str()));
        }
    }
}

#[test]
fn decoded_text_preserves_empty_bom_and_utf8_error_behavior() {
    let path = Path::new("AGENTS.md");
    assert_eq!(decode(path, Vec::new()).unwrap(), "");
    assert_eq!(
        decode(path, b"Plain text.".to_vec()).unwrap(),
        "Plain text."
    );
    assert_eq!(
        decode(path, [BOM, b"Marked text."].concat()).unwrap(),
        "Marked text."
    );
    assert_eq!(
        decode(path, vec![0xff]),
        Err(AppError::validation("AGENTS.md is not UTF-8 text."))
    );
}

#[test]
fn oversized_or_non_utf8_instructions_are_reported_not_truncated() {
    let fixture = Fixture::new();
    fixture.write(Source::Agents, "AGENTS.md", vec![b'a'; MAX_FILE_BYTES + 1]);
    fixture.write(Source::Aiolm, "AGENTS.md", [0xff, 0xfe, 0x00]);
    let loaded = load(&fixture.roots, &[Source::Agents, Source::Aiolm]);
    assert!(loaded.instructions.is_empty());
    assert!(
        loaded.skill_warnings.is_empty(),
        "{:?}",
        loaded.skill_warnings
    );
    assert_eq!(loaded.warnings.len(), 2, "{:?}", loaded.warnings);
    assert!(loaded.warnings[0].contains("larger than 64 KiB"));
    assert!(loaded.warnings[1].contains("not UTF-8"));
    // Exactly at the limit is still accepted.
    fixture.write(Source::Agents, "AGENTS.md", vec![b'a'; MAX_FILE_BYTES]);
    assert_eq!(
        read_agents(&fixture.roots, Source::Agents)
            .unwrap()
            .content
            .len(),
        MAX_FILE_BYTES
    );
}

#[test]
fn unselected_invalid_or_oversized_instruction_files_are_ignored_without_warnings() {
    for (invalid_source, selected_source, invalid_bytes) in [
        (Source::Agents, Source::Aiolm, vec![0xff, 0xfe, 0x00]),
        (
            Source::Aiolm,
            Source::Agents,
            vec![b'a'; MAX_FILE_BYTES + 1],
        ),
    ] {
        let fixture = Fixture::new();
        fixture.write(invalid_source, "AGENTS.md", invalid_bytes);
        fixture.write(selected_source, "AGENTS.md", "Selected rules.");
        let loaded = load(&fixture.roots, &[selected_source]);
        assert!(loaded.warnings.is_empty(), "{:?}", loaded.warnings);
        assert_eq!(loaded.instructions.len(), 1);
        assert_eq!(loaded.instructions[0].source, selected_source);
        assert_eq!(loaded.instructions[0].content, "Selected rules.");
        let loaded = load(&fixture.roots, &[]);
        assert!(loaded.instructions.is_empty());
        assert!(loaded.warnings.is_empty(), "{:?}", loaded.warnings);
    }
}

#[test]
fn skills_remain_a_sorted_catalog_with_aiolm_precedence_when_no_instructions_are_selected() {
    let fixture = Fixture::new();
    fixture.skill(Source::Agents, "review", "review", "Shared review.");
    fixture.skill(Source::Agents, "plan", "plan", "Shared planning.");
    fixture.skill(Source::Aiolm, "my-review", "review", "AioLM review.");
    let loaded = load(&fixture.roots, &[]);
    assert!(loaded.instructions.is_empty());
    assert!(
        loaded.skill_warnings.is_empty(),
        "{:?}",
        loaded.skill_warnings
    );
    assert_eq!(
        names(&loaded),
        vec![("plan", Source::Agents), ("review", Source::Aiolm)]
    );
    let review = &loaded.skills[1];
    assert_eq!(review.id, "aiolm:my-review");
    assert_eq!(review.description, "AioLM review.");
    // The catalog holds metadata only; the body comes from read_skill.
    let read = read_skill(&fixture.roots, &review.id).unwrap();
    assert!(read.content.contains("# review\nBody."));
    assert_eq!(read.skill.description, "AioLM review.");
    // The shadowed shared skill is not offered.
    assert!(read_skill(&fixture.roots, "agents:review").is_err());
}

/// Tools that install the same skill under two folder names leave a repeated
/// name the user has no reason to fix in AioLM, so it is not reported.
#[test]
fn a_repeated_name_within_one_root_keeps_the_first_folder_quietly() {
    let fixture = Fixture::new();
    fixture.skill(Source::Aiolm, "a", "dup", "First.");
    fixture.skill(Source::Aiolm, "b", "dup", "Second.");
    let loaded = load(&fixture.roots, &[Source::Agents, Source::Aiolm]);
    assert_eq!(loaded.skills.len(), 1);
    assert_eq!(loaded.skills[0].id, "aiolm:a");
    assert_eq!(loaded.skills[0].description, "First.");
    assert!(loaded.warnings.is_empty(), "{:?}", loaded.warnings);
    assert!(
        loaded.skill_warnings.is_empty(),
        "{:?}",
        loaded.skill_warnings
    );
    assert!(read_skill(&fixture.roots, "aiolm:b").is_err());
}

/// Every skill folder of both roots reads through `read_skill` exactly
/// when the full catalog offers it, with the same metadata and the file's
/// text.
fn assert_read_skill_matches_catalog(fixture: &Fixture) {
    let loaded = load(&fixture.roots, &[Source::Agents, Source::Aiolm]);
    let mut checked = 0;
    for source in [Source::Agents, Source::Aiolm] {
        let Ok(entries) = fs::read_dir(fixture.root(source).join(SKILLS_DIR)) else {
            continue;
        };
        for entry in entries {
            let folder = entry.unwrap().file_name().into_string().unwrap();
            let id = skill_id(source, &folder);
            let offered = loaded.skills.iter().find(|skill| skill.id == id);
            match (offered, read_skill(&fixture.roots, &id)) {
                (Some(offered), Ok(read)) => {
                    assert_eq!(read.skill.name, offered.name, "{id}");
                    assert_eq!(read.skill.description, offered.description, "{id}");
                    assert_eq!(read.skill.source, offered.source, "{id}");
                    assert_eq!(read.skill.path, offered.path, "{id}");
                    assert_eq!(read.content, fs::read_to_string(&offered.path).unwrap());
                }
                (None, Err(error)) => {
                    assert_eq!(error.kind, AppErrorKind::NotFound);
                    assert!(error.message.contains("is not available"), "{error}");
                }
                (offered, read) => panic!("{id}: catalog {offered:?}, read_skill {read:?}"),
            }
            checked += 1;
        }
    }
    assert!(checked > 0);
}

#[test]
fn read_skill_offers_exactly_the_catalog_with_its_name_priority_and_validation() {
    let fixture = Fixture::new();
    // Within one root the first folder keeps a shared name.
    fixture.skill(Source::Agents, "a-first", "alpha", "First alpha.");
    fixture.skill(Source::Agents, "b-second", "alpha", "Second alpha.");
    // AioLM replaces a shared skill by name, from any of its folders.
    fixture.skill(Source::Agents, "c-shared", "shared", "Shared.");
    fixture.skill(Source::Aiolm, "z-late", "shared", "AioLM shared.");
    fixture.skill(Source::Agents, "d-beta", "beta", "Shared beta.");
    fixture.skill(Source::Aiolm, "a-beta", "beta", "AioLM beta.");
    fixture.skill(Source::Aiolm, "b-beta", "beta", "Later AioLM beta.");
    // An unusable AioLM folder replaces nothing, and is not offered.
    fixture.skill(Source::Agents, "e-gamma", "gamma", "Shared gamma.");
    fixture.write(
        Source::Aiolm,
        "skills/c-broken/SKILL.md",
        "---\nname: gamma\n---\n",
    );
    fixture.skill(Source::Agents, "g-delta", "delta", "Shared delta.");
    let mut huge = b"---\nname: delta\ndescription: d\n---\n".to_vec();
    huge.resize(MAX_FILE_BYTES + 1, b'x');
    fixture.write(Source::Aiolm, "skills/d-huge/SKILL.md", huge);
    fixture.write(Source::Agents, "skills/f-empty/README.md", "No skill here.");
    fixture.skill(Source::Agents, "#hashed", "hashed", "Hashed id.");
    assert_read_skill_matches_catalog(&fixture);
    let loaded = load(&fixture.roots, &[Source::Agents, Source::Aiolm]);
    let offered = loaded
        .skills
        .iter()
        .map(|skill| (skill.name.as_str(), skill.description.as_str()))
        .collect::<Vec<_>>();
    assert_eq!(
        offered,
        vec![
            ("alpha", "First alpha."),
            ("beta", "AioLM beta."),
            ("delta", "Shared delta."),
            ("gamma", "Shared gamma."),
            ("hashed", "Hashed id."),
            ("shared", "AioLM shared."),
        ]
    );
    // Each read sees the files as they are now: a later edit that takes a
    // name moves the skill without any reload.
    fixture.skill(Source::Aiolm, "c-broken", "gamma", "Fixed AioLM gamma.");
    assert!(read_skill(&fixture.roots, "agents:e-gamma").is_err());
    assert_eq!(
        read_skill(&fixture.roots, "aiolm:c-broken")
            .unwrap()
            .skill
            .description,
        "Fixed AioLM gamma."
    );
    assert_read_skill_matches_catalog(&fixture);
    // A folder renamed after loading is read under its new id only, and
    // a rename can hand the first-folder name to another folder.
    let skills = fixture.root(Source::Agents).join(SKILLS_DIR);
    fs::rename(skills.join("a-first"), skills.join("h-first")).unwrap();
    assert!(read_skill(&fixture.roots, "agents:a-first").is_err());
    assert!(read_skill(&fixture.roots, "agents:h-first").is_err());
    assert_eq!(
        read_skill(&fixture.roots, "agents:b-second")
            .unwrap()
            .skill
            .description,
        "Second alpha."
    );
    assert_read_skill_matches_catalog(&fixture);
}

#[test]
fn read_skill_refuses_a_folder_past_the_per_root_folder_limit() {
    let fixture = Fixture::new();
    for index in 0..=MAX_SKILL_DIRECTORIES {
        let folder = format!("skill-{index:03}");
        fixture.skill(Source::Agents, &folder, &folder, "d");
    }
    let last = format!("agents:skill-{MAX_SKILL_DIRECTORIES:03}");
    assert!(
        load(&fixture.roots, &[Source::Agents, Source::Aiolm]).skill_warnings[0]
            .contains("skill folders")
    );
    assert!(read_skill(&fixture.roots, &last).is_err());
    // Folders read but beyond the skill cap are refused as well.
    assert!(read_skill(&fixture.roots, "agents:skill-128").is_err());
    assert!(read_skill(&fixture.roots, "agents:skill-000").is_ok());
}

#[test]
fn frontmatter_accepts_quoted_and_multiline_values() {
    let text = "\u{feff}---\r\nname: \"quoted \\\"name\\\"\"\r\nlicense: MIT\r\nmetadata:\r\n  description: nested is ignored\r\ndescription: >-\r\n  Folded line one\r\n  and two.\r\n\r\n  New paragraph.\r\n---\r\nBody\r\n";
    let text = text.strip_prefix('\u{feff}').unwrap();
    assert_eq!(
        metadata(text).unwrap(),
        (
            "quoted \"name\"".to_string(),
            "Folded line one and two.\nNew paragraph.".to_string()
        )
    );
    let literal = "---\nname: 'it''s'\ndescription: |\n  Line one\n  Line two\n---\n";
    assert_eq!(
        metadata(literal).unwrap(),
        ("it's".to_string(), "Line one\nLine two".to_string())
    );
    let plain = "---\nname: plain # comment\ndescription: Starts here\n  and continues.\n---\n";
    assert_eq!(
        metadata(plain).unwrap(),
        (
            "plain".to_string(),
            "Starts here and continues.".to_string()
        )
    );
}

#[test]
fn long_descriptions_are_shortened_and_the_skill_stays_available() {
    let fixture = Fixture::new();
    let exact = "가".repeat(MAX_DESCRIPTION_CHARS);
    let long = format!("{} tail", "나".repeat(MAX_DESCRIPTION_CHARS));
    fixture.skill(Source::Agents, "exact", "exact", &exact);
    fixture.skill(Source::Agents, "long", "long", &long);
    let loaded = load(&fixture.roots, &[Source::Agents, Source::Aiolm]);
    assert!(
        loaded.skill_warnings.is_empty(),
        "{:#?}",
        loaded.skill_warnings
    );
    let description = |name: &str| {
        loaded
            .skills
            .iter()
            .find(|skill| skill.name == name)
            .map(|skill| skill.description.clone())
            .unwrap()
    };
    assert_eq!(description("exact"), exact);
    let short = description("long");
    assert_eq!(short.chars().count(), MAX_DESCRIPTION_CHARS);
    assert!(short.starts_with("나") && short.ends_with('…'));
    // The full entry point, with the whole description, is still readable.
    assert!(read_skill(&fixture.roots, "agents:long").is_ok());
}

#[test]
fn malformed_and_oversized_skills_are_reported_and_left_out() {
    let fixture = Fixture::new();
    fixture.write(Source::Aiolm, "skills/no-front/SKILL.md", "# Just text\n");
    fixture.write(Source::Aiolm, "skills/unclosed/SKILL.md", "---\nname: x\n");
    fixture.write(
        Source::Aiolm,
        "skills/no-description/SKILL.md",
        "---\nname: x\n---\n",
    );
    fixture.write(
        Source::Aiolm,
        "skills/bad-quote/SKILL.md",
        "---\nname: \"open\ndescription: d\n---\n",
    );
    let mut huge = b"---\nname: huge\ndescription: d\n---\n".to_vec();
    huge.resize(MAX_FILE_BYTES + 1, b'x');
    fixture.write(Source::Aiolm, "skills/huge/SKILL.md", huge);
    fs::create_dir_all(fixture.root(Source::Aiolm).join("skills/empty")).unwrap();
    fixture.write(Source::Aiolm, "skills/README.md", "not a skill folder");
    fs::create_dir_all(fixture.root(Source::Aiolm).join("skills/.system")).unwrap();
    fixture.skill(Source::Aiolm, "good", "good", "Works.");
    let loaded = load(&fixture.roots, &[Source::Agents, Source::Aiolm]);
    assert_eq!(names(&loaded), vec![("good", Source::Aiolm)]);
    // One warning per unusable folder; the plain file and hidden folder
    // are not skills at all. None of them is an instruction warning.
    assert!(loaded.warnings.is_empty(), "{:#?}", loaded.warnings);
    assert_eq!(
        loaded.skill_warnings.len(),
        6,
        "{:#?}",
        loaded.skill_warnings
    );
    assert!(loaded
        .skill_warnings
        .iter()
        .any(|w| w.contains("larger than 64 KiB")));
}

#[test]
fn only_direct_skill_folders_are_discovered_and_ids_cannot_name_paths() {
    let fixture = Fixture::new();
    fixture.write(
        Source::Aiolm,
        "skills/group/nested/SKILL.md",
        "---\nname: nested\ndescription: d\n---\n",
    );
    fixture.write(
        Source::Aiolm,
        "secret/SKILL.md",
        "---\nname: s\ndescription: d\n---\n",
    );
    fixture.skill(Source::Aiolm, "real", "real", "Real.");
    let loaded = load(&fixture.roots, &[Source::Agents, Source::Aiolm]);
    assert_eq!(names(&loaded), vec![("real", Source::Aiolm)]);
    for id in [
        "aiolm:group/nested",
        "aiolm:group\\nested",
        "aiolm:../secret",
        "aiolm:..",
        "aiolm:",
        "elsewhere:real",
        "real",
        "AIOLM:real",
    ] {
        let error = read_skill(&fixture.roots, id).unwrap_err();
        assert_eq!(error.kind, AppErrorKind::Validation, "{id}");
        assert_eq!(error.message, format!("The skill {id} is not available."));
    }
    assert!(read_skill(&fixture.roots, "aiolm:real").is_ok());
}

/// The chat's `isSafeSkillId`, restated so the ids are checked against it.
fn chat_accepts(id: &str) -> bool {
    let length = id.encode_utf16().count();
    length > 0
        && length <= 200
        && !id
            .chars()
            .any(|c| matches!(c, '/' | '\\' | '\u{0}'..='\u{1f}' | '\u{7f}'))
        && !id.contains("..")
}

#[test]
fn unusual_folder_names_get_stable_opaque_ids_that_resolve_only_through_the_catalog() {
    let fixture = Fixture::new();
    let long = "l".repeat(MAX_ID_UTF16);
    let dotted = "foo..bar";
    let hashed_dotted = skill_id(Source::Aiolm, dotted);
    // A folder named like another folder's hashed id is hashed itself.
    let impostor = hashed_dotted.trim_start_matches("aiolm:").to_string();
    let folders = [
        "pdf".to_string(),
        "한글-스킬".to_string(),
        dotted.to_string(),
        long.clone(),
        impostor,
    ]
    .into_iter()
    // Windows does not allow control characters in file names.
    .chain(cfg!(unix).then(|| "tab\there".to_string()))
    .collect::<Vec<_>>();
    for (index, folder) in folders.iter().enumerate() {
        fixture.skill(Source::Aiolm, folder, &format!("skill-{index}"), "d");
    }

    let loaded = load(&fixture.roots, &[Source::Agents, Source::Aiolm]);
    assert!(
        loaded.skill_warnings.is_empty(),
        "{:?}",
        loaded.skill_warnings
    );
    assert_eq!(loaded.skills.len(), folders.len());
    let id_of = |name: &str| {
        loaded
            .skills
            .iter()
            .find(|skill| skill.name == name)
            .unwrap()
            .id
            .clone()
    };
    assert_eq!(id_of("skill-0"), "aiolm:pdf");
    assert_eq!(id_of("skill-1"), "aiolm:한글-스킬");
    assert_eq!(id_of("skill-2"), hashed_dotted);
    assert!(id_of("skill-3").starts_with("aiolm:#"));
    assert_ne!(id_of("skill-4"), hashed_dotted);
    assert!(id_of("skill-4").starts_with("aiolm:#"));
    let mut ids = loaded
        .skills
        .iter()
        .map(|skill| skill.id.clone())
        .collect::<Vec<_>>();
    ids.sort();
    ids.dedup();
    assert_eq!(ids.len(), folders.len());
    // Ids are the same on every load, and each reads its own skill.
    let again = load(&fixture.roots, &[Source::Agents, Source::Aiolm]);
    for skill in &loaded.skills {
        assert!(chat_accepts(&skill.id), "{}", skill.id);
        assert!(again.skills.iter().any(|other| other.id == skill.id));
        let read = read_skill(&fixture.roots, &skill.id).unwrap();
        assert_eq!(read.skill.name, skill.name);
        assert!(read.content.contains(&format!("name: {}", skill.name)));
    }
    // Raw folder names and hashes outside the catalog are refused.
    for id in [
        "aiolm:foo..bar".to_string(),
        format!("aiolm:{long}"),
        format!("aiolm:#{}", "0".repeat(64)),
        format!("agents:{}", hashed_dotted.trim_start_matches("aiolm:")),
    ] {
        assert!(read_skill(&fixture.roots, &id).is_err(), "{id}");
    }
}

#[test]
fn the_catalog_is_capped_with_a_warning_naming_what_was_left_out() {
    let fixture = Fixture::new();
    for index in 0..=MAX_SKILLS {
        let name = format!("skill-{index:03}");
        fixture.skill(Source::Aiolm, &name, &name, "d");
    }
    let loaded = load(&fixture.roots, &[Source::Agents, Source::Aiolm]);
    assert_eq!(loaded.skills.len(), MAX_SKILLS);
    assert!(loaded.warnings.is_empty(), "{:?}", loaded.warnings);
    assert_eq!(loaded.skill_warnings.len(), 1);
    assert!(loaded.skill_warnings[0].contains("1 more were left out: skill-128."));
    // A skill the cap left out cannot be read either.
    assert!(read_skill(&fixture.roots, "aiolm:skill-128").is_err());
    assert_eq!(
        read_skill(&fixture.roots, "aiolm:skill-127")
            .unwrap()
            .skill
            .name,
        "skill-127"
    );
    assert_read_skill_matches_catalog(&fixture);
}

#[test]
fn save_creates_a_missing_file_and_then_requires_its_current_revision() {
    let fixture = Fixture::new();
    let saved = save_agents(&fixture.roots, Source::Aiolm, "First.", None).unwrap();
    let path = fixture.root(Source::Aiolm).join("AGENTS.md");
    assert_eq!(fs::read(&path).unwrap(), b"First.");
    assert_eq!(
        saved.revision.as_deref(),
        Some(revision(b"First.").as_str())
    );
    assert_eq!(
        read_agents(&fixture.roots, Source::Aiolm).unwrap().revision,
        saved.revision
    );
    // Saving as if the file were still missing is a conflict.
    let error = save_agents(&fixture.roots, Source::Aiolm, "Other.", None).unwrap_err();
    assert_eq!(error.kind, AppErrorKind::Busy);
    assert!(error.message.starts_with("Save conflict:"), "{error}");
    let next = save_agents(
        &fixture.roots,
        Source::Aiolm,
        "Second.",
        saved.revision.as_deref(),
    )
    .unwrap();
    assert_eq!(fs::read(&path).unwrap(), b"Second.");
    assert_ne!(next.revision, saved.revision);
    // The other root was not touched.
    assert!(!fixture.root(Source::Agents).exists());
    // No temporary file is left next to the saved one.
    assert_eq!(
        fs::read_dir(fixture.root(Source::Aiolm)).unwrap().count(),
        1
    );
}

#[test]
fn an_edit_made_elsewhere_is_never_overwritten() {
    let fixture = Fixture::new();
    let path = fixture.write(Source::Agents, "AGENTS.md", "Opened.");
    let opened = read_agents(&fixture.roots, Source::Agents).unwrap();
    fs::write(&path, "Edited elsewhere.").unwrap();
    let error = save_agents(
        &fixture.roots,
        Source::Agents,
        "Draft.",
        opened.revision.as_deref(),
    )
    .unwrap_err();
    assert_eq!(error.kind, AppErrorKind::Busy);
    assert!(error.message.starts_with("Save conflict:"), "{error}");
    assert_eq!(fs::read(&path).unwrap(), b"Edited elsewhere.");
    // A file deleted elsewhere is a conflict too, and is not recreated.
    fs::remove_file(&path).unwrap();
    let error = save_agents(
        &fixture.roots,
        Source::Agents,
        "Draft.",
        opened.revision.as_deref(),
    )
    .unwrap_err();
    assert_eq!(error.kind, AppErrorKind::Busy);
    assert!(error.message.starts_with("Save conflict:"));
    assert!(!path.exists());
}

#[test]
fn save_keeps_a_byte_order_mark_and_refuses_oversized_content() {
    let fixture = Fixture::new();
    let path = fixture.write(Source::Aiolm, "AGENTS.md", b"\xEF\xBB\xBFOld.");
    let opened = read_agents(&fixture.roots, Source::Aiolm).unwrap();
    assert_eq!(opened.content, "Old.");
    save_agents(
        &fixture.roots,
        Source::Aiolm,
        "New.",
        opened.revision.as_deref(),
    )
    .unwrap();
    assert_eq!(fs::read(&path).unwrap(), b"\xEF\xBB\xBFNew.");
}

#[test]
fn the_size_limit_applies_to_the_bytes_written_including_a_kept_bom() {
    let fixture = Fixture::new();
    // Without a mark, exactly the limit is saved and reads back.
    let exact = "a".repeat(MAX_FILE_BYTES);
    let saved = save_agents(&fixture.roots, Source::Agents, &exact, None).unwrap();
    assert_eq!(
        read_agents(&fixture.roots, Source::Agents)
            .unwrap()
            .revision,
        saved.revision
    );
    let error = save_agents(
        &fixture.roots,
        Source::Agents,
        &format!("{exact}a"),
        saved.revision.as_deref(),
    )
    .unwrap_err();
    assert_eq!(error.kind, AppErrorKind::Validation);
    assert!(error.message.contains("larger than 64 KiB"), "{error}");

    // With a kept mark, the mark counts: the limit minus three bytes fits.
    let path = fixture.write(Source::Aiolm, "AGENTS.md", b"\xEF\xBB\xBFOld.");
    let opened = read_agents(&fixture.roots, Source::Aiolm).unwrap();
    let error = save_agents(
        &fixture.roots,
        Source::Aiolm,
        &"b".repeat(MAX_FILE_BYTES - BOM.len() + 1),
        opened.revision.as_deref(),
    )
    .unwrap_err();
    assert_eq!(error.kind, AppErrorKind::Validation);
    assert!(error.message.contains("larger than 64 KiB"), "{error}");
    // A refused save leaves the file as it was and nothing beside it.
    assert_eq!(fs::read(&path).unwrap(), b"\xEF\xBB\xBFOld.");
    assert_eq!(
        fs::read_dir(fixture.root(Source::Aiolm)).unwrap().count(),
        1
    );

    let fits = "b".repeat(MAX_FILE_BYTES - BOM.len());
    save_agents(
        &fixture.roots,
        Source::Aiolm,
        &fits,
        opened.revision.as_deref(),
    )
    .unwrap();
    assert_eq!(fs::metadata(&path).unwrap().len(), MAX_FILE_BYTES as u64);
    assert_eq!(
        read_agents(&fixture.roots, Source::Aiolm).unwrap().content,
        fits
    );
}

#[cfg(unix)]
#[test]
fn saving_keeps_the_permissions_of_the_replaced_file() {
    use std::os::unix::fs::PermissionsExt;
    let fixture = Fixture::new();
    let path = fixture.write(Source::Aiolm, "AGENTS.md", "Private.");
    for mode in [0o600, 0o640] {
        fs::set_permissions(&path, fs::Permissions::from_mode(mode)).unwrap();
        let opened = read_agents(&fixture.roots, Source::Aiolm).unwrap();
        save_agents(
            &fixture.roots,
            Source::Aiolm,
            "Still private.",
            opened.revision.as_deref(),
        )
        .unwrap();
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            mode
        );
    }
}

#[cfg(unix)]
#[test]
fn a_fifo_is_refused_without_waiting_for_a_writer() {
    let fixture = Fixture::new();
    let path = fixture.root(Source::Aiolm).join("AGENTS.md");
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let c_path = std::ffi::CString::new(path.to_str().unwrap()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(c_path.as_ptr(), 0o600) }, 0);
    // Opening a FIFO for reading would block here without the check.
    let error = read_agents(&fixture.roots, Source::Aiolm).unwrap_err();
    assert_eq!(error.kind, AppErrorKind::Validation);
    assert!(error.message.contains("not a regular file"), "{error}");
    let loaded = load(&fixture.roots, &[Source::Agents, Source::Aiolm]);
    assert_eq!(loaded.warnings.len(), 1, "{:?}", loaded.warnings);
}

#[test]
fn a_directory_is_not_read_as_a_file() {
    let fixture = Fixture::new();
    fs::create_dir_all(fixture.root(Source::Agents).join("AGENTS.md")).unwrap();
    let error = read_agents(&fixture.roots, Source::Agents).unwrap_err();
    assert_eq!(error.kind, AppErrorKind::Validation);
    assert!(error.message.contains("not a regular file"), "{error}");
}

#[test]
fn a_folder_named_agents_md_is_not_replaced() {
    let fixture = Fixture::new();
    let path = fixture.root(Source::Aiolm).join("AGENTS.md");
    fs::create_dir_all(&path).unwrap();
    assert!(save_agents(&fixture.roots, Source::Aiolm, "x", None).is_err());
    assert!(path.is_dir());
}

#[cfg(unix)]
fn link_file(target: &Path, link: &Path) -> bool {
    std::os::unix::fs::symlink(target, link).is_ok()
}

#[cfg(windows)]
fn link_file(target: &Path, link: &Path) -> bool {
    // Needs Developer Mode or elevation; tests that need it skip otherwise.
    std::os::windows::fs::symlink_file(target, link).is_ok()
}

#[cfg(unix)]
fn link_folder(target: &Path, link: &Path) -> bool {
    std::os::unix::fs::symlink(target, link).is_ok()
}

#[cfg(windows)]
fn link_folder(target: &Path, link: &Path) -> bool {
    // A junction needs no extra rights, so folder links are covered even
    // where symbolic links are not allowed.
    std::os::windows::fs::symlink_dir(target, link).is_ok()
        || std::process::Command::new("cmd")
            .arg("/C")
            .arg("mklink")
            .arg("/J")
            .arg(link)
            .arg(target)
            .output()
            .is_ok_and(|output| output.status.success())
}

#[test]
fn saving_through_a_linked_agents_md_replaces_its_target_and_keeps_the_link() {
    let fixture = Fixture::new();
    let target = fixture.base.join("dotfiles").join("agents.md");
    fs::create_dir_all(target.parent().unwrap()).unwrap();
    fs::write(&target, "Linked.").unwrap();
    let link = fixture.root(Source::Agents).join("AGENTS.md");
    fs::create_dir_all(link.parent().unwrap()).unwrap();
    if !link_file(&target, &link) {
        eprintln!("skipped: symbolic links are not available here");
        return;
    }
    let opened = read_agents(&fixture.roots, Source::Agents).unwrap();
    assert_eq!(opened.content, "Linked.");
    save_agents(
        &fixture.roots,
        Source::Agents,
        "Updated.",
        opened.revision.as_deref(),
    )
    .unwrap();
    assert!(fs::symlink_metadata(&link)
        .unwrap()
        .file_type()
        .is_symlink());
    assert_eq!(fs::read(&target).unwrap(), b"Updated.");

    // A link whose target is gone reads as missing but is never replaced.
    fs::remove_file(&target).unwrap();
    assert!(!read_agents(&fixture.roots, Source::Agents).unwrap().exists);
    let error = save_agents(&fixture.roots, Source::Agents, "New.", None).unwrap_err();
    assert_eq!(error.kind, AppErrorKind::NotFound);
    assert!(
        error.message.contains("will not replace the link"),
        "{error}"
    );
    assert!(fs::symlink_metadata(&link)
        .unwrap()
        .file_type()
        .is_symlink());
    assert!(!target.exists());
}

#[test]
fn a_linked_skill_folder_loads_but_its_skill_md_cannot_point_outside_it() {
    let fixture = Fixture::new();
    let installed = fixture.base.join("installed").join("deploy");
    fs::create_dir_all(&installed).unwrap();
    fs::write(
        installed.join("SKILL.md"),
        "---\nname: deploy\ndescription: Linked install.\n---\nSteps.\n",
    )
    .unwrap();
    let skills = fixture.root(Source::Agents).join("skills");
    fs::create_dir_all(&skills).unwrap();
    if !link_folder(&installed, &skills.join("deploy")) {
        eprintln!("skipped: symbolic links are not available here");
        return;
    }
    let loaded = load(&fixture.roots, &[Source::Agents, Source::Aiolm]);
    assert!(
        loaded.skill_warnings.is_empty(),
        "{:?}",
        loaded.skill_warnings
    );
    assert_eq!(names(&loaded), vec![("deploy", Source::Agents)]);
    assert_eq!(loaded.skills[0].id, "agents:deploy");
    let read = read_skill(&fixture.roots, "agents:deploy").unwrap();
    assert!(read.content.ends_with("Steps.\n"));

    let outside = fixture.base.join("outside.md");
    fs::write(&outside, "---\nname: escape\ndescription: d\n---\n").unwrap();
    fs::create_dir_all(skills.join("escape")).unwrap();
    if !link_file(&outside, &skills.join("escape").join("SKILL.md")) {
        eprintln!("skipped: symbolic file links are not available here");
        return;
    }
    let loaded = load(&fixture.roots, &[Source::Agents, Source::Aiolm]);
    assert_eq!(names(&loaded), vec![("deploy", Source::Agents)]);
    assert_eq!(
        loaded.skill_warnings.len(),
        1,
        "{:?}",
        loaded.skill_warnings
    );
    assert!(loaded.skill_warnings[0].contains("outside its skill folder"));
    assert!(read_skill(&fixture.roots, "agents:escape").is_err());
}

#[test]
fn a_catalog_skill_shows_and_serves_the_files_it_ships() {
    let fixture = Fixture::new();
    fixture.skill(Source::Agents, "guided", "guided", "Uses its guides");
    fixture.write(
        Source::Agents,
        "skills/guided/guides/css/grid.md",
        "# Grid\n",
    );
    let id = skill_id(Source::Agents, "guided");
    let read = read_skill(&fixture.roots, &id).unwrap();
    assert_eq!(read.bundled, vec!["guides/ (1 file)"]);
    assert_eq!(
        read_bundled_file(&fixture.roots, &id, "guides/css/grid.md", None, None).unwrap(),
        "     1\t# Grid\n"
    );
    // Only catalog ids reach the folder, and only paths inside it are read.
    assert!(read_bundled_file(&fixture.roots, "agents:../guided", "guides", None, None).is_err());
    assert!(read_bundled_file(&fixture.roots, &id, "../guided/SKILL.md", None, None).is_err());
}

impl Fixture {
    /// A project folder that supplies instructions and skills.
    fn project(&mut self) -> PathBuf {
        let folder = self.base.join("project");
        fs::create_dir_all(&folder).unwrap();
        self.roots.project = Some(ProjectRoot {
            agents: folder.join(PROJECT_AGENTS_DIR),
            folder: folder.clone(),
        });
        folder
    }
}

fn project_skill(folder: &Path, skill_folder: &str, name: &str) {
    let path = folder
        .join(".agents/skills")
        .join(skill_folder)
        .join("SKILL.md");
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(
        path,
        format!("---\nname: {name}\ndescription: From the project\n---\nProject body.\n"),
    )
    .unwrap();
}

#[test]
fn project_instructions_come_last_and_prefer_agents_md_over_claude_md() {
    let mut fixture = Fixture::new();
    fixture.write(Source::Aiolm, "AGENTS.md", "Personal.");
    let folder = fixture.project();
    fs::write(folder.join("CLAUDE.md"), "Claude rules.").unwrap();
    let loaded = load(&fixture.roots, &[Source::Aiolm]);
    let order = loaded
        .instructions
        .iter()
        .filter(|file| file.exists)
        .map(|file| (file.source, file.content.as_str()))
        .collect::<Vec<_>>();
    assert_eq!(
        order,
        vec![
            (Source::Aiolm, "Personal."),
            (Source::Project, "Claude rules.")
        ],
        "CLAUDE.md is read when there is no AGENTS.md"
    );

    fs::write(folder.join("AGENTS.md"), "Agent rules.").unwrap();
    let loaded = load(&fixture.roots, &[]);
    let project = loaded
        .instructions
        .iter()
        .find(|file| file.source == Source::Project)
        .unwrap();
    assert_eq!(project.content, "Agent rules.");
    assert!(project.path.ends_with("AGENTS.md"));
    assert!(
        loaded
            .instructions
            .iter()
            .all(|file| file.source == Source::Project),
        "the personal selection does not turn the project's off"
    );
}

#[test]
fn a_folder_without_instructions_adds_nothing_and_no_warning() {
    let mut fixture = Fixture::new();
    fixture.project();
    let loaded = load(&fixture.roots, &[]);
    assert!(loaded.instructions.is_empty());
    assert!(loaded.warnings.is_empty(), "{:?}", loaded.warnings);
}

#[test]
fn project_skills_replace_personal_ones_of_the_same_name_and_can_be_read() {
    let mut fixture = Fixture::new();
    fixture.skill(Source::Agents, "review", "review", "Shared review");
    fixture.skill(Source::Aiolm, "deploy", "deploy", "Personal deploy");
    let folder = fixture.project();
    project_skill(&folder, "review", "review");
    project_skill(&folder, "lint", "lint");
    let loaded = load(&fixture.roots, &[]);
    assert_eq!(
        names(&loaded),
        vec![
            ("deploy", Source::Aiolm),
            ("lint", Source::Project),
            ("review", Source::Project)
        ]
    );
    let read = read_skill(&fixture.roots, "project:review").unwrap();
    assert!(read.content.contains("Project body."));
    assert_eq!(
        read_skill(&fixture.roots, "agents:review")
            .unwrap_err()
            .kind,
        AppErrorKind::NotFound,
        "the replaced shared skill is no longer offered"
    );

    // Without the project, its ids are unknown and the shared skill is back.
    fixture.roots.project = None;
    let personal = load(&fixture.roots, &[]);
    assert_eq!(
        names(&personal),
        vec![("deploy", Source::Aiolm), ("review", Source::Agents)]
    );
    assert!(read_skill(&fixture.roots, "project:review").is_err());
}

#[test]
fn project_instructions_are_never_edited_from_settings() {
    let mut fixture = Fixture::new();
    let folder = fixture.project();
    fs::write(folder.join("AGENTS.md"), "Keep.").unwrap();
    assert_eq!(
        read_agents(&fixture.roots, Source::Project)
            .unwrap_err()
            .kind,
        AppErrorKind::Validation
    );
    assert!(save_agents(&fixture.roots, Source::Project, "Changed.", None).is_err());
    assert_eq!(
        fs::read_to_string(folder.join("AGENTS.md")).unwrap(),
        "Keep."
    );
}

#[test]
fn project_files_name_the_instructions_file_and_count_skill_folders() {
    let mut fixture = Fixture::new();
    let folder = fixture.project();
    assert_eq!(project_files(&folder), ProjectFiles::default());
    fs::write(folder.join("CLAUDE.md"), "x").unwrap();
    project_skill(&folder, "one", "one");
    project_skill(&folder, "two", "two");
    fs::create_dir_all(folder.join(".agents/skills/empty")).unwrap();
    fs::create_dir_all(folder.join(".agents/skills/.hidden")).unwrap();
    assert_eq!(
        project_files(&folder),
        ProjectFiles {
            instructions_file: Some("CLAUDE.md".to_owned()),
            skills: 2
        }
    );
    fs::write(folder.join("AGENTS.md"), "x").unwrap();
    assert_eq!(
        project_files(&folder).instructions_file.as_deref(),
        Some("AGENTS.md")
    );
}
