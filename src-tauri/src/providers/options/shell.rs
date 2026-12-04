//! Command-line splitting for POSIX shells, PowerShell and `Start-Process`
//! argument lists.

use serde::{Deserialize, Serialize};

/// The body of a bash/zsh `$'…'` string after its opening quote: backslash
/// escapes name control characters and code points; other text is literal.
fn read_ansi_c_quote(
    chars: &mut std::iter::Peekable<std::str::Chars<'_>>,
    out: &mut String,
) -> Result<(), String> {
    pub(super) fn code(
        chars: &mut std::iter::Peekable<std::str::Chars<'_>>,
        radix: u32,
        max: usize,
    ) -> Option<u32> {
        let mut digits = String::new();
        while digits.len() < max {
            match chars.peek() {
                Some(c) if c.is_digit(radix) => {
                    digits.push(*c);
                    chars.next();
                }
                _ => break,
            }
        }
        u32::from_str_radix(&digits, radix).ok()
    }
    loop {
        match chars.next() {
            Some('\'') => return Ok(()),
            Some('\\') => {
                let escaped = match chars.next() {
                    Some('n') => '\n',
                    Some('r') => '\r',
                    Some('t') => '\t',
                    Some('a') => '\u{7}',
                    Some('b') => '\u{8}',
                    Some('e' | 'E') => '\u{1b}',
                    Some('f') => '\u{c}',
                    Some('v') => '\u{b}',
                    Some(c @ ('\\' | '\'' | '"' | '?')) => c,
                    Some(radix @ ('x' | 'u' | 'U')) => {
                        let max = match radix {
                            'x' => 2,
                            'u' => 4,
                            _ => 8,
                        };
                        match code(chars, 16, max).and_then(char::from_u32) {
                            Some(c) => c,
                            None => return Err("invalid escape in $'…' string".into()),
                        }
                    }
                    Some(digit @ '0'..='7') => {
                        let mut value = digit.to_digit(8).unwrap_or(0);
                        for _ in 0..2 {
                            match chars.peek().and_then(|c| c.to_digit(8)) {
                                Some(next) => {
                                    value = value * 8 + next;
                                    chars.next();
                                }
                                None => break,
                            }
                        }
                        char::from_u32(value).ok_or("invalid escape in $'…' string")?
                    }
                    Some(other) => {
                        out.push('\\');
                        other
                    }
                    None => return Err("unterminated quote".into()),
                };
                if escaped == '\0' {
                    return Err("a command line cannot contain NUL".into());
                }
                out.push(escaped);
            }
            Some(c) => out.push(c),
            None => return Err("unterminated quote".into()),
        }
    }
}

/// Split a pasted command line the way a POSIX shell would for simple input:
/// whitespace separates words, quotes group them, a backslash escapes the next
/// character and a trailing backslash continues the line.
pub fn split_command(text: &str) -> Result<Vec<String>, String> {
    let mut words = Vec::new();
    let mut current = String::new();
    let mut has_word = false;
    let mut chars = text.chars().peekable();
    let mut quote: Option<char> = None;
    while let Some(ch) = chars.next() {
        match (quote, ch) {
            (Some(q), c) if c == q => quote = None,
            (Some('"'), '\\') => match chars.next() {
                Some(next @ ('"' | '\\' | '$' | '`')) => current.push(next),
                Some('\n') => {}
                Some(next) => {
                    current.push('\\');
                    current.push(next);
                }
                None => return Err("unterminated escape".into()),
            },
            (Some(_), c) => current.push(c),
            (None, '$') if chars.peek() == Some(&'\'') => {
                chars.next();
                has_word = true;
                read_ansi_c_quote(&mut chars, &mut current)?;
            }
            (None, '\'' | '"') => {
                quote = Some(ch);
                has_word = true;
            }
            (None, '\\') => match chars.next() {
                Some('\n') | Some('\r') => {}
                Some(next) => {
                    current.push(next);
                    has_word = true;
                }
                None => {}
            },
            (None, c) if c.is_whitespace() => {
                if has_word {
                    words.push(std::mem::take(&mut current));
                    has_word = false;
                }
            }
            (None, c) => {
                current.push(c);
                has_word = true;
            }
        }
    }
    if quote.is_some() {
        return Err("unterminated quote".into());
    }
    if has_word {
        words.push(current);
    }
    Ok(words)
}

/// Pasted argument syntax is explicit. Older API clients that omit it keep
/// the POSIX interpretation they already used.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CommandSyntax {
    #[default]
    Posix,
    Windows,
    #[serde(rename = "powershell")]
    PowerShell,
}

/// Split a pasted PowerShell native-command line into its literal arguments:
/// whitespace separates words, single quotes are literal (`''` is one quote),
/// double quotes group (`""` and backtick escape a quote), a backtick escapes
/// the next character or continues the line, a leading `&` call operator is
/// dropped and `--%` passes the rest by Microsoft C runtime rules. Variables
/// and expressions are never evaluated; `$name` stays as written.
fn split_powershell(text: &str) -> Result<Vec<String>, String> {
    if text.contains('\0') {
        return Err("a PowerShell command line cannot contain NUL".into());
    }
    let single = |c: char| matches!(c, '\'' | '\u{2018}' | '\u{2019}' | '\u{201A}' | '\u{201B}');
    let double = |c: char| matches!(c, '"' | '\u{201C}' | '\u{201D}' | '\u{201E}');
    let escaped = |c: char| match c {
        '0' => '\0',
        'a' => '\u{7}',
        'b' => '\u{8}',
        'e' => '\u{1b}',
        'f' => '\u{c}',
        'n' => '\n',
        'r' => '\r',
        't' => '\t',
        'v' => '\u{b}',
        other => other,
    };
    let mut words: Vec<String> = Vec::new();
    let mut word = String::new();
    let mut started = false;
    let mut chars = text.char_indices().peekable();
    while let Some((index, ch)) = chars.next() {
        match ch {
            // `& 'program' ...` or `&'program' ...` runs the program; the
            // call operator is not an argument.
            '&' if !started && words.is_empty() => {}
            c if c.is_whitespace() => {
                if started {
                    words.push(std::mem::take(&mut word));
                    started = false;
                }
            }
            '`' => match chars.next() {
                Some((_, '\r')) => {
                    if chars.peek().is_some_and(|(_, c)| *c == '\n') {
                        chars.next();
                    }
                }
                Some((_, '\n')) => {}
                Some((_, next)) => {
                    let value = escaped(next);
                    if value == '\0' {
                        return Err("a PowerShell command line cannot contain NUL".into());
                    }
                    word.push(value);
                    started = true;
                }
                None => return Err("unterminated escape".into()),
            },
            c if single(c) => {
                started = true;
                loop {
                    match chars.next() {
                        Some((_, q)) if single(q) => {
                            if chars.peek().is_some_and(|(_, c)| single(*c)) {
                                chars.next();
                                word.push('\'');
                            } else {
                                break;
                            }
                        }
                        Some((_, c)) => word.push(c),
                        None => return Err("unterminated quote".into()),
                    }
                }
            }
            c if double(c) => {
                started = true;
                loop {
                    match chars.next() {
                        Some((_, q)) if double(q) => {
                            if chars.peek().is_some_and(|(_, c)| double(*c)) {
                                chars.next();
                                word.push('"');
                            } else {
                                break;
                            }
                        }
                        Some((_, '`')) => match chars.next() {
                            Some((_, next)) => {
                                let value = escaped(next);
                                if value == '\0' {
                                    return Err(
                                        "a PowerShell command line cannot contain NUL".into()
                                    );
                                }
                                word.push(value);
                            }
                            None => return Err("unterminated quote".into()),
                        },
                        Some((_, c)) => word.push(c),
                        None => return Err("unterminated quote".into()),
                    }
                }
            }
            '-' if !started
                && text[index..].starts_with("--%")
                && text[index + 3..]
                    .chars()
                    .next()
                    .is_none_or(char::is_whitespace) =>
            {
                // Stop-parsing: the rest reaches the program unparsed.
                let rest = &text[index + 3..];
                words.extend(split_command_with_syntax(rest, CommandSyntax::Windows)?);
                break;
            }
            c => {
                word.push(c);
                started = true;
            }
        }
    }
    if started {
        words.push(word);
    }
    start_process_argv(words)
}

/// `Start-Process [-FilePath] program [-ArgumentList] 'raw command line'`
/// runs the program with that string as its raw command line, split by the
/// Microsoft C runtime rules. Other command words are returned unchanged.
fn start_process_argv(words: Vec<String>) -> Result<Vec<String>, String> {
    let is_start = words.first().is_some_and(|first| {
        ["start-process", "start", "saps"].contains(&first.to_ascii_lowercase().as_str())
    });
    if !is_start {
        return Ok(words);
    }
    let mut program = None;
    let mut arguments = None;
    let mut rest = words.into_iter().skip(1);
    while let Some(word) = rest.next() {
        let lower = word.to_ascii_lowercase();
        let mut value = |name: &str| {
            rest.next()
                .ok_or(format!("Start-Process {name} needs a value"))
        };
        match lower.as_str() {
            "-filepath" | "-path" | "-pspath" => program = Some(value("-FilePath")?),
            "-argumentlist" | "-args" => arguments = Some(value("-ArgumentList")?),
            "-nonewwindow" | "-wait" | "-passthru" => {}
            _ if lower.starts_with('-') => {
                return Err(format!(
                    "Start-Process {word} is not supported in a pasted command"
                ));
            }
            _ if program.is_none() => program = Some(word),
            _ if arguments.is_none() => arguments = Some(word),
            _ => return Err("Start-Process takes one -ArgumentList string here".into()),
        }
    }
    let program = program.ok_or("Start-Process needs -FilePath")?;
    let mut argv = vec![program];
    if let Some(arguments) = arguments {
        argv.extend(split_command_with_syntax(
            &arguments,
            CommandSyntax::Windows,
        )?);
    }
    Ok(argv)
}

pub fn split_command_with_syntax(text: &str, syntax: CommandSyntax) -> Result<Vec<String>, String> {
    if syntax == CommandSyntax::Posix {
        return split_command(text);
    }
    if syntax == CommandSyntax::PowerShell {
        return split_powershell(text);
    }
    if text.contains('\0') {
        return Err("a Windows command line cannot contain NUL".into());
    }
    // Microsoft C runtime argument quoting, independent of the host OS:
    // https://learn.microsoft.com/en-us/cpp/c-language/parsing-c-command-line-arguments
    // This splits arguments only; it never evaluates cmd/PowerShell syntax.
    let mut words = Vec::new();
    let mut word = String::new();
    let mut started = false;
    let mut quoted = false;
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if !quoted && matches!(ch, ' ' | '\t') {
            if started {
                words.push(std::mem::take(&mut word));
                started = false;
            }
            continue;
        }
        started = true;
        let mut slashes = 0;
        if ch == '\\' {
            slashes = 1;
            while chars.peek() == Some(&'\\') {
                chars.next();
                slashes += 1;
            }
            if chars.peek() != Some(&'"') {
                word.extend(std::iter::repeat_n('\\', slashes));
                continue;
            }
            chars.next();
        } else if ch != '"' {
            word.push(ch);
            continue;
        }
        word.extend(std::iter::repeat_n('\\', slashes / 2));
        if slashes % 2 == 1 {
            word.push('"');
        } else if quoted && chars.peek() == Some(&'"') {
            chars.next();
            word.push('"');
        } else {
            quoted = !quoted;
        }
    }
    if started {
        words.push(word);
    }
    Ok(words)
}
