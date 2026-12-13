import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => ({ native: true }));
vi.mock("../api/transport.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../api/transport.ts")>(),
  isNativeRuntimeAvailable: () => runtime.native,
}));

import { installExternalLinkHandler } from "./externalLinks";

describe("external link handler", () => {
  let uninstall: () => void;
  const open = vi.fn<(url: string) => Promise<void>>(async () => undefined);

  beforeEach(() => {
    runtime.native = true;
    open.mockClear();
    uninstall = installExternalLinkHandler(document, open);
  });

  afterEach(() => {
    uninstall();
    document.body.innerHTML = "";
  });

  function link(href: string, text = "link"): HTMLAnchorElement {
    const anchor = document.createElement("a");
    anchor.href = href;
    anchor.target = "_blank";
    anchor.innerHTML = `<span>${text}</span>`;
    document.body.append(anchor);
    return anchor;
  }

  function click(target: Element, init: MouseEventInit = {}, type = "click"): MouseEvent {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init });
    target.dispatchEvent(event);
    return event;
  }

  it("sends web and mail links to the system browser instead of a new app window", () => {
    const event = click(link("https://example.test/a").querySelector("span")!);
    expect(event.defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledWith("https://example.test/a");
    click(link("mailto:someone@example.test"));
    expect(open).toHaveBeenLastCalledWith("mailto:someone@example.test");
  });

  it("opens a middle-clicked link but leaves right clicks to the context menu", () => {
    const anchor = link("https://example.test/b");
    click(anchor, { button: 1 }, "auxclick");
    expect(open).toHaveBeenCalledTimes(1);
    click(anchor, { button: 2 }, "auxclick");
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("ignores in-app links, handled clicks and the browser preview", () => {
    click(link("#section"));
    const handled = link("https://example.test/c");
    handled.addEventListener("click", event => event.preventDefault());
    click(handled);
    runtime.native = false;
    const preview = click(link("https://example.test/d"));
    expect(open).not.toHaveBeenCalled();
    expect(preview.defaultPrevented).toBe(false);
  });
});
