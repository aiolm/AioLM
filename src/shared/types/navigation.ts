/** Navigation targets accepted by feature callbacks; the app owns their layout. */
export type ViewId =
  | "dashboard" | "chat" | "projects" | "models" | "discover" | "lora"
  | "runtimes" | "tuning" | "profiles" | "benchmark" | "logs"
  | "api" | "mcp" | "settings";
