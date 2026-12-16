import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/shared/i18n/i18n";
import ContextMeter, { shortTokens, type ContextMeterProps } from "./ContextMeter";

beforeEach(() => {
  localStorage.clear();
});

function show(props: Partial<ContextMeterProps>) {
  const onSetSize = vi.fn();
  render(
    <I18nProvider initialLocale="en">
      <ContextMeter locale="en" used={12_300} limit={{ size: 32_768, source: "engine" }} stale={false} autoCompact onSetSize={onSetSize} {...props} />
    </I18nProvider>,
  );
  return onSetSize;
}

describe("ContextMeter", () => {
  it("shows the share of the context in use and where the size came from", () => {
    show({});
    const meter = screen.getByRole("meter", { name: /Context used/ });
    expect(meter).toHaveClass("is-normal");
    expect(meter).toHaveAttribute("aria-valuenow", "12300");
    expect(meter).toHaveAttribute("aria-valuemax", "32768");
    expect(Array.from(meter.children).map((child) => child.className)).toEqual([
      "chat-context-meter-tokens",
      "chat-context-meter-ring",
      "chat-context-meter-percent",
    ]);
    expect(meter.children[0]).toHaveTextContent("12.3k / 32.8k");
    const ring = meter.children[1] as HTMLElement;
    expect(ring).toHaveAttribute("aria-hidden", "true");
    expect(ring.style.getPropertyValue("--context-fill")).toBe("37.5");
    expect(meter.children[2]).toHaveTextContent("38%");
    expect(meter.getAttribute("title")).toContain("12,300 of 32,768 tokens");
    expect(meter.getAttribute("title")).toContain("The engine reported this size, or showed it by rejecting or cutting a request.");
    expect(meter.getAttribute("title")).toContain("Past 75%, earlier messages are summarized");
    // A size the engine reports is not for the user to override.
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("warns past the summary threshold and near the end of the context", () => {
    show({ used: 25_000 });
    const meter = screen.getByRole("meter", { name: /Context used/ });
    expect(meter).toHaveClass("is-warning");
    expect(meter.querySelector(".chat-context-meter-percent")).toHaveTextContent("76%");
  });

  it("marks the danger zone and a count from another model", () => {
    show({ used: 30_000, stale: true });
    const meter = screen.getByRole("meter", { name: /Context used/ });
    expect(meter).toHaveClass("is-danger", "is-stale");
    expect(meter.querySelector(".chat-context-meter-percent")).toHaveTextContent("92%");
    expect(meter.getAttribute("title")).toContain("previously selected model");
  });

  it("shows nothing before the engine has counted a reply", () => {
    const { container } = render(<ContextMeter locale="en" used={null} limit={{ size: 4096, source: "engine" }} stale={false} autoCompact />);
    expect(container).toBeEmptyDOMElement();
  });

  it("lets the user set the size of an engine that does not report one, or go back to automatic", () => {
    const onSetSize = show({ used: 3_000, limit: { size: 4096, source: "assumed" } });
    const button = screen.getByRole("button", { name: /Context used/ });
    expect(button.querySelector(".chat-context-meter-tokens")).toHaveTextContent("3.0k / 4.1k?");
    expect(button.querySelector(".chat-context-meter-ring")).not.toBeNull();
    expect(button.querySelector(".chat-context-meter-percent")).toHaveTextContent("73%");
    fireEvent.click(button);
    const dialog = screen.getByRole("dialog", { name: "Context size" });
    const input = within(dialog).getByLabelText("Context size (tokens)");
    fireEvent.change(input, { target: { value: "100" } });
    expect(within(dialog).getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.change(input, { target: { value: "5000000000" } });
    expect(within(dialog).getByRole("button", { name: "Save" })).toBeDisabled();
    expect(input).toHaveAttribute("aria-invalid", "true");
    fireEvent.change(input, { target: { value: "65536" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(onSetSize).toHaveBeenCalledWith(65536);
  });

  it("clears a size the user set when the field is left empty", () => {
    const onSetSize = show({ limit: { size: 65_536, source: "user" } });
    fireEvent.click(screen.getByRole("button", { name: /Context used/ }));
    const dialog = screen.getByRole("dialog", { name: "Context size" });
    fireEvent.change(within(dialog).getByLabelText("Context size (tokens)"), { target: { value: "" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(onSetSize).toHaveBeenCalledWith(null);
  });

  it("shows estimated counts without claiming engine measurement", () => {
    show({ used: 2_400, estimated: true, limit: { size: 16_384, source: "model" } });
    const meter = screen.getByRole("button", { name: /Context used/ });
    expect(meter.querySelector(".chat-context-meter-tokens")).toHaveTextContent("~2.4k / 16.4k");
    expect(meter.querySelector(".chat-context-meter-ring")).not.toBeNull();
    expect(meter.querySelector(".chat-context-meter-percent")).toHaveTextContent("15%");
    expect(meter).not.toHaveClass("is-prompt");
    expect(meter.getAttribute("title")).toContain("Estimated 2,400 of 16,384 tokens");
    expect(meter.getAttribute("title")).toContain("No engine token count is available");
    expect(meter.getAttribute("title")).not.toContain("by the engine's count");
  });

  it("prompts once when an engine reports neither size nor token counts, then remembers per model", () => {
    const first = render(
      <I18nProvider initialLocale="en">
        <ContextMeter locale="en" used={1_200} estimated limit={{ size: 4096, source: "assumed" }}
          stale={false} autoCompact promptKey="custom.synthetic\nmodel-a" onSetSize={vi.fn()} />
      </I18nProvider>,
    );
    const button = screen.getByRole("button", { name: /Context used/ });
    expect(button).toHaveClass("is-prompt");
    expect(button.querySelector(".chat-context-meter-tokens")).toHaveTextContent("~1.2k / 4.1k?");
    expect(button.querySelector(".chat-context-meter-ring")).not.toBeNull();
    expect(button.querySelector(".chat-context-meter-percent")).toHaveTextContent("29%");
    expect(button.querySelector(".chat-context-meter-action")).toHaveTextContent("· Set size");
    expect(button.getAttribute("title")).toContain("neither its context size nor token counts");

    fireEvent.click(button);
    fireEvent.click(within(screen.getByRole("dialog", { name: "Context size" })).getByRole("button", { name: "Cancel" }));
    expect(button).not.toHaveClass("is-prompt");
    expect(button.querySelector(".chat-context-meter-tokens")).toHaveTextContent("~1.2k / 4.1k?");
    expect(button.querySelector(".chat-context-meter-ring")).not.toBeNull();
    expect(button.querySelector(".chat-context-meter-percent")).toHaveTextContent("29%");
    expect(button.querySelector(".chat-context-meter-action")).toBeNull();
    first.unmount();

    const sameTarget = render(
      <I18nProvider initialLocale="en">
        <ContextMeter locale="en" used={1_200} estimated limit={{ size: 4096, source: "assumed" }}
          stale={false} autoCompact promptKey="custom.synthetic\nmodel-a" onSetSize={vi.fn()} />
      </I18nProvider>,
    );
    expect(screen.getByRole("button", { name: /Context used/ })).not.toHaveClass("is-prompt");
    sameTarget.unmount();

    render(
      <I18nProvider initialLocale="en">
        <ContextMeter locale="en" used={1_200} estimated limit={{ size: 4096, source: "assumed" }}
          stale={false} autoCompact promptKey="custom.synthetic\nmodel-b" onSetSize={vi.fn()} />
      </I18nProvider>,
    );
    expect(screen.getByRole("button", { name: /Context used/ })).toHaveClass("is-prompt");
  });

  it("clamps the fill ring when usage exceeds the limit and omits ring and percentage without a limit", () => {
    const over = render(
      <I18nProvider initialLocale="en">
        <ContextMeter locale="en" used={5_000} limit={{ size: 4096, source: "engine" }} stale={false} autoCompact />
      </I18nProvider>,
    );
    const overMeter = screen.getByRole("meter", { name: /Context used/ });
    expect(overMeter).toHaveAttribute("aria-valuenow", "4096");
    expect((overMeter.querySelector(".chat-context-meter-ring") as HTMLElement).style.getPropertyValue("--context-fill")).toBe("100");
    expect(overMeter.querySelector(".chat-context-meter-percent")).toHaveTextContent("122%");
    over.unmount();

    const unloaded = render(
      <I18nProvider initialLocale="en">
        <ContextMeter locale="en" used={1_500} limit={null} stale={false} autoCompact />
      </I18nProvider>,
    );
    const noLimit = screen.getByRole("img", { name: /Context used/ });
    expect(noLimit.querySelector(".chat-context-meter-tokens")).toHaveTextContent("1.5k");
    expect(noLimit.querySelector(".chat-context-meter-ring")).toBeNull();
    expect(noLimit.querySelector(".chat-context-meter-percent")).toBeNull();

    unloaded.rerender(
      <I18nProvider initialLocale="en">
        <ContextMeter locale="en" used={1_550} limit={null} stale={false} autoCompact />
      </I18nProvider>,
    );
    expect(noLimit.querySelector(".chat-context-meter-tokens")).toHaveTextContent("~1.6k");
  });

  it("shortens counts to fit beside the send button", () => {
    expect(shortTokens(0)).toBe("0.0k");
    expect(shortTokens(0, true)).toBe("~0.0k");
    expect(shortTokens(1)).toBe("~0.1k");
    expect(shortTokens(49)).toBe("~0.1k");
    expect(shortTokens(99)).toBe("~0.1k");
    expect(shortTokens(100)).toBe("0.1k");
    expect(shortTokens(100, true)).toBe("~0.1k");
    expect(shortTokens(149)).toBe("~0.1k");
    expect(shortTokens(150)).toBe("~0.2k");
    expect(shortTokens(950)).toBe("~1.0k");
    expect(shortTokens(1000)).toBe("1.0k");
    expect(shortTokens(1000, true)).toBe("~1.0k");
    expect(shortTokens(1049)).toBe("~1.0k");
    expect(shortTokens(1050)).toBe("~1.1k");
    expect(shortTokens(4096)).toBe("~4.1k");
    expect(shortTokens(12_300)).toBe("12.3k");
    expect(shortTokens(32_000)).toBe("32.0k");
    expect(shortTokens(32_768)).toBe("~32.8k");
    expect(shortTokens(65_536)).toBe("~65.5k");
    expect(shortTokens(131_072)).toBe("~131.1k");
    expect(shortTokens(262_144)).toBe("~262.1k");
    expect(shortTokens(4096, false, false)).toBe("4.1k");
    expect(shortTokens(32_768, false, false)).toBe("32.8k");
    expect(shortTokens(524_288, false, false)).toBe("524.3k");
  });
});
