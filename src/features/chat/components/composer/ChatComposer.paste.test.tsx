import { useState, type ComponentProps } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/shared/i18n/i18n";
import ChatComposer from "./ChatComposer";

function props(): ComponentProps<typeof ChatComposer> {
  return {
    contextWarning: null, contextSources: [], mcpCatalog: [], selectedMcpTools: [], toggleMcpTool: vi.fn(),
    loadingMcpTools: false, refreshMcpTools: vi.fn(), mcpDefinitions: [], pendingToolCall: null,
    toolCallInProgress: false, onApproveTool: vi.fn(), onRejectTool: vi.fn(), attachments: [],
    onRemoveAttachment: vi.fn(), attachmentStatus: "idle", documents: [], onRemoveDocument: vi.fn(),
    input: "", setInput: vi.fn(), onKeyDown: vi.fn(), disabled: false, phase: "idle", onAddAttachment: vi.fn(),
    onStop: vi.fn(), aborting: false, onSend: vi.fn(), canSend: true, msgsLength: 0,
    responseState: "none", ct: key => key,
  };
}

function Harness({ onSend = vi.fn(), onPasteImages }: { onSend?: () => void; onPasteImages?: (files: File[]) => void }) {
  const [input, setInput] = useState("");
  return <I18nProvider initialLocale="en"><ChatComposer {...props()} input={input} setInput={setInput} onSend={onSend} onPasteImages={onPasteImages} /></I18nProvider>;
}

function paste(textarea: HTMLTextAreaElement, text: string, composing = false) {
  fireEvent.paste(textarea, { clipboardData: { getData: () => text, items: [], files: [] } });
  fireEvent.input(textarea, {
    target: { value: text }, inputType: composing ? "insertCompositionText" : "insertFromPaste",
    data: text, isComposing: composing,
  });
}

const longText = Array.from({ length: 12 }, (_, index) => `line ${index}`).join("\n");

describe("ChatComposer long paste", () => {
  it("keeps the full draft sendable while collapsed", () => {
    const onSend = vi.fn();
    render(<Harness onSend={onSend} />);
    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "chatMessage" });
    paste(textarea, longText);
    expect(textarea).toHaveValue(longText);
    expect(screen.getByRole("button", { name: "Expand" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "send" }));
    expect(onSend).toHaveBeenCalledOnce();
    expect(textarea).toHaveValue(longText);
  });

  it("expands for editing and leaves short pastes inline", () => {
    render(<Harness />);
    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "chatMessage" });
    paste(textarea, "short text");
    expect(screen.queryByRole("button", { name: "Expand" })).not.toBeInTheDocument();
    paste(textarea, longText);
    fireEvent.click(screen.getByRole("button", { name: "Expand" }));
    expect(screen.queryByRole("button", { name: "Expand" })).not.toBeInTheDocument();
    fireEvent.change(textarea, { target: { value: `${longText}\nedited` } });
    expect(textarea).toHaveValue(`${longText}\nedited`);
  });

  it("does not intercept IME composition and resets a collapsed draft on undo", () => {
    render(<Harness />);
    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "chatMessage" });
    fireEvent.compositionStart(textarea);
    paste(textarea, longText, true);
    expect(screen.queryByRole("button", { name: "Expand" })).not.toBeInTheDocument();
    fireEvent.compositionEnd(textarea, { data: longText });
    paste(textarea, longText);
    expect(screen.getByRole("button", { name: "Expand" })).toBeVisible();
    fireEvent.input(textarea, { target: { value: "" }, inputType: "historyUndo", isComposing: false });
    expect(textarea).toHaveValue("");
    expect(screen.queryByRole("button", { name: "Expand" })).not.toBeInTheDocument();
  });

  it("leaves image paste to the attachment handler", () => {
    const onPasteImages = vi.fn();
    render(<Harness onPasteImages={onPasteImages} />);
    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "chatMessage" });
    const file = new File(["x"], "x.png", { type: "image/png" });
    fireEvent.paste(textarea, { clipboardData: {
      getData: () => longText, files: [file],
      items: [{ kind: "file", type: "image/png", getAsFile: () => file }],
    } });
    expect(onPasteImages).toHaveBeenCalledWith([file]);
    expect(screen.queryByRole("button", { name: "Expand" })).not.toBeInTheDocument();
  });
});
