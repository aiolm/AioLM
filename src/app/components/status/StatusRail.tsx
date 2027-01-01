import ResourceGraphs from "@/features/dashboard/components/ResourceGraphs";
import { dashboardCopy } from "@/features/dashboard/copy/dashboardCopy";
import { useTelemetry } from "@/features/dashboard/telemetryContext";
import { useI18n } from "@/shared/i18n/i18n";
import Icon from "@/shared/components/display/Icon";
import { headerSessionsCopy } from "../../copy/headerSessionsCopy";
import { navigationText } from "../../lib/navigation";
import { requestTotals } from "../../lib/statusSessions";
import StatusPanelHead from "./StatusPanelHead";

/** The folded status panel: hardware use and the request counts stay in view beside every page. */
export default function StatusRail({ attention, onExpand }: {
  /** A load failed or a session crashed; the open panel explains it. */
  attention: boolean;
  onExpand: () => void;
}) {
  const { locale } = useI18n();
  const copy = headerSessionsCopy[locale];
  const text = navigationText[locale];
  const { snapshot, sessions, stale } = useTelemetry();
  const { running, queued } = requestTotals(sessions);
  const problem = attention || stale;
  return (
    <div className="status-panel status-rail" data-testid="status-rail">
      <StatusPanelHead title={copy.panelLabel} action="expand" label={problem ? `${text.openStatus}: ${text.statusProblem}` : text.openStatus} onAction={onExpand} />
      {problem && <p className="status-rail__problem" aria-hidden="true"><Icon name="error" size={16} />{text.statusProblem}</p>}
      <ResourceGraphs snapshot={snapshot} copy={dashboardCopy[locale].hardware} condensed />
      <dl className="status-rail__requests">
        <div><dt>{copy.inProgress}</dt><dd>{stale ? "—" : running}</dd></div>
        <div><dt>{copy.waiting}</dt><dd>{stale ? "—" : queued}</dd></div>
      </dl>
    </div>
  );
}
