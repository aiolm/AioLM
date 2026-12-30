import type * as api from "@/shared/api/types";

/** Names of the file and command tools the native side runs. */
export const FILE_TOOL_NAMES = [
  "aiolm_list_directory",
  "aiolm_read_file",
  "aiolm_find_files",
  "aiolm_write_file",
  "aiolm_edit_file",
  "aiolm_run_command",
] as const;

const fileToolNames = new Set<string>(FILE_TOOL_NAMES);

export function isFileTool(name: string): boolean {
  return fileToolNames.has(name);
}

/** Names of the web tools the native side runs while web access is on. */
export const WEB_TOOL_NAMES = ["aiolm_web_search", "aiolm_web_fetch"] as const;

const webToolNames = new Set<string>(WEB_TOOL_NAMES);

export function isWebTool(name: string): boolean {
  return webToolNames.has(name);
}

const PATH_HELP = "Relative paths resolve against the conversation's work folder; absolute paths and ~ are allowed.";

function tool(name: string, description: string, properties: Record<string, unknown>, required: string[] = []): api.ChatToolDefinition {
  return {
    type: "function",
    function: { name, description, parameters: { type: "object", properties, required, additionalProperties: false } },
  };
}

/** The file and command tools as offered to the model. */
export function fileToolDefinitions(): api.ChatToolDefinition[] {
  return [
    tool("aiolm_list_directory", `List one level of a folder: subfolders first, then files with sizes. ${PATH_HELP}`, {
      path: { type: "string", description: "Folder to list. Defaults to the work folder." },
    }),
    tool("aiolm_read_file", `Read a text file with numbered lines, a window at a time. ${PATH_HELP}`, {
      path: { type: "string", description: "File to read." },
      offset: { type: "integer", description: "First line to read, counted from 1. Defaults to 1." },
      limit: { type: "integer", description: "Number of lines to read, at most 2000. Defaults to 400." },
    }, ["path"]),
    tool("aiolm_find_files", `Find files by name pattern (glob: *, ?, **) and/or lines containing a text (case-insensitive). Skips .git, node_modules and build folders. ${PATH_HELP}`, {
      pattern: { type: "string", description: "Glob such as *.py or src/**/*.ts. A pattern without / matches file names anywhere." },
      query: { type: "string", description: "Text to search for inside files." },
      path: { type: "string", description: "Folder to search. Defaults to the work folder." },
    }),
    tool("aiolm_write_file", `Create or replace a text file with the given content, creating missing folders. ${PATH_HELP}`, {
      path: { type: "string", description: "File to write." },
      content: { type: "string", description: "The complete new content of the file." },
    }, ["path", "content"]),
    tool("aiolm_edit_file", `Replace an exact piece of text in a file. old_string must occur exactly once unless replace_all is true; include surrounding lines to make it unique. ${PATH_HELP}`, {
      path: { type: "string", description: "File to edit." },
      old_string: { type: "string", description: "The exact text to replace." },
      new_string: { type: "string", description: "The replacement text." },
      replace_all: { type: "boolean", description: "Replace every occurrence instead of exactly one." },
    }, ["path", "old_string", "new_string"]),
    tool("aiolm_run_command", "Run a shell command (PowerShell on Windows, sh elsewhere) without input and return its exit code and output. Use it for builds, tests, scripts and inspecting the system.", {
      command: { type: "string", description: "The command line to run." },
      cwd: { type: "string", description: `Working folder. Defaults to the work folder. ${PATH_HELP}` },
      timeout_seconds: { type: "integer", description: "Time limit in seconds, at most 600. Defaults to 120." },
    }, ["command"]),
  ];
}

/** The web tools as offered to the model; searching only when a provider is set up. */
export function webToolDefinitions(canSearch: boolean): api.ChatToolDefinition[] {
  return [
    ...(canSearch ? [tool("aiolm_web_search", "Search the web. Returns titles, URLs and snippets; read a page with aiolm_web_fetch before relying on it, and cite the URLs you use.", {
      query: { type: "string", description: "The search query." },
      max_results: { type: "integer", description: "Number of results, 1 to 10. Defaults to 5." },
    }, ["query"])] : []),
    tool("aiolm_web_fetch", "Read a public web page as Markdown text, a window at a time. Pages on this computer or a private network cannot be read.", {
      url: { type: "string", description: "The http or https URL to read." },
      offset: { type: "integer", description: "Character to start from, for reading further into a long page. Defaults to 0." },
      max_chars: { type: "integer", description: "Characters to return, 1000 to 100000. Defaults to 20000." },
    }, ["url"]),
  ];
}

/** A one-line description of what a call acts on, for its activity row. */
export function summarizeToolCall(name: string, argumentsValue: Record<string, unknown>): string {
  const text = (key: string) => {
    const value = argumentsValue[key];
    return typeof value === "string" ? value.trim() : "";
  };
  switch (name) {
    case "aiolm_list_directory": return text("path") || ".";
    case "aiolm_read_file":
    case "aiolm_write_file":
    case "aiolm_edit_file": return text("path");
    case "aiolm_find_files": return [text("pattern"), text("query") && `"${text("query")}"`, text("path")].filter(Boolean).join(" · ");
    case "aiolm_run_command": return text("command").split(/\r?\n/)[0] ?? "";
    case "aiolm_web_search": return text("query");
    case "aiolm_web_fetch": return text("url");
    default: {
      const first = Object.values(argumentsValue).find((value) => typeof value === "string");
      return typeof first === "string" ? first : "";
    }
  }
}
