import { SKILL_TOOL_NAME } from "./chatPersonalization";

export interface TurnTools {
  /** The conversation started in a project folder, so file and command tools are offered. */
  fileTools: boolean;
  /** Web access is on for this turn, so pages can be read. */
  webTools: boolean;
  /** Web access includes searching, because a search provider is set up. */
  webSearch: boolean;
  /** Skills are listed or invoked this turn. */
  skills: boolean;
}

/**
 * Tells the model which built-in tools this turn has and how the user gets
 * the others. Without it a model asked to follow a skill that runs commands,
 * or to look something up online, cannot tell a missing tool from a failed
 * one, and guesses or claims work it could not do.
 */
export function toolAvailabilityNote({ fileTools, webTools, webSearch, skills }: TurnTools): string {
  const lines = [
    "# Tools in this conversation",
    fileTools
      ? "- Files and commands: available. Relative paths resolve against the conversation's work folder; commands run there in the system shell and may use the network."
      : "- Files and commands: not available, because this conversation was not started in a project folder. When a request or a skill needs to read or change files on this computer or run a command (such as npx, git or a script), say so and ask the user to start a new chat in a project with the + next to a project in the sidebar.",
    webTools
      ? webSearch
        ? "- Web access: on, with search. Search the web and read pages when the answer depends on current or external information, and cite the URLs you use."
        : "- Web access: on, page reading only. Read pages at addresses the user gives or a page links to, and cite the URLs you use. Searching is not available: when the answer needs a search, say so and tell the user they can paste a page address or add a search provider's API key in Web access settings from the + button beside the message box."
      : "- Web access: off. When the answer depends on current information from the web, say so and tell the user they can turn on Web access from the + button beside the message box. This switch only covers reading pages and searching; commands reach the network on their own.",
  ];
  if (skills) {
    lines.push(`- Skills: when a skill's instructions rely on a tool that is not available here, first look for files the skill ships that cover the same ground (\`${SKILL_TOOL_NAME}\` with a "path"). If none do, tell the user what to turn on instead of guessing, and never claim you ran a command or searched when you could not.`);
  }
  return lines.join("\n");
}

/** The system prompt with the tool note after it, or the prompt alone when tools are off for the runtime. */
export function withToolAvailability(systemPrompt: string, tools: TurnTools | null): string {
  if (!tools) return systemPrompt;
  const note = toolAvailabilityNote(tools);
  return systemPrompt.trim() ? `${systemPrompt}\n\n${note}` : note;
}
