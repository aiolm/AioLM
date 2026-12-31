import { useRef, useState } from "react";
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/shared/api/index";
import { chatToolCall, chatWebCall, type ChatToolOutcome } from "@/shared/api/chatTools";
import { IpcError } from "@/shared/api/ipcError";
import { createTestStore } from "@/testing/appStore";
import { defined } from "@/testing/assertDefined";
import { defaultPreferences, type ChatToolRoundLimit } from "@/shared/config/preferences";
import type { Locale } from "@/shared/i18n/i18nCatalog";
import type { ChatHistoryMessage, ChatThread } from "@/shared/api/types/conversations";
import type { DocumentAttachment, ImageAttachment } from "@/shared/api/types/media";
import { chatToolCopy } from "../../copy/chatToolCopy";
import { useChatSend } from "./useChatSend";
import { MAX_TOOL_ROUNDS } from "./useChatToolRunner";
import type { ChatPhase } from "../../lib/send/chatSendTypes";

vi.mock("@/shared/api/index", () => ({
  chatStream: vi.fn(),
  serverActivity: vi.fn(async () => undefined),
  isNativeRuntimeAvailable: vi.fn(() => true),
  mcpCallTool: vi.fn(),
  mcpCancelToolCall: vi.fn(async () => undefined),
}));
vi.mock("@/shared/api/chatTools", () => ({ chatToolCall: vi.fn(), chatWebCall: vi.fn() }));
vi.mock("@/shared/lib/notifications", () => ({ notifyCompletion: vi.fn(async () => undefined) }));

const streamMock = vi.mocked(api.chatStream);
const toolMock = vi.mocked(chatToolCall);
const mcpMock = vi.mocked(api.mcpCallTool);
const webMock = vi.mocked(chatWebCall);

const thread: ChatThread = {
  id: "thread-tools", title: "Tools", systemPrompt: "You are a helpful assistant.", createdAt: 1, updatedAt: 1, messages: [],
};

function setup({
  fileTools = true, webTools = false, webSearch = webTools, locale = "en", toolRoundLimit,
}: { fileTools?: boolean; webTools?: boolean; webSearch?: boolean; locale?: Locale; toolRoundLimit?: ChatToolRoundLimit } = {}) {
  const store = createTestStore();
  const basePrefs = defaultPreferences();
  const preferences = toolRoundLimit !== undefined
    ? { ...basePrefs, chat: { ...basePrefs.chat, toolRoundLimit } }
    : basePrefs;
  return renderHook(() => {
    const [msgs, setMsgs] = useState<ChatHistoryMessage[]>([]);
    const [input, setInput] = useState("List the folder");
    const [phase, setPhase] = useState<ChatPhase>("idle");
    const [attachments, setAttachments] = useState<ImageAttachment[]>([]);
    const [documents, setDocuments] = useState<DocumentAttachment[]>([]);
    const atBottomRef = useRef(true);
    const send = useChatSend({
      store, effectiveConfig: store.cfg, modelProfile: null, preferences, webTools, webSearch, fileTools, locale,
      sessionId: "tools-session", baseUrl: "http://127.0.0.1:8080", apiKey: "test-key", model: "model.gguf",
      activeThread: thread, msgs, setMsgs, input, setInput, phase, setPhase,
      attachments, setAttachments, documents, setDocuments, atBottomRef,
      mcpEntryByFunctionName: new Map([["lookup", { serverId: "catalog", serverName: "Catalog", tool: { name: "lookup", input_schema: { type: "object" } } }]]),
      mcpDefinitions: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
    });
    return { ...send, msgs, phase, setInput };
  });
}

type Call = { id: string; name: string; arguments: string };

function streamsCalls(calls: Call[], text = "", reasoning = "") {
  streamMock.mockImplementationOnce(async (_url, _key, _model, _messages, _sampling, onDelta) => {
    if (reasoning) onDelta({ reasoning });
    if (text) onDelta({ content: text });
    calls.forEach((call, index) => onDelta({ tool_calls: [{ index, ...call }] }));
    return text;
  });
}

const done = (content: string, extra: Partial<Extract<ChatToolOutcome, { status: "done" }>> = {}): ChatToolOutcome => ({ status: "done", content, ...extra });
const sentMessages = (call: number) => defined(streamMock.mock.calls[call])[3];

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1);
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);
});

describe("built-in tool calls", () => {
  it("offers the file tools only when they are turned on", async () => {
    streamMock.mockResolvedValueOnce("Hi");
    const { result } = setup({ fileTools: false });
    await act(async () => { await result.current.send(); });
    const offered = defined(streamMock.mock.calls[0])[4].tools?.map((tool) => tool.function.name);
    expect(offered).toEqual(["lookup"]);

    streamMock.mockResolvedValueOnce("Hi");
    const enabled = setup();
    await act(async () => { await enabled.result.current.send(); });
    expect(defined(streamMock.mock.calls[1])[4].tools?.map((tool) => tool.function.name)).toEqual(expect.arrayContaining(["lookup", "aiolm_read_file", "aiolm_run_command"]));
  });

  it("runs every call of a response in order and continues the reply with all results", async () => {
    streamsCalls([
      { id: "call-a", name: "aiolm_list_directory", arguments: "{}" },
      { id: "call-b", name: "aiolm_read_file", arguments: JSON.stringify({ path: "notes.txt" }) },
    ], "Let me look.");
    toolMock.mockResolvedValueOnce(done("notes.txt 12 B")).mockResolvedValueOnce(done("     1\thello"));
    streamMock.mockResolvedValueOnce("The file says hello.");
    const { result } = setup();
    await act(async () => { await result.current.send(); });

    expect(toolMock.mock.calls.map((call) => [call[0], call[1], call[4]])).toEqual([
      ["thread-tools", "aiolm_list_directory", false],
      ["thread-tools", "aiolm_read_file", false],
    ]);
    const followup = sentMessages(1);
    expect(followup.at(-3)).toMatchObject({ role: "assistant", tool_calls: [{ id: "call-a" }, { id: "call-b" }] });
    expect(followup.slice(-2)).toEqual([
      { role: "tool", tool_call_id: "call-a", name: "aiolm_list_directory", content: "notes.txt 12 B" },
      { role: "tool", tool_call_id: "call-b", name: "aiolm_read_file", content: "     1\thello" },
    ]);
    const reply = defined(result.current.msgs.at(-1));
    expect(reply.content).toBe("The file says hello.");
    expect(reply.tools?.map((row) => [row.name, row.status, row.summary])).toEqual([
      ["aiolm_list_directory", "done", "."],
      ["aiolm_read_file", "done", "notes.txt"],
    ]);
    // The text written before the calls stays with them.
    expect(reply.tools?.[0]?.note).toBe("Let me look.");
    expect(result.current.phase).toBe("idle");
  });

  it("marks a reply that wrote files as undoable under its first request's record", async () => {
    streamsCalls([{ id: "call-a", name: "aiolm_read_file", arguments: JSON.stringify({ path: "notes.txt" }) }]);
    toolMock.mockResolvedValueOnce(done("     1\thello"));
    streamsCalls([{ id: "call-b", name: "aiolm_write_file", arguments: JSON.stringify({ path: "notes.txt", content: "bye" }) }]);
    toolMock.mockResolvedValueOnce(done("Wrote notes.txt", { files: ["notes.txt"] }));
    streamMock.mockResolvedValueOnce("Updated.");
    const { result } = setup();
    await act(async () => { await result.current.send(); });
    const turnId = defined(toolMock.mock.calls[1])[6];
    expect(turnId).toEqual(expect.any(String));
    expect(result.current.msgs.at(-1)?.fileChanges).toEqual({ turnId });

    // A reply that only read files has nothing to undo.
    streamsCalls([{ id: "call-c", name: "aiolm_read_file", arguments: JSON.stringify({ path: "notes.txt" }) }]);
    toolMock.mockResolvedValueOnce(done("     1\tbye"));
    streamMock.mockResolvedValueOnce("It says bye.");
    const reading = setup();
    await act(async () => { await reading.result.current.send(); });
    expect(reading.result.current.msgs.at(-1)?.fileChanges).toBeUndefined();
  });

  it("tells the model why a call failed instead of ending the turn", async () => {
    streamsCalls([{ id: "call-a", name: "aiolm_read_file", arguments: JSON.stringify({ path: "missing.txt" }) }]);
    toolMock.mockRejectedValueOnce(new IpcError("not_found", "missing.txt does not exist"));
    streamMock.mockResolvedValueOnce("It is not there.");
    const { result } = setup();
    await act(async () => { await result.current.send(); });
    expect(sentMessages(1).at(-1)).toMatchObject({ role: "tool", content: "Error: missing.txt does not exist" });
    expect(result.current.msgs.at(-1)?.tools?.[0]).toMatchObject({ status: "failed", error: "missing.txt does not exist" });
    expect(result.current.error).toBeNull();
  });

  it("waits for approval, then runs the call confirmed and the rest of the batch", async () => {
    streamsCalls([
      { id: "call-a", name: "aiolm_write_file", arguments: JSON.stringify({ path: "out.txt", content: "hi" }) },
      { id: "call-b", name: "aiolm_read_file", arguments: JSON.stringify({ path: "out.txt" }) },
    ]);
    toolMock
      .mockResolvedValueOnce({ status: "approval_required", request: { access: "write", path: "C:\\work\\out.txt", outside: false, exists: false, mode: "ask" } })
      .mockResolvedValueOnce(done("Created out.txt", { files: ["C:\\work\\out.txt"] }))
      .mockResolvedValueOnce(done("     1\thi"));
    streamMock.mockResolvedValueOnce("Written.");
    const { result } = setup();
    await act(async () => { await result.current.send(); });

    expect(result.current.pendingToolCall).toMatchObject({ kind: "builtin", toolName: "aiolm_write_file", request: { access: "write" } });
    expect(result.current.msgs.at(-1)?.tools?.[0]?.status).toBe("waiting");
    expect(streamMock).toHaveBeenCalledOnce();

    await act(async () => { await result.current.approvePendingTool(); });
    expect(toolMock.mock.calls.map((call) => [call[1], call[4]])).toEqual([
      ["aiolm_write_file", false],
      ["aiolm_write_file", true],
      ["aiolm_read_file", false],
    ]);
    expect(sentMessages(1).slice(-2).map((message) => message.content)).toEqual(["Created out.txt", "     1\thi"]);
    expect(result.current.msgs.at(-1)?.tools?.[0]).toMatchObject({ status: "done", files: ["C:\\work\\out.txt"] });
    expect(result.current.pendingToolCall).toBeNull();
  });

  it("passes 'keep allowing' on with the confirmed call only when the user chose it", async () => {
    const pending: ChatToolOutcome = {
      status: "approval_required",
      request: { access: "execute", path: "C:\\work", outside: false, exists: true, mode: "ask", keep: { kind: "command", prefix: "npx -y pkg", exact: false } },
    };
    streamsCalls([{ id: "call-a", name: "aiolm_run_command", arguments: JSON.stringify({ command: "npx -y pkg search a" }) }]);
    toolMock.mockResolvedValueOnce(pending).mockResolvedValueOnce(done("found"));
    streamMock.mockResolvedValueOnce("Done.");
    const { result } = setup();
    await act(async () => { await result.current.send(); });
    expect(result.current.pendingToolCall).toMatchObject({ request: { keep: { prefix: "npx -y pkg" } } });
    await act(async () => { await result.current.approvePendingTool(true); });
    expect(toolMock.mock.calls.map((call) => [call[4], call[5]])).toEqual([[false, false], [true, true]]);
    // Both calls belong to one reply, so their file changes are undone together.
    const turnIds = toolMock.mock.calls.map((call) => call[6]);
    expect(turnIds[0]).toEqual(expect.any(String));
    expect(turnIds[1]).toBe(turnIds[0]);
  });

  it("tells the model which tools it has and how the user turns the others on", async () => {
    streamMock.mockResolvedValueOnce("Hi");
    const { result } = setup();
    await act(async () => { await result.current.send(); });
    const system = defined(sentMessages(0)[0]).content;
    if (typeof system !== "string") throw new Error("expected a text system message");
    expect(system).toContain("You are a helpful assistant.\n\n# Tools in this conversation");
    expect(system).toContain("- Files and commands: available.");
    expect(system).toContain("- Web access: off.");

    // A plain chat without tools or skills keeps its prompt as it was.
    streamMock.mockResolvedValueOnce("Hi");
    const plain = setup({ fileTools: false });
    await act(async () => { await plain.result.current.send(); });
    expect(defined(sentMessages(1)[0]).content).toBe("You are a helpful assistant.");
  });

  it("ends the turn when the user rejects a call", async () => {
    streamsCalls([{ id: "call-a", name: "aiolm_run_command", arguments: JSON.stringify({ command: "rm -rf build" }) }]);
    toolMock.mockResolvedValueOnce({ status: "approval_required", request: { access: "execute", path: "C:\\work", outside: false, exists: true, mode: "ask" } });
    const { result } = setup();
    await act(async () => { await result.current.send(); });
    act(() => result.current.rejectPendingTool());
    expect(result.current.error).toBe("The tool call was rejected.");
    expect(result.current.errorIsRejection).toBe(true);
    act(() => result.current.setError("Upstream error"));
    expect(result.current.errorIsRejection).toBe(false);
    expect(result.current.msgs.at(-1)?.role).toBe("user");
    expect(streamMock).toHaveBeenCalledOnce();
  });

  it("keeps a call declined to steer, so the next message reaches the model after the declined call", async () => {
    streamsCalls([{ id: "call-a", name: "aiolm_run_command", arguments: JSON.stringify({ command: "rm -rf build" }) }]);
    toolMock.mockResolvedValueOnce({ status: "approval_required", request: { access: "execute", path: "C:\\work", outside: false, exists: true, mode: "ask" } });
    streamMock.mockResolvedValueOnce("Listing instead.");
    const { result } = setup();
    await act(async () => { await result.current.send(); });
    act(() => result.current.rejectPendingTool(true));
    const declined = defined(result.current.msgs.at(-1));
    expect(declined.role).toBe("assistant");
    expect(declined.tools?.map((row) => row.status)).toEqual(["rejected"]);
    expect(declined.tools?.[0]?.summary).toContain("rm -rf build");

    act(() => result.current.setInput("List the files instead"));
    await act(async () => { await result.current.send(); });
    const history = sentMessages(1).slice(-2);
    expect(history.map((message) => message.role)).toEqual(["assistant", "user"]);
    expect(history[0]!.content).toContain("rm -rf build");
    expect(history[0]!.content).toContain("declined by the user");
    expect(history[1]!.content).toBe("List the files instead");
  });

  it("treats declining the system prompt as a rejection", async () => {
    streamsCalls([{ id: "call-a", name: "aiolm_run_command", arguments: JSON.stringify({ command: "npm test" }) }]);
    toolMock
      .mockResolvedValueOnce({ status: "approval_required", request: { access: "execute", path: "C:\\work", outside: false, exists: true, mode: "ask" } })
      .mockRejectedValueOnce(new IpcError("denied", "declined"));
    const { result } = setup();
    await act(async () => { await result.current.send(); });
    await act(async () => { await result.current.approvePendingTool(); });
    expect(result.current.error).toBe("The tool call was rejected.");
    expect(streamMock).toHaveBeenCalledOnce();
  });

  it("asks for approval of MCP calls in the same batch as built-in ones", async () => {
    streamsCalls([
      { id: "call-a", name: "aiolm_list_directory", arguments: "{}" },
      { id: "call-b", name: "lookup", arguments: "{}" },
    ]);
    toolMock.mockResolvedValueOnce(done("empty"));
    mcpMock.mockResolvedValueOnce({ content: [{ type: "text", text: "found" }] });
    streamMock.mockResolvedValueOnce("Done.");
    const { result } = setup();
    await act(async () => { await result.current.send(); });
    expect(result.current.pendingToolCall).toMatchObject({ serverId: "catalog", toolName: "lookup" });
    await act(async () => { await result.current.approvePendingTool(); });
    expect(sentMessages(1).slice(-2).map((message) => message.tool_call_id)).toEqual(["call-a", "call-b"]);
    expect(result.current.msgs.at(-1)?.tools?.map((row) => row.source)).toEqual(["builtin", "mcp"]);
  });

  it("pauses at a checkpoint after the default round limit and lets Continue finish with full context", async () => {
    for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
      streamsCalls([{ id: `call-${round}`, name: "aiolm_list_directory", arguments: JSON.stringify({ path: `dir-${round}` }) }]);
      toolMock.mockResolvedValueOnce(done(`listing ${round}`));
    }
    streamsCalls([{ id: `call-${MAX_TOOL_ROUNDS}`, name: "aiolm_list_directory", arguments: JSON.stringify({ path: `dir-${MAX_TOOL_ROUNDS}` }) }]);
    toolMock.mockResolvedValueOnce(done(`listing ${MAX_TOOL_ROUNDS}`));
    streamMock.mockResolvedValueOnce(`Finished all ${MAX_TOOL_ROUNDS + 1} steps.`);

    const { result } = setup();
    await act(async () => { await result.current.send(); });

    expect(streamMock).toHaveBeenCalledTimes(MAX_TOOL_ROUNDS);
    expect(toolMock).toHaveBeenCalledTimes(MAX_TOOL_ROUNDS);
    expect(result.current.error).toBeNull();
    expect(result.current.phase).toBe("idle");
    expect(result.current.toolCheckpoint).toEqual({
      reason: "round_limit",
      roundsCompleted: MAX_TOOL_ROUNDS,
      continueRounds: MAX_TOOL_ROUNDS,
    });

    await act(async () => { await result.current.continueToolCheckpoint(); });

    expect(result.current.toolCheckpoint).toBeNull();
    expect(streamMock).toHaveBeenCalledTimes(MAX_TOOL_ROUNDS + 2);
    expect(toolMock).toHaveBeenCalledTimes(MAX_TOOL_ROUNDS + 1);
    expect(defined(streamMock.mock.calls[MAX_TOOL_ROUNDS])[4].tools?.length).toBeGreaterThan(0);
    expect(sentMessages(MAX_TOOL_ROUNDS).filter((msg) => msg.role === "tool")).toHaveLength(MAX_TOOL_ROUNDS);
    expect(result.current.error).toBeNull();
    expect(result.current.msgs.at(-1)).toMatchObject({
      role: "assistant",
      content: `Finished all ${MAX_TOOL_ROUNDS + 1} steps.`,
    });
    expect(result.current.msgs.at(-1)?.tools).toHaveLength(MAX_TOOL_ROUNDS + 1);
  });

  it("lets the user wrap up after reaching the round limit without calling more tools", async () => {
    for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
      streamsCalls([{ id: `call-${round}`, name: "aiolm_list_directory", arguments: JSON.stringify({ path: `dir-${round}` }) }]);
      toolMock.mockResolvedValueOnce(done(`listing ${round}`));
    }
    streamMock.mockResolvedValueOnce(`Final summary after ${MAX_TOOL_ROUNDS} tool rounds.`);

    const { result } = setup();
    await act(async () => { await result.current.send(); });
    expect(result.current.toolCheckpoint?.reason).toBe("round_limit");

    await act(async () => { await result.current.wrapUpToolCheckpoint(); });

    expect(toolMock).toHaveBeenCalledTimes(MAX_TOOL_ROUNDS);
    expect(streamMock).toHaveBeenCalledTimes(MAX_TOOL_ROUNDS + 1);
    expect(defined(streamMock.mock.calls[MAX_TOOL_ROUNDS])[4].tools).toEqual([]);
    expect(sentMessages(MAX_TOOL_ROUNDS).at(-1)?.content).toContain(`paused after ${MAX_TOOL_ROUNDS} rounds`);
    expect(result.current.error).toBeNull();
    expect(result.current.msgs.at(-1)).toMatchObject({
      role: "assistant",
      content: `Final summary after ${MAX_TOOL_ROUNDS} tool rounds.`,
    });
    expect(result.current.msgs.at(-1)?.toolRound).toBeUndefined();
    expect(result.current.msgs.at(-1)?.tools).toHaveLength(MAX_TOOL_ROUNDS);
  });

  it("stops immediately if a stubborn model emits tool calls during wrap-up", async () => {
    for (let round = 0; round <= MAX_TOOL_ROUNDS; round += 1) {
      streamsCalls([{ id: `call-${round}`, name: "aiolm_list_directory", arguments: JSON.stringify({ path: `dir-${round}` }) }]);
      if (round < MAX_TOOL_ROUNDS) toolMock.mockResolvedValueOnce(done(`listing ${round}`));
    }
    const { result } = setup();
    await act(async () => { await result.current.send(); });
    await act(async () => { await result.current.wrapUpToolCheckpoint(); });

    expect(streamMock).toHaveBeenCalledTimes(MAX_TOOL_ROUNDS + 1);
    expect(toolMock).toHaveBeenCalledTimes(MAX_TOOL_ROUNDS);
    expect(result.current.error).toMatch(new RegExp(`after ${MAX_TOOL_ROUNDS} tool rounds`));
    expect(result.current.msgs.at(-1)).toMatchObject({ toolRound: "failed" });
    expect(result.current.phase).toBe("idle");
  });

  it("dismisses a checkpoint cleanly and carries a concise tool digest into later messages", async () => {
    for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
      streamsCalls([{ id: `call-${round}`, name: "aiolm_list_directory", arguments: JSON.stringify({ path: `dir-${round}` }) }]);
      toolMock.mockResolvedValueOnce(done(`listing ${round}`));
    }
    streamMock.mockResolvedValueOnce("Got it.");

    const { result } = setup();
    await act(async () => { await result.current.send(); });
    act(() => { result.current.dismissToolCheckpoint(); });

    expect(result.current.toolCheckpoint).toBeNull();
    expect(result.current.error).toBeNull();
    expect(result.current.msgs.at(-1)).toMatchObject({ role: "assistant", interrupted: true });
    expect(result.current.msgs.at(-1)?.tools).toHaveLength(MAX_TOOL_ROUNDS);

    act(() => { result.current.setInput("What folders did you check?"); });
    await act(async () => { await result.current.send(); });
    const historySent = sentMessages(MAX_TOOL_ROUNDS);
    expect(historySent.some((msg) => typeof msg.content === "string" && msg.content.includes("[Tool activity from this unfinished reply:"))).toBe(true);
  });

  it("honors unlimited (0) without pausing at the default round limit", async () => {
    for (let round = 0; round < MAX_TOOL_ROUNDS + 2; round += 1) {
      streamsCalls([{ id: `call-${round}`, name: "aiolm_list_directory", arguments: JSON.stringify({ path: `dir-${round}` }) }]);
      toolMock.mockResolvedValueOnce(done(`listing ${round}`));
    }
    streamMock.mockResolvedValueOnce(`Completed ${MAX_TOOL_ROUNDS + 2} rounds without pausing.`);

    const { result } = setup({ toolRoundLimit: 0 });
    await act(async () => { await result.current.send(); });

    expect(result.current.toolCheckpoint).toBeNull();
    expect(toolMock).toHaveBeenCalledTimes(MAX_TOOL_ROUNDS + 2);
    expect(result.current.msgs.at(-1)?.content).toBe(`Completed ${MAX_TOOL_ROUNDS + 2} rounds without pausing.`);
  });

  it("pauses early on repeated identical failing calls and lets Wrap up explain cleanly", async () => {
    const failingArgs = JSON.stringify({ url: "https://example.invalid/" });
    for (let round = 0; round < 3; round += 1) {
      streamsCalls([{ id: `fetch-${round}`, name: "aiolm_web_fetch", arguments: failingArgs }]);
      webMock.mockRejectedValueOnce(new IpcError("unavailable", "https://example.invalid/ answered HTTP 503"));
    }
    streamMock.mockResolvedValueOnce("The page returned HTTP 503 three times.");

    const { result } = setup({ fileTools: false, webTools: true });
    await act(async () => { await result.current.send(); });

    expect(webMock).toHaveBeenCalledTimes(3);
    expect(streamMock).toHaveBeenCalledTimes(3);
    expect(result.current.toolCheckpoint).toMatchObject({
      reason: "loop_detected",
      loopKind: "repeated_failure",
      toolName: "aiolm_web_fetch",
    });

    await act(async () => { await result.current.wrapUpToolCheckpoint(); });

    expect(streamMock).toHaveBeenCalledTimes(4);
    expect(defined(streamMock.mock.calls[3])[4].tools).toEqual([]);
    expect(sentMessages(3).at(-1)?.content).toContain("repeated tool loop was detected");
    expect(result.current.error).toBeNull();
    expect(result.current.msgs.at(-1)?.content).toBe("The page returned HTTP 503 three times.");
  });

  it("pauses early on consecutive same-tool failures with varying arguments", async () => {
    for (let round = 0; round < 4; round += 1) {
      streamsCalls([{ id: `search-${round}`, name: "aiolm_web_fetch", arguments: JSON.stringify({ url: `https://example.invalid/${round}` }) }]);
      webMock.mockRejectedValueOnce(new IpcError("unavailable", `HTTP 503 #${round}`));
    }
    const { result } = setup({ fileTools: false, webTools: true });
    await act(async () => { await result.current.send(); });

    expect(webMock).toHaveBeenCalledTimes(4);
    expect(streamMock).toHaveBeenCalledTimes(4);
    expect(result.current.toolCheckpoint).toMatchObject({
      reason: "loop_detected",
      loopKind: "tool_error_streak",
      loopCount: 4,
      toolName: "aiolm_web_fetch",
    });
  });

  it("pauses early on identical no-progress repeats and resets loop state on Continue", async () => {
    for (let round = 0; round < 3; round += 1) {
      streamsCalls([{ id: `list-${round}`, name: "aiolm_list_directory", arguments: "{}" }]);
      toolMock.mockResolvedValueOnce(done("empty"));
    }
    streamMock.mockResolvedValueOnce("Resumed after no-progress pause.");

    const { result } = setup();
    await act(async () => { await result.current.send(); });

    expect(result.current.toolCheckpoint).toMatchObject({
      reason: "loop_detected",
      loopKind: "no_progress_repeat",
      loopCount: 3,
      toolName: "aiolm_list_directory",
    });

    await act(async () => { await result.current.continueToolCheckpoint(); });
    expect(result.current.toolCheckpoint).toBeNull();
    expect(result.current.msgs.at(-1)?.content).toBe("Resumed after no-progress pause.");
  });
});

describe("web tool calls", () => {
  it("offers the web tools only while web access is on, and search only with a provider", async () => {
    streamMock.mockResolvedValueOnce("Hi").mockResolvedValueOnce("Hi").mockResolvedValueOnce("Hi");
    const off = setup({ fileTools: false });
    await act(async () => { await off.result.current.send(); });
    const on = setup({ fileTools: false, webTools: true });
    await act(async () => { await on.result.current.send(); });
    const names = (call: number) => defined(streamMock.mock.calls[call])[4].tools?.map((tool) => tool.function.name);
    expect(names(0)).toEqual(["lookup"]);
    expect(names(1)).toEqual(["lookup", "aiolm_web_search", "aiolm_web_fetch"]);
    const pagesOnly = setup({ fileTools: false, webTools: true, webSearch: false });
    await act(async () => { await pagesOnly.result.current.send(); });
    expect(names(2)).toEqual(["lookup", "aiolm_web_fetch"]);
  });

  it("searches without asking and keeps the pages it found on the row", async () => {
    streamsCalls([{ id: "call-a", name: "aiolm_web_search", arguments: JSON.stringify({ query: "river levels" }) }]);
    webMock.mockResolvedValueOnce({ content: "1. River\n   https://r.example/", links: [{ title: "River", url: "https://r.example/" }] });
    streamMock.mockResolvedValueOnce("Levels are normal.");
    const { result } = setup({ fileTools: false, webTools: true });
    await act(async () => { await result.current.send(); });
    expect(webMock).toHaveBeenCalledWith("aiolm_web_search", { query: "river levels" }, expect.any(String));
    expect(result.current.pendingToolCall).toBeNull();
    expect(sentMessages(1).at(-1)).toMatchObject({ role: "tool", tool_call_id: "call-a", content: "1. River\n   https://r.example/" });
    expect(result.current.msgs.at(-1)?.tools?.[0]).toMatchObject({ source: "web", summary: "river levels", status: "done", links: [{ title: "River", url: "https://r.example/" }] });
  });

  it("tells the model when web access was turned off natively", async () => {
    streamsCalls([{ id: "call-a", name: "aiolm_web_fetch", arguments: JSON.stringify({ url: "https://r.example/" }) }]);
    webMock.mockRejectedValueOnce(new IpcError("denied", "web access is turned off"));
    streamMock.mockResolvedValueOnce("Please turn on web access.");
    const { result } = setup({ fileTools: false, webTools: true });
    await act(async () => { await result.current.send(); });
    expect(sentMessages(1).at(-1)).toMatchObject({ content: "Error: web access is turned off" });
    expect(result.current.msgs.at(-1)?.content).toBe("Please turn on web access.");
  });

  it("preserves each earlier round's reasoning on the first row of its tool batch across multi-round web search", async () => {
    streamsCalls([
      { id: "search-1", name: "aiolm_web_search", arguments: JSON.stringify({ query: "topic a" }) },
      { id: "search-2", name: "aiolm_web_search", arguments: JSON.stringify({ query: "topic b" }) },
    ], "Searching both.", "Round 1 reasoning: compare two queries.");
    webMock
      .mockResolvedValueOnce({ content: "Result A", links: [{ title: "A", url: "https://a.example/" }] })
      .mockResolvedValueOnce({ content: "Result B", links: [{ title: "B", url: "https://b.example/" }] });
    streamsCalls([
      { id: "fetch-1", name: "aiolm_web_fetch", arguments: JSON.stringify({ url: "https://a.example/" }) },
    ], "", "Round 2 reasoning: verify details on page A.");
    webMock.mockResolvedValueOnce({ content: "Detailed page A", links: [{ title: "A", url: "https://a.example/" }] });
    streamMock.mockImplementationOnce(async (_url, _key, _model, _messages, _sampling, onDelta) => {
      onDelta({ reasoning: "Final round reasoning: synthesize answer." });
      onDelta({ content: "Final answer." });
      return "Final answer.";
    });

    const { result } = setup({ fileTools: false, webTools: true });
    await act(async () => { await result.current.send(); });

    const reply = defined(result.current.msgs.at(-1));
    expect(reply.content).toBe("Final answer.");
    expect(reply.reasoning).toBe("Final round reasoning: synthesize answer.");
    expect(reply.tools?.map((row) => [row.name, row.reasoning, row.note])).toEqual([
      ["aiolm_web_search", "Round 1 reasoning: compare two queries.", "Searching both."],
      ["aiolm_web_search", undefined, undefined],
      ["aiolm_web_fetch", "Round 2 reasoning: verify details on page A.", undefined],
    ]);
  });

  it("keeps earlier rounds' reasoning when stopped or failed in a follow-up round", async () => {
    streamsCalls([
      { id: "search-1", name: "aiolm_web_search", arguments: JSON.stringify({ query: "river" }) },
    ], "", "Round 1 reasoning.");
    webMock.mockResolvedValueOnce({ content: "1. River", links: [] });
    streamMock.mockImplementationOnce((_url, _key, _model, _messages, _sampling, onDelta, signal) => {
      onDelta({ reasoning: "Round 2 partial reasoning." });
      return new Promise<string>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new DOMException("Stopped", "AbortError")), { once: true });
      });
    });

    const { result } = setup({ fileTools: false, webTools: true });
    let pending!: Promise<void>;
    act(() => { pending = result.current.send(); });
    await vi.waitFor(() => expect(streamMock).toHaveBeenCalledTimes(2));
    await act(async () => {
      result.current.stop();
      await pending;
    });

    const reply = defined(result.current.msgs.at(-1));
    expect(reply.interrupted).toBe(true);
    expect(reply.reasoning).toBe("Round 2 partial reasoning.");
    expect(reply.tools?.[0]?.reasoning).toBe("Round 1 reasoning.");
  });

  it("stops repeated web searches after the provider refuses them, localizes the error, and short-circuits stubborn calls", async () => {
    streamsCalls([
      { id: "search-1", name: "aiolm_web_search", arguments: JSON.stringify({ query: "topic a" }) },
      { id: "search-2", name: "aiolm_web_search", arguments: JSON.stringify({ query: "topic b" }) },
    ]);
    webMock.mockRejectedValueOnce(new IpcError(
      "busy",
      "Tavily is rate limiting searches; try again later or choose another provider in Web access settings under the + menu",
      "web_search_rate_limited",
    ));
    streamMock.mockResolvedValueOnce("검색 한도를 넘어 웹 접근 설정에서 다른 제공자를 선택해 주세요.");

    const { result } = setup({ fileTools: false, webTools: true, locale: "ko" });
    await act(async () => { await result.current.send(); });

    expect(webMock).toHaveBeenCalledTimes(1);
    expect(defined(streamMock.mock.calls[1])[4].tools?.map((tool) => tool.function.name)).toEqual(["lookup", "aiolm_web_fetch"]);
    expect(result.current.error).toBeNull();
    expect(result.current.msgs.at(-1)?.tools?.map((row) => [row.status, row.error])).toEqual([
      ["failed", chatToolCopy.ko.webErrors.rateLimited],
      ["failed", chatToolCopy.ko.webErrors.rateLimited],
    ]);

    // If a stubborn model still emits aiolm_web_search on the next round, it stops immediately with the localized error.
    vi.clearAllMocks();
    streamsCalls([{ id: "search-3", name: "aiolm_web_search", arguments: JSON.stringify({ query: "retry a" }) }]);
    webMock.mockRejectedValueOnce(new IpcError(
      "busy",
      "Tavily is rate limiting searches; try again later or choose another provider in Web access settings under the + menu",
      "web_search_rate_limited",
    ));
    streamsCalls([{ id: "search-4", name: "aiolm_web_search", arguments: JSON.stringify({ query: "retry b" }) }]);

    const stubborn = setup({ fileTools: false, webTools: true, locale: "ko" });
    await act(async () => { await stubborn.result.current.send(); });

    expect(webMock).toHaveBeenCalledTimes(1);
    expect(streamMock).toHaveBeenCalledTimes(2);
    expect(stubborn.result.current.error).toBe(chatToolCopy.ko.webErrors.rateLimited);
    expect(stubborn.result.current.msgs.at(-1)).toMatchObject({ toolRound: "failed" });
  });
});
