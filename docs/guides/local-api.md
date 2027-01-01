# API server and model lifecycle

The desktop app controls model memory and the external API listener independently.
All external API formats are configured on **API server**, under
**Connections** in the header menu. Model loading remains in the model library and sessions.
Internal chat does not need the API server.

| API server | Models | Available behavior |
| --- | --- | --- |
| Stopped | Loaded | Internal chat can use the loaded models. |
| Running | None loaded | The API accepts connections and lists no loaded models; inference returns a structured error. |
| Running | Loaded | Internal chat and external API clients can use the loaded models. |

## Connect an application

1. Open **Connections → API server** and start the server. Starting it before
   loading a model is also supported.
2. Load the model you want to use from the model library (**Run a model**) or a
   session. The API server page has an **Open model library** action for this.
3. Choose the connection format your application speaks, **OpenAI** or
   **Anthropic**. The choice only changes the base URL and the code examples
   shown on the page.
4. Copy the base URL, API key and model ID from the same page into the external
   application, and adapt the code example.

The API port and the code examples are in collapsed sections of the page. The
port is set only there. Saving a port while the API is running restarts the API
on the new port; loaded models stay available. If the API is stopped, the new
port applies the next time it starts.

The model ID is an identifier returned by `GET /v1/models`; use it in the
request's `model` field. For a managed automatic connection this is the model's
library display name without the file extension, for example
`Qwen3.8-Flash-Next-UD-Q4_K_XL`.

The listener binds only to `127.0.0.1` on the configured API port (initially 8080).
One listener serves both protocols:

| Protocol | Endpoints | Send the key as |
| --- | --- | --- |
| OpenAI-compatible | `GET /v1/models`, `GET /v1/models/<id>`, `POST /v1/chat/completions`, `/v1/completions`, `/v1/embeddings`, `/v1/responses`, `/v1/audio/transcriptions`, `/v1/audio/translations` | `Authorization: Bearer <key>` |
| Anthropic Messages | `POST /v1/messages` | `x-api-key: <key>` with an `anthropic-version` header |

```sh
curl http://127.0.0.1:8080/v1/models \
  -H "Authorization: Bearer <LOCAL_API_KEY>"
```

The API key stays the same across restarts, model reloads, and API server
stop/start until you change or delete it on the API server page, where you can
type your own key or generate a random one. A stored key must be at most 256
printable ASCII characters without spaces. With no key saved, the server
accepts every request, with or without a key. The key is stored separately
from configuration in a private `api-key` file inside the AioLM data folder.
Copy it from the API server page; examples and diagnostic output do not contain
the key. Private model-process credentials are separate.

### Function tools

Anthropic Messages and OpenAI Responses translate function tools to the loaded
engine's Chat Completions API, including streamed calls and tool-result turns.
The engine must itself support function calling. Responses accepts flat
`type: "function"` definitions and `function_call` / `function_call_output`
input items; `previous_response_id` preserves the assistant's tool calls for
the next tool-result turn. Built-in Responses tools such as web search are not
supported and are rejected rather than silently omitted.

Stateless Responses clients can resend returned output items in `input` before
their `function_call_output` items. Returned reasoning summaries remain attached
to the assistant turn instead of creating extra user messages.

For a successful Responses stream, each output item is finalized before
`response.completed`. If `POST /v1/responses/{id}/cancel` interrupts the stream,
it ends with `response.incomplete` and a `cancelled` status; the cancelled
response does not remain available by ID.

Anthropic streams deliver parallel tool calls as consecutive content blocks
after generation finishes, preserving each call's argument fragments. Text and
reasoning continue streaming while the engine generates them.

### Local request boundaries

Every request must include a `Host` header naming `127.0.0.1`, `localhost`
(case-insensitive), or `[::1]`, optionally followed by a numeric port in the
range 0–65535. Missing or foreign hosts receive HTTP 421 before authentication
or browser preflight handling. This header check does not change the IPv4-only
listener bind.

The listener allows at most 64 active connections. Additional accepted sockets
are closed rather than queued for request handling.

Browser preflights permit only these caller-requested headers:
`authorization`, `content-type`, `x-api-key`, `anthropic-version`, and `expect`.
Only the app's allowed origins receive CORS permissions; the actual request
still needs the API key, unless no key is saved.

## Load, unload and stop

- Loading or replacing a model does not start or stop the API listener.
- Unloading a model frees its process resources and removes it from the API's
  loaded-model list. The listener and its API key stay available.
- Manual unload cancels any active responses on that model and unloads it immediately. Model replacement still waits for active responses to finish or be stopped first.
- The model library shows a model as running only once its server is ready.
  Starting and stopping still prevent deletion of the model files.
- Idle model unloading considers both internal chat and requests through the
  API. Keeping the API server on does not by itself keep a model loaded.
- Stopping the API server closes its connections while keeping model processes
  available to internal chat.
- Changing the configured API port takes effect on the next API server start;
  it does not require a model reload.

Model loading is manual. Requests do not automatically load models. Loading no
models is a valid API-server state; inference in that state returns HTTP 503.
The API does not implement LM Studio's `/api/v1` model-management endpoints.

## Compatibility

Desktop model processes now use private loopback ports. External applications
should use the URL and key shown on the API server page, rather than a session's
private URL or key. Anthropic and Responses clients that used the former separate
gateway on port 8081 should switch to the API server's configured port and key.
A model's startup error and runtime log appear where the failure is shown: in the loaded-model list of the model library, the application error banner and Chat. There is no separate diagnostics page, and these places have no API server controls.

The existing `auto_start` preference loads the selected model at app startup; it
does not enable the external API. Closing or quitting the app keeps the existing
close-to-tray policy: a real exit stops both model processes and the API server.

The standalone CLI retains its existing single-process `server start/stop`
behavior. See [CLI usage](cli.md).
