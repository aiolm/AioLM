import { useRef, useState } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/shared/api/index";
import { getChatPersonalization, readSkill, type ChatPersonalization, type ChatSkill } from "@/shared/api/personalization";
import { notifyCompletion } from "@/shared/lib/notifications";
import { createTestStore } from "@/testing/appStore";
import { defined } from "@/testing/assertDefined";
import type { ChatHistoryMessage, ChatThread } from "@/shared/api/types/conversations";
import type { DocumentAttachment, ImageAttachment } from "@/shared/api/types/media";
import { defaultPreferences } from "@/shared/config/preferences";
import { useChatSend } from "./useChatSend";
import type { ChatPhase } from "../../lib/send/chatSendTypes";
import type { ChatMcpTool } from "../conversation/useChatMcpTools";

vi.mock("@/shared/api/index", () => ({
  chatStream: vi.fn(),
  serverActivity: vi.fn(async () => undefined),
  mcpCallTool: vi.fn(async () => ({ content: "Tool result" })),
}));
vi.mock("@/shared/api/personalization", () => ({
  getChatPersonalization: vi.fn(),
  readSkill: vi.fn(),
  PERSONALIZATION_CHANGED_EVENT: "aiolm-personalization-changed",
}));
vi.mock("@/shared/lib/notifications", () => ({ notifyCompletion: vi.fn(async () => undefined) }));

const streamMock = vi.mocked(api.chatStream);
const loadMock = vi.mocked(getChatPersonalization);
const readMock = vi.mocked(readSkill);
const notifyMock = vi.mocked(notifyCompletion);

const pdf: ChatSkill = { id: "aiolm:pdf", name: "pdf", description: "Work with PDF files", source: "aiolm", path: "synthetic/aiolm/skills/pdf" };
const review: ChatSkill = { id: "agents:review", name: "review", description: "Review code", source: "agents", path: "synthetic/agents/skills/review" };

function context(overrides: Partial<ChatPersonalization> = {}): ChatPersonalization {
  return {
    // Deliberately AioLM first: the chat must still put the general file first.
    instructions: [
      { source: "aiolm", path: "synthetic/aiolm/AGENTS.md", exists: true, content: "AIOLM-RULE", revision: "r2" },
      { source: "agents", path: "synthetic/agents/AGENTS.md", exists: true, content: "AGENTS-RULE", revision: "r1" },
    ],
    skills: [pdf, review],
    warnings: [],
    skill_warnings: [],
    ...overrides,
  };
}

const thread: ChatThread = { id: "t1", title: "Synthetic chat", systemPrompt: "THREAD-PROMPT", messages: [], createdAt: 1, updatedAt: 1 };

function setup(options: { input?: string; selected?: string[]; ctxSize?: number; withMcp?: boolean; engine?: Parameters<typeof useChatSend>[0]["engine"]; autoSkills?: boolean; omitPreferences?: boolean; threadAutoSkills?: boolean } = {}) {
  const defaults = defaultPreferences();
  const preferences = options.omitPreferences
    ? undefined
    : { ...defaults, personalization: { ...defaults.personalization, autoSkills: options.autoSkills ?? true } };
  const activeThread = options.threadAutoSkills === undefined ? thread : { ...thread, autoSkills: options.threadAutoSkills };
  const store = createTestStore(options.ctxSize ? { ctx_size: options.ctxSize } : {});
  const accepted = vi.fn();
  const hook = renderHook(() => {
    const [msgs, setMsgs] = useState<ChatHistoryMessage[]>([]);
    const [input, setInput] = useState(options.input ?? "Hello");
    const [phase, setPhase] = useState<ChatPhase>("idle");
    const [attachments, setAttachments] = useState<ImageAttachment[]>([]);
    const [documents, setDocuments] = useState<DocumentAttachment[]>([]);
    const atBottomRef = useRef(true);
    const send = useChatSend({
      store, effectiveConfig: store.cfg, modelProfile: null, engine: options.engine, preferences,
      sessionId: "skills-session", baseUrl: "http://127.0.0.1:8080", apiKey: "test-key", model: "model.gguf",
      activeThread, msgs, setMsgs, input, setInput, phase, setPhase,
      attachments, setAttachments, documents, setDocuments, atBottomRef,
      mcpEntryByFunctionName: options.withMcp
        ? new Map([["catalog__lookup", { serverId: "catalog", serverName: "Catalog", tool: { name: "lookup", input_schema: { type: "object" } } }]])
        : new Map<string, ChatMcpTool>(),
      mcpDefinitions: options.withMcp ? [{ type: "function", function: { name: "catalog__lookup", parameters: { type: "object" } } }] : [],
      selectedSkillIds: options.selected ?? [], onSkillsAccepted: accepted,
    });
    return { ...send, msgs, input, setInput, phase };
  });
  return { ...hook, accepted };
}

function answers(text: string) {
  streamMock.mockImplementationOnce(async (_url, _key, _model, _messages, _sampling, onDelta) => {
    onDelta({ content: text });
    return text;
  });
}

function callsTool(name: string, args: string) {
  streamMock.mockImplementationOnce(async (_url, _key, _model, _messages, _sampling, onDelta) => {
    onDelta({ tool_calls: [{ index: 0, id: "call-1", name, arguments: args }] });
    return "";
  });
}

const requestMessages = (call: number) => defined(streamMock.mock.calls[call])[3];
function textContent(content: api.ChatMessage["content"]): string {
  expect(typeof content).toBe("string");
  if (typeof content !== "string") throw new Error("Expected text content");
  return content;
}
const systemText = (call: number) => textContent(defined(requestMessages(call)[0]).content);

beforeEach(() => {
  vi.clearAllMocks();
  streamMock.mockReset();
  loadMock.mockReset();
  readMock.mockReset();
  loadMock.mockResolvedValue(context());
  readMock.mockImplementation(async (id) => ({ skill: [pdf, review].find((skill) => skill.id === id)!, content: `BODY-OF-${id}` }));
  vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1);
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);
});

describe("chat personalization", () => {
  it("puts .agents then .aiolm instructions before the conversation prompt without saving them in history", async () => {
    answers("Done");
    const { result } = setup();
    await act(async () => { await result.current.send(); });
    const system = systemText(0);
    expect(system.indexOf("AGENTS-RULE")).toBeLessThan(system.indexOf("AIOLM-RULE"));
    expect(system.indexOf("AIOLM-RULE")).toBeLessThan(system.indexOf("THREAD-PROMPT"));
    expect(system).toContain("id: aiolm:pdf");
    expect(system).not.toContain("BODY-OF");
    expect(defined(streamMock.mock.calls[0])[4].tools?.map((tool) => tool.function.name)).toEqual(["aiolm_read_skill"]);
    expect(JSON.stringify(result.current.msgs)).not.toContain("AGENTS-RULE");
    expect(thread.systemPrompt).toBe("THREAD-PROMPT");
  });

  it("sends the conversation prompt unchanged when there is nothing local", async () => {
    loadMock.mockResolvedValue({ instructions: [{ source: "agents", path: "synthetic/a", exists: false, content: "", revision: null }], skills: [], warnings: [], skill_warnings: [] });
    answers("Done");
    const { result } = setup();
    await act(async () => { await result.current.send(); });
    expect(systemText(0)).toBe("THREAD-PROMPT");
    expect(defined(streamMock.mock.calls[0])[4].tools).toEqual([]);
  });

  it("leaves the automatic skill catalog out for a runtime without tool calls but keeps chosen skills", async () => {
    const engine = { provider: "custom.synthetic" as const, runtime_id: "synthetic", upstream_model: "model.gguf",
      modalities: { text: true, image: false, audio: false, video: false }, tasks: ["generate"], request_fields: {},
      chat_supported: true, tools_auto: false };
    answers("Done");
    const { result } = setup({ input: "Use the pdf helper", selected: ["aiolm:pdf"], engine });
    await act(async () => { await result.current.send(); });
    expect(defined(streamMock.mock.calls[0])[4].tools).toEqual([]);
    expect(systemText(0)).not.toContain("aiolm_read_skill");
    expect(systemText(0)).not.toContain("id: agents:review");
    expect(systemText(0)).toContain("BODY-OF-aiolm:pdf");
    expect(systemText(0)).toContain("AGENTS-RULE");
  });

  it("leaves the skill catalog out when automatic skills are off but keeps chosen skills", async () => {
    answers("Done");
    const { result } = setup({ input: "Use the pdf helper", selected: ["aiolm:pdf"], autoSkills: false });
    await act(async () => { await result.current.send(); });
    expect(defined(streamMock.mock.calls[0])[4].tools?.map((tool) => tool.function.name) ?? []).not.toContain("aiolm_read_skill");
    expect(systemText(0)).not.toContain("id: agents:review");
    expect(systemText(0)).toContain("BODY-OF-aiolm:pdf");

    answers("Done");
    const on = setup({ input: "Hello" });
    await act(async () => { await on.result.current.send(); });
    expect(systemText(1)).toContain("id: agents:review");
    expect(defined(streamMock.mock.calls[1])[4].tools?.map((tool) => tool.function.name)).toContain("aiolm_read_skill");
  });

  it("keeps automatic skills off by default when using defaultPreferences or omitted preferences", async () => {
    answers("Done");
    const usingDefaults = setup({ input: "Hello", autoSkills: defaultPreferences().personalization.autoSkills });
    await act(async () => { await usingDefaults.result.current.send(); });
    expect(defined(streamMock.mock.calls[0])[4].tools?.map((tool) => tool.function.name) ?? []).not.toContain("aiolm_read_skill");
    expect(systemText(0)).not.toContain("id: agents:review");

    answers("Done");
    const omitted = setup({ input: "Use the pdf helper", selected: ["aiolm:pdf"], omitPreferences: true });
    await act(async () => { await omitted.result.current.send(); });
    expect(defined(streamMock.mock.calls[1])[4].tools?.map((tool) => tool.function.name) ?? []).not.toContain("aiolm_read_skill");
    expect(systemText(1)).not.toContain("id: agents:review");
    expect(systemText(1)).toContain("BODY-OF-aiolm:pdf");
  });

  it("lets a conversation override the Settings automatic skills default in both directions", async () => {
    answers("Done");
    const enabledInThread = setup({ input: "Hello", autoSkills: false, threadAutoSkills: true });
    await act(async () => { await enabledInThread.result.current.send(); });
    expect(defined(streamMock.mock.calls[0])[4].tools?.map((tool) => tool.function.name)).toContain("aiolm_read_skill");
    expect(systemText(0)).toContain("id: agents:review");

    answers("Done");
    const disabledInThread = setup({ input: "Hello", autoSkills: true, threadAutoSkills: false });
    await act(async () => { await disabledInThread.result.current.send(); });
    expect(defined(streamMock.mock.calls[1])[4].tools?.map((tool) => tool.function.name) ?? []).not.toContain("aiolm_read_skill");
    expect(systemText(1)).not.toContain("id: agents:review");
  });

  it("includes skills chosen via /skills and leaves literal $ tokens untouched in user prose", async () => {
    answers("Done");
    const { result, accepted } = setup({ input: "Summarize $review for the $5 invoice, and ignore $missing-skill", selected: ["aiolm:pdf"] });
    await act(async () => { await result.current.send(); });
    expect(readMock.mock.calls).toEqual([["aiolm:pdf", "t1"]]);
    expect(systemText(0).split("BODY-OF-aiolm:pdf").length - 1).toBe(1);
    expect(accepted).toHaveBeenCalledOnce();
    expect(result.current.input).toBe("");
    expect(result.current.msgs[0]).toMatchObject({ role: "user", content: "Summarize $review for the $5 invoice, and ignore $missing-skill" });
  });

  it("keeps the draft and selection when a chosen skill is no longer available", async () => {
    const { result, accepted } = setup({ input: "Please use the missing skill", selected: ["aiolm:missing"] });
    await act(async () => { await result.current.send(); });
    expect(result.current.error).toContain("aiolm:missing");
    expect(streamMock).not.toHaveBeenCalled();
    expect(readMock).not.toHaveBeenCalled();
    expect(result.current.input).toBe("Please use the missing skill");
    expect(accepted).not.toHaveBeenCalled();
    expect(result.current.phase).toBe("idle");
  });

  it("shows a load failure instead of silently sending without instructions", async () => {
    loadMock.mockRejectedValueOnce(new Error("permission denied"));
    const { result } = setup();
    await act(async () => { await result.current.send(); });
    expect(result.current.error).toContain("permission denied");
    expect(streamMock).not.toHaveBeenCalled();
    expect(result.current.input).toBe("Hello");
  });

  it("surfaces unreadable or oversized file warnings", async () => {
    loadMock.mockResolvedValue(context({ warnings: ["synthetic/AGENTS.md is not UTF-8 text."], skill_warnings: ["skills/huge/SKILL.md exceeds 64 KiB and was skipped."] }));
    answers("Done");
    const { result } = setup();
    await act(async () => { await result.current.send(); });
    expect(result.current.personalizationWarnings).toEqual(["synthetic/AGENTS.md is not UTF-8 text.", "skills/huge/SKILL.md exceeds 64 KiB and was skipped."]);
    // Kept apart from the per-turn warnings so the composer can offer a dismiss.
    expect(result.current.contextWarning).toBeNull();
  });

  it("names skill problems only for turns that offer or invoke skills", async () => {
    const skillProblem = "skills/huge/SKILL.md exceeds 64 KiB and was skipped.";
    loadMock.mockResolvedValue(context({ skill_warnings: [skillProblem] }));
    answers("Done");
    const off = setup({ autoSkills: false });
    await act(async () => { await off.result.current.send(); });
    expect(off.result.current.personalizationWarnings).toEqual([]);

    answers("Done");
    const chosen = setup({ input: "Use the pdf helper", selected: ["aiolm:pdf"], autoSkills: false });
    await act(async () => { await chosen.result.current.send(); });
    expect(chosen.result.current.personalizationWarnings).toEqual([skillProblem]);

    // Instruction problems apply to every turn.
    loadMock.mockResolvedValue(context({ warnings: ["synthetic/AGENTS.md is not UTF-8 text."], skill_warnings: [skillProblem] }));
    answers("Done");
    const instructions = setup({ autoSkills: false });
    await act(async () => { await instructions.result.current.send(); });
    expect(instructions.result.current.personalizationWarnings).toEqual(["synthetic/AGENTS.md is not UTF-8 text."]);

    // When automatic skills are enabled, broken skills are still reported even if none loaded into the catalog.
    loadMock.mockResolvedValue(context({ instructions: [], skills: [], warnings: [], skill_warnings: [skillProblem] }));
    answers("Done");
    const brokenCatalog = setup({ autoSkills: true });
    await act(async () => { await brokenCatalog.result.current.send(); });
    expect(brokenCatalog.result.current.personalizationWarnings).toEqual([skillProblem]);

    // Runtimes without automatic tool calls stay quiet when no skill was explicitly chosen.
    answers("Done");
    const noToolsEngine = setup({
      autoSkills: true,
      engine: {
        provider: "custom.synthetic" as const,
        runtime_id: "synthetic",
        upstream_model: "model.gguf",
        modalities: { text: true, image: false, audio: false, video: false },
        tasks: ["generate"],
        request_fields: {},
        chat_supported: true,
        tools_auto: false,
      },
    });
    await act(async () => { await noToolsEngine.result.current.send(); });
    expect(noToolsEngine.result.current.personalizationWarnings).toEqual([]);
  });

  it("reads a catalog skill automatically, continues the stream and announces only the final answer", async () => {
    callsTool("aiolm_read_skill", JSON.stringify({ id: "agents:review" }));
    answers("Reviewed");
    const { result } = setup();
    await act(async () => { await result.current.send(); });
    expect(result.current.pendingToolCall).toBeNull();
    expect(readMock.mock.calls).toEqual([["agents:review", "t1"]]);
    const followup = requestMessages(1);
    expect(followup.at(-1)).toMatchObject({ role: "tool", name: "aiolm_read_skill", tool_call_id: "call-1" });
    expect(textContent(followup.at(-1)!.content)).toContain("BODY-OF-agents:review");
    expect(followup[0]).toEqual(requestMessages(0)[0]);
    expect(result.current.msgs.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(result.current.msgs.at(-1)).toMatchObject({ content: "Reviewed" });
    expect(JSON.stringify(result.current.msgs)).not.toContain("BODY-OF");
    expect(notifyMock.mock.calls).toEqual([["chat"]]);
  });

  it("still requires approval for MCP tools", async () => {
    callsTool("catalog__lookup", "{}");
    const { result } = setup({ withMcp: true });
    await act(async () => { await result.current.send(); });
    expect(result.current.pendingToolCall).toMatchObject({ toolName: "lookup" });
    expect(streamMock).toHaveBeenCalledOnce();
    expect(defined(streamMock.mock.calls[0])[4].tools?.map((tool) => tool.function.name)).toEqual(["catalog__lookup", "aiolm_read_skill"]);
  });

  it.each([
    ["a path-like id", JSON.stringify({ id: "../../secrets/SKILL.md" })],
    ["an id outside the catalog", JSON.stringify({ id: "agents:other" })],
    ["extra arguments", JSON.stringify({ id: "aiolm:pdf", path: "C:/x" })],
    ["invalid JSON", "{"],
  ])("answers %s with an error without touching the native reader", async (_label, args) => {
    callsTool("aiolm_read_skill", args);
    answers("Recovered");
    const { result } = setup();
    await act(async () => { await result.current.send(); });
    expect(readMock).not.toHaveBeenCalled();
    expect(textContent(requestMessages(1).at(-1)!.content)).toMatch(/^Error: /);
    expect(result.current.msgs.at(-1)).toMatchObject({ content: "Recovered" });
  });

  it("keeps answering skill reads past the former four-read limit until the model replies", async () => {
    const skills: ChatSkill[] = Array.from({ length: 5 }, (_, index) => ({
      id: `aiolm:skill-${index}`,
      name: `skill-${index}`,
      description: `Skill ${index}`,
      source: "aiolm",
      path: `synthetic/aiolm/skills/skill-${index}`,
    }));
    loadMock.mockResolvedValueOnce(context({ skills }));
    readMock.mockImplementation(async (id) => ({ skill: skills.find((skill) => skill.id === id)!, content: `BODY-OF-${id}` }));
    for (const skill of skills) callsTool("aiolm_read_skill", JSON.stringify({ id: skill.id }));
    answers("Done after five reads");
    const { result } = setup();
    await act(async () => { await result.current.send(); });
    expect(streamMock).toHaveBeenCalledTimes(6);
    expect(result.current.error).toBeNull();
    expect(result.current.msgs.at(-1)).toMatchObject({ role: "assistant", content: "Done after five reads" });
  });

  it("applies a file change to the next turn only and retries with the original snapshot", async () => {
    streamMock.mockRejectedValueOnce(new Error("HTTP 500"));
    const { result } = setup();
    await act(async () => { await result.current.send(); });
    expect(result.current.error).toBe("HTTP 500");
    loadMock.mockResolvedValue(context({ instructions: [{ source: "agents", path: "synthetic/agents/AGENTS.md", exists: true, content: "CHANGED-RULE", revision: "r3" }] }));
    answers("Retried");
    await act(async () => { await result.current.send(true); });
    expect(loadMock).toHaveBeenCalledOnce();
    expect(systemText(1)).toBe(systemText(0));
    expect(systemText(1)).toContain("AGENTS-RULE");
    act(() => result.current.setInput("Next turn"));
    answers("Next");
    await act(async () => { await result.current.send(); });
    expect(loadMock).toHaveBeenCalledTimes(2);
    expect(systemText(2)).toContain("CHANGED-RULE");
    expect(systemText(2)).not.toContain("AGENTS-RULE");
  });

  it("retries a failed skill follow-up with the original request and the skill body already read", async () => {
    callsTool("aiolm_read_skill", JSON.stringify({ id: "aiolm:pdf" }));
    streamMock.mockRejectedValueOnce(new Error("HTTP 500"));
    const { result } = setup({ input: "Summarize the PDF" });
    await act(async () => { await result.current.send(); });
    expect(result.current.error).toBe("HTTP 500");
    expect(result.current.failedRef.current).toMatchObject({ text: "Summarize the PDF" });
    const failedHistory = requestMessages(1);

    // The files change on disk before the user retries.
    loadMock.mockResolvedValue(context({ instructions: [], skills: [] }));
    readMock.mockResolvedValue({ skill: pdf, content: "CHANGED-BODY" });
    answers("Summary");
    await act(async () => { await result.current.send(true); });
    expect(streamMock).toHaveBeenCalledTimes(3);
    expect(requestMessages(2)).toEqual(failedHistory);
    expect(textContent(requestMessages(2).at(-1)!.content)).toContain("BODY-OF-aiolm:pdf");
    expect(loadMock).toHaveBeenCalledOnce();
    expect(readMock).toHaveBeenCalledOnce();
    expect(result.current.msgs.map((message) => [message.role, message.content])).toEqual([["user", "Summarize the PDF"], ["assistant", "Summary"]]);
    expect(notifyMock.mock.calls).toEqual([["chat"]]);
  });

  it("does not offer to retry an earlier failure when a new message fails during preparation", async () => {
    streamMock.mockRejectedValueOnce(new Error("HTTP 500"));
    const { result } = setup({ input: "First" });
    await act(async () => { await result.current.send(); });
    expect(result.current.failedRef.current).not.toBeNull();
    loadMock.mockRejectedValueOnce(new Error("permission denied"));
    act(() => result.current.setInput("Second attempt"));
    await act(async () => { await result.current.send(); });
    expect(result.current.error).toContain("permission denied");
    expect(result.current.failedRef.current).toBeNull();
    expect(result.current.input).toBe("Second attempt");
    expect(streamMock).toHaveBeenCalledOnce();
  });

  it("keeps the snapshot through an MCP follow-up even when files change", async () => {
    callsTool("catalog__lookup", "{}");
    const { result } = setup({ withMcp: true });
    await act(async () => { await result.current.send(); });
    loadMock.mockResolvedValue(context({ instructions: [] }));
    answers("Final");
    await act(async () => { await result.current.approvePendingTool(); });
    expect(loadMock).toHaveBeenCalledOnce();
    expect(systemText(1)).toBe(systemText(0));
    expect(notifyMock.mock.calls).toEqual([["chat"]]);
  });

  it("does not start a request when stopped while instructions load", async () => {
    let resolveLoad!: (value: ChatPersonalization) => void;
    loadMock.mockReturnValueOnce(new Promise((resolve) => { resolveLoad = resolve; }));
    const { result, accepted } = setup({ input: "Hello", selected: ["aiolm:pdf"] });
    let sending!: Promise<void>;
    act(() => { sending = result.current.send(); });
    await waitFor(() => expect(loadMock).toHaveBeenCalledOnce());
    expect(result.current.phase).toBe("preparing");
    act(() => result.current.stop());
    await act(async () => { resolveLoad(context()); await sending; });
    expect(readMock).not.toHaveBeenCalled();
    expect(streamMock).not.toHaveBeenCalled();
    expect(result.current.input).toBe("Hello");
    expect(accepted).not.toHaveBeenCalled();
    expect(result.current.phase).toBe("idle");
  });

  it("does not continue when stopped while a skill is read", async () => {
    callsTool("aiolm_read_skill", JSON.stringify({ id: "aiolm:pdf" }));
    let resolveRead!: (value: { skill: ChatSkill; content: string }) => void;
    readMock.mockReturnValueOnce(new Promise((resolve) => { resolveRead = resolve; }));
    const { result } = setup();
    let sending!: Promise<void>;
    act(() => { sending = result.current.send(); });
    await waitFor(() => expect(readMock).toHaveBeenCalledOnce());
    expect(result.current.phase).toBe("preparing");
    act(() => result.current.stop());
    await act(async () => { resolveRead({ skill: pdf, content: "BODY" }); await sending; });
    expect(streamMock).toHaveBeenCalledOnce();
    expect(result.current.phase).toBe("idle");
    expect(notifyMock).not.toHaveBeenCalled();
  });

  it("refuses to send instructions that exceed the context budget instead of truncating them", async () => {
    loadMock.mockResolvedValue(context({ instructions: [{ source: "agents", path: "synthetic/agents/AGENTS.md", exists: true, content: "rule ".repeat(2000), revision: "r1" }] }));
    const { result } = setup({ ctxSize: 512 });
    await act(async () => { await result.current.send(); });
    expect(result.current.error).toMatch(/more than this model's 384-token context budget/);
    expect(streamMock).not.toHaveBeenCalled();
    expect(result.current.input).toBe("Hello");
  });

  it("refuses a skill tool result that would overflow the context budget", async () => {
    callsTool("aiolm_read_skill", JSON.stringify({ id: "aiolm:pdf" }));
    readMock.mockResolvedValueOnce({ skill: pdf, content: "step ".repeat(2000) });
    const { result } = setup({ ctxSize: 1024 });
    await act(async () => { await result.current.send(); });
    expect(result.current.error).toMatch(/^Skill pdf would bring this request/);
    expect(streamMock).toHaveBeenCalledOnce();
    expect(notifyMock).not.toHaveBeenCalled();
  });
});
