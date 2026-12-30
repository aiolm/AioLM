# llama-server options

GPU layers use an explicit **app default of 99**, shared by the display, reset, new configuration, server launch and benchmark launch. Context size uses the existing **app default of 4096** for the display, reset, new configuration and server launch. Both values are labeled as app defaults; newer llama.cpp builds describe their own upstream GPU behavior as `auto` and context default as `0`. Other inherited settings continue to use the selected runtime's defaults. CPU thread/slot controls represent automatic counts as `0`; manually setting context size to `0` still uses the model's context.

**Reset to default** restores an option's default in the working draft; saving the profile makes the change permanent, and discarding the draft keeps the saved value. A reset option shows the selected runtime's default (or its documented reference), including in configurations saved by older app versions. Resetting raw aliases also clears their dedicated-field mirrors. An editable catalog argument is initialized from its known scalar default.

Numeric draft GPU defaults remain numeric when stored in the string-valued draft control. Reasoning preservation follows each runtime's reported policy: `enabled` → `on`, `disabled` → `off`, or template-dependent → `auto`. Genuine automatic defaults include an explanation rather than an invented fixed number.

Each setting uses its primary llama.cpp CLI option, or the real JSON key for request-only settings, as its main title with the translated meaning secondary. The title's hover description retains the full CLI signature and aliases and any mapped request JSON key. The upstream default remains visible while a custom value is edited. Defaults from the selected executable's help take precedence. Model-dependent defaults and sentinel explanations are preserved; a missing default is explicitly marked as unspecified instead of substituting an old form value. Reference-only defaults are labeled and linked to their source. Request-only settings do not invent CLI flags. The catalog shows defaults even when an entry is collapsed.

The request-only defaults for `n_probs`, `min_keep`, `t_max_predict_ms` and `id_slot` are checked against the pinned upstream source linked in the UI. The prediction time limit's reference default is `-1`; both `-1` and `0` disable the limit. Deprecated memory switches show the default of `--load-mode` when the runtime delegates to it.

Open **Model settings**, choose the runtime, select a profile, then adjust its options in the same dialog. Runtime options come from the selected executable's `--help`. The option controls and **Direct input** are two views of the same draft. Direct input preserves argument order, repeated options and values containing spaces. Changes are saved through the profile controls rather than through a second per-option save flow.

Model loading and memory options such as mmap, mlock, DirectIO, load-mode, lazy-mode, NUMA, cache RAM, KV/operation offload, repacking, automatic fitting and SWA appear when reported by that runtime. Defaults are inherited by omitting an override; the reference catalog does not impose defaults from another version. Other engines use their own discovered schema instead of the llama.cpp field catalog.

Automatic external connections use the selected engine command's discovered
options, not the llama.cpp catalog. Their option editor also accepts
undocumented launch arguments as separate literal tokens. Documented options
belong in their controls or command import; app-managed bindings and duplicate
flags cannot be added through the raw editor. Accepted help aliases keep these
protections even when a manifest supplies the displayed option definition.
Attached services cannot be
reconfigured through launch arguments. See [External engine connections](automatic-engine-connections.md).

Shared runtime-option groups keep each name, description and controls together,
with the name above its own input. Simple controls use multiple columns when
their containing editor has room, reducing to one column in narrow editors
without changing keyboard order. JSON, token lists, local paths, repeated
options and multi-value or unknown-arity editors span the full grid width.
Descriptions use readable body-sized text rather than captions. Routine
launch-timing labels, provenance and unknown-default/type notices are omitted;
request-only settings retain their distinction. Known defaults, numeric limits,
sensitive-value masking, syntax confirmation and validation still apply.


## Numeric limits and special values

Temperature controls sampling randomness, not a probability. Values above `1` are valid; the app retains its `0–2` slider policy rather than incorrectly limiting it to `1`. The selected runtime's contract still takes precedence over the offline reference.

| Control | Guided input and meaning |
| --- | --- |
| Top-k | `0` disables filtering; positive values limit the candidate pool. |
| Keep tokens | `-1` retains the entire initial prompt; `0` remains the app's default. |
| Repetition penalty | Strictly positive; `1` is neutral. The slider covers `0.8–1.5`; any other positive value remains valid typed input. |
| Repeat and DRY windows | Nonnegative in the pinned request schema; `0` disables the corresponding window. `-1` is not advertised as a context-sized repeat window. |
| Idle sleep | `-1` disables sleep; positive seconds enable it. `0` is rejected by the supported launch parser. |
| Context size | `0` uses the model context; explicit positive sizes start at `512` under the existing app policy. This minimum is not an upstream llama.cpp limit. |
| Batch and microbatch | An explicit microbatch cannot exceed an explicit batch. Inherited settings retain their runtime-default markers instead of being clamped against stale raw placeholders. |

Guided edits and command imports reject values that would otherwise be silently changed on save, including fractional integer settings. Benchmark imports validate the final batch pair, using a known destination runtime default when only microbatch is imported; an unknown default is reported as an omission rather than guessed.

Existing advanced numeric overrides are displayed as stored and are not rewritten by opening or blurring the editor. Editing a request option also clears competing aliases, so a hidden canonical Mirostat or completion-token key cannot override the visible edit. Slider increments do not impose a rounding requirement on typed values.

Each slider covers the values people normally choose, separately from the valid range (`slider` in `src/features/tuning/lib/tuningFields.ts`):

- Sizes, token budgets, durations and thread or slot counts move between listed stops spaced evenly along the track, so `512 → 1024` takes the same travel as `65536 → 131072`. Special values such as `0` or `-1` are the first stops, and values the setting rejects are never offered.
- Probabilities and penalties move linearly in increments of `0.01–0.5` depending on the setting.
- A bound set by another field, such as the batch size above a microbatch, becomes the end of the slider.
- Identifiers (`--seed`, slot id) have no slider.

A stored or typed value off the slider's stops keeps its exact value; the thumb rests at the nearest position. In the number field, arrow keys move by the setting's own increment.

These rules were checked against the pinned [request schema](https://github.com/ggml-org/llama.cpp/blob/fa6769818708afd9807b22183ccda112fd563427/tools/server/server-schema.cpp), [sampler validation](https://github.com/ggml-org/llama.cpp/blob/fa6769818708afd9807b22183ccda112fd563427/common/sampling.cpp), and [launch argument parser](https://github.com/ggml-org/llama.cpp/blob/fa6769818708afd9807b22183ccda112fd563427/common/arg.cpp).


## Options removed or renamed upstream

Saved `server_args` survive a runtime upgrade, so an argument a newer build no longer accepts stops the server before it becomes ready, with `error: invalid argument: <flag>` as the first log line. Value editors offer the documented values for `--load-mode`, which the runtime help lists as prose rather than in its signature.

The raw argument editors take one option per line with its value after a space (`--load-mode none`). The runtime parser wants the flag and each value as separate process arguments and rejects `--flag=value`, so a line is split by the option's arity rather than by whitespace: everything after the flag is a single value unless the runtime's help says the option takes more, which keeps a path containing spaces intact. Only `--control-vector-layer-range START END` takes two. A value on a switch, or a missing value, is reported while editing instead of at launch.

The loading switches were folded into one `-lm, --load-mode MODE` option. They are still accepted, as deprecated aliases, in `b10840`; they are gone in `b11026`, where only the replacement is parsed.

| Removed switch | Replacement | Meaning |
| --- | --- | --- |
| `--mmap` | `--load-mode mmap` | memory-map the weights |
| `--no-mmap` | `--load-mode none` | read the weights instead of mapping them |
| `--mlock` | `--load-mode mlock` | keep the weights resident in RAM |
| `--mmap --mlock` | `--load-mode mmap+mlock` | both of the above |
| `-dio`, `--direct-io` | `--load-mode dio` | use DirectIO where supported |
| `-ndio`, `--no-direct-io` | `--load-mode auto` | the default: mmap unless a device cannot use it |
| `LLAMA_ARG_MMAP`, `LLAMA_ARG_MLOCK`, `LLAMA_ARG_DIO` | `LLAMA_ARG_LOAD_MODE` | environment form of the same setting |

Two more upstream changes keep the older spelling working, so saved arguments containing them do not need editing: `--webui`/`--no-webui` are aliases of `--ui`/`--no-ui`, and `-dt, --defrag-thold` is marked deprecated in both builds while remaining parsable.

Each runtime's own `--help` remains authoritative. To check one installed runtime for options it no longer accepts:

```powershell
& (Join-Path $HOME '.aiolm\runtimes\<build>-<backend>\llama-server.exe') --help |
  Select-String -Pattern 'DEPRECATED' -Context 0,2
```

The runtime help is authoritative, including options from custom PR builds. If the runtime cannot be queried, the app explicitly identifies the offline reference catalog as unverified. It includes all 255 option entries from the [upstream generated server help at fa6769818708afd9807b22183ccda112fd563427](https://github.com/ggml-org/llama.cpp/blob/fa6769818708afd9807b22183ccda112fd563427/tools/server/README.md), plus the older mmap, mlock and DirectIO switches. Current upstream uses `--load-mode`; older builds expose separate switches. Option availability depends on the executable and backend.

Dedicated model, adapter, GPU, context and reasoning controls remain the owners of their corresponding flags. The shared model settings dialog edits these values as a draft until the user saves the profile or saves and starts it. Local binding and ephemeral authentication are managed by the application. Commands that print information and exit (`--help`, `--version`, etc.) are not persistent startup settings.

Options are saved as server arguments with the profile, so existing configuration files and execution profiles keep them. Correct invalid input before switching between guided controls and **Direct input**. Direct input provides the server-argument and chat-JSON editors without a second editable copy on screen.

Benchmark capture metadata does not make additional flags app-managed.
Ordinary runtime tunings such as `--top-k` retain their saved overrides and
argument order.

Benchmarks launch the selected engine through the common adapter path using its configured launch profile. Workload controls do not override context size, parallel capacity, cache, GPU or thinking settings. AioLM still manages the run's local server binding and authentication; see [Benchmarks](benchmarks.md) for the workflow and recorded configuration.

## Conditional option dependencies

Native llama.cpp controls evaluate dependency relevance against the unmasked configuration (saved overrides, `runtime_defaults`, `chat_options` including legacy aliases such as `mirostat_eta`/`mirostat_tau`, and raw `server_args`) rather than merged display placeholders. For every rule below, a field with an emitted backend value, chat/server override, invalid/custom local draft or matching option search query stays visible and editable with a 1-line hint.

### Speculative decoding (`--spec-type`)

Frontend visibility separates two predicates so UI behavior matches `src-tauri/src/tuning_defaults.rs` and `src-tauri/src/server/args.rs`:

1. **`speculativeEnabled`:** Matches Rust `speculative_enabled` verbatim (`--spec-type` is not marked inherited in `runtime_defaults`, non-empty after trim, and not `"none"`). Both draft-model modes and `ngram-*` modes are enabled under this predicate.
2. **`draftModelRelevant`:** True when `speculativeEnabled` holds and at least one comma-separated token in `--spec-type` is neither `"none"` nor prefixed with `"ngram-"`. Because this uses a denylist rather than an allowlist, `draft`, `draft-simple`, `draft-mtp`, `draft-dflash`, `draft-dflash2`, `medusa` and custom/future draft strategies keep draft controls active.

| Option | Rule | Condition | Exception / safeguard |
| --- | --- | --- | --- |
| `--spec-draft-model` | Tier 2 (hint only) | Placed directly below `--spec-type` inside the Speculative block; shows an inactive hint when `!draftModelRelevant`. | Never hidden, allowing users to pick a draft GGUF before choosing a draft type. |
| `--spec-draft-n-max`, `--spec-draft-n-min`, `--spec-draft-p-min`, `--spec-draft-p-split` | Tier 1 (hide) | Hidden when `!speculativeEnabled`. | Shown with hint if manually set away from backend omission thresholds (`3`, `0`, `0`, `0.1`), overridden in `server_args`, actively drafted or searched. |
| `--spec-draft-ngl` | Tier 1 (hide) | Hidden when `!draftModelRelevant` (including `none` and `ngram-*` modes). | Shown with hint if not inherited and set to a concrete value other than `'auto'`/`''`, actively drafted or searched. |
| `--spec-draft-device` / draft GPU selector | Tier 2 (hint only) | Kept in **Runtime › GPU** with a 1-line inactive hint when `!draftModelRelevant`; the Speculative section notes that Draft GPU selection lives under Runtime › GPU. | Never disabled, because `gpu::resolve` validates stale `draft_gpu_id` entries regardless of `--spec-type` and users must remain able to clear or replace a missing GPU. |

### Sampling and Mirostat dependencies

Parent sampler values resolve in runtime priority order: `chat_options` overrides (including aliases) take precedence over raw `server_args`, which take precedence over runtime defaults. If the parent inherits its default, Tier 1 hiding applies only when `runtime.verified === true` and `--help` confirms the parent option; otherwise, a soft Tier 2 hint is shown.

- **Tier 1 child hiding (when parent equals `0`):**
  - `--mirostat = 0` → hides `--mirostat-lr` (`mirostat_eta`) and `--mirostat-ent` (`mirostat_tau`).
  - `--dry-multiplier = 0` → hides `--dry-base`, `--dry-allowed-length`, `--dry-penalty-last-n`.
  - `--dynatemp-range = 0` → hides `--dynatemp-exponent`.
  - `--xtc-probability = 0` → hides `--xtc-threshold`.
- **Tier 2 soft hints (always editable):**
  - `repeat_last_n = 0` → hints on `--repeat-penalty`, `presence_penalty`, `frequency_penalty`.
  - `--mirostat != 0` → hints on standard samplers (`top_p`, `top_k`, `--samplers`, `min_p`, `top_n_sigma`, `typical_p`, `xtc_*`, `dynatemp_*`, `repeat_last_n`, penalties, `dry_*`, `min_keep`) that current llama.cpp builds bypass them while Mirostat is active.

### Reasoning and GPU placement

- **Reasoning (Tier 2 hints only):** `--reasoning-budget` and `--reasoning-format` remain unrestricted (`--reasoning-budget 0` still suppresses thinking when model templates ignore `--reasoning`). When `--reasoning` exists in runtime help (or help is unverified) and is set to `off`, `--reasoning-preserve` and `--reasoning-effort` show a 1-line inactive hint. `--reasoning-budget-message` displays a distinct hint when `--reasoning-budget < 0` (unlimited) or `0` (immediate termination).
- **GPU `--tensor-split` and `--split-mode`:** `--tensor-split` is disabled when fewer than two GPUs are selected or `--split-mode` is `single` (`none`), **unless** `tensor_split` already contains saved weights or an invalid draft—because Rust emits stored `tensor_split` weights regardless of `split_mode`, non-empty weights remain editable and clearable with an inactive hint. `--split-mode` remains enabled with a single selected GPU so saved `tensor`/`row` modes can always be switched back cleanly.
