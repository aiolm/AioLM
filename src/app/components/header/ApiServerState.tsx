import { useI18n } from "@/shared/i18n/i18n";
import { useTelemetry } from "@/features/dashboard/telemetryContext";
import { navigationText } from "../../lib/navigation";

/** Whether the API server answers, for its line in the connection list. Unknown once readings stop. */
export default function ApiServerState() {
  const { locale } = useI18n();
  const { snapshot, stale } = useTelemetry();
  if (!snapshot?.api || stale) return null;
  return <span data-on={snapshot.api.running || undefined}>{navigationText[locale][snapshot.api.running ? "on" : "off"]}</span>;
}
