import type { AppStore } from "@/shared/state/store";
import McpView from "./components/McpView";
import { useMcpController } from "./hooks/useMcpController";
import "./mcp.css";

export default function McpPanel({ serverRequest = null }: { store: AppStore; serverRequest?: { id: string; revision: number } | null }) {
  const controller = useMcpController(serverRequest);
  return <McpView controller={controller} />;
}
