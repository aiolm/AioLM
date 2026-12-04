//! `name` and `description` from the YAML front matter that opens a `SKILL.md`.

use super::{MAX_DESCRIPTION_CHARS, MAX_NAME_CHARS};

/// `name` and `description` from the YAML frontmatter that opens a
/// `SKILL.md`. Only these two keys are read; plain, quoted, and block (`|`,
/// `>`) values are understood, including values continued on indented lines.
pub(super) fn metadata(text: &str) -> Result<(String, String), String> {
    let mut lines = text.lines();
    if lines.next().map(str::trim_end) != Some("---") {
        return Err("it does not start with a --- frontmatter block.".to_string());
    }
    let mut block = Vec::new();
    let mut closed = false;
    for line in lines {
        if line.trim_end() == "---" {
            closed = true;
            break;
        }
        block.push(line);
    }
    if !closed {
        return Err("its frontmatter block is not closed with ---.".to_string());
    }

    let mut name = None;
    let mut description = None;
    let mut index = 0;
    while index < block.len() {
        let line = block[index];
        index += 1;
        if line.is_empty() || line.starts_with([' ', '\t', '#']) {
            continue;
        }
        let Some((key, rest)) = line.split_once(':') else {
            continue;
        };
        let start = index;
        while index < block.len()
            && (block[index].trim().is_empty() || block[index].starts_with([' ', '\t']))
        {
            index += 1;
        }
        let slot = match key.trim() {
            "name" => &mut name,
            "description" => &mut description,
            _ => continue,
        };
        if slot.is_some() {
            return Err(format!("its frontmatter repeats `{}`.", key.trim()));
        }
        *slot = Some(scalar(rest.trim(), &block[start..index])?);
    }

    let name = name
        .filter(|value: &String| !value.is_empty())
        .ok_or("its frontmatter has no `name`.")?;
    let description = description
        .filter(|value: &String| !value.is_empty())
        .ok_or("its frontmatter has no `description`.")?;
    if name.chars().count() > MAX_NAME_CHARS || name.contains(char::is_control) {
        return Err(format!(
            "its name must be one line of at most {MAX_NAME_CHARS} characters."
        ));
    }
    let description = if description.chars().count() > MAX_DESCRIPTION_CHARS {
        let mut short: String = description
            .chars()
            .take(MAX_DESCRIPTION_CHARS - 1)
            .collect();
        short.truncate(short.trim_end().len());
        short.push('…');
        short
    } else {
        description
    };
    Ok((name, description))
}

/// One YAML scalar: `first` follows the colon, `more` are the indented lines
/// under it. The result is trimmed.
fn scalar(first: &str, more: &[&str]) -> Result<String, String> {
    if let Some(header) = first.strip_prefix(['|', '>']) {
        if !header
            .split('#')
            .next()
            .unwrap_or_default()
            .trim()
            .chars()
            .all(|c| matches!(c, '+' | '-' | '1'..='9'))
        {
            return Err("its frontmatter has an unsupported block value.".to_string());
        }
        let indent = more
            .iter()
            .filter(|line| !line.trim().is_empty())
            .map(|line| line.len() - line.trim_start().len())
            .min()
            .unwrap_or(0);
        let lines = more
            .iter()
            .map(|line| line.get(indent..).unwrap_or("").trim_end())
            .collect::<Vec<_>>();
        let value = if first.starts_with('|') {
            lines.join("\n")
        } else {
            fold(&lines)
        };
        return Ok(value.trim().to_string());
    }
    let mut lines = vec![first];
    lines.extend(more.iter().map(|line| line.trim()));
    let joined = fold(&lines);
    let value = if let Some(body) = joined.strip_prefix('"') {
        double_quoted(body)?
    } else if let Some(body) = joined.strip_prefix('\'') {
        single_quoted(body)?
    } else {
        match joined.find(" #") {
            Some(comment) => joined[..comment].to_string(),
            None => joined,
        }
    };
    Ok(value.trim().to_string())
}

/// Joins lines with spaces; an empty line becomes a line break.
fn fold(lines: &[&str]) -> String {
    let mut value = String::new();
    let mut pending_space = false;
    for line in lines {
        let line = line.trim();
        if line.is_empty() {
            value.push('\n');
            pending_space = false;
        } else {
            if pending_space {
                value.push(' ');
            }
            value.push_str(line);
            pending_space = true;
        }
    }
    value
}

fn after_quote(rest: &str) -> Result<(), String> {
    let rest = rest.trim();
    if rest.is_empty() || rest.starts_with('#') {
        Ok(())
    } else {
        Err("its frontmatter has text after a quoted value.".to_string())
    }
}

fn single_quoted(body: &str) -> Result<String, String> {
    let mut value = String::new();
    let mut chars = body.char_indices().peekable();
    while let Some((at, c)) = chars.next() {
        if c != '\'' {
            value.push(c);
        } else if chars.peek().is_some_and(|(_, next)| *next == '\'') {
            chars.next();
            value.push('\'');
        } else {
            after_quote(&body[at + 1..])?;
            return Ok(value);
        }
    }
    Err("its frontmatter has an unclosed quoted value.".to_string())
}

fn double_quoted(body: &str) -> Result<String, String> {
    let invalid = || "its frontmatter has an invalid escape in a quoted value.".to_string();
    let mut value = String::new();
    let mut chars = body.char_indices();
    while let Some((at, c)) = chars.next() {
        match c {
            '"' => {
                after_quote(&body[at + 1..])?;
                return Ok(value);
            }
            '\\' => {
                let (_, escaped) = chars.next().ok_or_else(invalid)?;
                value.push(match escaped {
                    'n' => '\n',
                    't' => '\t',
                    'r' => '\r',
                    '0' => '\0',
                    '"' | '\\' | '/' | ' ' => escaped,
                    'u' => {
                        let hex = (0..4)
                            .map(|_| chars.next().map(|(_, c)| c))
                            .collect::<Option<String>>()
                            .ok_or_else(invalid)?;
                        u32::from_str_radix(&hex, 16)
                            .ok()
                            .and_then(char::from_u32)
                            .ok_or_else(invalid)?
                    }
                    _ => return Err(invalid()),
                });
            }
            _ => value.push(c),
        }
    }
    Err("its frontmatter has an unclosed quoted value.".to_string())
}
