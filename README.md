# AioLM

> **Language:** [English](README.md) | [한국어](docs/guides/overview.ko.md) | [日本語](docs/guides/overview.ja.md) | [中文](docs/guides/overview.zh.md)

[Documentation](docs/README.md) — installation, usage guides and reference. The documentation describes the current source; a published release may not include the latest changes yet.

AioLM (All-in-One LM) is a desktop GUI adapter for Windows, macOS and Linux, not an inference engine. It finds, runs and compares local language models through llama.cpp, vLLM on Linux or Apple Silicon macOS (via vllm-metal), MLX on Apple Silicon macOS, and other connected engines serving an OpenAI-compatible API. See [inference runtimes](docs/reference/inference-runtimes.md) for platform and model-format details.

Cold Prompt benchmarks (`openai-chat-serving@6`) use the same capped streaming chat workload for every connected engine. A fresh run nonce and distinct point/request prefixes prevent reuse of measured inputs without reloading the model for each point. Model loading and normal readiness are excluded; no measured-workload warmup is sent, and one unmeasured warm-up with unrelated input at the largest selected size precedes the first point. Each input/concurrency point is measured once with at most 128 output tokens; early completion is valid. Optional token usage is negotiated on the first measured batch, and unreported counters remain unknown rather than zero. Defaults are 1024/4096 input UTF-8 bytes and concurrency 1/2, with 1/2/4/8 available. Launch settings and context are preserved. Results expose nine metrics, including per-request prompt processing, generation speed and time per output token when usage is reported, plus combined prompt processing and generation speeds measured while every request generates; per-request values are the combined values divided by concurrency. Pre-cutover journals remain on disk but are hidden from history. See [benchmarks](docs/reference/benchmarks.md) for formulas, input hashes, usage fallback and cache limitations.

## Features

- Hugging Face model search across all repository formats, sorted by Trending by default, with optional GGUF, safetensors and MLX filters
- In-app GGUF and HF/MLX safetensors downloads, with per-model weight selection, required loading files, a local model library and safe deletion
- Managed llama.cpp runtimes (CPU/Vulkan/ROCm/CUDA/SYCL/OpenVINO), portable runtime archives and llama.cpp PR builds with provenance review
- Settings profiles per engine, resource estimates before loading, and multimodal inputs where the model and engine support them
- A real-time Monitor of generation and prompt processing speeds, event logs and engine output, with a status panel on every screen for GPU, VRAM, CPU and RAM use and the loaded models ([Monitor and live telemetry](docs/reference/dashboard.md))
- Several models loaded at once, each started, stopped and configured from the status panel, Chat and the saved sessions
- A command palette (Ctrl+K, or ⌘K on macOS) to reach any screen, setting, conversation, model or engine
- Streaming chat with local conversations, document search and MCP tools
- Automatic chat titles: a short model-generated title after the first reply, on by default, switched off in **Settings → Chat**, and regenerable from a conversation's menus ([Chat titles](docs/reference/chat-projects.md#automatic-chat-titles))
- Personal AGENTS.md instructions and local skills, edited in **Settings → Personalization**
- Project folders for chat: a folder's own AGENTS.md and skills once trusted, undo for a reply's file changes, and automatic summaries of long conversations ([Chat projects](docs/reference/chat-projects.md))
- A local API server for OpenAI- and Anthropic-compatible clients
- Serving benchmarks with history, exports and optional public sharing
- Automatic connection of other local inference engines
- Update notification at startup and verified installer updates from Settings
- A headless CLI

Search shows every repository. In-app downloads support GGUF files and complete HF/MLX safetensors model bundles: choose a weight file to include its required config, tokenizer and split parts without installing other weight variants. Whole-repository data snapshots remain available for repositories with root safetensors weights. Other formats stay visible with their model card; an external engine may still be able to run them. Search results do not select or favor an inference engine.

Downloads show their rate and time left and can be paused. Paused, failed or app-interrupted transfers appear under **Models → Find → Paused downloads**. **Resume** keeps the original repository revision and verifies the complete file against its published digest; files without a digest restart rather than appending unverified bytes.

Discarding a pending download removes its staged partials, including companion-file partials, but keeps completed files. Inference engines can be installed while a model downloads, and loaded models keep serving: downloads and resumes never require unloading. The library's **Update** action is the exception - it replaces installed files, so it waits until every session is stopped. Closing the window hides AioLM in the system tray by default, and **Settings → Server** can also start AioLM minimized to the system tray when you sign in.

Loading a model makes it available to internal chat. To use loaded models from other applications, start the server under **Connections → API server** and copy its URL, key and model ID. See [API server and model lifecycle](docs/guides/local-api.md).

To connect another engine, open **Engines → Add inference engine → Find automatically**, choose a model and **Connect**. AioLM registers the engine only after a real chat and streaming check. See [external engine connections](docs/reference/automatic-engine-connections.md).

## Workspace

The header menu leads to every screen. Screens that belong together are sections of one page, chosen beside its title:

| Menu | Sections |
| --- | --- |
| Monitor | Speeds and logs |
| Chat | Conversations, opened from the conversation title |
| Models | My models, Find, Saved sessions |
| Engines | Inference engines and runtimes |
| Benchmark | Measurements and history |
| Connections | API server, MCP servers |
| Settings | App preferences |

The status panel on the right stays the same on every screen; its button, or **Ctrl+B** (**⌘B** on macOS), folds it to the four graphs and the request counts. In a narrow window the menu and the status panel open over the page from the header. Pages with several sections, and the lists they choose from such as engines, MCP servers and past benchmark results, keep them in a column on the left; where there is no room for it, the sections move above the page. Open panels keep their drafts when changing screens, theme, density or fonts.

**Monitor** opens first. It lists each model's generation speed, prompt processing speed and time to first token beside their averages, and shows the event log or the selected engine's process output below. While no model is loaded, the same place offers a model, runtime and profile to load. The status panel draws GPU, VRAM, CPU and RAM use over the last two minutes, and lists the loaded models with what each is doing. Nothing is sampled while the window is minimized or hidden. See [Monitor and live telemetry](docs/reference/dashboard.md) for what each value means and which sensors each platform reports.

Press **Ctrl+K** (**⌘K** on macOS) or use the header's search button to search screens, quick actions, settings, conversations, installed models, inference engines, MCP servers, profiles and sessions, or to load a saved session with the engine, runtime and settings it was saved with. Spaces in the query are ignored, so "newchat" finds "New chat"; arrow keys move, Enter runs and Esc closes. Sessions with the same name, saved execution definition and profile settings appear once; different names or settings remain separate. **Ctrl+,** opens Settings, **Ctrl+B** shows or hides the status panel and **Ctrl+N** starts a new chat in Chat.

Maximized windows expand the chat canvas and workspaces instead of retaining a narrow fixed-width layout. Settings, API panels and model options use multiple columns when space permits, with each option's name, description and input kept together. Model settings adapt to the window's width and height; narrower windows reduce the column count, and shorter windows scroll the content while keeping footer actions available.

Light and dark themes share one palette: white or near-black pages, pale blue fills for fields and secondary buttons, and one blue for the main action. Blue, green, orange and pink mark GPU, VRAM, CPU and RAM in the graphs, and the sailboat logo takes the first three. Keyboard focus and success, warning and error states remain distinct.

Conversations stay listed beside the chat, where you switch, search and manage them; in a narrow window, click the conversation title to open the list. The model that answers is chosen in the message box, and **Conversation settings** opens beside the title.

A long text paste at the edge of the composer collapses the input to a bounded height;
**Expand** restores the full draft for editing. Pasting in the middle of a sentence,
IME composition and image pasting keep their existing behavior.

The status panel lists the default session and every other loaded, loading or failed session. Each row unloads or retries its model; select the row for the session's engine, address and settings. **Unload all** is in the menu beside the list's title. **Load model** loads another model beside them. Unloading is refused while a session is still answering requests from another application. The model picker in the message box chooses the session that answers that conversation; choosing a worker does not change the default target. Retrieval and audio/video preprocessing are in **Conversation settings**. Attachments and selected tools/skills appear above the input, with attachment/tool/skill controls and Send/Stop below it.

Loading a saved answering session can be cancelled directly from Chat, the status panel or the model library. Cancellation is reported as **Cancelled**, not a failed request. Selected MCP tools show **Not loaded** or **Unavailable** until discovered; their loading/removal controls stay beside the selection, while detailed guidance stays in the MCP tools panel.

Model settings use **Choose runtime → Choose profile → Adjust options**. Downloading or previewing a model does not start it; saving a profile and starting execution remain separate actions.

Theme and font controls are in **Settings → Appearance**; density is in **General**. Compact density reduces row spacing and control padding without shrinking touch targets. Personalization separates instruction-file application from the file being edited. Benchmark input-size and concurrency rows summarize the selected values; technical environment details and advanced request options start collapsed. History and copy stay in the result toolbar, while **Export and manage** contains export, profile creation and deletion.

## Install

**Windows:** download the x64 setup EXE (or MSI) and `checksums.txt` from the same [release](https://github.com/aiolm/AioLM/releases/latest). In PowerShell, calculate the installer's SHA-256:

```powershell
Get-FileHash .\AioLM_*_x64-setup.exe -Algorithm SHA256
```

For MSI, use `.\AioLM_*_x64_en-US.msi`. Compare the result with the matching entry in `checksums.txt`; only then open the installer. Alternatively, use this convenience one-liner (it runs the downloaded script without first verifying that script):

```powershell
powershell -ExecutionPolicy Bypass -Command "irm https://github.com/aiolm/AioLM/releases/latest/download/install.ps1 | iex"
```

**macOS 13.3 or later:** download the Apple silicon `AioLM_<version>_aarch64.dmg` or Intel `AioLM_<version>_x64.dmg` and `checksums.txt` from the same release. Calculate its SHA-256:

```bash
shasum -a 256 ./AioLM_*.dmg
```

Compare with the matching entry in `checksums.txt`; only then open the DMG and drag AioLM to Applications. Alternatively, use this convenience one-liner (it runs the downloaded script without first verifying that script):

```bash
curl -fsSL https://github.com/aiolm/AioLM/releases/latest/download/install.sh | bash
```

Linux (Ubuntu 24.04 or later, x86_64): download the DEB or AppImage from [GitHub Releases](https://github.com/aiolm/AioLM/releases) and follow the [Linux instructions](docs/guides/install.md#linux).

Installers are unsigned; macOS builds are ad-hoc signed but not notarized. Each release includes SHA-256 checksums. The [installation guide](docs/guides/install.md) covers verification, first launch, updates, uninstalling and [building from source](docs/guides/install.md#build-from-source). See also the [CLI guide](docs/guides/cli.md) and [data folder and migration](docs/reference/migration.md).

## Development validation

Use the Node, npm and Rust versions pinned in the repository; see [build requirements](docs/guides/install.md#requirements).

- `npm test` runs contract and tooling checks, followed by the full Vitest coverage suite.
- `npm run test:coverage` also works without prebuilt benchmark contracts: it builds the workspace package before running coverage. `test:coverage:run` is the shared internal execution step and requires that preparation.
- Vitest discovers TypeScript unit suites in `src/**/*.test.{ts,tsx}` and `tests/**/*.test.ts`, including the pure-module contracts in `tests/direct/`. New suites need no script registration. `npm run test:i18n` runs the translation contract suite alone.
- `npm run test:changed` runs only the Vitest suites related to uncommitted changes. Append a Git reference to include commits, for example `npm run test:changed -- HEAD~1`. A change to `package.json` or the Vite/Vitest configuration runs every suite. A suite that reads a changed fixture or snapshot through the file system instead of importing it is not detected; run `npm run test:ui` when such a file changes.
- `npm run test:layout` opens the built frontend (`npm run build` first) in an installed Chrome with a synthetic native side, and presses controls at the positions where they are drawn, in every window frame and at narrow sizes. Component tests click elements directly, so only this check notices a control that another layer covers. Set `CHROME_PATH` when Chrome is not in its usual place.
- `npm run typecheck` checks application, TypeScript tooling/tests, and all `scripts/**/*.mjs` with strict `allowJs`/`checkJs` checking. `npm run lint` applies type-aware TypeScript recommendations to application and test sources, including promise safety and unnecessary-assertion checks; `require-await` is omitted because async test doubles intentionally preserve promise-returning APIs. For UI changes, also run `npm run test:ui` and `npm run test:i18n`, then `npm run build` for the frontend. Native behavior tests run with `cargo test --locked --manifest-path src-tauri/Cargo.toml --all-targets --all-features`.
- `npm run package:tauri` builds both production executables before creating host installers. macOS bundling enables verbose helper diagnostics so DMG failures include the underlying disk-image tool output. Because hosted macOS runners intermittently report `hdiutil` "Resource busy", a macOS bundle step that fails with that error runs again after its partial disk images are removed, up to three attempts in total; any other bundle failure stops at once.

Vitest coverage includes frontend sources exercised by both DOM and pure-module suites. Source-text CSS/JSX assertions are not layout evidence; use an actual rendered application to evaluate layout.

Local native UI checks must isolate both application data and webview storage. Use a disposable `HOME`/`AIOLM_HOME` and a smoke-only window override with `incognito: true`; changing `HOME` alone does not isolate macOS WKWebView storage. Verify that preferences and conversations are fresh before seeding synthetic fixtures, and never run a smoke against a production webview profile.

Desktop window chrome uses one theme-aware title strip above startup, setup and the workspace. macOS retains its native traffic lights over the strip; Windows/Linux draw caption buttons only when native frame removal succeeds. The strip stays interactive inside modal settings, nested confirmations and the navigation drawer, with space reserved above their content. The frame follows Light, Dark and System without pinning System to the last resolved color; Linux delegates System to the desktop portal and GTK session policy. Closing still follows the native close request and close-to-tray setting. Browser previews do not display window controls.

The keyboard **Skip to content** link starts below the title strip so it does not cover native window controls.

## Security and privacy

See [Security](docs/SECURITY.md) and [Privacy](docs/policies/privacy.md).

## License

MIT — see [LICENSE](LICENSE). Third-party notices, including llama.cpp runtimes and the Linux AppImage runtime, are in [NOTICE](NOTICE).
