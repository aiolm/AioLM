import type { AppStore } from "@/shared/state/store";
import { usePageFrame } from "@/shared/components/navigation/PageFrame";
import McpView from "./components/McpView";
import { useMcpController } from "./hooks/useMcpController";
import "./mcp.css";

export default function McpPanel({ serverRequest = null }: { store: AppStore; serverRequest?: { id: string | null; revision: number } | null }) {
  const frame = usePageFrame();
  const controller = useMcpController(serverRequest, frame.wide);
  return <McpView controller={controller} frame={frame} />;
}
