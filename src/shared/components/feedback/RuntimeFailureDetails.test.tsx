import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import RuntimeFailureDetails from "./RuntimeFailureDetails";
import { I18nProvider } from "../../i18n/i18n";
import { diagnosticDetailsCopy } from "../../i18n/copy/diagnosticDetailsCopy";

function renderWithI18n(ui: React.ReactElement) {
  return render(<I18nProvider initialLocale="en">{ui}</I18nProvider>);
}

describe("RuntimeFailureDetails", () => {
  it("offers only the recovery action available for the structured cause", () => {
    const onOpenModels = vi.fn();
    const onOpenApi = vi.fn();
    renderWithI18n(<RuntimeFailureDetails
      error="missing weights"
      code="model_file_missing"
      hint="Restore the model files."
      recovery={{ onOpenModels, onOpenApi }}
    />);
    expect(screen.getByText("Restore the model files.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Check model files" }));
    expect(onOpenModels).toHaveBeenCalledOnce();
    expect(onOpenApi).not.toHaveBeenCalled();
  });

  it("offers model settings recovery for memory exhaustion without pointing to file integrity", () => {
    const onOpenModels = vi.fn();
    renderWithI18n(<RuntimeFailureDetails
      error="native allocation failed"
      code="memory_exhausted"
      hint="The device ran out of memory. Reduce the model or GPU layers."
      recovery={{ onOpenModels }}
    />);
    expect(screen.getByText("The device ran out of memory. Reduce the model or GPU layers.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Check model files" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open model library" }));
    expect(onOpenModels).toHaveBeenCalledOnce();
  });

  it("suppresses a duplicate hint already embedded inside the error message", () => {
    renderWithI18n(<RuntimeFailureDetails
      error="Model load failed: Restore the model files. (missing)"
      code="model_file_missing"
      hint="Restore the model files."
    />);
    expect(screen.queryByText("Restore the model files.")).not.toBeInTheDocument();
  });

  it("does not turn an unclassified engine message into a recovery action", () => {
    const onOpenApi = vi.fn();
    renderWithI18n(<RuntimeFailureDetails
      error="address already in use"
      recovery={{ onOpenApi }}
    />);
    expect(screen.getByText("address already in use")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Check API port" })).not.toBeInTheDocument();
    expect(onOpenApi).not.toHaveBeenCalled();
  });

  it("previews the redacted diagnostic before copying the exact detail", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const error = "engine exited before ready (7). [REDACTED]";
    const log = [
      "C:\\synthetic\\missing model.gguf",
      "token:[REDACTED]",
      "x".repeat(400),
    ].join("\n");
    const { container } = renderWithI18n(<RuntimeFailureDetails error={error} log={log} />);
    fireEvent.click(screen.getByText(diagnosticDetailsCopy.en.showDetails));
    const preview = container.querySelector("pre.app-diagnostic-full")?.textContent ?? "";
    expect(preview).toContain("C:\\synthetic\\missing model.gguf");
    expect(preview).toContain("token:[REDACTED]");
    fireEvent.click(screen.getByRole("button", { name: diagnosticDetailsCopy.en.copy }));
    await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
    expect(writeText).toHaveBeenCalledWith(`${error}\n\n${log}`);
  });
});
