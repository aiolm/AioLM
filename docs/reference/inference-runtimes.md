# Inference runtimes

AioLM selects an inference engine, an installed runtime instance, a settings profile belonging to that engine, and a compatible local model. Runtime installation and model bindings remain execution choices; portable profiles do not select an installation on another computer.

| Engine | Local platform | Managed server | Model artifacts |
| --- | --- | --- | --- |
| llama.cpp | Existing supported Windows, Linux and macOS backends | llama-server | GGUF weights, with a compatible projector for multimodal models |
| vLLM | Linux | vLLM 0.31.0 | Complete supported Hugging Face safetensors snapshots |
| vLLM · vllm-metal | Apple Silicon macOS 15+, native arm64 Python 3.12 | vLLM 0.30.0 + vllm-metal 0.30.0 | Supported HF/MLX snapshots and a restricted subset of local GGUF weights |
| MLX | Apple Silicon macOS | mlx-vlm 0.7.6 | Complete supported MLX or Hugging Face safetensors snapshots |

Native Windows vLLM and WSL/remote execution are not local runtime targets. The runtime picker explains operating-system availability. Python environments are isolated managed environments or explicitly registered existing interpreters. Registration probes the installed package, accelerator, model registry and available server flags. Removing a registered environment removes AioLM's registration and preserves the external interpreter and its packages.

The engine inventory shows actual installed or registered versions on runtime entries, not a managed-install target beside the engine's server name. Missing runtimes have no installed version. Before installation, the pinned target version appears only on installation buttons for supported platforms and can differ from an existing runtime's actual version; unsupported-platform buttons omit it. Platform requirements, including Metal's minimum macOS and Python versions, remain separate from the engine release versions. Once installation starts, its progress reports the concrete package versions being installed.

When destructive-action confirmations are enabled, runtime removal first names the installation and affected default, profile, model and saved-session selections. Managed removal deletes the app-owned installation; external removal deletes only its registration. Provider runtime selections remain saved but unavailable until reconfigured. Cancelling the dialog removes nothing and restores focus to the invoking action.

llama.cpp release installation, PR installation and portable archive import/export share one runtime operation. Other install and removal actions remain blocked until it finishes or is cancelled; the owning operation keeps its progress and cancellation control. A runtime manager opened elsewhere observes that busy state without preventing you from returning to model settings or closing the observing dialog.

llama.cpp release and prebuilt PR artifact downloads pause rather than discard: cancelling one - or quitting the app mid-transfer - keeps the partial archive and lists it in the download center's paused section with Resume and Discard. Installing the same build again continues the transfer from the exact byte with an HTTP Range request and verifies the completed archive against its published SHA-256, so resumed bytes are never trusted without the same full-file check a fresh download gets; a complete archive left by an interrupted install needs no network at all. A reply that cannot continue at that byte restarts the fetch, and leftover bytes that fail the digest are dropped, never carried into another attempt. Zero-byte transfers and failures during post-download packaging or preflight (after archives have been extracted and deleted) do not leave paused entries behind. A pull-request source-build download has no published digest, so that developer path downloads its archive fresh each time.

The Linux managed vLLM plan installs the pinned PyPI package with its default CUDA dependencies. An AMD GPU does not make that wheel a ROCm build. For ROCm, prepare a compatible environment using the [upstream GPU installation instructions](https://docs.vllm.ai/en/v0.31.0/getting_started/installation/gpu/) and register its interpreter. The wheel, PyTorch, ROCm userspace and system driver must work together; registration and a real model launch establish readiness. AioLM does not install system GPU drivers or silently replace the host's ROCm libraries.

Standard managed vLLM (non-Metal) and mlx-vlm package installation requires compatible binary wheels for the engine and its dependencies (`pip --only-binary=:all:`); it does not fall back to source builds. If a package has no compatible wheel, installation stops and explains that source builds are disabled for safety. Prepare a suitable external environment yourself and register its interpreter if the managed wheel plan does not support your platform. The separate matched-wheel Metal plan is described below.

On supported Macs, choose the existing vLLM engine to use vllm-metal. Its profiles remain vLLM profiles; the selected installation determines Metal compatibility and available options. Managed installation uses the matching official core and plugin wheels in an owned environment. It does not run upstream shell installers or install the generic PyPI vllm-metal package. Registration checks that the Metal platform is active and its native device and extension work. Intel Macs, Rosetta Python, earlier macOS releases and mismatched core/plugin versions cannot become ready Metal runtimes.

## Model selection and profiles

The editor keeps engine selection, the installed runtime selector and profile selection/actions in a fixed context area. Model lists, profile details and execution options scroll separately below it. Profiles can be selected from that area before choosing a primary model. Each option category shows the selected runtime's supported options; a category with no exposed options explains that state. Profile previews show the selected engine's values, with explicit provider request values taking precedence over shared sampling defaults.

The shared model settings dialog selects the engine before presenting its profiles and compatible primary models. Selecting another engine preserves its working execution settings and system prompt while the dialog is open. Each engine has an independent default profile and recent profile selection. Existing profiles and saved sessions without an engine identifier migrate to llama.cpp. Legacy backend/build fields are preserved as migration metadata rather than selecting a runtime when a portable profile is applied.

The model library shows all detected artifacts, their format and compatibility evidence. Its engine filter includes companion GGUF projectors for llama.cpp. Launch selection excludes projector-only artifacts. Embedding-only models can start an embedding session, and supported speech models start a transcription session; chat and text benchmarks require a generation session. Missing files, incomplete downloads and unknown model architectures remain visible in the library and cannot silently become supported launches.

Deleting a library model that the saved settings still select as the model, projector or draft model first shows what changes, even when destructive-action confirmations are off. Confirming clears that selection, turns off speculative decoding whose draft is removed, and only then deletes the files. If the deletion removes nothing, the cleared selection is restored unless it was changed in the meantime. After a successful deletion, the model is also removed from the API model list, from session projectors and draft models, from settings applied to it or naming it as a projector or draft, and from saved profiles that name it as a projector or draft. A saved session whose primary model was deleted keeps it named, shows it as missing and cannot be loaded until another model is chosen. A loaded session or an enabled LoRA adapter that uses the model, and engine options that name a snapshot, still prevent deletion. The CLI keeps refusing to delete selected files.

Each library deletion is recorded in `model-deletion-journal.json` beside `config.json` before any settings change, and the save that clears the selection adds what it changes to that record before it writes the settings. The record is kept until the settings changes it stands for are saved, so quitting at any point is settled the next time the app starts. If no file removal had begun, the cleared selection is restored wherever the settings still hold the cleared value. If removal had begun, the selection stays cleared; once every file is gone (for a snapshot, its manifest), the remaining references are cleaned as after a successful deletion, and a deletion that stopped part way changes nothing more. A record that cannot be read is set aside under a `model-deletion-journal.corrupt-*.json` name and the settings are left unchanged. The CLI does not settle these records.

## Engine presentation across menus

| Surface | Engine context and behavior |
| --- | --- |
| Application header | Displays the live engine/runtime of the session it shows while a model is loaded, and the selected configuration while nothing is loaded. |
| Model library | Starts with all models; its engine filter is independent of execution selection. Snapshot formats, architectures and declared input modalities appear alongside GGUF metadata. |
| Find models | Engine-neutral. Search opens on All formats, which lists every Hugging Face model repository without a tag filter; an optional filter narrows it to GGUF, HF Safetensors or MLX Safetensors whichever engine is configured. Download actions come from the repository's actual file tree: GGUF models/projectors and opt-in loading companions, individual Safetensors weight choices with their required loading files, and a whole data snapshot when root safetensors weights exist. A repository with neither stays searchable with its model card. Browsing and downloading neither edit execution settings nor choose an engine. Setup happens only on an explicit Configure: the downloaded path is applied to the currently configured engine and runtime, and model settings reports compatibility and owns any engine change. |
| Runtime management | Opens on an inventory of all engines rather than a shared engine selector; opening an engine shows that engine's own inventory context. Native backend releases, PR builds and portable archives belong to llama.cpp's inventory; Python installation, registration and portable archives belong to the vLLM or MLX inventory. Operating-system support and readiness remain explicit. Opening management from an editor always returns to the complete engine inventory without saving or discarding its draft. |
| Loaded models, projects and chat | Use the same engine-aware runtime labels. The model library's session list shows each loaded named session's live identity, which takes precedence over an older saved configuration. Chat shows the selected session's runtime in its conversation settings. |
| Benchmark | Reports engine, profile, runtime and the selected engine's options. Python engines do not inherit native GPU layers, cache settings or a CPU-only label from legacy configuration fields. Hardware selected by a Python runtime is reported as runtime-selected rather than inferred from native GPU placement. |
| Failure details | A failed model shows its error and runtime log in the loaded-model list, the application error banner and Chat; a loaded model's log and live engine/runtime identity are in its loaded-model details. |
| API server, MCP and app preferences | Remain shared services and preferences. Their controls apply independently of the selected inference engine. Model/session-specific behavior is resolved through the engine adapter. |

Engine-neutral presentation does not imply identical flags or verification tools. For example, llama.cpp PR builds are a native capability, and Python accelerator/model support is determined by installation probes and model compatibility. Unavailable features retain an explicit explanation rather than a control targeting another engine.

The option editor uses the selected installation's schema and probed flags. Metal constraints also restrict option values: a flag appearing in vLLM's generic help does not prove its implementation supports it. Absent values inherit that engine's defaults. Saved unsupported values remain available to inspect and clear; launch validation also checks them in Rust. Sampling options can be delivered to the next request. Changes to context allocation, parallelism, model/draft/embedding bindings and launch arguments require a restart. Command import and preview use the same schema, and app-owned host, port, model alias and authentication settings cannot be overridden by extra arguments.

### Engine-specific option contracts

The built-in vLLM catalog follows the supported [v0.31.0 sampling validation](https://github.com/vllm-project/vllm/blob/v0.31.0/vllm/sampling_params.py), not an assumption that every sampling value is a probability:

| vLLM setting | Supported values |
| --- | --- |
| Temperature | `0–2`, including values above `1`. |
| Top-p | Greater than `0` and at most `1`. |
| Repetition penalty | Strictly positive; `0` is not a disable value. |
| GPU memory utilization | Greater than `0` and at most `1`, including fractions below `0.01`; the existing `0.92` default is unchanged. |
| Maximum LoRA rank | `1`, `8`, `16`, `32`, `64`, `128`, `256`, `320`, or `512`. |
| Maximum model length | `-1` auto-fits context to available GPU memory; positive integers set an explicit length. `0` is rejected. |

GPU utilization, rank choices and automatic context follow the pinned [cache](https://github.com/vllm-project/vllm/blob/v0.31.0/vllm/config/cache.py), [LoRA](https://github.com/vllm-project/vllm/blob/v0.31.0/vllm/config/lora.py), and [model](https://github.com/vllm-project/vllm/blob/v0.31.0/vllm/config/model.py) configurations. Automatic context is displayed as runtime-owned and does not become a negative chat token budget.

The numeric context editor accepts `-1` for automatic fitting or a positive integer for an explicit length. Text spellings such as `auto` and unit-suffixed lengths are not accepted by this numeric control; use `-1` or the expanded integer instead.

Effective schemas carry optional exclusive endpoints, numeric choices and `sentinel_values`. Missing flags retain the existing inclusive range contract. Guided editing, command/benchmark import and native validation share these facts; discovered runtime metadata retains its existing precedence. Unsupported saved choices remain visibly saved values, not apparent inherited defaults.

Engine semantics are not copied across providers: [MLX-VLM v0.7.6](https://github.com/Blaizzy/mlx-vlm/blob/v0.7.6/mlx_vlm/sample_utils.py) intentionally treats repetition penalty `0` as disabled, so the vLLM-only positive constraint is not applied to MLX.

Changing the runtime retains the saved model path for correction and checks it against the newly selected installation before enabling launch. Replacement launch validates the new configuration before unloading the current model. Python interpreters are probed again at launch, so a registration record does not establish that the environment still has the same packages or accelerator. Project and session summaries display the selected engine installation rather than a leftover llama.cpp backend/build.

Metal launches currently bind one local device. Its KV dtype choices are `auto`, `float16` and `bfloat16`; an explicit KV dtype must match an explicit model dtype. Quantization overrides must match the checkpoint's supported loader method. Text safetensors generation can use PEFT LoRA, and validated local draft, MTP or ngram settings can use speculative decoding. LoRA and speculative decoding cannot be combined. Pooling, native image and GGUF LoRA combinations, distributed topology and arbitrary loader overrides have no app binding in this version.

### Conditional option visibility (vLLM and MLX)

For vLLM and MLX-VLM, dependency rules are evaluated strictly against the active runtime's exposed schema, probed `--help` flags and saved overrides (`provider_options`), and never execute for custom/external providers or runtimes lacking the referenced parent flag:

- **vLLM:**
  - **LoRA sizing (Tier 1):** When `--enable-lora` is in the active schema, its effective value (saved option or runtime default) is not `true`, `lora_adapters` is empty, and `extra_args` does not pass `--enable-lora`, `max_loras` and `max_lora_rank` collapse unless they hold a saved override or validation issue (because AioLM auto-injects `--enable-lora` whenever `lora_adapters` is non-empty).
  - **Pooling runner (Tier 2 hint):** When `--runner` is in the schema and effectively set to `pooling`, request sampling parameters and generation-only flags (`--speculative-config`, `--reasoning-parser`, `--enable-auto-tool-choice`, `--tool-call-parser`, `--generation-config`) remain editable and show a 1-line note that generation options typically do not apply in pooling mode.
- **MLX-VLM:**
  - **KV quantization (Tier 1):** When `--kv-bits` is in the schema and `--kv-bits` (plus split keys `kv_key_bits`/`kv_value_bits` if exposed by that runtime) are all unset, `--kv-quant-scheme`, `--kv-group-size` and `--quantized-kv-start` collapse unless overridden or carrying an issue.
  - **Quantization & scheme hints (Tier 2):** When KV quantization is active, `--max-kv-size` notes that current MLX-VLM builds may ignore rotating KV size limits (depending on version and `MAX_KV_SIZE` environment usage), and `--kv-group-size` notes when `kv_quant_scheme` is `turboquant` or `--kv-bits` is fractional that group size applies only to `uniform` quantization.
  - **Speculative & thinking hints (Tier 2):** When `--draft-model` is supported and empty, `--draft-kind` and `--draft-block-size` carry a note that they apply with a draft model (unless using built-in MTP heads). When `--enable-thinking` is in the schema and not `true`, `--thinking-budget` notes that it still applies if per-request thinking is enabled.
- **Search and toggle access:** Searching inside a runtime's schema form reveals matching collapsed Tier 1 options in an editable state with their inactive hint. Without a search query, both the schema form and legacy catalog grid display a **Show inactive options** toggle whenever any inactive options are hidden.

## Complete model snapshots

Discovery can download GGUF files or complete Safetensors model bundles for Python engines. Downloads and resumes run beside loaded models; serving sessions keep running while bytes arrive. The library's **Update** action replaces installed files, so it requires every session to be stopped first. Choosing an HF/MLX weight file downloads that model's weights with its config, tokenizer/processor and associated loading assets, excluding other model folders and alternative weight variants. A single `model.safetensors` contains weights, not the self-contained model configuration and tokenizer that a typical GGUF contains. Standard split Safetensors files appear as one choice with their combined weight size and part count; every required shard and applicable index dependency must be present.

A snapshot is pinned to an immutable Hugging Face commit. Download progress includes loading assets as well as weights and resumes verified completed files. New or incomplete snapshots keep an incomplete manifest until the entire bundle is verified. Re-verifying an already complete, matching snapshot preserves its ready state if cancelled; missing, corrupt or invalid loading files mark it incomplete before transfer or staging changes. Python/pickle payloads and remote model code are not downloaded for execution.

Standard split GGUF files such as `model-00001-of-00033.gguf` appear as one download choice with their combined size and part count. One operation resolves every part from the same immutable revision, reports combined progress and returns the first shard as the launch entrypoint. Cancellation preserves completed files for retry; incomplete repository shard sets are rejected before transfer. The physical GGUF parts remain separate for loaders that support split models.

Selected weights are installed into their own stable model directory, separate from other selections and whole-repository snapshots. Nested loading files are placed at the model directory root, and independent HF/MLX weights can use the loader filename `model.safetensors`; manifests retain the original repository paths for verification and updates. Upstream configuration and index contents are not rewritten. Indexed groups with unsupported loader filename bindings are rejected rather than reported ready. The existing whole-model action remains available for repositories with root Safetensors weights.

Renaming is not format conversion. When selected weights require filename normalization, bounded tensor-header ranges at the pinned revision distinguish native Mistral/Llama namespaces from HF/MLX tensors. A server that ignores Range is rejected instead of consuming a whole weight just to inspect its header. Native bundles retain their original weight names and loading assets and may finish as valid archives with `format=unknown`; built-in HF/MLX compatibility rejects them with a conversion-required explanation. Conversion must account for tensor names, q/k RoPE layout and configuration. Existing renamed native selections are classified read-only, without rewriting files. A filename such as `consolidated.safetensors` or the presence of `params.json` alone does not disqualify genuine HF/MLX weights.

Loader contracts: [pinned MLX Llama implementation](https://github.com/ml-explore/mlx-lm/blob/9e6acca691e64d6d8bb808c328fcdea459099cca/mlx_lm/models/llama.py) and [Hugging Face Mistral conversion](https://github.com/huggingface/transformers/blob/main/src/transformers/models/mistral/convert_mistral_weights_to_hf.py).

Selected bundle labels include the repository-relative weight or shard-group name, for example `variants · 4bit/model.safetensors`, so alternatives from one repository remain distinguishable. Whole-snapshot naming keeps its existing policy. Name-only resolution reads naming metadata rather than weight headers; it does not change model paths, saved selections or benchmark identities.

Selections resolved through the same Safetensors index share one bundle identity, even when the shard names are nonstandard. Choosing another member reuses that installation; older selected installs retain their existing directory during retry and update. Installation marks use the exact original weight members, not a filename prefix. Tokenizer and vocabulary JSON are validated as bounded loading assets up to 128 MiB, separately from the tighter configuration and index limits.

Download completion actions belong to the repository and destination that produced them. Starting another search, selecting another repository or changing format clears previous actions; changing the destination hides results from the old folder immediately. A transfer still completes and refreshes the model catalog if you browse elsewhere. **Configure and run** uses the engine and runtime selected when you press it, not those selected when the download began. Until a positive transfer total is reported, progress is indeterminate and shows only received bytes rather than an invented percentage or zero-byte total.

Discovery opens on Trending with All formats; Most downloads, Most likes and Recently updated remain selectable. One read of the selected repository tree supplies GGUF files, selectable Safetensors weights across folders and whether a whole root snapshot can be offered. Tags and the configured engine never establish download availability or execution compatibility. The planner validates the chosen model's loading files before writing weights, and setup checks engine compatibility separately. Complete and interrupted installs are matched to their selected weight entrypoint, repository and destination; a partial selected model does not mark another choice or the whole-repository action incomplete. Cancellation refreshes these marks so retained files can be retried.

For vLLM GGUF downloads, an optional companion checkbox appears when the same repository publishes config and tokenizer assets. These assets and the selected GGUF use the same immutable revision, and the downloaded config's architecture must match the weights. Initial downloads verify existing files and never replace them; the companion option also permits retrying a transfer whose GGUF already exists. Use the library's separate **Update** action to replace changed files. A GGUF downloaded without these assets remains a library file until its loading prerequisites are supplied. Neither companion availability nor successful download establishes Metal tensor compatibility. Separate base-model repositories are not downloaded automatically.

App-owned snapshots have a manifest identifying their downloaded files. Deletion removes only files owned by that manifest and retains other user files. A snapshot selected as the model or a companion is released as described above in the library, and refused by the CLI. External snapshot directories are preserved. A local snapshot fingerprint namespaces embedding caches so changing weights/config/tokenizer data invalidates their previous cache identity; it is not a claimed full weight-file SHA256.

Library updates compare the selected model's tracked files with one immutable upstream revision. Unchanged files stay at their existing paths without copying or downloading them; only changed and new files are transferred, and removed tracked files are retired. Selected bundles retain their original weight selection and remote/local file bindings: updating one does not install another quantization or expand it into a whole-repository snapshot. This is file-level reuse, not binary/block patching: a changed single GGUF file is downloaded in full, while unchanged shards remain untouched. A README-only repository commit does not produce an update button.

Updates require an app-owned snapshot manifest, a GGUF update sidecar, or valid stamped provenance from an older GGUF download. External models and shared Hugging Face cache directories are not modified. Older GGUF receipts prove only the files they stamped, not neighboring tokenizer files. Ambiguous upstream GGUF renames or shard-set renames are refused instead of choosing another quantization.

Availability checks use recorded content identities where available. Applying an update verifies old files and staged replacements with published SHA256 or Git blob SHA1 identities, validates loading metadata, and rechecks the baseline before commit. Local edits, untracked-file collisions and symbolic links block replacement. Cancellation or transfer/checksum failure before commit leaves the installed model unchanged. Commit errors attempt rollback; if rollback cannot complete, the error identifies retained backups. The multi-file commit is not power-loss atomic. Snapshot folders and model settings retain their original paths while the ownership manifest advances to the new revision.

Metal GGUF loading requires one unsharded local file with dense `qwen2`, `qwen3` or `llama` architecture, matching adjacent HF config and a local tokenizer. Every tensor descriptor must use F32, F16, BF16, Q4_0, Q4_1 or Q8_0. K-quants, fused QKV, MoE, SSM and vision tensors are refused; the header's general file type alone cannot establish compatibility. Managed Metal environments include the optional GGUF dependency. The native loader still validates tensor shapes and parameter correspondence before inference.

## Multimodal chat and document retrieval

Image, audio and video inputs are enabled by the intersection of model metadata, the installed engine's model registry and the supported request protocol. Choosing an engine does not give a text-only model vision or audio capability. llama.cpp projector bindings remain specific to llama.cpp; Python models use their tokenizer/processor assets and engine-specific loading requirements.

For the pinned Metal release, image chat is limited to installed Qwen3-VL, Qwen3.5 and PaddleOCR-VL adapter paths. Gemma4 and Qwen3.5 FP8 conditional wrappers use their text backbones. Audio and video chat remain unavailable; speech transcription support does not establish audio-chat support. Unsupported inputs are rejected explicitly.

Metal Whisper and Qwen3-ASR checkpoints use dedicated speech sessions. Whisper serves `/v1/audio/transcriptions` and `/v1/audio/translations`; Qwen3-ASR serves transcription only. The installed STT registry and dependencies determine readiness. Managed Metal environments include `gguf,stt` extras. Non-WAV speech input requires locally installed ffmpeg. The public API accepts multipart audio, retains the binary file, and maps the public model alias to the selected session; an ordinary chat or embedding session cannot receive a transcription request.

The chat panel offers explicit local media preprocessing. Select a running transcription session to convert an audio attachment into labeled text for the answering model. Opt in to sampled video frames when that model supports images; extraction uses local ffmpeg with bounded frame count, file size, time and cancellation. Frames do not include the video's audio track. The original attachment reference and exact prepared transcript or image references remain in history and are reused on replay and retry. The answering runtime stays selected throughout preparation. The app does not install ffmpeg, download a speech model, or silently switch engines for this flow.

Attachments are copied to immutable app-owned media storage and saved in local chat history by reference. Requests resolve those references for the selected engine; unsupported media produces an actionable error instead of dropping the attachment. The native media store limits each file to 64 MiB, and message validation limits the number and total decoded size of media parts. MLX video uses an app-owned local file because its server does not accept video data URIs. The Anthropic wire adapter reports inputs it cannot represent; the OpenAI-compatible endpoint remains available for supported multimodal requests.

Document search prefers the answering session's embedding model. Conversation settings can explicitly select another running embedding session or keyword search. When several other embedding sessions are available, automatic selection avoids an arbitrary target. The request captures its embedding model, namespace and authentication at turn start, preserving them through retries and tool follow-ups.

When vLLM's profile declares a context limit, chat trims history against that limit and bounds an explicitly configured response token count by the estimated remaining space for that request. The saved profile is unchanged. Token estimates do not replace the engine's exact tokenizer validation; an inherited or unknown context limit is not presented as a measured allocation.

### Optional compatibility wheels

For advanced users, `scripts/provider-compatibility/build_wheel.py` rebuilds an exact upstream vLLM `0.30.0+cpu` or mlx-vlm `0.7.6` wheel with small media-handling corrections, producing `0.30.0+cpu.aiolm.media1` or `0.7.6+aiolm.media14`. It checks the input wheel's SHA-256 and expected source, refuses signed wheels, keeps license files and never overwrites existing output:

```sh
python3 scripts/provider-compatibility/build_wheel.py --provider mlx-vlm \
  --wheel <upstream-wheel> --source-sha256 <expected-sha256> \
  --output-directory <new-directory>
```

Install the result with `--no-deps` into a new Python environment that already has the same dependencies, register that interpreter in AioLM and use it with a separate profile. Managed installations and existing profiles are not changed.

The mlx-vlm compatibility wheel adds two opt-in Gemma3n audio options. Add them to that profile's additional server arguments under **Advanced**:

```json
["--gemma3n-audio-padding", "encoded-left", "--gemma3n-audio-dither"]
```

`--gemma3n-audio-padding encoded-left` places unused audio padding before the recording's features instead of after them; the default, `model`, keeps upstream behavior. `--gemma3n-audio-dither` adds a small, reproducible input dither, is off by default and requires `encoded-left`. Clips longer than 30 seconds are rejected with HTTP 400. These options exist only in the compatibility wheel and do not guarantee transcription accuracy.

## Benchmarks and verification

AioLM is a GUI adapter, not an inference engine. Cold Prompt benchmarks (`openai-chat-serving@5`) use the same capped streaming chat workload for built-in, registered and automatic connections. They never force generation. Each point/request gets a unique input prefix derived from a fresh run nonce; the model is not reloaded per point. Optional `stream_options.include_usage=true` is negotiated on the first measured batch. An all-HTTP-400/422 rejection may be resent once without it; mixed acceptance/rejection fails. Provenance records the effective usage request and actual input hashes. Platform, text-chat and model requirements still apply. Launch settings, context, capacity, cache and thinking settings are unchanged. Input sizes are exact UTF-8 bytes including the unique prefix. New runs request at most 128 output tokens, one sample per point and at most 8 concurrent requests.

No measured-workload warmup or separate usage-check inference is sent. Loading
and normal readiness verification are excluded; readiness may itself infer with
unrelated inputs. Attached engines remain supported. This measures fresh prompts,
not cold startup or independently verified zero cache state.

First output, batch end-to-end duration and output bytes are client-observed. Early completion, zero-byte completed output and absent or invalid usage reports are valid results. Per-request prompt processing, generation speed and time per output token require reported token usage; unavailable counters remain null and are never estimated from caps or bytes. Total token throughput and output byte throughput use batch E2E. This is not independent tokenization or a verified engine/hardware ranking. Memory is reported only for owned compute; an attached upstream's proxy RSS is not engine memory. See [benchmarks](benchmarks.md) for all nine metrics, execution budgets and cancellation.

Executable checks run automatically during installation, registration, import, settings inspection and launch validation. Installed llama.cpp builds no longer expose a manual **Check** button or capabilities card; CLI `runtime probe` and external connection candidate checks remain available. Numerical comparison of a model against a CPU reference is not offered in the app or the public CLI. Launches do not run an automatic GPU canary check; for both llama.cpp and Python engines, stored deep verification failures block matching launches unless overridden.

Engine behavior follows [vLLM 0.31.0 source](https://github.com/vllm-project/vllm/tree/v0.31.0), [vllm-metal 0.30.0 source](https://github.com/vllm-project/vllm-metal/tree/v0.30.0) and [mlx-vlm 0.7.6 source](https://github.com/Blaizzy/mlx-vlm/tree/v0.7.6). Available flags and model registries are probed again for registered installations. Metal compatibility uses its loader's model types and task support rather than vLLM's broader architecture registry. The image URL adapter follows the [Anthropic Messages image source format](https://platform.claude.com/docs/en/claude_api_primer).

Shared benchmark records use public schema4 for every engine, with nullable runtime identity, engine-neutral model format and typed public launch/request settings. Unknown identity, format or optional counters remain unknown rather than being inferred from local IDs or another engine. Model source repository/revision is provenance, not proof of weight contents. Pre-cutover journals remain untouched on disk but are hidden from history. Local interpreter, model, adapter and draft paths are never shared. See [benchmark history and sharing](benchmark-sharing.md).

Standard vLLM inference needs a supported Linux accelerator environment; vllm-metal and MLX inference need a supported Apple Silicon Mac. Windows cannot run these engines locally.

## Portable runtime archives

Runtime archive import/export supports llama.cpp binaries and Python engine wheel bundles. Python exports capture the exact installed dependency closure, platform/ABI and wheel hashes; imports create a new isolated environment using local wheels only, then run the normal readiness probe. They require a compatible base interpreter on the destination. The virtual environment itself is not relocated. Metal bundles preserve matched core/plugin wheels and the pinned pure-Python mlx-lm revision. Unrelated packages, credentials, interpreter paths and model files are excluded. Source or editable installs other than that pinned mlx-lm are refused with an explanation. Export may download missing wheels; import is offline and cancellable. Existing export files are preserved.

Use Runtime settings or `aiolm-cli runtime export <vllm|mlx-vlm> <runtime-id> <new.zip>` and `aiolm-cli runtime import <bundle.zip>`. Stop running headless sessions before either CLI operation.

## llama.cpp PR builds

Runtime management can install a llama.cpp pull request by number or URL. A prebuilt PR artifact needs only a compatible GPU driver for GPU backends. Building a PR from source on your computer needs CMake and a C/C++ toolchain, plus the SDK for the selected backend: the CUDA Toolkit for `cuda`, the Vulkan SDK for `vulkan`, or the HIP SDK with `hipcc` for `rocm`. SYCL and OpenVINO source builds are refused. The build compiles third-party code as your user; review the provenance AioLM shows before confirming. See [Security](../SECURITY.md#building-a-pr-from-source).
