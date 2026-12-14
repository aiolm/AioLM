import type { Locale } from "../../../shared/i18n/i18nCatalog";

export const responseMetricUnavailableCopy: Record<Locale, string> = {
  en: "—: the runtime did not provide this phase measurement.",
  ko: "—: 런타임에서 해당 단계의 측정값을 제공하지 않았습니다.",
  ja: "—: ランタイムからこの段階の測定値が提供されていません。",
  zh: "—：运行时未提供此阶段的测量值。",
};

/** `{count}` is the number of model requests a reply's totals add up. */
export const responseMetricRequestsCopy: Record<Locale, string> = {
  en: "{count} requests combined",
  ko: "요청 {count}회 합산",
  ja: "{count} 回のリクエストの合計",
  zh: "{count} 次请求合计",
};

/** `{index}` is the request's position within the reply, from 1. */
export const responseMetricRequestCopy: Record<Locale, string> = {
  en: "Request {index}",
  ko: "요청 {index}",
  ja: "リクエスト {index}",
  zh: "请求 {index}",
};
