import { intlLocales, type Locale } from "@/shared/i18n/i18nCatalog";
import { translate } from "@/shared/i18n/i18nUnified";
import type { ChatTextKey } from "@/shared/i18n/chatI18n";
import type { ResponseMetrics as ResponseMetricsData } from "@/shared/lib/metrics";
import { responseMetricRequestCopy, responseMetricRequestsCopy, responseMetricUnavailableCopy } from "../../copy/responseMetricCopy";

interface ResponseMetricsProps {
  metrics: ResponseMetricsData;
  locale: Locale;
  /**
   * The reply is still being written, or was stopped or failed. A blank value
   * then only means it has not arrived, not that the runtime withheld it.
   */
  pending?: boolean;
}

const numberFormats = new Map<string, Intl.NumberFormat>();

function formatMetric(value: number | undefined, locale: Locale, decimals: number): string {
  if (value === undefined || !Number.isFinite(value) || value < 0) return "—";
  const key = `${locale}:${decimals}`;
  let formatter = numberFormats.get(key);
  if (!formatter) {
    formatter = new Intl.NumberFormat(intlLocales[locale], { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
    numberFormats.set(key, formatter);
  }
  return formatter.format(value);
}

function seconds(durationMs: number | undefined, locale: Locale): string {
  return formatMetric(durationMs === undefined ? undefined : durationMs / 1000, locale, 2);
}

function StageRows({ metrics, locale }: { metrics: Pick<ResponseMetricsData, "pp" | "tg">; locale: Locale }) {
  const text = (key: ChatTextKey) => translate(locale, `chat.${key}`);
  return (
    <dl className="chat-response-metrics-stages">
      {(["pp", "tg"] as const).map((stage) => {
        const label = text(stage === "pp" ? "metricsPrefill" : "metricsGeneration");
        const values = metrics[stage];
        return (
          <div className="chat-response-metrics-row" key={stage}>
            <dt title={label}><span aria-hidden="true">{stage === "pp" ? "Prefill" : "Decode"}</span><span className="sr-only">{label}</span></dt>
            <dd>
              <span><span className="sr-only">{text("metricsTokens")}: </span>{formatMetric(values.tokens, locale, 0)} tok</span>
              <span><span aria-hidden="true">· </span><span className="sr-only">{text("metricsDuration")}: </span>{seconds(values.durationMs, locale)} s</span>
              <span><span aria-hidden="true">· </span><span className="sr-only">{text("metricsThroughput")}: </span>{formatMetric(values.tokensPerSecond, locale, 1)} tok/s</span>
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

function RequestDetails({ metrics, locale }: { metrics: ResponseMetricsData; locale: Locale }) {
  const text = (key: ChatTextKey) => translate(locale, `chat.${key}`);
  const items = [
    metrics.firstTokenMs !== undefined ? { key: "firstToken", label: text("metricsFirstToken"), value: `${seconds(metrics.firstTokenMs, locale)} s` } : null,
    metrics.preparationMs !== undefined ? { key: "preparation", label: text("metricsPreparation"), value: `${seconds(metrics.preparationMs, locale)} s` } : null,
    metrics.requestMs !== undefined ? { key: "request", label: text("metricsRequest"), value: `${seconds(metrics.requestMs, locale)} s` } : null,
    metrics.cachedTokens !== undefined ? { key: "cachedTokens", label: text("metricsCachedTokens"), value: `${formatMetric(metrics.cachedTokens, locale, 0)} tok` } : null,
  ].filter((item): item is { key: string; label: string; value: string } => item !== null);
  if (items.length === 0) return null;
  return (
    <dl className="chat-response-metrics-details">
      {items.map((item) => (
        <div key={item.key}><dt>{item.label}</dt><dd>{item.value}</dd></div>
      ))}
    </dl>
  );
}

export default function ResponseMetrics({ metrics, locale, pending = false }: ResponseMetricsProps) {
  const text = (key: ChatTextKey) => translate(locale, `chat.${key}`);
  const hasMissingPhaseMeasurement = [metrics.pp, metrics.tg].some(values =>
    values.tokens === undefined || values.durationMs === undefined || values.tokensPerSecond === undefined);
  const requests = metrics.requests && metrics.requests.length > 1 ? metrics.requests : undefined;
  return (
    <div className="chat-response-metrics" role="group" aria-label={text("metricsLabel")}>
      <StageRows metrics={metrics} locale={locale} />
      {/* Shown outright rather than behind a disclosure: laid out in one strip
          these four numbers cost a single line, which is less than the control
          that used to hide them, and they are what a run is judged on. */}
      <dl className="chat-response-metrics-details">
        <div><dt>{text("metricsFirstToken")}</dt><dd>{seconds(metrics.firstTokenMs, locale)} s</dd></div>
        <div><dt>{text("metricsPreparation")}</dt><dd>{seconds(metrics.preparationMs, locale)} s</dd></div>
        <div><dt>{text("metricsRequest")}</dt><dd>{seconds(metrics.requestMs, locale)} s</dd></div>
        <div><dt>{text("metricsCachedTokens")}</dt><dd>{formatMetric(metrics.cachedTokens, locale, 0)} tok</dd></div>
      </dl>
      {hasMissingPhaseMeasurement && !pending && <div className="chat-response-metrics-unavailable">{responseMetricUnavailableCopy[locale]}</div>}
      {/* Tool calls split a reply into several requests: the rows above add
          them up, and each one's own measurements stay a click away. */}
      {requests && (
        <details className="chat-response-metrics-requests">
          <summary>{responseMetricRequestsCopy[locale].replace("{count}", String(requests.length))}</summary>
          <ol>
            {requests.map((request, index) => (
              <li key={index}>
                <span className="chat-response-metrics-request-label">{responseMetricRequestCopy[locale].replace("{index}", String(index + 1))}</span>
                <StageRows metrics={request} locale={locale} />
                <RequestDetails metrics={request} locale={locale} />
              </li>
            ))}
          </ol>
        </details>
      )}
    </div>
  );
}
