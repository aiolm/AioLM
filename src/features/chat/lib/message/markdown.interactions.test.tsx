import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IpcError } from "@/shared/api/ipcError";
import ChatMarkdown from "../../components/message/ChatMarkdown";
import { ChatFileBaseContext } from "../../components/message/FileReference";
import { fileReference, parseInline } from "./markdown";

const runtime = vi.hoisted(() => ({ native: false }));
const targets = vi.hoisted(() => ({
  openPath: vi.fn<(path: string, base?: string) => Promise<void>>(async () => undefined),
  revealPath: vi.fn<(path: string, base?: string) => Promise<void>>(async () => undefined),
}));
vi.mock("@/shared/api/transport", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/shared/api/transport")>(),
  isNativeRuntimeAvailable: () => runtime.native,
}));
vi.mock("@/shared/api/openTargets", () => ({
  openExternalUrl: vi.fn(async () => undefined),
  openPath: targets.openPath,
  revealPath: targets.revealPath,
}));

function mount(source: string, base?: string) {
  const { container } = render(
    <ChatFileBaseContext.Provider value={base}>
      <ChatMarkdown source={source} />
    </ChatFileBaseContext.Provider>,
  );
  return container.querySelector(".chat-markdown") as HTMLElement;
}

beforeEach(() => {
  runtime.native = true;
  targets.openPath.mockReset().mockResolvedValue(undefined);
  targets.revealPath.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("links in answers", () => {
  it("links bare addresses and leaves sentence punctuation and unmatched brackets outside", () => {
    const root = mount("See https://example.test/a_b_c. Also (https://example.test/wiki/X_(y)) and https://example.test/q?x=1,");
    const hrefs = within(root).getAllByRole("link").map(link => link.getAttribute("href"));
    expect(hrefs).toEqual(["https://example.test/a_b_c", "https://example.test/wiki/X_(y)", "https://example.test/q?x=1"]);
    // Underscores in the address are not read as emphasis.
    expect(root.querySelector("em")).toBeNull();
    expect(root.textContent).toContain("a_b_c.");
  });

  it("links angle-bracket addresses without their brackets and ignores addresses glued to a word", () => {
    const root = mount("<https://example.test/docs> and xhttps://example.test/not");
    const links = within(root).getAllByRole("link");
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveTextContent("https://example.test/docs");
    expect(root.textContent).not.toContain("<https");
  });

  it("shows each link's real address as its tooltip", () => {
    const root = mount("[the docs](https://example.test/guide)");
    expect(within(root).getByRole("link", { name: "the docs" })).toHaveAttribute("title", "https://example.test/guide");
  });
});

describe("file references", () => {
  it("recognizes local paths and refuses URLs, routes and package names", () => {
    expect(fileReference(String.raw`C:\work\report.md`)).toEqual({ path: String.raw`C:\work\report.md` });
    expect(fileReference("D:/data/out.csv:12")).toEqual({ path: "D:/data/out.csv", line: 12 });
    expect(fileReference("/home/someone/notes.txt")).toEqual({ path: "/home/someone/notes.txt" });
    expect(fileReference("~/project/README.md")).toEqual({ path: "~/project/README.md" });
    expect(fileReference("src/app/main.ts:40:2")).toEqual({ path: "src/app/main.ts", line: 40 });
    expect(fileReference("./scripts/run.sh#L5-L9")).toEqual({ path: "./scripts/run.sh", line: 5 });
    expect(fileReference("file:///C:/work/a%20b.txt")).toEqual({ path: "C:/work/a b.txt" });
    expect(fileReference("file:///tmp/x.log")).toEqual({ path: "/tmp/x.log" });
    for (const refused of ["/v1/chat/completions", "@types/node", "react-dom/client", "https://example.test/a.js", "vscode://file/x.ts", "file://server/share/x", "package.json", "a b/c.txt", ""]) {
      expect(fileReference(refused), refused).toBeNull();
    }
  });

  it("turns path links and path-like inline code into file nodes", () => {
    expect(parseInline("[report](<C:\\My Docs\\report.md>)")).toEqual([
      { kind: "file", path: "C:\\My Docs\\report.md", code: false, children: [{ kind: "text", value: "report" }] },
    ]);
    expect(parseInline("`src/a.ts:3`")).toEqual([
      { kind: "file", path: "src/a.ts", line: 3, code: true, children: [{ kind: "text", value: "src/a.ts:3" }] },
    ]);
    expect(parseInline("`--flag`")).toEqual([{ kind: "code", value: "--flag" }]);
  });

  it("opens and reveals an absolute file through the native commands", async () => {
    const root = mount("Saved to `C:\\work\\out.txt`.");
    fireEvent.click(within(root).getByRole("button", { name: /^C:\\work\\out\.txt$/ }));
    expect(targets.openPath).toHaveBeenCalledWith("C:\\work\\out.txt", undefined);
    fireEvent.click(within(root).getByRole("button", { name: "Show in folder: C:\\work\\out.txt" }));
    expect(targets.revealPath).toHaveBeenCalledWith("C:\\work\\out.txt", undefined);
  });

  it("resolves a relative path against the work folder and stays plain text without one", () => {
    const withBase = mount("Edit `src/a.ts`", "C:\\work");
    fireEvent.click(within(withBase).getByRole("button", { name: "src/a.ts" }));
    expect(targets.openPath).toHaveBeenCalledWith("src/a.ts", "C:\\work");

    const withoutBase = mount("Edit `src/b.ts`");
    expect(within(withoutBase).queryByRole("button")).toBeNull();
    expect(within(withoutBase).getByText("src/b.ts").tagName).toBe("CODE");
  });

  it("renders paths as plain code outside the desktop app", () => {
    runtime.native = false;
    const root = mount("`C:\\work\\out.txt`");
    expect(within(root).queryByRole("button")).toBeNull();
    expect(within(root).getByText("C:\\work\\out.txt").tagName).toBe("CODE");
  });

  it("explains a missing file and stays quiet when the user declines to run a program", async () => {
    const root = mount("`C:\\work\\gone.txt` and `C:\\work\\tool.bat`");
    targets.openPath.mockRejectedValueOnce(new IpcError("not_found", "cannot find the file"));
    await act(async () => {
      fireEvent.click(within(root).getByRole("button", { name: /^C:\\work\\gone\.txt$/ }));
    });
    expect(screen.getByRole("status")).toHaveTextContent("The file was not found.");

    targets.openPath.mockRejectedValueOnce(new IpcError("denied", "opening the file was declined"));
    await act(async () => {
      fireEvent.click(within(root).getByRole("button", { name: /^C:\\work\\tool\.bat$/ }));
    });
    // Only the missing file's own notice remains; the declined program adds none.
    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(targets.openPath).toHaveBeenLastCalledWith("C:\\work\\tool.bat", undefined);
  });
});

describe("code blocks", () => {
  it("toggles line wrapping", () => {
    const root = mount("```sh\necho hi\n```");
    const wrap = within(root).getByRole("button", { name: "Wrap lines" });
    expect(wrap).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(wrap);
    expect(wrap).toHaveAttribute("aria-pressed", "true");
    expect(root.querySelector(".chat-markdown-codeblock")).toHaveClass("is-wrapped");
  });

  it("offers Expand only for code taller than its frame", () => {
    const short = mount("```\none\n```");
    expect(within(short).queryByRole("button", { name: "Expand" })).toBeNull();

    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(2000);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
    const tall = mount("```\n" + Array.from({ length: 200 }, (_, at) => `line ${at}`).join("\n") + "\n```");
    const expand = within(tall).getByRole("button", { name: "Expand" });
    expect(expand).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(expand);
    const collapse = within(tall).getByRole("button", { name: "Collapse" });
    expect(collapse).toHaveAttribute("aria-expanded", "true");
    expect(tall.querySelector(".chat-markdown-codeblock")).toHaveClass("is-expanded");
  });
});
