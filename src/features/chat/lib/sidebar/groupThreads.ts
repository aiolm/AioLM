import type { ChatProject } from "@/shared/api/chatTools";
import type { ChatThread } from "@/shared/api/types/conversations";
import { isPristineThread } from "../history/chatHistorySchema";

export interface ProjectThreads {
  project: ChatProject;
  threads: ChatThread[];
}

export interface ThreadGroups {
  pinned: ChatThread[];
  projects: ProjectThreads[];
  /** Plain chats, and conversations whose project was removed. */
  plain: ChatThread[];
  /** Archived conversations, whether pinned or in a project; listed only here. */
  archived: ChatThread[];
}

/**
 * Lay the sidebar out: pinned conversations first, then each project with its
 * own conversations, then plain chats, then archived ones. `threads` arrive
 * filtered and sorted, newest first. A pinned conversation is listed only
 * once, under Pinned; an archived one only under Archived.
 * Projects keep the order the user arranged them in. While searching, a
 * project shows when its name or one of its conversations matches; otherwise
 * every project shows, an empty one included.
 */
export function groupThreads(threads: ChatThread[], projects: ChatProject[], query = ""): ThreadGroups {
  const byProject = new Map(projects.map((project) => [project.id, [] as ChatThread[]]));
  const pinned: ChatThread[] = [];
  const plain: ChatThread[] = [];
  const archived: ChatThread[] = [];
  for (const thread of threads) {
    if (thread.archived) archived.push(thread);
    else if (thread.pinned) pinned.push(thread);
    else if (thread.projectId && byProject.has(thread.projectId)) byProject.get(thread.projectId)!.push(thread);
    else plain.push(thread);
  }
  const needle = query.trim().toLowerCase();
  const grouped = projects
    .map((project) => ({ project, threads: byProject.get(project.id) ?? [] }))
    .filter((group) => !needle || group.threads.length > 0 || group.project.name.toLowerCase().includes(needle));
  return { pinned, projects: grouped, plain, archived };
}

/**
 * True for conversations that belong to the sidebar's Chats section: those
 * without a projectId, or whose projectId is no longer in `knownProjectIds`.
 * While native projects are still loading (`knownProjectIds === null`),
 * project-linked conversations are withheld so they are never treated as plain.
 */
export function isPlainChatThread(thread: ChatThread, knownProjectIds: ReadonlySet<string> | null): boolean {
  if (!thread.projectId) return true;
  if (knownProjectIds === null) return false;
  return !knownProjectIds.has(thread.projectId);
}

/** True when `thread` belongs to `projectId`. */
export function isProjectChatThread(thread: ChatThread, projectId: string): boolean {
  return thread.projectId === projectId;
}

/**
 * True when deleting `targets` from `allThreads` would actually remove
 * something meaningful. A lone untouched plain draft is a no-op, whereas a
 * lone pristine project thread or a lone live plain thread stays actionable.
 */
export function hasDeletableThreads(
  allThreads: readonly ChatThread[],
  targets: readonly ChatThread[],
  isLive?: (threadId: string) => boolean,
): boolean {
  if (targets.length === 0) return false;
  if (targets.length < allThreads.length || targets.length > 1) return true;
  return targets.some((thread) => !isPristineThread(thread) || Boolean(thread.projectId) || (isLive?.(thread.id) ?? false));
}

/** Counts total, pinned-only (not archived), and archived targets for confirmation copy. */
export function summarizeBulkDeleteTargets(targets: readonly ChatThread[]): { count: number; pinned: number; archived: number } {
  const archived = targets.filter((thread) => thread.archived === true).length;
  const pinned = targets.filter((thread) => !thread.archived && thread.pinned === true).length;
  return { count: targets.length, pinned, archived };
}

/** "2 hours ago", "yesterday": short enough for a sidebar row. */
export function relativeTime(timestamp: number, locale: string, now = Date.now()): string {
  const seconds = Math.round((timestamp - now) / 1000);
  const format = new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: "narrow" });
  const steps: Array<[Intl.RelativeTimeFormatUnit, number]> = [
    ["second", 60], ["minute", 60], ["hour", 24], ["day", 7], ["week", 4.35], ["month", 12], ["year", Infinity],
  ];
  let value = seconds;
  for (const [unit, size] of steps) {
    if (Math.abs(value) < size) return unit === "second" ? format.format(0, "second") : format.format(Math.round(value), unit);
    value /= size;
  }
  return format.format(Math.round(value), "year");
}
