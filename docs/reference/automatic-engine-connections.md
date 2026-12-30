# External engine connections

AioLM installs llama.cpp, vLLM and MLX itself. Any other inference engine can be
connected, as long as it serves an OpenAI-compatible (`/v1`) API on your
computer. The engine's implementation language does not matter. Automatic
connection is the normal way to add one; advanced manual registration remains
available for engines that need an explicit launch description.

## Connect automatically

**Inference engines** opens an inventory of all engines, listed by name. Engines
this computer cannot run are folded at the end. **Installs in AioLM** and
**Connected** say where an engine's files come from. Opening `llama.cpp` or
another engine browses its runtimes without changing which engine your models
use. **All inference engines** returns to the inventory with its search and
expanded details kept.

1. Open **Inference engines → Add inference engine → Find running engines**.
   This finds engines that are already running on this computer. An engine that
   is installed but not running is found by choosing its installation folder
   with **Choose installation folder**.
2. Tell the discovered items apart by their source, entry-point path and listener
   address. Select one and choose **Check selected item**. You do not choose a
   model here. A sole running server is checked automatically. A sole item from an
   installation folder is only preselected, because checking it runs the
   program; choose **Check selected item** to check it. After a failed or
   cancelled check, **Check selected item** checks it again without repeating
   discovery; full discovery is still available, for example after the process
   has restarted. Selecting among several items does not run them. If nothing is
   found, choose the engine's installation folder, not an individual executable
   or JSON file.
   If the program serves models through a command (for example
   `engine serve text`), checking it also reads the help of the commands it
   documents, with `--help` only. When several commands can serve a model,
   **Launch command** lists them with the program's own descriptions; choose
   one and **Check selected command**. The chosen command is shown above the
   **Connect** button.
3. Choose **Connect**. AioLM saves the connection without binding it to a model.
   An engine that AioLM launches can then be started with any model in your
   library. For a running server, every model it lists is shown before
   connecting and registered in the library; a server that lists no models
   cannot be connected. Each model's chat request and complete streaming
   response are checked the first time that model starts with the engine. Your
   existing model settings and profiles do not change; choose the new engine and
   a model in a settings profile to use them.
   When an engine connected the same way (launched by AioLM, or a running
   server) is already connected, **Add as** can save this installation as
   another version of it instead of a new engine. That version shares the
   engine's profiles and option values; an engine with the same program name
   and serving command is suggested, and you confirm the choice.
   When an engine AioLM launches documents `--version` in its own help,
   checking it also runs `--version` once (with a time limit) and records the
   output as the connection's version, shown before connecting and in the
   runtime list. Otherwise the version stays unknown; nothing is guessed. A
   running server is never run this way.
   If a version of the chosen engine was connected from the same program path
   and its files have changed since (you reinstalled over it), that version
   can no longer start. **Replace the earlier version** is then offered and
   selected: once the new version is saved, the old connection is removed and
   settings and profiles that used it switch to the new version. Engine files
   are never deleted. Clear it to keep the old connection.

This flow needs no JSON files or probe programs.

Discovery and registration are locked while model sessions are running, starting
or stopping, or another runtime operation owns the resources. The Add flow names
the affected sessions and offers **Open Library** to stop or cancel them. A
separate runtime-operation notice explains locks not owned by a model session.

The progress indicator identifies the operation that failed: discovery,
inspection or saving the connection. A failed rediscovery does not discard an
already inspected candidate.

Connections made by earlier versions, which were verified with one selected
model, also start with any other library model; the originally verified model
keeps its served name.

### Names, options and background loading

Automatic installations are identified by their documented launch command or
attached server address, rather than an internal connection ID or an unknown
binary version. Engine names resolve on app startup without first opening engine
management or settings. Split GGUF models have one display name without the shard
counter; the original first-shard path is still used to open the model.

A managed connection serves each model under its own display name without the
file extension, so an external client's model list shows the model name instead
of an internal connection ID. An attached server keeps the identifier the server
itself advertises.

For an AioLM-managed connection, model settings show options from the selected
engine command's own help. Existing connections discover this help when their
settings are first opened. The executable and connection files must still match
their recorded hashes; changed help never silently replaces reviewed help.
Host environment values the engine command inherits unchanged from AioLM
(PATH, temp directory, GPU selection) are not part of that identity, so starting
AioLM from another shell or after an installer edits PATH keeps reviewed help
current. When the identity does change (an engine update, a rebuilt binary, or
help reviewed by an earlier AioLM version), launch runs the reviewed help
command once more; if it parses to exactly the reviewed options the review
moves to the new identity and the launch continues. Changed help, or option
confirmations made for the old build, still need **Recheck options**. If the
help command cannot run, the launch error says why, including a missing,
mismatched or damaged Windows DLL.
Simple option controls use responsive columns; JSON, token lists, local paths,
repeated and multi-value editors retain full width. Use these controls or
**Import command** for documented options. Command import, preview, order,
syntax and help tools are grouped under **Command and help tools**.
Arguments AioLM sets itself, such as the model, address, port and API key,
are not shown as locked controls among the options; **App-managed arguments**
lists each once with what sets its value.
**Additional launch arguments** remains directly available below the controls
and accepts undocumented options as individual literal tokens, including paths with spaces. It does not evaluate
shell syntax. Duplicate flags, documented options and app-owned model,
address, port and authentication bindings are rejected there instead of being
emitted twice. Attached servers keep their launch settings outside AioLM.

**Save profile & start** saves the profile and target, then automatically closes
the model settings dialog before engine/model checks and loading finish.
The visible background launch task shows the model and current stage with
indeterminate progress, not a guessed percentage. Closing is not cancellation:
use **Cancel** to stop that launch. A later failure retains its details and
**Review saved model settings** reopens the saved configuration for correction.
A new launch of the same target replaces the previous failed row. When the
engine exits before serving, the failure names its exit status; on Windows a
missing, mismatched or damaged DLL is named as the cause, for example after
security software quarantines one of the engine's files.

Starting an unchanged, previously verified automatic model does not first load
and unload a throwaway verification process. Changed launch options are checked
in the actual serving process too: the proxy becomes ready only after that
process passes model identity, chat and streaming checks. An explicit model
compatibility probe remains a separate verification operation and may load the
model. Changed engine files or model files require fresh model evidence.


## What a connection checks

- Discovery looks at your own processes, their listening ports and limited
  installation metadata. It does not run every executable, import modules or read
  process environments. The process and listener are checked again before
  connecting, and cancelling a check does not skip it on a later retry.
- In an installation folder, files are recognized by their executable-format
  header, never by their names. Files whose header proves they cannot start as a
  program are not listed: Windows DLLs, shared libraries, object files, core
  dumps, Mach-O libraries, Java classes and GPU code objects. On Windows only PE
  programs can be started. Items are listed with proven console programs first,
  then other launchable images (for example GUI programs or a static PIE), then
  items that cannot be started as they are; within each group, files closer to
  the selected folder come first. Folder items are listed before running servers.
- AioLM's own desktop app and headless server (`aiolm`, `aiolm-cli`) are never
  listed, whether running or in a selected folder: they serve AioLM's API, not
  an inference engine. This is the one exclusion made by file name.
- A running server must answer an OpenAI `/v1` model-list request to be
  connected. When a model first starts with any connected engine, it must pass a
  regular chat request and a complete streaming response. This establishes text
  chat and streaming only. It confirms that requests reach the selected model
  name; it is not proof of which weight files
  the server loaded, and it does not certify images, audio, tools or answer
  quality. Each sample allows up to 1024 completion tokens so a reasoning
  model can finish thinking before its visible answer; both samples together
  must finish within 180 seconds.
- A server that was already running is attached through a local proxy owned by
  AioLM. Stopping the connection in AioLM stops the proxy and its requests and
  leaves the original server, and any container it runs in, alone.
- A stopped installation can be started by AioLM only when it has a discoverable
  entry point (or an explicitly declared interpreter) and documented, unambiguous
  arguments for the model, host and port, on the entry point itself or on one
  documented command at most three levels deep. Connecting reads the command's
  help only; the first launch of each model must confirm the model routing and
  that the listener belongs to the process AioLM started.
  The engine has up to 7 minutes to load the model and start serving. If it
  exits first, the error shows the end of the engine's own output.
- AioLM records checksums of the engine's executable, scripts and connection
  data. If those external files change, register the engine again. After an
  AioLM update, read-only inventory and benchmark admission retain valid model
  evidence. The next probe or launch adopts the running app helper after
  rechecking all pinned engine and connection artifacts; it does not require
  removing and registering an unchanged engine again.

Engines that need their own protocol, credentials, ambiguous model IDs or
container creation are not connected automatically. A server already running in
a container can connect like any other local server. AioLM does not install
engines, supply engine-specific flags or manage containers.

Connecting an engine runs a program or sends requests to a local server, so
choose installations you trust.

## Advanced manual registration

**Add inference engine** also offers manual options: choose an executable or
entry point, import a connection settings file supplied with an engine adapter,
or check a complete runtime manifest. The same manifest can be registered from
the CLI:

```text
aiolm-cli runtime register-manifest <manifest.json>
aiolm-cli runtime select <custom.engine-id> <runtime-id>
aiolm-cli runtime probe <custom.engine-id> <runtime-id>
aiolm-cli runtime remove <custom.engine-id> <runtime-id>
```

A running headless server does not hold registration back. Registration runs the manifest's
probe; removing a registration deletes only AioLM's record, never the engine's
files or models.

In the desktop app, choosing a manifest with the native file picker grants its
canonical path for the current app session. A typed path, or another path
without that picker grant, requires native confirmation before registration;
the dialog shows the manifest path and the exact probe and launch programs and
arguments. CLI `runtime register-manifest` does not use this native approval
gate.

Importing an adapter setup recipe also uses the native file picker. The backend
retains the imported recipe and returns `{recipe, token}`; preparation requires
that session token together with the user's input values and owner identifier,
not a replacement recipe supplied by the page. Import the file again after
restarting the app.

### Runtime manifest

A manifest is a JSON file of at most 256 KiB. Unknown fields are rejected.

| Field | Meaning |
| --- | --- |
| `schema_version`, `adapter_version` | Both `1`. |
| `protocol` | `"openai-v1"`. |
| `engine_id` | `custom.` followed by a lowercase letter or digit, then letters, digits, `.`, `_` or `-`; at most 64 characters in total. Built-in engine names cannot be used. |
| `runtime_id`, `display_name` | The installation's ID and display name. An existing registration with the same engine and runtime ID is not overwritten. |
| `platforms` | The `{os, arch}` pairs the build actually runs on: `windows`, `linux` or `macos`, and `x86_64` or `aarch64`. |
| `probe`, `launch` | Each an absolute `program`, an `args` array and optional `env` and absolute `working_directory`. Arguments are passed as given; no shell is used, so do not add quoting. |
| `health_path`, `health_authenticated` | The loopback health endpoint and whether it needs the API key. |
| `model_formats` | Declared formats: `gguf`, `hf-safetensors`, `mlx` or `unknown`. A declaration does not establish that a model works. |
| `public_engine` | Optional public identity object with all six required nullable fields: `name`, `version`, `backend`, `build`, `variant`, `plugin_version`. Labels are at most 256 characters and cannot contain path separators, `:`, `@`, or ASCII control characters. Local IDs and display names are not public identity fallbacks. |
| `compute_ownership` | Optional `direct`, `descendant`, `attached`, or `unknown` declaration about compute, not permission to stop an upstream service. |
| `models` | Optional explicit `{path, name}` model entries to add to the library. AioLM does not scan folders for other files. |
| `artifacts` | Optional absolute paths of scripts, libraries and configuration the engine depends on, at most 256. Their SHA-256 is recorded at registration and checked before every use. |
| `options` | Optional settings shown in AioLM: `key`, `target` (`launch` or `request`), `kind` and optional `flag`, `group` and `runtime_default`. |
| `option_metadata` | Optional facts the engine's help text cannot show, such as which options are secret, their units, ranges and whether they need a restart. Options marked `sensitive` are hidden in previews, CLI output and benchmark records. |

`launch_bindings`, `bridge_command`, `launch_resources` and `command_layout` are
optional fields for wrappers and bridges; adapters that need them document them.

Launch arguments use these placeholders: `{model}`, `{model_alias}`, `{host}`,
`{port}`, `{api_key}`, `{ctx_size}`, `{parallel}` and `{options_json}`.
`{api_key}` is allowed only in `env`. The launch must use the port AioLM assigns.
Your settings cannot override the model, host, port or authentication.

The probe must print a single JSON object to standard output within 30 seconds
and write diagnostics to standard error. Without a model it checks the
installation; with a model it reports whether that model is supported:

```json
{
  "schema_version": 1,
  "engine_id": "custom.example",
  "runtime_id": "build-1",
  "version": "reported-build-version",
  "accelerator": "cpu",
  "model": "",
  "model_supported": false,
  "served_model": "example-model",
  "capabilities": {
    "tasks": [],
    "modalities": {"text": false, "image": false, "audio": false, "video": false},
    "chat": false,
    "tools": false
  }
}
```

When a model is given, `model` must repeat it exactly. `tasks` lists
`generate`, `embed`, `transcription` or `translate`, and `served_model` is the
name the server uses in `/v1/models` and requests. Report only capabilities the
engine actually has. A base model without a chat template can load and still
be unable to chat.

The probe can also supply `public_engine`, `compute_ownership`, and the selected
model's `model_format` (`gguf`, `hf-safetensors`, `mlx`, or `unknown`). A probe's
identity object is authoritative as a whole, including null fields; an explicit
`unknown` ownership overrides the manifest. Missing identity or ownership falls
back to the manifest, then to all-null identity or unknown ownership. A missing
selected-model format stays unknown; the manifest's supported-format inventory
is never used as selected-model evidence. Optional metadata is omitted from
stored legacy manifests and probes when absent.

`capabilities.stream_usage_supported` is an optional boolean declaration of
support for `stream_options.include_usage`; false and missing are distinct.
Automatic core API verification leaves it unknown. Metadata declarations do not
replace streaming or selected-model checks.
Normal chat requests add `stream_options.include_usage` automatically only when
this declaration is true. Unknown or false support leaves that optional field
out, while an explicit user-supplied `stream_options` value takes precedence.
Benchmarks negotiate this optional field on the first actual measurement batch
when the declaration is true or unknown. An explicit
false declaration omits it from the start. Only when every request in that first
batch is rejected with HTTP 400/422 may it be resent once without the field;
subsequent requests omit it and provenance records false. Mixed accepted/rejected
requests fail rather than replaying accepted work. Authentication and other
server failures are not usage fallbacks. No separate usage-check inference or
measured-workload warmup is sent; readiness verification may still infer, and
one unmeasured warm-up with unrelated input and without `stream_options`
precedes the first measured batch.
The standard API cannot guarantee a reset of attached or unknown external caches.


Streaming verification and benchmarks require a blank-line-terminated
`data: [DONE]` SSE event. EOF or an unterminated sentinel is not completion.
LF, CRLF and CR line endings are accepted; a completed event does not require
the server to close its socket.

Direct and descendant compute are owned topology. Their memory scope is the
owned process tree: a process group on Unix or verified job members on Windows,
including compute launched by an owned helper. Attached services and unknown
compute have unavailable memory attribution. An automatic attached proxy reports
attached topology and unknown model format; its own memory is not inference-engine
memory or VRAM. Owned automatic launch helpers report descendant compute, not
their proxy root.

### Creating a manifest for your own llama.cpp build

For a `llama-server` you built yourself, the repository's helper inspects the
build and writes a manifest:

```bash
python3 scripts/runtime-adapters/create_adapter.py create --kind llama.cpp \
  --engine-id custom.local-cpu --runtime-id build-1 \
  --server /absolute/path/to/llama-server \
  --model /absolute/path/to/model.gguf \
  --output /absolute/path/to/new-manifest.json
aiolm-cli runtime register-manifest /absolute/path/to/new-manifest.json
```

The output file must not exist yet. Read the generated manifest and confirm its
platform, program, arguments, artifacts and model before registering. The
helper runs no downloads, installations or inference. After changing the build
or the helper, remove the registration and register again.

### Queue status

AioLM asks a connected engine for `/slots` and `/metrics` as it does any other
engine, and the dashboard shows the queue depth and prompt progress it reports.
When AioLM reaches the engine through its own proxy, the proxy passes on both
endpoints for authenticated requests only. It keeps only the counters of each
slot, never conversation text, and removes known credentials from metrics.

### Limits

A registered engine is used for chat, document search, MCP tools and
the API server to the extent its probe reports. The catalog advertises common
`openai-chat-serving@6` capability regardless of optional usage declarations.
Read-only benchmark admission checks the selected model's actual streaming
text-chat support and configuration without launching or probing controls.
Numerical verification against a CPU reference and portable runtime archives
remain unavailable for external engines. Unknown public identity, model format,
or compute attribution is not replaced with a built-in engine identity.

If a registration is removed or does not match the computer, AioLM keeps the
engine's saved settings and profiles but refuses to launch it; it never falls
back to llama.cpp. Register the engine again to use those settings.
