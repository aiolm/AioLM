# Chat personalization

In **Settings → Personalization → Instruction files to apply**, select the shared
`~/.agents/AGENTS.md`, the AioLM-specific `~/.aiolm/AGENTS.md`, both, or neither.
The choices are saved automatically and apply to the next new chat turn. Both
start enabled on a new installation and when upgrading settings without these
choices, preserving the previous behavior.

Only selected instruction files are read for a new turn. When both are enabled,
the shared file is applied first and the AioLM-specific file takes precedence
over conflicting shared guidance. The conversation's existing system
prompt remains the more specific context. When `AIOLM_HOME` is set, its directory
replaces `~/.aiolm`, following the app's existing home policy. The shared `.agents`
directory stays under the operating system's user home.

Missing files are normal. Reading instructions does not create directories or
files. An unreadable, invalid or oversized selected file is reported rather than
treated as successfully loaded; a disabled instruction file is not read or checked.
A turn captures its instructions so a retry or tool follow-up continues with the
same guidance even after the selection changes. Instructions that exceed the
configured chat context need to be reduced or the context increased before sending.

## Editing instructions

Under **File to edit**, choose the shared or AioLM instructions file with the
editor radio options. These are separate from the application checkboxes above.
The editor shows the selected file's path and revision before its text and
Save/Reload actions. Each file keeps its own draft while switching files,
application choices, settings tabs or search. **Save** writes only the editor's
selected file, creating a missing file on explicit save. **Reload** reads its
current contents and asks before discarding a draft. If another program changes
the file after it was loaded, saving fails and keeps the draft so the external
edit is not overwritten.

The source application choices are included in preference backups. Resetting all
app preferences enables both sources again. Neither backup nor reset changes the
instruction files themselves. The browser preview can change application choices
but cannot edit the computer's files; use the desktop app for file editing.

## Skills

Instruction-file application choices do not control skills. Even with both
AGENTS.md files disabled, skills are still discovered under both roots.

Place each skill in its own directory with a `SKILL.md` entry point under
`~/.agents/skills/` or `~/.aiolm/skills/`. The entry point must define a `name` and
`description` in its frontmatter:

```markdown
---
name: concise-summary
description: Summarize a passage in a few clear sentences.
---
Identify the main idea and the details needed to understand it.
```

When both roots contain the same skill name, the AioLM-specific skill is used.
When several folders in one root declare the same name, the first folder in
name order is used. Neither case is reported, because the name still resolves
to a working skill. Automatic skills start off; **Settings → Personalization**
sets the default for new and unchanged conversations, and the chat **+** menu
overrides it for the current conversation without changing the Settings default.
When enabled, discovery reads the catalog's names and descriptions first, and
chat can request the full entry point through the read-only `aiolm_read_skill`
tool when it needs a skill. When the running engine does not declare tool-call
support, chat leaves the catalog and this tool out so messages still work. For
manual invocation, which works with every engine, choose a skill in the composer
or include `$concise-summary` in a message. Selecting a skill and naming it in
the same
message includes its instructions once. Refresh the skill list after adding or
changing files outside the app.

Skills provide instructions to the model. Loading a skill does not execute its
scripts or add unrestricted file or shell tools. Existing MCP tools keep their
approval flow. Skill reads accept only discovered identifiers, and file access
stays within the configured skill entry points. Individual instruction and skill
files are limited to 64 KiB; the effective catalog is limited to 128 skills.
Descriptions longer than 1,024 characters are shortened in the catalog; the
skill stays available and its full entry point can still be read. Skipped
entries are reported in the skill picker. After a message is sent, problems with
instruction files are always shown, while skipped skills are shown only when
that message offered the skill catalog (automatic skills on) or used a chosen
skill.

## Project folders

A project folder can add its own `AGENTS.md` (or `CLAUDE.md`) and
`.agents/skills` to its conversations once you turn this on for the project.
They come after the personal instructions and replace personal skills of the
same name. See [Chat projects, undo and long conversations](chat-projects.md#folder-instructions-and-skills).

AGENTS.md and loaded skill text become part of the request to the selected chat
endpoint. They are not copied into the conversation's stored system prompt or
preference exports.

## Selected MCP tools

Stored conversation tool choices are not proof that a tool is ready. Undiscovered
choices show **Not loaded**; choices absent after discovery show **Unavailable**.
Load tools from the selection row, or open **MCP tools** for server/recovery
guidance and the catalog. Unavailable choices remain selected until explicitly
removed, but only resolved tools are sent with a request. Discovery never
executes a tool call, and existing per-call approval remains required.

Loading a server's tools starts its third-party executable, even though discovery
does not call a tool. The first launch requires a native operating-system
approval, separate from tool-call approval. AioLM remembers that approval for
the command, arguments, allowlisted inherited environment and working directory.
Changing any of these execution inputs requires approval again. Approval
fingerprints are kept in the separate Rust-owned `mcp-launch-approvals.json`
file in the AioLM data folder, not in `mcp-servers.json`.
