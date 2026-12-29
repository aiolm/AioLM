// @vitest-environment node
import { test } from "vitest";
import assert from "node:assert/strict";
import { classifyLifecycleError, isLifecycleCancellation, isServerBusy, isServerRunning, lifecycleErrorMessage, nextPollDelay, shouldPoll } from "../../src/shared/runtime/serverLifecycle.ts";
import { normalizeDisplayPath, normalizeDisplayPathLines, normalizeDisplayText } from "../../src/shared/lib/displayPaths.ts";
import { IpcError } from "../../src/shared/api/ipcError.ts";

test("lifecycle utils contracts", async () => {
  assert.equal(isServerRunning("running"), true);
  for (const state of ["starting", "stopping", "stopped", "failed", "crashed", ""]) {
    assert.equal(isServerRunning(state), false, `isServerRunning("${state}") should be false`);
  }
  for (const state of ["running", "starting", "stopping"]) {
    assert.equal(isServerBusy(state), true, `isServerBusy("${state}") should be true`);
  }
  for (const state of ["stopped", "failed", "crashed", ""]) {
    assert.equal(isServerBusy(state), false, `isServerBusy("${state}") should be false`);
  }

  assert.equal(classifyLifecycleError(new IpcError("internal", "address already in use", "port_conflict")), "port");
  assert.equal(classifyLifecycleError(new IpcError("internal", "out of memory", "memory_exhausted")), "memory");
  assert.equal(classifyLifecycleError(new IpcError("internal", "startup timeout", "startup_timeout")), "timeout");
  assert.match(lifecycleErrorMessage("start", new IpcError("internal", "port bind failed", "port_conflict"), "en"), /port/i);
  const parserFailure = "server exited before ready (1). importing.py: Triton not installed. model /synthetic/model. setup_server(args, reuse_port=False)\nKeyError: invalid tool call parser: Hermes (chose from { hermes })";
  assert.equal(classifyLifecycleError(parserFailure), "unknown", "parser rejection must not be mistaken for a conflicting port or invalid model");
  assert.equal(classifyLifecycleError("server exited before ready. importing.py: use_fast deprecated"), "unknown");
  assert.equal(classifyLifecycleError("server exited before ready (1)"), "unknown");
  for (const detail of ["listen EADDRINUSE", "port 8080 is already in use", "unable to bind to 127.0.0.1:8080"]) {
    assert.equal(classifyLifecycleError(new IpcError("internal", detail, "port_conflict")), "port", detail);
  }
  for (const [action, detail] of [
    ["start", "finish or stop the active response in session 'default' before loading a model"],
    ["start", "finish or stop the active response before replacing this model"],
    ["stop", "finish or stop the active response before unloading this model"],
    ["start", "finish or stop the active response in session 'synthetic-timeout-memory-port' before loading a model"],
  ] as const) {
    const error = new IpcError("busy", detail, "active_response");
    assert.equal(classifyLifecycleError(error), "active-response", detail);
    const message = lifecycleErrorMessage(action, error, "en");
    assert.ok(message.startsWith(action === "start" ? "Model load failed:" : "Model unload failed:"));
    assert.ok(message.includes("Finish or stop the active response, then try again."));
    assert.ok(message.endsWith(` (${detail})`), "the lifecycle guard must retain its original detail");
    assert.doesNotMatch(message, /model path|file integrity|could not be loaded/i);
  }
  for (const [detail, code, kind, hint] of [
    ["startup timeout", "startup_timeout", "timeout", "The operation timed out."],
    ["port bind failed", "port_conflict", "port", "The configured port is already in use."],
    ["runtime executable not found", "runtime_not_installed", "runtime", "The selected runtime is not installed"],
    ["invalid model file", "model_incompatible", "model", "Check the selected engine and model pair."],
    ["out of memory", "memory_exhausted", "memory", "There is not enough available memory or VRAM"],
  ] as const) {
    const error = new IpcError("internal", detail, code);
    assert.equal(classifyLifecycleError(error), kind);
    assert.ok(lifecycleErrorMessage("start", error, "en").includes(hint));
  }
  for (const detail of [
    'server exited before ready (1). File "/synthetic/runtime/loader.py": ValueError: To serve at least one request with the model max seq len, 2.0 GiB KV cache is needed, which is larger than the available KV cache memory (1.0 GiB).',
    'Model load failed: CUDA out of memory during startup timeout. File "/synthetic/runtime/model.py"',
    'Model loader: ValueError: No available memory for the cache blocks.',
  ]) {
    assert.equal(classifyLifecycleError(detail), "unknown", "allocation wording alone must not infer a cause");
    const error = new IpcError("internal", detail, "memory_exhausted");
    assert.equal(classifyLifecycleError(error), "memory", "structured allocation failures take precedence over model/traceback and startup wrapper text");
    const message = lifecycleErrorMessage("start", error, "en");
    assert.match(message, /There is not enough available memory or VRAM/);
    assert.doesNotMatch(message, /model path|file integrity/);
    assert.ok(message.endsWith(` (${detail})`), "the runtime allocation failure remains in the reported error");
  }
  assert.equal(classifyLifecycleError('invalid model file; inspect /synthetic/memory/loader.py'), "unknown");
  assert.equal(isLifecycleCancellation(new IpcError("cancelled", "server start cancelled")), true);
  assert.equal(isLifecycleCancellation(new IpcError("cancelled", "launch superseded")), true, "cancellation is classified independently of native wording");
  assert.equal(isLifecycleCancellation(new IpcError("internal", "server start cancelled")), false);
  assert.equal(isLifecycleCancellation(new Error("server start cancelled")), false, "engine diagnostics are not native cancellation");
  assert.equal(classifyLifecycleError(new IpcError("timeout", "readiness deadline reached")), "timeout");
  // Busy from runtime installs or other model operations must not tell the
  // user to stop a response that does not exist.
  for (const detail of ["another model operation is running", "a runtime operation is in progress; wait for it to finish before starting the server"]) {
    const busy = new IpcError("busy", detail);
    assert.equal(classifyLifecycleError(busy), "busy", detail);
    const message = lifecycleErrorMessage("start", busy, "en");
    assert.ok(message.includes("Another model or runtime operation is in progress."), message);
    assert.doesNotMatch(message, /active response/i);
  }
  assert.equal(isLifecycleCancellation(new Error("server failed to load")), false);
  assert.equal(isLifecycleCancellation("model file does not exist or is unreadable: /synthetic/cancelled-runs/a.gguf (No such file or directory (os error 2))"), false, "a path naming cancellation is still a failure");
  assert.equal(isLifecycleCancellation(new Error("Selected runtime rejected this model: request canceled by upstream proxy")), false);
  assert.equal(nextPollDelay(1000, 0), 1000);
  assert.equal(nextPollDelay(1000, 5), 10000);
  assert.equal(shouldPoll("hidden"), false);
  assert.equal(shouldPoll("visible"), true);
  assert.equal(normalizeDisplayPath("\\\\?\\C:\\models\\model.gguf"), "C:\\models\\model.gguf");
  assert.equal(normalizeDisplayPath("\\\\?\\UNC\\server\\share\\model.gguf"), "\\\\server\\share\\model.gguf");
  assert.equal(normalizeDisplayText("--model=\\\\?\\C:\\models\\model.gguf"), "--model=C:\\models\\model.gguf");
  assert.equal(normalizeDisplayPathLines("--model\n\\\\?\\C:\\models\\model.gguf"), "--model\nC:\\models\\model.gguf");
  for (const [raw, display] of [
    [String.raw`\\?\C:\models\model.gguf`, String.raw`C:\models\model.gguf`],
    [String.raw`\\?\UNC\server\share\model.gguf`, String.raw`\\server\share\model.gguf`],
    [String.raw`\\?\unc\server\share\model.gguf`, String.raw`\\server\share\model.gguf`],
  ]) {
    const diagnostic = { path: raw, error: `Could not load ${raw}` };
    const normalized = normalizeDisplayText(JSON.stringify(diagnostic, null, 2));
    assert.deepEqual(JSON.parse(normalized), { path: display, error: `Could not load ${display}` });
    assert.equal(normalizeDisplayText(normalized), normalized);
    assert.equal(diagnostic.path, raw);
  }
assert.equal(normalizeDisplayText("  ordinary text\nC:\\models\\a.gguf  "), "  ordinary text\nC:\\models\\a.gguf  ");
});
