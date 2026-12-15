//! File tools: list, read, find, write and edit.
//!
//! Each operation is bounded so a large folder or file cannot flood the
//! model's context or stall the app: listings, matches and read windows are
//! capped, and the caps are reported in the output so the model can narrow
//! its next request.
use crate::error::AppError;
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};

const MAX_LISTED: usize = 500;
const DEFAULT_READ_LINES: usize = 400;
const MAX_READ_LINES: usize = 2_000;
const MAX_READ_BYTES: usize = 256 * 1024;
const MAX_LINE_CHARS: usize = 2_000;
const MAX_FOUND: usize = 200;
const MAX_SCANNED: usize = 20_000;
const MAX_SEARCHED_FILE_BYTES: u64 = 2 * 1024 * 1024;
pub(crate) const MAX_WRITE_BYTES: usize = 5 * 1024 * 1024;
/// Folders that are almost never what a search is after and can be enormous.
const SKIPPED_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    ".venv",
    "venv",
    "__pycache__",
    ".next",
    ".cache",
];

fn io(context: &str, error: &std::io::Error) -> AppError {
    AppError::io(context, error)
}

fn looks_binary(sample: &[u8]) -> bool {
    sample.contains(&0)
}

/// One level of a folder: folders first, then files with their sizes.
pub(crate) fn list_directory(path: &Path) -> Result<String, AppError> {
    let entries = fs::read_dir(path).map_err(|error| io("cannot list the folder", &error))?;
    let mut listed: Vec<(bool, String, u64)> = Vec::new();
    let mut total = 0usize;
    for entry in entries.filter_map(Result::ok) {
        total += 1;
        if listed.len() >= MAX_SCANNED {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let metadata = fs::metadata(entry.path()).ok();
        let directory = metadata.as_ref().is_some_and(fs::Metadata::is_dir);
        let size = metadata.as_ref().map(fs::Metadata::len).unwrap_or_default();
        listed.push((directory, name, size));
    }
    listed.sort_by(|left, right| {
        right
            .0
            .cmp(&left.0)
            .then_with(|| left.1.to_lowercase().cmp(&right.1.to_lowercase()))
    });
    let mut output = String::new();
    for (directory, name, size) in listed.iter().take(MAX_LISTED) {
        if *directory {
            output.push_str(&format!("{name}/\n"));
        } else {
            output.push_str(&format!("{name}  ({size} bytes)\n"));
        }
    }
    if output.is_empty() {
        output.push_str("(empty folder)\n");
    }
    if total > MAX_LISTED {
        output.push_str(&format!(
            "… {} more entries not shown\n",
            total - MAX_LISTED
        ));
    }
    Ok(output)
}

/// Lines `offset..offset+limit` (1-based), numbered, with a note when more follow.
pub(crate) fn read_file(
    path: &Path,
    offset: Option<u64>,
    limit: Option<u64>,
) -> Result<String, AppError> {
    let file = fs::File::open(path).map_err(|error| io("cannot read the file", &error))?;
    if file
        .metadata()
        .map(|metadata| metadata.is_dir())
        .unwrap_or(false)
    {
        return Err(AppError::validation("path is a folder; list it instead"));
    }
    let mut reader = BufReader::new(file);
    if looks_binary(
        reader
            .fill_buf()
            .map_err(|error| io("cannot read the file", &error))?,
    ) {
        return Err(AppError::validation(
            "file is binary and cannot be read as text",
        ));
    }
    let start = offset.unwrap_or(1).max(1) as usize;
    let limit = limit
        .map(|limit| limit as usize)
        .unwrap_or(DEFAULT_READ_LINES)
        .clamp(1, MAX_READ_LINES);
    let mut output = String::new();
    let mut number = 0usize;
    let mut shown = 0usize;
    let mut more = false;
    let mut buffer = Vec::new();
    loop {
        buffer.clear();
        let read = reader
            .read_until(b'\n', &mut buffer)
            .map_err(|error| io("cannot read the file", &error))?;
        if read == 0 {
            break;
        }
        number += 1;
        if number < start {
            continue;
        }
        if shown >= limit || output.len() >= MAX_READ_BYTES {
            more = true;
            break;
        }
        let text = String::from_utf8_lossy(&buffer);
        let line = text.trim_end_matches(['\n', '\r']);
        let clipped: String = line.chars().take(MAX_LINE_CHARS).collect();
        output.push_str(&format!("{number:>6}\t{clipped}"));
        if clipped.len() < line.len() {
            output.push_str(" …");
        }
        output.push('\n');
        shown += 1;
    }
    if shown == 0 {
        return Ok(if number == 0 {
            "(empty file)\n".to_owned()
        } else {
            format!("(the file has {number} lines; none at line {start} or later)\n")
        });
    }
    if more {
        output.push_str(&format!(
            "… more lines follow; continue with offset {}\n",
            start + shown
        ));
    }
    Ok(output)
}

/// Matches `*`, `?` and `**` (any number of folders) against a `/` path.
pub(crate) fn glob_matches(pattern: &str, path: &str) -> bool {
    fn segment(pattern: &[u8], text: &[u8]) -> bool {
        match (pattern.first(), text.first()) {
            (None, None) => true,
            (Some(b'*'), _) => {
                segment(&pattern[1..], text) || (!text.is_empty() && segment(pattern, &text[1..]))
            }
            (Some(b'?'), Some(_)) => segment(&pattern[1..], &text[1..]),
            (Some(expected), Some(actual)) => {
                expected.eq_ignore_ascii_case(actual) && segment(&pattern[1..], &text[1..])
            }
            _ => false,
        }
    }
    fn parts(pattern: &[&str], path: &[&str]) -> bool {
        match pattern.first() {
            None => path.is_empty(),
            Some(&"**") => (0..=path.len()).any(|skip| parts(&pattern[1..], &path[skip..])),
            Some(first) => {
                !path.is_empty()
                    && segment(first.as_bytes(), path[0].as_bytes())
                    && parts(&pattern[1..], &path[1..])
            }
        }
    }
    let pattern = pattern.replace('\\', "/");
    let path = path.replace('\\', "/");
    // A pattern without a folder matches a name anywhere, like `*.rs`.
    let pattern = if pattern.contains('/') {
        pattern
    } else {
        format!("**/{pattern}")
    };
    let pattern_parts: Vec<&str> = pattern.split('/').filter(|part| !part.is_empty()).collect();
    let path_parts: Vec<&str> = path.split('/').filter(|part| !part.is_empty()).collect();
    parts(&pattern_parts, &path_parts)
}

/// Files under `root` matching `pattern`, or lines containing `query`.
pub(crate) fn find_files(
    root: &Path,
    pattern: Option<&str>,
    query: Option<&str>,
) -> Result<String, AppError> {
    let pattern = pattern.map(str::trim).filter(|value| !value.is_empty());
    let query = query.map(str::trim).filter(|value| !value.is_empty());
    if pattern.is_none() && query.is_none() {
        return Err(AppError::validation(
            "give a file name pattern, a text to search for, or both",
        ));
    }
    let needle = query.map(str::to_lowercase);
    let mut output = String::new();
    let mut found = 0usize;
    let mut scanned = 0usize;
    let mut stack = vec![root.to_path_buf()];
    'walk: while let Some(folder) = stack.pop() {
        let Ok(entries) = fs::read_dir(&folder) else {
            continue;
        };
        let mut children: Vec<PathBuf> = entries
            .filter_map(Result::ok)
            .map(|entry| entry.path())
            .collect();
        children.sort();
        for child in children.into_iter().rev() {
            scanned += 1;
            if scanned > MAX_SCANNED {
                output.push_str(&format!(
                    "… stopped after {MAX_SCANNED} entries; search a narrower folder\n"
                ));
                break 'walk;
            }
            // Links are not followed, so a search never loops or leaves the tree.
            let Ok(metadata) = fs::symlink_metadata(&child) else {
                continue;
            };
            let name = child
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default();
            if metadata.is_dir() {
                if !SKIPPED_DIRS.contains(&name.as_str()) {
                    stack.push(child);
                }
                continue;
            }
            if !metadata.is_file() {
                continue;
            }
            let relative = child
                .strip_prefix(root)
                .unwrap_or(&child)
                .to_string_lossy()
                .replace('\\', "/");
            if pattern.is_some_and(|pattern| !glob_matches(pattern, &relative)) {
                continue;
            }
            match &needle {
                None => {
                    output.push_str(&relative);
                    output.push('\n');
                    found += 1;
                }
                Some(needle) => {
                    if metadata.len() > MAX_SEARCHED_FILE_BYTES {
                        continue;
                    }
                    let mut bytes = Vec::new();
                    if fs::File::open(&child)
                        .and_then(|mut file| file.read_to_end(&mut bytes))
                        .is_err()
                        || looks_binary(&bytes[..bytes.len().min(8192)])
                    {
                        continue;
                    }
                    let text = String::from_utf8_lossy(&bytes);
                    for (index, line) in text.lines().enumerate() {
                        if line.to_lowercase().contains(needle.as_str()) {
                            let clipped: String = line.trim().chars().take(240).collect();
                            output.push_str(&format!("{relative}:{}: {clipped}\n", index + 1));
                            found += 1;
                            if found >= MAX_FOUND {
                                break;
                            }
                        }
                    }
                }
            }
            if found >= MAX_FOUND {
                output.push_str(&format!(
                    "… stopped at {MAX_FOUND} results; narrow the search\n"
                ));
                break 'walk;
            }
        }
    }
    if found == 0 {
        output.insert_str(0, "(no matches)\n");
    }
    Ok(output)
}

/// What a write did, for the activity row and the model.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct WriteReport {
    pub(crate) created: bool,
    pub(crate) bytes: usize,
}

/// Replace `path` with `content` through a temporary file in the same folder,
/// so a failed write never leaves half a file behind.
pub(crate) fn write_atomically(path: &Path, content: &[u8]) -> Result<(), AppError> {
    let parent = path
        .parent()
        .ok_or_else(|| AppError::validation("path has no parent folder"))?;
    fs::create_dir_all(parent).map_err(|error| io("cannot create the folder", &error))?;
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let temporary = parent.join(format!(
        ".{name}.{}.aiolm-tmp",
        uuid::Uuid::new_v4().simple()
    ));
    fs::write(&temporary, content)
        .and_then(|()| {
            // Keep the original's permissions, such as an executable bit.
            if let Ok(metadata) = fs::metadata(path) {
                let _ = fs::set_permissions(&temporary, metadata.permissions());
            }
            fs::rename(&temporary, path)
        })
        .map_err(|error| {
            let _ = fs::remove_file(&temporary);
            io("cannot write the file", &error)
        })
}

pub(crate) fn write_file(path: &Path, content: &str) -> Result<WriteReport, AppError> {
    if content.len() > MAX_WRITE_BYTES {
        return Err(AppError::validation(format!(
            "content is larger than {} MiB",
            MAX_WRITE_BYTES / (1024 * 1024)
        )));
    }
    if path.is_dir() {
        return Err(AppError::validation("path is a folder"));
    }
    let created = !path.exists();
    write_atomically(path, content.as_bytes())?;
    Ok(WriteReport {
        created,
        bytes: content.len(),
    })
}

/// Replace `old` with `new` in `path`. Without `replace_all` the text must
/// occur exactly once, so an edit never lands somewhere the model did not mean.
pub(crate) fn edit_file(
    path: &Path,
    old: &str,
    new: &str,
    replace_all: bool,
) -> Result<usize, AppError> {
    if old.is_empty() {
        return Err(AppError::validation("old_string must not be empty"));
    }
    let bytes = fs::read(path).map_err(|error| io("cannot read the file", &error))?;
    if looks_binary(&bytes[..bytes.len().min(8192)]) {
        return Err(AppError::validation(
            "file is binary and cannot be edited as text",
        ));
    }
    let text = String::from_utf8(bytes)
        .map_err(|_| AppError::validation("file is not UTF-8 text and cannot be edited"))?;
    // Models write `\n`; a file saved with CRLF still matches its own line ends.
    let (old, new) = if !text.contains(old) && text.contains("\r\n") && old.contains('\n') {
        (
            old.replace("\r\n", "\n").replace('\n', "\r\n"),
            new.replace("\r\n", "\n").replace('\n', "\r\n"),
        )
    } else {
        (old.to_owned(), new.to_owned())
    };
    let count = text.matches(old.as_str()).count();
    if count == 0 {
        return Err(AppError::not_found("old_string was not found in the file"));
    }
    if count > 1 && !replace_all {
        return Err(AppError::validation(format!(
            "old_string occurs {count} times; add surrounding text to make it unique, or set replace_all"
        )));
    }
    let edited = if replace_all {
        text.replace(old.as_str(), &new)
    } else {
        text.replacen(old.as_str(), &new, 1)
    };
    if edited.len() > MAX_WRITE_BYTES {
        return Err(AppError::validation("the edited file would be too large"));
    }
    write_atomically(path, edited.as_bytes())?;
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch() -> PathBuf {
        let root = std::env::temp_dir().join(format!("aiolm-chat-files-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        root
    }

    #[test]
    fn listing_shows_folders_first_and_marks_an_empty_folder() {
        let root = scratch();
        assert_eq!(list_directory(&root).unwrap(), "(empty folder)\n");
        fs::create_dir(root.join("b-dir")).unwrap();
        fs::write(root.join("a.txt"), b"hello").unwrap();
        assert_eq!(list_directory(&root).unwrap(), "b-dir/\na.txt  (5 bytes)\n");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn reading_numbers_lines_and_says_where_to_continue() {
        let root = scratch();
        let file = root.join("lines.txt");
        let body: String = (1..=10).map(|line| format!("line {line}\r\n")).collect();
        fs::write(&file, body).unwrap();
        let first = read_file(&file, None, Some(3)).unwrap();
        assert_eq!(first, "     1\tline 1\n     2\tline 2\n     3\tline 3\n… more lines follow; continue with offset 4\n");
        let tail = read_file(&file, Some(9), None).unwrap();
        assert_eq!(tail, "     9\tline 9\n    10\tline 10\n");
        assert!(read_file(&file, Some(20), None)
            .unwrap()
            .contains("has 10 lines"));
        fs::write(root.join("blob.bin"), [0u8, 1, 2]).unwrap();
        assert!(read_file(&root.join("blob.bin"), None, None).is_err());
        assert!(read_file(&root, None, None).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn globs_match_names_anywhere_and_paths_by_segment() {
        assert!(glob_matches("*.rs", "src/main.rs"));
        assert!(glob_matches("src/**/*.ts", "src/a/b/c.ts"));
        assert!(glob_matches("src/**/*.ts", "src/c.ts"));
        assert!(!glob_matches("src/*.ts", "src/a/c.ts"));
        assert!(glob_matches("README.?d", "docs/readme.md"));
        assert!(!glob_matches("*.rs", "src/main.ts"));
    }

    #[test]
    fn finding_lists_matching_files_and_lines_but_skips_heavy_folders() {
        let root = scratch();
        fs::create_dir_all(root.join("src/deep")).unwrap();
        fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        fs::write(root.join("src/deep/a.rs"), "fn main() {\n    todo!()\n}\n").unwrap();
        fs::write(root.join("src/b.txt"), "nothing here").unwrap();
        fs::write(root.join("node_modules/pkg/c.rs"), "todo").unwrap();
        assert_eq!(
            find_files(&root, Some("*.rs"), None).unwrap(),
            "src/deep/a.rs\n"
        );
        assert_eq!(
            find_files(&root, None, Some("TODO")).unwrap(),
            "src/deep/a.rs:2: todo!()\n"
        );
        assert_eq!(
            find_files(&root, Some("*.txt"), Some("todo")).unwrap(),
            "(no matches)\n"
        );
        assert!(find_files(&root, None, None).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn writing_creates_folders_and_reports_whether_the_file_is_new() {
        let root = scratch();
        let file = root.join("new/dir/out.txt");
        assert_eq!(
            write_file(&file, "one").unwrap(),
            WriteReport {
                created: true,
                bytes: 3
            }
        );
        assert_eq!(
            write_file(&file, "two!").unwrap(),
            WriteReport {
                created: false,
                bytes: 4
            }
        );
        assert_eq!(fs::read_to_string(&file).unwrap(), "two!");
        let leftovers: Vec<_> = fs::read_dir(file.parent().unwrap()).unwrap().collect();
        assert_eq!(leftovers.len(), 1, "no temporary file is left behind");
        assert!(write_file(&root, "x").is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn editing_requires_a_unique_match_unless_replacing_all() {
        let root = scratch();
        let file = root.join("code.ts");
        fs::write(&file, "let a = 1;\r\nlet b = 1;\r\n").unwrap();
        assert_eq!(edit_file(&file, "a = 1", "a = 2", false).unwrap(), 1);
        assert_eq!(
            edit_file(&file, "let", "const", false).unwrap_err().kind,
            crate::error::ErrorKind::Validation
        );
        assert_eq!(
            edit_file(&file, "missing", "x", false).unwrap_err().kind,
            crate::error::ErrorKind::NotFound
        );
        // A multi-line edit written with `\n` still matches a CRLF file.
        assert_eq!(
            edit_file(&file, "a = 2;\nlet b", "a = 4;\nlet c", false).unwrap(),
            1
        );
        assert_eq!(
            fs::read_to_string(&file).unwrap(),
            "let a = 4;\r\nlet c = 1;\r\n"
        );
        assert_eq!(edit_file(&file, ";", "!", true).unwrap(), 2);
        assert!(edit_file(&file, "", "x", false).is_err());
        fs::remove_dir_all(root).unwrap();
    }
}
