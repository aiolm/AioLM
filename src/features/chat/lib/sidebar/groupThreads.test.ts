import { describe, expect, it } from "vitest";
import type { ChatProject } from "@/shared/api/chatTools";
import { createChatThread } from "../history/chatWorkspace";
import { groupThreads, hasDeletableThreads, isPlainChatThread, isProjectChatThread, relativeTime, summarizeBulkDeleteTargets } from "./groupThreads";

const project = (id: string, name: string): ChatProject => ({ id, name, path: `C:\\work\\${name}`, exists: true, defaultMode: "ask", instructions: false });
const thread = (id: string, updatedAt: number, over: Partial<ReturnType<typeof createChatThread>> = {}) =>
  ({ ...createChatThread(updatedAt, id, id), updatedAt, ...over });

describe("groupThreads", () => {
  const site = project("p-site", "site");
  const api = project("p-api", "api");

  it("lists pinned conversations once, then each project's, then plain chats", () => {
    const threads = [
      thread("a", 50, { projectId: "p-site" }),
      thread("b", 40, { projectId: "p-site", pinned: true }),
      thread("c", 30),
      thread("d", 20, { projectId: "p-gone" }),
    ];
    const groups = groupThreads(threads, [api, site]);
    expect(groups.pinned.map((item) => item.id)).toEqual(["b"]);
    expect(groups.projects.map((group) => [group.project.id, group.threads.map((item) => item.id)]))
      .toEqual([["p-api", []], ["p-site", ["a"]]]);
    // A conversation whose project was removed falls back to the plain chats.
    expect(groups.plain.map((item) => item.id)).toEqual(["c", "d"]);
  });

  it("lists an archived conversation only under Archived, even when it is pinned or in a project", () => {
    const groups = groupThreads([
      thread("kept", 60, { projectId: "p-site" }),
      thread("old-pinned", 50, { pinned: true, archived: true }),
      thread("old-project", 40, { projectId: "p-site", archived: true }),
      thread("old-plain", 30, { archived: true }),
    ], [site]);
    expect(groups.archived.map((item) => item.id)).toEqual(["old-pinned", "old-project", "old-plain"]);
    expect(groups.pinned).toEqual([]);
    expect(groups.projects.map((group) => group.threads.map((item) => item.id))).toEqual([["kept"]]);
    expect(groups.plain).toEqual([]);
  });

  it("keeps projects in the order the user arranged, whatever was used last", () => {
    const docs = project("p-docs", "docs");
    const groups = groupThreads([thread("x", 90, { projectId: "p-api" })], [site, docs, api]);
    expect(groups.projects.map((group) => group.project.id)).toEqual(["p-site", "p-docs", "p-api"]);
  });

  it("keeps only projects that match a search by name or by a conversation", () => {
    const groups = groupThreads([thread("login", 10, { projectId: "p-api" })], [site, api], "SIT");
    expect(groups.projects.map((group) => group.project.id)).toEqual(["p-site", "p-api"]);
    expect(groupThreads([], [site, api], "nothing").projects).toEqual([]);
  });
});

describe("bulk delete helpers", () => {
  const known = new Set(["p-site"]);

  it("classifies plain vs project threads and holds back project threads while loading", () => {
    const plain = thread("plain", 1);
    const inSite = thread("site", 2, { projectId: "p-site" });
    const orphan = thread("orphan", 3, { projectId: "p-gone" });

    expect(isPlainChatThread(plain, known)).toBe(true);
    expect(isPlainChatThread(inSite, known)).toBe(false);
    expect(isPlainChatThread(orphan, known)).toBe(true);

    // While projects are still loading natively (`null`), project-linked threads are never treated as plain.
    expect(isPlainChatThread(plain, null)).toBe(true);
    expect(isPlainChatThread(inSite, null)).toBe(false);
    expect(isPlainChatThread(orphan, null)).toBe(false);

    expect(isProjectChatThread(inSite, "p-site")).toBe(true);
    expect(isProjectChatThread(inSite, "p-other")).toBe(false);
    expect(isProjectChatThread(plain, "p-site")).toBe(false);
  });

  it("detects when bulk targets are deletable", () => {
    const pristinePlain = createChatThread(1, "draft");
    const pristineProject = { ...createChatThread(2, "proj-draft"), projectId: "p-site" };
    const nonEmptyPlain = { ...createChatThread(3, "chat"), messages: [{ role: "user" as const, content: "Hi" }] };

    expect(hasDeletableThreads([pristinePlain], [])).toBe(false);
    expect(hasDeletableThreads([pristinePlain], [pristinePlain])).toBe(false);
    expect(hasDeletableThreads([pristinePlain], [pristinePlain], (id) => id === "draft")).toBe(true);
    expect(hasDeletableThreads([pristineProject], [pristineProject])).toBe(true);
    expect(hasDeletableThreads([nonEmptyPlain], [nonEmptyPlain])).toBe(true);
    // Even a pristine plain draft is deletable when another thread remains.
    expect(hasDeletableThreads([pristinePlain, nonEmptyPlain], [pristinePlain])).toBe(true);
  });

  it("summarizes pinned-only and archived targets separately", () => {
    const summary = summarizeBulkDeleteTargets([
      thread("normal", 1),
      thread("pinned", 2, { pinned: true }),
      thread("archived", 3, { archived: true }),
      thread("both", 4, { pinned: true, archived: true }),
    ]);
    expect(summary).toEqual({ count: 4, pinned: 1, archived: 2 });
  });
});

describe("relativeTime", () => {
  it("says how long ago in short words", () => {
    const now = Date.UTC(2026, 0, 10, 12);
    expect(relativeTime(now - 10_000, "en", now)).toBe("now");
    expect(relativeTime(now - 2 * 3_600_000, "en", now)).toMatch(/2 ?hr\.? ago|2h ago/);
    expect(relativeTime(now - 86_400_000, "en", now)).toBe("yesterday");
  });
});
