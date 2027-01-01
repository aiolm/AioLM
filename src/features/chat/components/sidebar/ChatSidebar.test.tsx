import type { ComponentProps } from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatProject } from "@/shared/api/chatTools";
import type { ChatThread } from "@/shared/api/types/conversations";
import { createChatThread } from "../../lib/history/chatWorkspace";
import ChatSidebar from "./ChatSidebar";
import { moveId } from "../../hooks/sidebar/useProjectDrag";
import type { ProjectActions } from "./ProjectGroup";
import { useSidebarState } from "../../hooks/sidebar/useSidebarState";
import type { ThreadRowActions } from "./ThreadRow";

const site: ChatProject = { id: "p-site", name: "site", path: "C:\\work\\site", exists: true, defaultMode: "ask", instructions: false };
const gone: ChatProject = { id: "p-gone", name: "gone", path: "C:\\work\\gone", exists: false, defaultMode: "workspace", instructions: false };

function threadsIn(count: number, projectId?: string): ChatThread[] {
  return Array.from({ length: count }, (_, index) => ({
    ...createChatThread(1_000 - index, `${projectId ?? "plain"}-${index}`, `${projectId ?? "Plain"} chat ${index + 1}`),
    ...(projectId ? { projectId } : {}),
  }));
}

function renderSidebar(
  threads: ChatThread[],
  projects: ChatProject[] | null = [site, gone],
  onReorderProjects = vi.fn(),
  query = "",
  extras: { allThreads?: ChatThread[]; projectsLoaded?: boolean; onDeleteAllPlainChats?: () => void; canDeletePlainChats?: boolean; docked?: ComponentProps<typeof ChatSidebar>["docked"]; open?: boolean } = {},
) {
  const projectActions: ProjectActions = {
    onNewChat: vi.fn(), onOpenFolder: vi.fn(), onCopyPath: vi.fn(), onRename: vi.fn(), onSetDefaultMode: vi.fn(), onSetInstructions: vi.fn(), onDeleteAllChats: vi.fn(), onRemove: vi.fn(),
  };
  const threadActions: ThreadRowActions = {
    onSelect: vi.fn(), onRename: vi.fn(), onTogglePin: vi.fn(), onToggleArchive: vi.fn(), onToggleUnread: vi.fn(), onCopyMarkdown: vi.fn(), onExportMarkdown: vi.fn(), onExportJson: vi.fn(), onDelete: vi.fn(),
  };
  const onAddProject = vi.fn();
  const onNewPlainChat = vi.fn();
  const onDeleteAllPlainChats = extras.onDeleteAllPlainChats ?? vi.fn();
  function Harness() {
    const layout = useSidebarState();
    return (
      <ChatSidebar locale="en" label="Conversations" clearLabel="Clear" open={extras.open ?? false} docked={extras.docked} threads={threads}
        allThreads={extras.allThreads} projectsLoaded={extras.projectsLoaded}
        query={query} setQuery={() => undefined}
        projects={projects} selectedId={threads[0]?.id ?? ""} fallbackTitle="New conversation"
        live={{ states: new Map(), buffered: new Set(), liveLabels: { generating: "Generating", approval: "Needs approval" } }}
        layout={layout} onNewPlainChat={onNewPlainChat} onDeleteAllPlainChats={onDeleteAllPlainChats}
        canDeletePlainChats={extras.canDeletePlainChats} onAddProject={onAddProject} onReorderProjects={onReorderProjects}
        projectActions={projectActions} threadActions={threadActions} />
    );
  }
  render(<Harness />);
  return { projectActions, threadActions, onAddProject, onNewPlainChat, onDeleteAllPlainChats, onReorderProjects };
}

beforeEach(() => window.localStorage.clear());

describe("ChatSidebar", () => {
  it("carries the page's title and the new chat button while it stands beside the chat", () => {
    const onNewChat = vi.fn();
    // Having been opened over the chat before the window grew changes nothing about it.
    renderSidebar(threadsIn(2), [], undefined, "", { open: true, docked: { title: "Chat", newChat: "New chat", onNewChat } });
    const list = screen.getByRole("complementary", { name: "Conversations" });
    expect(within(list).getByRole("heading", { level: 1, name: "Chat" })).toBeVisible();
    fireEvent.click(within(list).getByText("New chat"));
    expect(onNewChat).toHaveBeenCalledOnce();
    expect(list).not.toHaveClass("is-open");
    expect(document.body).toHaveFocus();
  });

  it("groups conversations under their project and starts a new one from its +", () => {
    const { projectActions, onAddProject, onNewPlainChat } = renderSidebar([...threadsIn(2, "p-site"), ...threadsIn(1)]);
    const sitePanel = screen.getByRole("button", { name: "site" }).closest("li")!;
    expect(within(sitePanel).getByRole("button", { name: "p-site chat 1" })).toBeInTheDocument();
    expect(within(sitePanel).queryByRole("button", { name: "Plain chat 1" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "New chat in site" }));
    expect(projectActions.onNewChat).toHaveBeenCalledWith(site);
    // A project whose folder is gone can still be read but not started in.
    expect(screen.getByRole("button", { name: "New chat in gone" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Add project folder" }));
    expect(onAddProject).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "New chat without a folder" }));
    expect(onNewPlainChat).toHaveBeenCalled();
  });

  it("shows the latest five of a project and folds it to its header", () => {
    renderSidebar(threadsIn(7, "p-site"));
    expect(screen.queryByRole("button", { name: "p-site chat 6" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show 2 more" }));
    expect(screen.getByRole("button", { name: "p-site chat 7" })).toBeInTheDocument();
    const header = screen.getByRole("button", { name: "site" });
    expect(header).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(header);
    expect(header).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: "p-site chat 1" })).toBeNull();
  });

  it("offers the project's actions from its ⋯ menu, keyboard included", () => {
    const { projectActions } = renderSidebar([]);
    const more = screen.getByRole("button", { name: "More for site" });
    fireEvent.click(more);
    const menu = screen.getByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(
      ["New chat", "Open folder", "Copy path", "Rename", "Move up", "Move down", "Delete all chats", "Remove project"]);
    expect(within(menu).getByRole("menuitem", { name: "Delete all chats" })).toHaveAttribute("aria-disabled", "true");
    expect(within(menu).getByRole("menuitem", { name: "Delete all chats" })).toHaveAttribute("title", "No conversations to delete");
    expect(within(menu).getByRole("menuitemradio", { name: /^Ask$/ })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: /^Work folder$/ }));
    expect(projectActions.onSetDefaultMode).toHaveBeenCalledWith(site, "workspace");

    fireEvent.click(more);
    const items = within(screen.getByRole("menu")).getAllByRole("menuitem");
    expect(items[0]).toHaveFocus();
    fireEvent.keyDown(items[0]!, { key: "ArrowDown" });
    expect(items[1]).toHaveFocus();
    fireEvent.keyDown(items[1]!, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(more).toHaveFocus();

    fireEvent.click(more);
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove project" }));
    expect(projectActions.onRemove).toHaveBeenCalledWith(site);
  });

  it("renames a project in place", () => {
    const { projectActions } = renderSidebar([]);
    fireEvent.click(screen.getByRole("button", { name: "More for site" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    const input = screen.getByRole("textbox", { name: "New name" });
    fireEvent.change(input, { target: { value: "website" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(projectActions.onRename).toHaveBeenCalledWith(site, "website");
  });

  it("pins, renames, exports and deletes a conversation from its menu or a right click", () => {
    const threads = threadsIn(1, "p-site").map((item) => ({ ...item, messages: [{ role: "user" as const, content: "Synthetic question" }] }));
    const { threadActions } = renderSidebar(threads);
    const row = screen.getByRole("button", { name: "p-site chat 1" });
    act(() => { fireEvent.contextMenu(row, { clientX: 40, clientY: 40 }); });
    fireEvent.click(screen.getByRole("menuitem", { name: "Pin" }));
    expect(threadActions.onTogglePin).toHaveBeenCalledWith(threads[0]);

    fireEvent.click(screen.getByRole("button", { name: "More for p-site chat 1" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Save as Markdown…" }));
    expect(threadActions.onExportMarkdown).toHaveBeenCalledWith(threads[0]);

    fireEvent.click(screen.getByRole("button", { name: "More for p-site chat 1" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Save as JSON…" }));
    expect(threadActions.onExportJson).toHaveBeenCalledWith(threads[0]);

    fireEvent.click(screen.getByRole("button", { name: "More for p-site chat 1" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    const input = screen.getByRole("textbox", { name: "New name" });
    fireEvent.change(input, { target: { value: "Login bug" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(threadActions.onRename).toHaveBeenCalledWith(threads[0], "Login bug");

    fireEvent.click(screen.getByRole("button", { name: "More for p-site chat 1" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    expect(threadActions.onDelete).toHaveBeenCalledWith(threads[0]);
  });

  it("cannot export a conversation with nothing in it", () => {
    renderSidebar(threadsIn(1));
    fireEvent.click(screen.getByRole("button", { name: "More for Plain chat 1" }));
    expect(screen.getByRole("menuitem", { name: "Save as Markdown…" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("menuitem", { name: "Save as JSON…" })).toHaveAttribute("aria-disabled", "true");
  });

  it("keeps archived conversations in a closed Archived section that search opens", () => {
    const threads = [
      ...threadsIn(1),
      { ...createChatThread(500, "old", "Old plan"), archived: true, pinned: true },
      { ...createChatThread(400, "old-site", "Old site work"), archived: true, projectId: "p-site" },
    ];
    renderSidebar(threads);
    expect(screen.queryByRole("button", { name: "Old plan" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Pinned" })).toBeNull();
    const toggle = screen.getByRole("button", { name: "Archived (2)" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "Old plan" })).toBeInTheDocument();
    expect(within(screen.getByRole("button", { name: "Old site work" })).getByText("site")).toBeInTheDocument();
  });

  it("shows an archived match while searching, and restores it from its menu", () => {
    const old = { ...createChatThread(500, "old", "Old plan"), messages: [{ role: "user" as const, content: "Plan the move" }], archived: true };
    const { threadActions } = renderSidebar([old], [site], vi.fn(), "old");
    expect(screen.getByRole("button", { name: "Archived (1)" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "More for Old plan" }));
    expect(screen.getByRole("menuitem", { name: "Pin" })).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(screen.getByRole("menuitem", { name: "Restore from archive" }));
    expect(threadActions.onToggleArchive).toHaveBeenCalledWith(expect.objectContaining({ id: "old" }));
  });

  it("describes an unread conversation as unread under its own title and toggles it from the menu", () => {
    const unread = { ...createChatThread(500, "fresh", "Fresh reply"), messages: [{ role: "assistant" as const, content: "Done" }], unread: true };
    const { threadActions } = renderSidebar([unread, ...threadsIn(1)], [site]);
    const row = screen.getByRole("button", { name: "Fresh reply" });
    expect(row).toHaveAccessibleDescription("Unread");
    expect(screen.getByRole("button", { name: "Plain chat 1" })).not.toHaveAccessibleDescription("Unread");
    fireEvent.click(screen.getByRole("button", { name: "More for Fresh reply" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark as read" }));
    expect(threadActions.onToggleUnread).toHaveBeenCalledWith(unread);
  });

  it("lists a pinned conversation under Pinned with its project", () => {
    renderSidebar([{ ...threadsIn(1, "p-site")[0]!, pinned: true }]);
    const pinned = screen.getByRole("region", { name: "Pinned" });
    expect(within(pinned).getByRole("button", { name: "p-site chat 1" })).toHaveTextContent("site");
    expect(screen.getByRole("button", { name: "site" }).closest("li")).toHaveTextContent("No conversations yet");
  });

  it("has no project section in the browser build", () => {
    renderSidebar(threadsIn(1), null);
    expect(screen.queryByRole("button", { name: "Add project folder" })).toBeNull();
    expect(screen.getByRole("button", { name: "Plain chat 1" })).toBeInTheDocument();
  });

  it("explains what the approval setting does in tooltips", () => {
    renderSidebar([]);
    fireEvent.click(screen.getByRole("button", { name: "More for site" }));
    const menu = screen.getByRole("menu");
    expect(within(menu).getByText("Approvals for new chats").parentElement).toHaveAttribute("title", expect.stringMatching(/asks before it edits files/));
    expect(within(menu).getByRole("menuitemradio", { name: /^Ask$/ })).toHaveAttribute("title", expect.stringMatching(/ask first/));
  });

  it("moves a project with Alt+arrows or its menu", () => {
    const { onReorderProjects } = renderSidebar([]);
    fireEvent.keyDown(screen.getByRole("button", { name: "site" }), { key: "ArrowDown", altKey: true });
    expect(onReorderProjects).toHaveBeenLastCalledWith(["p-gone", "p-site"]);
    // The first project cannot move further up.
    fireEvent.keyDown(screen.getByRole("button", { name: "site" }), { key: "ArrowUp", altKey: true });
    expect(onReorderProjects).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "More for gone" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Move up" }));
    expect(onReorderProjects).toHaveBeenLastCalledWith(["p-gone", "p-site"]);
    fireEvent.click(screen.getByRole("button", { name: "More for site" }));
    expect(screen.getByRole("menuitem", { name: "Move up" })).toHaveAttribute("aria-disabled", "true");
  });

  it("drags a project to a new place without folding it", () => {
    const { onReorderProjects } = renderSidebar([]);
    const rows = Array.from(document.querySelectorAll<HTMLElement>(".chat-side-project-row"));
    rows.forEach((row, index) => {
      row.getBoundingClientRect = () => ({ top: index * 30, bottom: index * 30 + 30, height: 30, left: 0, right: 200, width: 200, x: 0, y: index * 30, toJSON: () => ({}) });
    });
    const header = screen.getByRole("button", { name: "site" });
    fireEvent.pointerDown(rows[0]!, { button: 0, pointerId: 1, clientX: 10, clientY: 10, pointerType: "mouse" });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 10, clientY: 55 });
    expect(rows[0]!.closest("li")).toHaveClass("is-dragging");
    expect(rows[1]!.closest("li")).toHaveClass("is-drop-after");
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 10, clientY: 55 });
    fireEvent.click(header);
    expect(onReorderProjects).toHaveBeenCalledWith(["p-gone", "p-site"]);
    expect(header).toHaveAttribute("aria-expanded", "true");
  });

  it("does not reorder while searching, when only some projects show", () => {
    const { onReorderProjects } = renderSidebar([], [site, gone], vi.fn(), "site");
    fireEvent.keyDown(screen.getByRole("button", { name: "site" }), { key: "ArrowDown", altKey: true });
    fireEvent.click(screen.getByRole("button", { name: "More for site" }));
    expect(screen.queryByRole("menuitem", { name: "Move down" })).toBeNull();
    expect(onReorderProjects).not.toHaveBeenCalled();
  });

  it("offers Delete all chats for a project using full workspace counts including pinned and archived", () => {
    const pinnedProjectChat = { ...threadsIn(1, "p-site")[0]!, id: "site-pinned", pinned: true };
    const archivedProjectChat = { ...threadsIn(1, "p-site")[0]!, id: "site-archived", archived: true };
    const { projectActions } = renderSidebar([], [site, gone], vi.fn(), "site", {
      allThreads: [pinnedProjectChat, archivedProjectChat],
    });
    fireEvent.click(screen.getByRole("button", { name: "More for site" }));
    const deleteAll = screen.getByRole("menuitem", { name: "Delete all chats" });
    expect(deleteAll).not.toHaveAttribute("aria-disabled");
    expect(deleteAll).not.toHaveAttribute("title");
    fireEvent.click(deleteAll);
    expect(projectActions.onDeleteAllChats).toHaveBeenCalledWith(site);
  });

  it("offers More for Chats menu with only Delete all chats and safe focus when disabled", () => {
    const onlyProject = threadsIn(1, "p-site");
    renderSidebar(onlyProject, [site]);
    const chatsMenu = screen.getByRole("button", { name: "More for Chats" });
    fireEvent.click(chatsMenu);
    const menu = screen.getByRole("menu", { name: "More for Chats" });
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Delete all chats"]);
    expect(menu).toHaveFocus();
    const disabledFirst = within(menu).getByRole("menuitem", { name: "Delete all chats" });
    expect(disabledFirst).toHaveAttribute("aria-disabled", "true");
    expect(disabledFirst).toHaveAttribute("title", "No conversations to delete");
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(menu).toHaveFocus();
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(chatsMenu).toHaveFocus();

    const lonePristine = [createChatThread(100, "draft", "New conversation")];
    renderSidebar(lonePristine, [site]);
    const secondChatsMenu = screen.getAllByRole("button", { name: "More for Chats" })[1]!;
    fireEvent.click(secondChatsMenu);
    const secondMenu = screen.getByRole("menu", { name: "More for Chats" });
    expect(secondMenu).toHaveFocus();
    expect(within(secondMenu).getByRole("menuitem", { name: "Delete all chats" })).toHaveAttribute("aria-disabled", "true");
    expect(within(secondMenu).getByRole("menuitem", { name: "Delete all chats" })).toHaveAttribute("title", "No conversations to delete");
    fireEvent.keyDown(secondMenu, { key: "Escape" });
    expect(secondChatsMenu).toHaveFocus();

    const archivedPlain = [{ ...createChatThread(200, "old-plain", "Old plain"), archived: true }];
    const withPlain = renderSidebar(archivedPlain, [site]);
    const thirdChatsMenu = screen.getAllByRole("button", { name: "More for Chats" })[2]!;
    fireEvent.click(thirdChatsMenu);
    const deletePlain = screen.getByRole("menuitem", { name: "Delete all chats" });
    expect(deletePlain).toHaveFocus();
    expect(deletePlain).not.toHaveAttribute("aria-disabled");
    expect(deletePlain).not.toHaveAttribute("title");
    fireEvent.click(deletePlain);
    expect(withPlain.onDeleteAllPlainChats).toHaveBeenCalledTimes(1);
  });

  it("styles disabled danger menu items as muted and non-interactive after the danger color rule", () => {
    const css = readFileSync(resolve(process.cwd(), "src/shared/components/controls/row-menu.css"), "utf8").replace(/\r\n/g, "\n");
    const dangerIndex = css.indexOf(".app-menu-item.is-danger { color: var(--color-danger); }");
    const disabledRuleMatch = /\.app-menu-item\[aria-disabled="true"\],\s*\.app-menu-item\.is-danger\[aria-disabled="true"\][\s\S]*?\{([^}]*)\}/.exec(css);
    expect(dangerIndex).toBeGreaterThan(-1);
    expect(disabledRuleMatch).not.toBeNull();
    expect(disabledRuleMatch!.index).toBeGreaterThan(dangerIndex);
    const declarations = disabledRuleMatch![1]!;
    expect(declarations).toContain("color: var(--color-text-disabled)");
    expect(declarations).toContain("cursor: not-allowed");
  });

  it("offers Regenerate title with live naming indicator and disabled guards", () => {
    const nonEmpty = { ...threadsIn(1)[0]!, messages: [{ role: "user" as const, content: "Explain Rust lifetimes" }] };
    const empty = createChatThread(900, "plain-empty", "New conversation");
    const onRegenerateTitle = vi.fn();
    const projectActions: ProjectActions = {
      onNewChat: vi.fn(), onOpenFolder: vi.fn(), onCopyPath: vi.fn(), onRename: vi.fn(), onSetDefaultMode: vi.fn(), onSetInstructions: vi.fn(), onDeleteAllChats: vi.fn(), onRemove: vi.fn(),
    };
    const threadActions: ThreadRowActions = {
      onSelect: vi.fn(), onRename: vi.fn(), onRegenerateTitle, onTogglePin: vi.fn(), onToggleArchive: vi.fn(), onToggleUnread: vi.fn(), onCopyMarkdown: vi.fn(), onExportMarkdown: vi.fn(), onExportJson: vi.fn(), onDelete: vi.fn(),
    };
    function Harness({ naming = new Set<string>(), canRegenerateTitle = true }: { naming?: ReadonlySet<string>; canRegenerateTitle?: boolean }) {
      const layout = useSidebarState();
      return (
        <ChatSidebar locale="en" label="Conversations" clearLabel="Clear" open={false} threads={[nonEmpty, empty]} query="" setQuery={() => undefined}
          projects={null} selectedId={empty.id} fallbackTitle="New conversation"
          live={{ states: new Map(), buffered: new Set(), naming, canRegenerateTitle, liveLabels: { generating: "Generating", approval: "Needs approval", naming: "Naming…" } }}
          layout={layout} onNewPlainChat={vi.fn()} projectActions={projectActions} threadActions={threadActions} />
      );
    }

    const view = render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: `More for ${nonEmpty.title}` }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Regenerate title" }));
    expect(onRegenerateTitle).toHaveBeenCalledExactlyOnceWith(nonEmpty);

    fireEvent.click(screen.getByRole("button", { name: "More for New conversation" }));
    expect(screen.getByRole("menuitem", { name: "Regenerate title" })).toHaveAttribute("aria-disabled", "true");
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "Regenerate title" }), { key: "Escape" });

    view.rerender(<Harness naming={new Set([nonEmpty.id])} />);
    const row = screen.getByRole("button", { name: nonEmpty.title });
    expect(within(row).getByText("Naming…")).toBeInTheDocument();
    expect(row.querySelector(".chat-side-title")).toHaveClass("is-naming");
    fireEvent.click(screen.getByRole("button", { name: `More for ${nonEmpty.title}` }));
    expect(screen.getByRole("menuitem", { name: "Regenerate title" })).toHaveAttribute("aria-disabled", "true");
  });
});

describe("moveId", () => {
  it("puts an id before the item at the target index", () => {
    expect(moveId(["a", "b", "c"], "a", 3)).toEqual(["b", "c", "a"]);
    expect(moveId(["a", "b", "c"], "c", 0)).toEqual(["c", "a", "b"]);
    expect(moveId(["a", "b", "c"], "b", 1)).toEqual(["a", "b", "c"]);
    expect(moveId(["a", "b", "c"], "x", 0)).toEqual(["a", "b", "c"]);
  });
});
