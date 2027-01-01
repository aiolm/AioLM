# Monitor and live telemetry

**Monitor** is the first screen in the header menu. It shows how fast each model processes prompts and generates tokens, and what the app and the engines are logging. The **status panel** beside it shows how the computer's hardware is being used, which models are loaded and what each is doing; it stays the same on every screen. Fold it with its button or **Ctrl+B** (**⌘B** on macOS) to keep only the graphs and the numbers of requests in progress and waiting. Both read values the operating system and the engines report; anything a sensor does not provide is shown as `—` or "No sensor reading" rather than estimated.

## When it samples

AioLM asks the desktop app for new data once per second while its window is open, whichever screen is shown. Minimizing the window or hiding it in the system tray stops the requests, so no sensors are polled in the background. The app takes at most one hardware sample every 750 ms however often it is asked; an external tool (`nvidia-smi`, `ioreg`) gets 1.5 s to answer, and a tool found missing is not started again until AioLM restarts.

Each request carries a cursor, so only points, events and terminal lines recorded after the previous request are sent. When the app has dropped entries the screen never received (for example after a long time minimized), or when more have arrived than the screen keeps, it sends the newest window instead and the screen replaces what it holds.

The graphs cover the last two minutes of hardware samples at one per second. They fill from the right, starting with the first sample after the window opens. If new data stops arriving, the panel says so and names the time of the values it still shows.

## Hardware graphs

| Graph | Value | Beside the name | Source |
| --- | --- | --- | --- |
| GPU | Utilization percent | Temperature and power draw when reported | See [platform sensors](#platform-sensors) |
| VRAM | Used GPU memory | Total memory when the driver reports both for the same region | See [platform sensors](#platform-sensors) |
| CPU | Busy share of all logical processors | Core and thread counts | Operating system processor times |
| RAM | Used physical memory | Total memory | Operating system memory counters |

The `?` button beside the GPU value shows the hardware details: GPU and processor names and clock frequency, memory specification and the selected GPU's shared RAM usage, where available.

- **VRAM** is memory on the GPU that the driver reports as in use by any process, not only by AioLM's models.
- **GPU** is the busiest engine's utilization. On Windows each adapter reports separate engines (3D, compute, copy, video); the graph shows the highest of them, not an average over engines.
- **RAM** used is total physical memory minus memory the system reports as available (Windows `GlobalMemoryStatusEx`, Linux `MemAvailable`).
- On a computer with several GPUs, the **GPU shown** selector chooses the adapter for the GPU and VRAM graphs.
- On Windows, the CPU frequency comes directly from the system-wide `Processor Frequency` performance counter. The value depends on the hardware and power driver, and may differ from the Task Manager reading.

### Platform sensors

| Value | Windows | Linux | macOS |
| --- | --- | --- | --- |
| NVIDIA GPUs | `nvidia-smi`: memory, utilization, temperature, power and power limit | Same as Windows | Not used |
| Other GPUs | DXGI adapters with Performance Data Helper counters: memory and engine utilization; no temperature or power | DRM sysfs (`mem_info_vram_*`, `gpu_busy_percent`) and hwmon (temperature, power, power cap) where the driver exposes them, typically `amdgpu` | IOAccelerator statistics from `ioreg`: utilization and GPU-held memory; dedicated VRAM and temperature on discrete AMD GPUs |
| CPU usage | Yes | Yes (`/proc/stat`) | Not reported (`—`) |
| Host RAM used | Yes | Yes (`/proc/meminfo`) | Total only; used is not reported |
| Model RAM | Yes | Yes | Yes |

When `nvidia-smi` reports a GPU, it supplies the VRAM and live sensor readings. On Windows, matching adapter readings supply its shared RAM usage and limit. The platform source also adds other vendors' cards, such as an integrated GPU beside a GeForce.

The hardware details show shared RAM usage for the selected GPU, including a discrete GPU. A GPU can allocate shared RAM even while it has free VRAM. The RAM graph uses the operating system's RAM totals, and the details can show the shared limit when available.

## Loaded models

**Requests** in the status panel lists the default session first, then every named session the app is tracking, whatever its state. The numbers beside the title are the requests in progress and waiting across all of them. Models are named as elsewhere in the app, in full over as many lines as the name needs; hover over a name for the model's full path. When the list does not fit, it scrolls by itself and **Load model** stays in view. Each row shows the model and what it is doing: loading, ready, processing a prompt with its percentage and token counts, generating with its token count and speed, or running a tool, plus the number of waiting requests when the engine reports queue depth. Further requests to the same model get a line each, up to four in all, and the rest are counted. A progress bar is shown **only** when a real percentage exists (prompt processing); indeterminate bars and estimated percentages are never shown for requests:

- **Same questions for every engine:** AioLM asks each ready engine for `/slots` and `/metrics` on its private loopback address in the background, whichever engine it is and however it was added (2.5 s probe timeout, 180 ms frame await budget, 750 ms TTL bypassed when the active request count changes). What the engine answers decides what the row shows. An engine that refuses an endpoint (a redirect, or HTTP 401, 403, 404, 405 or 501) is not asked for it again during that launch; an answer AioLM does not recognize is tried again after 10 seconds.
- **Queue depth:** Running and queued counts come from the metrics llama.cpp, vLLM, SGLang and Text Generation Inference publish, or from another engine that publishes the same names. AioLM starts its own llama.cpp with `--metrics`.
- **Prompt progress:** An engine that answers `/slots` in llama.cpp's format also shows its slot capacity, prompt processing percentage and live generated token count per request. Known slot capacity is kept across slow prefills, so running and queued counts stay accurate while the engine is busy.
- **Engines that report neither:** Queue depth is never estimated or shown as `0`. The row shows the requests AioLM relayed (chat, auto-title, compaction and API server traffic) with generated token counts or elapsed time as plain text.

Each row has its own action: **Unload**, **Cancel** while loading, or **Retry** after a failure. Select the row to show the session's engine, address, slots, process memory, process ID and uptime, and to open its settings or copy its address. When several chat models are running, it also chooses the one used in new chats. **Load model** opens the last launch at its options when no model is loaded, and otherwise the runtime selection step for another model. A model loaded into the default slot this way uses the selected runtime and profile for that run. Set up automatic loading under **Settings → Server → Startup model setup**. **Unload all** and **Saved sessions** are in the menu beside the title. The API server state in the window header opens the page where you configure, start or stop the API server.

## Speed

The Monitor lists each model with three figures from its last completed request: generation speed, prompt processing speed (both in tokens per second) and time to first token. They change only when a request ends, so they are shown as figures rather than graphs; the live speed of a running request is in the status panel.

- **Avg** is the mean over the model's last 64 completed requests.
- The header counts completed requests and the tokens read and written; with several models, each row also has its own request count.
- A `~` marks a prompt processing speed estimated from uncached prompt tokens and time to first token.
- **Reset** in the header clears the averages, request counts, token totals and recorded speeds, so the figures start again from the next completed request. These figures are kept in memory only, so they also start over when AioLM quits.

While no model is loaded, this place holds a form that loads one. It starts from the last launch, or from the startup model setup when nothing has been launched yet. Choosing a model keeps the runtime when its engine can run the file and otherwise switches to an installed engine that can; only runtimes and profiles of matching engines are offered. The estimated GPU memory is shown for llama.cpp. **Adjust options** opens model settings on the same choices, and **Load** starts the model with them for that run only.

Rates come from two places:

- **Chat:** each streamed response reports the rates shown in the [chat response metrics](chat-metrics.md). Its completion report also includes timing observed by AioLM.
- **API server:** responses that pass through AioLM's [API server](../guides/local-api.md) are measured as they stream. Requests an application sends straight to a session's own port bypass the API server and are not counted.

AioLM uses the engine's rates or calculates them from reported token counts and phase timings when available. Cached prompt tokens are excluded from the input processing rate. For a streamed completion without a decode rate, AioLM can estimate it from the reported output tokens and the interval from the first to the last observed output. A usage-only or end-of-stream frame does not extend that interval. Live points are recorded at most twice per second per session.

## Logs and terminal

The lower part of the Monitor shows either the **Event log** or the **Terminal**, from oldest to newest. Scrolling up holds the current position, and returning to the bottom resumes following new entries. The buttons beside them copy what is shown, clear that list or expand it over the speeds.

- **Event log** shows session lifecycle, chat and API-server requests, and runtime events with their time, category and session. Text completion events include elapsed request time, time to first output when available, input processing (`pp`) and generation (`tg`). A `~` marks an estimate. The input estimate uses the reported input token count and time to first output, which can include waiting and transport. It excludes cached tokens when the engine reports them and displays `pp fully cached` when all input tokens were reused. The generation estimate uses the observed output interval. When generation speed is unavailable, the event can show the UTF-8 byte count of text and reasoning and its rate over the entire request. Use the AioLM API server URL to capture requests from external clients across engines. The log can be narrowed to warnings or errors. The app keeps the newest 500 events, and the Monitor shows the newest 100.
- **Completed requests** are recorded only for requests AioLM relays: the built-in chat and the API server. This works the same for every engine. An engine's own request and timing logs stay in the terminal, because they cannot tell user requests from AioLM's startup checks, connection verification or benchmarks. Requests sent straight to a session's port are not recorded as events.
- **Terminal** shows the selected session's raw standard output and standard error. Control sequences are removed and API keys are redacted. Lines over 2,048 characters are shortened. A line still being written, such as a progress bar, is shown and replaced until it ends. The app keeps the newest 1,000 lines per session; the Monitor shows the newest 300.

Events and terminal lines are kept in memory only. They are cleared when AioLM quits, and a session's terminal is removed when that named session is unloaded.
