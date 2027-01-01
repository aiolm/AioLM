# Chat projects, undo and long conversations

A conversation started in a project works in that project's folder. Its file
and command tools run there, under the access mode shown below the composer.
This page covers what else a project adds, how to decline a tool call with an
instruction, how to undo a reply's file changes, what happens when a
conversation no longer fits the model's context window, how conversations get
their titles, and how archived and unread conversations appear in the conversation list, which
stands beside the chat or, in a narrow window, opens from the conversation title.

## Folder instructions and skills

A project folder can carry its own guidance for the model:

- `AGENTS.md` in the folder, or `CLAUDE.md` when there is no `AGENTS.md`.
- Skills in `.agents/skills/<name>/SKILL.md`, written like
  [personal skills](personalization.md#skills).

These files are off for every project until you turn them on, because anyone
who can write to the folder can tell the model what to do. Turn them on from
the project's menu in the conversation list (**Use this folder's instructions and
skills**) or from **Folder instructions** below the composer, which appears
once the folder has any of these files and names what it found. Turning them
on asks for confirmation in a native system dialog; turning them off does not.

To delete conversations in bulk, **Delete all chats** in the **Chats** menu
removes conversations without a folder (leaving project conversations intact),
and **Delete all chats** in a project's menu removes that project's
conversations while keeping the project and its folder.

While they are on, every new turn in the project's conversations reads them:

- The folder's instructions come after the personal `.agents` and `.aiolm`
  instructions, so they take precedence for that project. The personal
  selection in **Settings → Personalization** does not affect them.
- A folder skill with the same name as a personal skill replaces it in that
  project's conversations. Other conversations keep the personal one.
- AioLM never writes these files. Edit them in the folder itself; Settings
  edits only the personal instruction files.

A folder without `AGENTS.md`, `CLAUDE.md` or `.agents/skills` adds nothing
and shows no warning. An unreadable or oversized file is reported like a
personal one.

## Declining a tool call with an instruction

A tool call that waits for approval can be declined in three ways:

- **Reject** ends the reply. A reply none of whose tools ran is removed.
- **Reject and instruct** on the approval card opens a field for what the
  model should do instead. **Reject and send**, or Enter when **Enter to send**
  is on, declines the call and sends that text as your next message at once.
  Escape closes the field and keeps the call waiting.
- **Send now** below the composer does the same with the composer's draft.

When a message is sent this way, the declined call stays in the conversation
marked *Rejected*, and the model receives it, described as declined by the
user, right before your message. An instruction such as "list the files first
instead" therefore refers to a call the model can see. Both actions are
available whenever the conversation's model can answer, whichever inference
engine serves it.

## Undoing file changes

When a reply writes or edits files with `aiolm_write_file` or
`aiolm_edit_file`, AioLM keeps a copy of each file as it was before the
reply's first change to it. The **File changes** card shows the number of
changed files and, when available, added and removed line counts. Open a file
row to compare **before ↔ current** in unified or side-by-side view. The
comparison is available only while the file still matches the reply's turn-end
state; later edits, binary files, and files larger than 16 MiB show their state
instead. This uses AioLM's own file-tool records, whichever inference engine
serves the conversation. **Undo file changes** in the same card shows what undo
would do to each file, then asks once more in a native dialog:

- A file the reply changed goes back to how it was before the reply.
- A file the reply created is removed.
- A file changed again since, by you or another program, is kept unless you
  choose **Also overwrite files changed since**.

Undoing a reply also undoes every later reply's file changes, so the folder
returns to how it was before that reply. Afterwards the reply is marked
**File changes undone**, and later requests tell the model so, so it reads the
files again instead of assuming its changes remain.

Undo covers only these two file tools. Changes made by commands the model ran
with `aiolm_run_command` are not undone. A file larger than 16 MiB is changed
without a copy, so undo lists it as one it cannot restore. If a copy cannot be
saved for any other reason, the write or edit is refused rather than made
without a way back. The copies are kept in the data folder's
`chat-checkpoints` folder for the 50 most recent writing replies of each
conversation, and are removed when the conversation is deleted.

## Long conversations

### Context size and usage

Before each new message AioLM reads how much context one request may fill on
the running engine:

1. what the engine reports: llama.cpp's `/props` (the size of one slot), the
   model's entry in `/v1/models` (vLLM's `max_model_len` and similar
   fields), or `/api/ps` for engines that list their loaded models there;
2. the session settings: llama.cpp's context size when it is set, vLLM's
   `max_model_len`, or mlx-vlm's `max_kv_size`;
3. a size you set for that engine and model (see below);
4. for the built-in engines, the model's own maximum from its GGUF header or
   `config.json`;
5. otherwise an assumed 4,096 tokens.

When an engine rejects a request as too long and names its size, as llama.cpp,
vLLM, SGLang and LM Studio do, that size is kept for the engine and model.

How full the conversation is comes from the engine's own count, not from an
estimate of the text: the prompt tokens it reported for the newest reply, plus
an estimate of that reply's text and of anything added since. A reply's
reasoning and tool results are not counted, because later requests do not send
them again. Without a count from the engine, the whole request is estimated.

The composer shows this beside the send button, as `12.3k / 32.8k · 38%`.
It turns to a warning color past 75%, where the next message is summarized
first, and to danger past 90%. Hovering shows the exact numbers and where the
size came from. A count made by a different model than the one now selected is
dimmed until the next reply. The meter is hidden until the engine has counted a
reply.

Where the engine does not report its size, the size ends in `?` (assumed) or
comes from the model file, and clicking the meter lets you enter the size the
engine really runs with. Leaving the field empty goes back to the automatic
size. Sizes you set are kept in the app's local storage, per engine and model.

### Summaries

When the conversation passes 75% of the context, AioLM first asks the model to
summarize the earlier messages, then sends that summary in their place:

- The newest turns are sent word for word; the summary covers everything
  before them. Every message stays on screen. A divider marks where the
  summary takes over and can show the summary itself.
- The summary is kept with the conversation, so later turns start from it. The
  next time the conversation outgrows the window, the summary is updated with
  what followed rather than written again.
- The summary request uses the same model and settings, without tools. If it
  fails, the oldest messages are left out of the request instead, as before,
  and the composer says so. An assumed size never cuts messages: it may be far
  too small, so the conversation is then sent as it is.
- If the engine still rejects the request as too long, AioLM fits it to the
  size the engine named (or to half of what was tried when it named none),
  summarizing or cutting as above, and sends it once more.

Turn this off in **Settings → Chat → Summarize long conversations** to always
leave out the oldest messages instead. `/compact` still replaces the
conversation with a single summary when you ask for it; it starts from an
automatic summary when there is one.

Within one reply, results of the model's tool calls also add up. When the next
request would pass 75% by the engine's count, the oldest results of earlier
rounds in that reply are shortened to a note naming the tool and their size, so
the model can call it again if it still needs them. The latest round's results
are never shortened. A follow-up that would leave no room for an answer is
refused with an error. If the engine rejects a follow-up as too long, all
earlier rounds' results are shortened and it is sent once more.

## Automatic chat titles

After the first reply finishes, AioLM can ask the model for a short title for
the conversation. The request runs on the same model with extra tokens and no
tools, while the conversation list and header show the conversation as *Naming…*. It
runs only once, for a conversation that has exactly one completed reply and a
title you have not changed.

This is on by default; turn it off in **Settings → Chat → Generate chat titles
automatically**, and the first message is used as the title instead.
**Regenerate title**, in a conversation's row menu in the list and header menu,
asks for a new title on demand and stays available while automatic titles are
off. An automatic title request never replaces a title you set yourself.

An automatic request is cancelled without a notice when the conversation moves
on: you send a follow-up message or edit a message, rename or delete the
conversation, delete all chats in **Chats** or in a project's menu, delete it
together with its project, use **Clear all**, or unload the model. A failed
automatic request passes silently and keeps the current title; a failed
**Regenerate title** reports that the title could not be generated.

## Exporting conversations

A conversation's row menu in the list and header menu offer **Save as Markdown…**
and **Save as JSON…** in the desktop app. Both use a native save dialog and
leave the conversation unchanged. JSON is UTF-8 without a byte-order mark and
uses the `aiolm.conversation.v1` schema. It keeps message text, reasoning,
tool activity, citations and available response metrics, while omitting inline
image data, retry snapshots, local project/session identifiers and absolute
local paths. Attachments are represented by metadata rather than embedded
base64 data. Whichever inference engine produced the conversation, the export
contains only values AioLM actually recorded; missing engine measurements are
left out rather than invented.

## Archived and unread conversations

**Archive**, in a conversation's row menu in the list and header menu, moves it
out of Pinned, its project and Chats into a closed **Archived** section at the
end of the list. Archiving changes nothing else: the conversation keeps its
messages, project and pin, still opens and answers, and the list search finds it
with the section open. **Restore from archive** puts it back where it was.

A reply that finishes while another conversation is on screen marks its
conversation unread: an accent dot and a bold title in the list, which
screen readers announce as unread. Opening the conversation clears it. **Mark
as unread** and **Mark as read** in the row menu set it by hand; a
conversation marked unread while open stays unread until you leave it and
return.
