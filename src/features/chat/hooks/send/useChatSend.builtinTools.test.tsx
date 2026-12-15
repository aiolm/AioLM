import { useRef, useState } from "react";
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/shared/api/index";
import { chatToolCall, chatWebCall, type ChatToolOutcome } from "@/shared/api/chatTools";
import { IpcError } from "@/shared/api/ipcError";
import { createTestStore } from "@/testing/appStore";
import { defined } from "@/testing/assertDefined";
import { defaultPreferences } from "@/shared/config/preferences";
import type { ChatHistoryMessage, ChatThread } from "@/shared/api/types/conversations";
import type { DocumentAttachment, ImageAttachment } from "@/shared/api/types/media";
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

function setup({ fileTools = true, webTools = false } = {}) {
  const store = createTestStore();
  const preferences = defaultPreferences();
  return renderHook(() => {
    const [msgs, setMsgs] = useState<ChatHistoryMessage[]>([]);
    const [input, setInput] = useState("List the folder");
    const [phase, setPhase] = useState<ChatPhase>("idle");
    const [attachments, setAttachments] = useState<ImageAttachment[]>([]);
    const [documents, setDocuments] = useState<DocumentAttachment[]>([]);
    const atBottomRef = useRef(true);
    const send = useChatSend({
      store, effectiveConfig: store.cfg, modelProfile: null, preferences, webTools, fileTools,
      sessionId: "tools-session", baseUrl: "http://127.0.0.1:8080", apiKey: "test-key", model: "model.gguf",
      activeThread: thread, msgs, setMsgs, input, setInput, phase, setPhase,
      attachments, setAttachments, documents, setDocuments, atBottomRef,
      mcpEntryByFunctionName: new Map([["lookup", { serverId: "catalog", serverName: "Catalog", tool: { name: "lookup", input_schema: { type: "object" } } }]]),
      mcpDefinitions: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
    });
    return { ...send, msgs, phase };
  });
}

type Call = { id: string; name: string; arguments: string };

function streamsCalls(calls: Call[], text = "") {
  streamMock.mockImplementationOnce(async (_url, _key, _model, _messages, _sampling, onDelta) => {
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
    expect(system).toContain("- Web search: off.");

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
    expect(result.current.msgs.at(-1)?.role).toBe("user");
    expect(streamMock).toHaveBeenCalledOnce();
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

  it("stops a model that keeps calling tools", async () => {
    for (let round = 0; round <= MAX_TOOL_ROUNDS; round += 1) {
      streamsCalls([{ id: `call-${round}`, name: "aiolm_list_directory", arguments: "{}" }]);
      toolMock.mockResolvedValueOnce(done("empty"));
    }
    const { result } = setup();
    await act(async () => { await result.current.send(); });
    expect(streamMock).toHaveBeenCalledTimes(MAX_TOOL_ROUNDS + 1);
    expect(result.current.error).toMatch(new RegExp(`after ${MAX_TOOL_ROUNDS} tool rounds`));
    expect(result.current.msgs.at(-1)).toMatchObject({ toolRound: "failed" });
    expect(result.current.phase).toBe("idle");
  });
});

describe("web tool calls", () => {
  it("offers the web tools only while web search is on", async () => {
    streamMock.mockResolvedValueOnce("Hi").mockResolvedValueOnce("Hi");
    const off = setup({ fileTools: false });
    await act(async () => { await off.result.current.send(); });
    const on = setup({ fileTools: false, webTools: true });
    await act(async () => { await on.result.current.send(); });
    const names = (call: number) => defined(streamMock.mock.calls[call])[4].tools?.map((tool) => tool.function.name);
    expect(names(0)).toEqual(["lookup"]);
    expect(names(1)).toEqual(["lookup", "aiolm_web_search", "aiolm_web_fetch"]);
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

  it("tells the model when web search was turned off natively", async () => {
    streamsCalls([{ id: "call-a", name: "aiolm_web_fetch", arguments: JSON.stringify({ url: "https://r.example/" }) }]);
    webMock.mockRejectedValueOnce(new IpcError("denied", "web search is turned off"));
    streamMock.mockResolvedValueOnce("Please turn on web search.");
    const { result } = setup({ fileTools: false, webTools: true });
    await act(async () => { await result.current.send(); });
    expect(sentMessages(1).at(-1)).toMatchObject({ content: "Error: web search is turned off" });
    expect(result.current.msgs.at(-1)?.content).toBe("Please turn on web search.");
  });
});
