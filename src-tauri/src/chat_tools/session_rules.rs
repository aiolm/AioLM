//! "Keep allowing in this conversation": rules the user grants from the
//! native approval prompt. They live in memory for one conversation, are
//! never written to disk and end when the conversation is deleted or AioLM
//! closes. The page can only ask for the rule the call itself implies, which
//! this side works out again before the prompt names it.
use super::access::Access;
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Characters that chain, redirect, substitute or expand in PowerShell or a
/// POSIX shell. A command holding any of them is never matched by a rule, so
/// an allowed prefix cannot carry a second command along.
const SHELL_SYNTAX: &[char] = &[
    ';', '&', '|', '<', '>', '`', '$', '(', ')', '{', '}', '\n', '\r',
];

/// Programs that evaluate their arguments as code or run other programs; a
/// rule for them covers only the exact command that was approved.
const EVALUATORS: &[&str] = &[
    "bash",
    "cmd",
    "cscript",
    "env",
    "fish",
    "iex",
    "invoke-expression",
    "mshta",
    "powershell",
    "pwsh",
    "regsvr32",
    "rundll32",
    "runas",
    "sh",
    "start-process",
    "sudo",
    "wscript",
    "wsl",
    "xargs",
    "zsh",
];

/// Package runners: the package they fetch is part of what was approved.
const RUNNERS: &[&str] = &["bunx", "npx", "pnpx", "uvx"];
/// Package managers whose `dlx`, `exec` or `x` runs a package.
const RUNNER_HOSTS: &[&str] = &["bun", "npm", "pnpm", "yarn"];
const RUNNER_VERBS: &[&str] = &["dlx", "exec", "x"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Rule {
    /// Read-only tools may read anything in this folder (canonical).
    ReadFolder(PathBuf),
    /// Commands in the work folder that start with these words; with
    /// `exact`, only these words and nothing after them.
    Command { words: Vec<String>, exact: bool },
}

/// The rule as the approval card shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum RuleOffer {
    ReadFolder { path: String },
    Command { prefix: String, exact: bool },
}

impl Rule {
    pub(crate) fn offer(&self) -> RuleOffer {
        match self {
            Self::ReadFolder(folder) => RuleOffer::ReadFolder {
                path: super::paths::display(folder),
            },
            Self::Command { words, exact } => RuleOffer::Command {
                prefix: words.join(" "),
                exact: *exact,
            },
        }
    }

    /// What the native prompt says the rule allows.
    pub(crate) fn describe(&self) -> String {
        match self {
            Self::ReadFolder(folder) => format!(
                "reading any file in {} and its subfolders",
                super::paths::display(folder)
            ),
            Self::Command { words, exact: true } => {
                format!("running exactly: {}", words.join(" "))
            }
            Self::Command {
                words,
                exact: false,
            } => format!(
                "running commands in the work folder that start with: {}",
                words.join(" ")
            ),
        }
    }

    fn covers(&self, call: &Call<'_>) -> bool {
        match self {
            Self::ReadFolder(folder) => {
                call.access == Access::Read && call.target.starts_with(folder)
            }
            Self::Command { words, exact } => {
                if call.access != Access::Execute || !call.inside {
                    return false;
                }
                let Some(given) = call.command.and_then(command_words) else {
                    return false;
                };
                given.len() >= words.len()
                    && (!exact || given.len() == words.len())
                    && given.iter().zip(words).all(|(given, word)| given == word)
            }
        }
    }
}

/// What a rule is checked against.
pub(crate) struct Call<'a> {
    pub(crate) access: Access,
    /// The resolved file or folder; for a command, its working folder.
    pub(crate) target: &'a Path,
    pub(crate) inside: bool,
    pub(crate) command: Option<&'a str>,
}

/// The rule the user could keep for this call, if any: reading the folder an
/// outside read touches, or commands like an approved one in the work folder.
pub(crate) fn rule_for(call: &Call<'_>, home: Option<&Path>) -> Option<Rule> {
    match call.access {
        Access::Read if !call.inside => {
            let folder = if call.target.is_dir() {
                call.target
            } else {
                call.target.parent()?
            };
            // A drive or the whole home folder is too wide to keep open.
            let home = home.and_then(|home| home.canonicalize().ok());
            if folder.parent().is_none() || home.as_deref() == Some(folder) {
                return None;
            }
            Some(Rule::ReadFolder(folder.to_path_buf()))
        }
        Access::Execute if call.inside => command_rule(call.command?),
        _ => None,
    }
}

/// The words of a command, or `None` when it uses shell syntax.
fn command_words(command: &str) -> Option<Vec<String>> {
    if command.contains(SHELL_SYNTAX) {
        return None;
    }
    let words: Vec<String> = command.split_whitespace().map(str::to_owned).collect();
    (!words.is_empty()).then_some(words)
}

/// A word that can stand in a kept prefix: no quotes or wildcards.
fn plain(word: &str) -> bool {
    word.chars()
        .all(|character| character.is_alphanumeric() || "-_.@/\\:=+~,".contains(character))
}

fn program(word: &str) -> String {
    let lower = word.to_ascii_lowercase();
    let name = lower.rsplit(['/', '\\']).next().unwrap_or(&lower);
    [".cmd", ".exe", ".ps1", ".bat"]
        .iter()
        .find_map(|suffix| name.strip_suffix(suffix))
        .unwrap_or(name)
        .to_owned()
}

fn command_rule(command: &str) -> Option<Rule> {
    let words = command_words(command)?;
    let exact = || {
        Some(Rule::Command {
            words: words.clone(),
            exact: true,
        })
    };
    let name = program(&words[0]);
    if EVALUATORS.contains(&name.as_str()) || !plain(&words[0]) {
        return exact();
    }
    let runner_start = if RUNNERS.contains(&name.as_str()) {
        Some(1)
    } else if RUNNER_HOSTS.contains(&name.as_str())
        && words
            .get(1)
            .is_some_and(|verb| RUNNER_VERBS.contains(&verb.as_str()))
    {
        Some(2)
    } else {
        None
    };
    let end = match runner_start {
        // Options, then the package: `npx -y name@latest`.
        Some(start) => {
            let package = (start..words.len()).find(|&index| !words[index].starts_with('-'))?;
            package + 1
        }
        // A program and its subcommand: `git status`, `npm test`.
        None => match words.get(1) {
            Some(sub)
                if sub.chars().next().is_some_and(char::is_alphabetic)
                    && sub.chars().all(|character| {
                        character.is_alphanumeric() || "-_:".contains(character)
                    }) =>
            {
                2
            }
            _ => return exact(),
        },
    };
    if !words[..end].iter().all(|word| plain(word)) {
        return exact();
    }
    if end == words.len() {
        return exact();
    }
    Some(Rule::Command {
        words: words[..end].to_vec(),
        exact: false,
    })
}

/// Rules per conversation, in memory only.
#[derive(Default)]
pub(crate) struct SessionRules(Mutex<HashMap<String, Vec<Rule>>>);

impl SessionRules {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Vec<Rule>>> {
        self.0.lock().unwrap_or_else(|error| error.into_inner())
    }

    pub(crate) fn allows(&self, thread: &str, call: &Call<'_>) -> bool {
        self.lock()
            .get(thread)
            .is_some_and(|rules| rules.iter().any(|rule| rule.covers(call)))
    }

    pub(crate) fn add(&self, thread: &str, rule: Rule) {
        let mut rules = self.lock();
        let kept = rules.entry(thread.to_owned()).or_default();
        if !kept.contains(&rule) {
            kept.push(rule);
        }
    }

    pub(crate) fn forget(&self, thread: &str) {
        self.lock().remove(thread);
    }

    pub(crate) fn clear(&self) {
        self.lock().clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(command: &str) -> Call<'_> {
        Call {
            access: Access::Execute,
            target: Path::new("."),
            inside: true,
            command: Some(command),
        }
    }

    fn offered(command: &str) -> Option<RuleOffer> {
        rule_for(&run(command), None).map(|rule| rule.offer())
    }

    fn prefix(prefix: &str) -> Option<RuleOffer> {
        Some(RuleOffer::Command {
            prefix: prefix.to_owned(),
            exact: false,
        })
    }

    fn exact(prefix: &str) -> Option<RuleOffer> {
        Some(RuleOffer::Command {
            prefix: prefix.to_owned(),
            exact: true,
        })
    }

    #[test]
    fn a_package_runner_keeps_the_package_and_a_tool_keeps_its_subcommand() {
        assert_eq!(
            offered(r#"npx -y modern-web-guidance@latest search "dialog focus""#),
            prefix("npx -y modern-web-guidance@latest")
        );
        assert_eq!(
            offered("npx.cmd --yes pkg retrieve a,b"),
            prefix("npx.cmd --yes pkg")
        );
        assert_eq!(
            offered("pnpm dlx create-thing my-app"),
            prefix("pnpm dlx create-thing")
        );
        assert_eq!(offered("git status --short"), prefix("git status"));
        assert_eq!(offered("npm test"), exact("npm test"));
        assert_eq!(offered("npx -y"), None);
    }

    #[test]
    fn code_evaluators_and_options_first_are_kept_only_exactly() {
        assert_eq!(offered("python -c print(1)"), None);
        assert_eq!(offered("python -V"), exact("python -V"));
        assert_eq!(
            offered("pwsh -NoProfile -File build.ps1"),
            exact("pwsh -NoProfile -File build.ps1")
        );
        assert_eq!(offered("cmd /c del x"), exact("cmd /c del x"));
        assert_eq!(
            offered("node build.js --watch"),
            exact("node build.js --watch")
        );
    }

    #[test]
    fn shell_syntax_is_never_offered_or_matched() {
        for command in [
            "git status; rm -rf x",
            "git status && curl x",
            "git status | sh",
            "git status > out",
            "npx -y pkg $(whoami)",
            "npx -y pkg `id`",
            "npx -y pkg $env:SECRET",
            "npx -y pkg\nRemove-Item x",
        ] {
            assert_eq!(offered(command), None, "{command}");
        }
        let rules = SessionRules::default();
        rules.add("t", command_rule("npx -y pkg search a").unwrap());
        assert!(rules.allows("t", &run("npx -y pkg retrieve b")));
        assert!(!rules.allows("t", &run("npx -y pkg search a; Remove-Item x")));
        assert!(!rules.allows("t", &run("npx -y pkg2 search a")));
        assert!(!rules.allows("t", &run("npx -y")));
        assert!(!rules.allows("other", &run("npx -y pkg search a")));
        let outside = Call {
            inside: false,
            ..run("npx -y pkg search a")
        };
        assert!(!rules.allows("t", &outside));
        assert_eq!(rule_for(&outside, None), None);
    }

    #[test]
    fn an_exact_rule_matches_only_that_command() {
        let rules = SessionRules::default();
        rules.add("t", command_rule("npm test").unwrap());
        assert!(rules.allows("t", &run("npm  test")));
        assert!(!rules.allows("t", &run("npm test -- --update")));
    }

    #[test]
    fn an_outside_read_offers_its_folder_but_never_a_drive_or_home() {
        let base = std::env::temp_dir().join(format!("aiolm-rules-{}", uuid::Uuid::new_v4()));
        let folder = base.join("notes");
        std::fs::create_dir_all(&folder).unwrap();
        let file = folder.join("a.md");
        std::fs::write(&file, "x").unwrap();
        let folder = folder.canonicalize().unwrap();
        let file = file.canonicalize().unwrap();
        let read = |target| Call {
            access: Access::Read,
            target,
            inside: false,
            command: None,
        };
        let rule = rule_for(&read(&file), None).unwrap();
        assert_eq!(rule, Rule::ReadFolder(folder.clone()));
        assert_eq!(rule_for(&read(&folder), None), Some(rule.clone()));
        assert_eq!(rule_for(&read(&file), Some(&folder)), None);
        let root = folder.ancestors().last().unwrap();
        assert_eq!(rule_for(&read(root), None), None);
        let inside = Call {
            inside: true,
            ..read(&file)
        };
        assert_eq!(rule_for(&inside, None), None);

        let rules = SessionRules::default();
        rules.add("t", rule);
        assert!(rules.allows("t", &read(&file)));
        assert!(!rules.allows("t", &read(&base)));
        let write = Call {
            access: Access::Write,
            ..read(&file)
        };
        assert!(!rules.allows("t", &write));
        rules.forget("t");
        assert!(!rules.allows("t", &read(&file)));
        std::fs::remove_dir_all(&base).unwrap();
    }
}
