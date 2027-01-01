/** Navigation targets accepted by feature callbacks; the app owns their layout. */
export type ViewId =
  | "dashboard" | "chat" | "models" | "discover" | "sessions" | "lora"
  | "runtimes" | "tuning" | "profiles" | "benchmark" | "logs"
  | "api" | "mcp" | "settings";
