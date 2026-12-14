import { afterEach, describe, expect, it } from "vitest";
import { applyTypography } from "./typography";

const root = document.documentElement;
const props = ["--font-sans", "--font-mono", "--font-chat-code", "--chat-prose-leading", "--chat-reasoning-leading"];
const apply = (fontFamily: "default" | "system" | "serif", lineSpacing: "compact" | "normal" | "relaxed") =>
  applyTypography(root, { appearance: { fontFamily }, chat: { lineSpacing } });

describe("applyTypography", () => {
  afterEach(() => root.removeAttribute("style"));

  it("leaves the stylesheet typography untouched for the defaults", () => {
    apply("default", "normal");
    for (const name of props) expect(root.style.getPropertyValue(name)).toBe("");
  });

  it("overrides the interface font and chat leading for other choices, never the code font", () => {
    apply("serif", "relaxed");
    expect(root.style.getPropertyValue("--font-sans")).toMatch(/serif$/);
    // Code keeps the bundled monospace font whatever the interface font is.
    expect(root.style.getPropertyValue("--font-mono")).toBe("");
    expect(root.style.getPropertyValue("--font-chat-code")).toBe("");
    expect(root.style.getPropertyValue("--chat-prose-leading")).toBe("1.9");
    expect(root.style.getPropertyValue("--chat-reasoning-leading")).toBe("1.8");

    apply("system", "compact");
    expect(root.style.getPropertyValue("--font-sans")).toMatch(/^system-ui,.*sans-serif$/);
    expect(root.style.getPropertyValue("--chat-prose-leading")).toBe("1.5");
  });

  it("removes every override when returning to the defaults", () => {
    apply("serif", "compact");
    apply("default", "normal");
    for (const name of props) expect(root.style.getPropertyValue(name)).toBe("");
  });
});
