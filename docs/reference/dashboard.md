# Dashboard and live telemetry

**Dashboard** is the first screen in the sidebar. It shows, on one screen and without tabs, how the computer's hardware is being used, which models are loaded, how fast they process prompts and generate tokens, and what the app and the engines are logging. It reads values the operating system and the engines report; anything a sensor does not provide is shown as `—` or "Live GPU sensors unavailable" rather than estimated.

## When it samples

The Dashboard asks the desktop app for new data once per second while it is the visible screen. Leaving the Dashboard, minimizing the window or hiding it in the system tray stops the requests, so no sensors are polled in the background. The app takes at most one hardware sample every 750 ms however often it is asked; an external tool (`nvidia-smi`, `ioreg`) gets 1.5 s to answer, and a tool found missing is not started again until AioLM restarts.

Each request carries a cursor, so only points, events and terminal lines recorded after the previous request are sent. When the app has dropped entries the screen never received (for example after a long time minimized), or when more have arrived than the screen keeps, it sends the newest window instead and the screen replaces what it holds.

Charts plot the samples held, up to the newest 120: about two minutes of hardware samples at one per second. The time axis shows the span actually held, starting from the first sample after the Dashboard opens.

## Hardware cards

| Card | Large value | Details | Source |
| --- | --- | --- | --- |
| GPU VRAM | Used share of the GPU's local memory | Used / total GiB when the driver reports both for the same region | See [platform sensors](#platform-sensors) |
| GPU compute | Utilization percent | Temperature and power draw when reported; otherwise "Active GPU engine max" | See [platform sensors](#platform-sensors) |
| Host RAM | Used share of physical memory | Used / total GiB and the selected GPU's shared RAM usage when available | Operating system memory counters |
| CPU | Busy share of all logical processors | Core and thread counts, clock frequency when available, and processor name | Operating system processor times and frequency readings |

- **VRAM** is memory on the GPU that the driver reports as in use by any process, not only by AioLM's models.
- **GPU compute** is the busiest engine's utilization. On Windows each adapter reports separate engines (3D, compute, copy, video); the card shows the highest of them, which is why its hint reads "Active GPU engine max". It is not an average over engines.
- **Host RAM** used is total physical memory minus memory the system reports as available (Windows `GlobalMemoryStatusEx`, Linux `MemAvailable`).
- On a computer with several GPUs, the **GPU shown** selector controls the GPU usage chart and the GPU memory shown for that adapter.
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

The host RAM card shows shared usage for the selected GPU, including a discrete GPU. A GPU can allocate shared RAM even while it has free VRAM. The RAM chart uses the operating system's RAM totals, and the memory details can show the shared limit when available.

## Loaded models

The list shows the default session first, then every named session the app is tracking, whatever its state; the count beside the title is running sessions out of all listed. Models are named as elsewhere in the app; hover over a name for the model's full path. Each row shows the session name, engine, runtime and port, its state, the latest prefill and decode rates (**Prefill**, **Decode**) with their averages, its process memory and the number of requests it is answering.

Select a row to show that session's figures in the throughput charts and its process output in the terminal. The bar below the list shows the selected session's address, process ID, uptime and idle time. **Copy** copies the displayed address. **Unload model** unloads the selected model, and **Unload all** stops every running or starting session. **Load model** opens the last launch at its options when no model is loaded, and otherwise the runtime selection step for another model. A model loaded into the default slot this way uses the selected runtime and profile for that run. Set up automatic loading under **Settings → Server → Startup model setup**. Select the **API server** status to open the page where you configure, start or stop the API server.

## Inference throughput

Two charts plot prefill (prompt processing) and decode (token generation) rates in tokens per second.

- **Total** adds the live rates of every session that reported one in the last five seconds, so concurrent requests on different models add up. Between requests it falls back to the most recent completed rates.
- **Selected** shows the selected session's rate when more than one session is loaded.
- **Avg** is the mean over the last 64 completed requests.
- The header counts completed requests and requests in progress.
- **Reset** in the header clears the overall and per-model averages, request counts, token totals and recent speed history, so the figures start again from the next completed request. A request still streaming keeps its live rate and counts as the first new sample. These figures are kept in memory only, so they also start over when AioLM quits.

Rates come from two places:

- **Chat:** each streamed response reports its rates while it streams and once it completes, using the same values as the [chat response metrics](chat-metrics.md).
- **API server:** responses that pass through AioLM's [API server](../guides/local-api.md) are measured as they stream. Requests an application sends straight to a session's own port bypass the API server and are not counted.

A rate is taken from the engine's own timings when it reports them (llama.cpp `timings.prompt_per_second` and `timings.predicted_per_second`). Otherwise prefill is derived from prompt tokens and prompt time, and decode from completion tokens over generation time. Cached prompt tokens are excluded from the prompt token count. Without the token counts or timings needed, the rate stays unknown instead of being estimated. Live points are recorded at most twice per second per session.

## Logs and terminal

- **Event log** lists app-level events newest first: session starts, stops and failures, API server requests and runtime errors, each with time, category and session. The app keeps the newest 500 events; the Dashboard shows the newest 100.
- **Process terminal** shows the selected session's raw standard output and standard error. Control sequences are removed and API keys are redacted. Lines over 2,048 characters are shortened. A line still being written, such as a progress bar, is shown and replaced until it ends. The app keeps the newest 1,000 lines per session; the Dashboard shows the newest 300.
- **Pause** freezes both panes while data keeps arriving in the app; **Resume** shows the current state. **Clear** empties the event log and the selected session's terminal. **Copy** copies the terminal's lines, or the event log when the terminal is empty.

Events and terminal lines are kept in memory only. They are cleared when AioLM quits, and a session's terminal is removed when that named session is unloaded.
