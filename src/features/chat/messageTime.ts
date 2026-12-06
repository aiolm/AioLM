import { intlLocales, type Locale } from "../../shared/i18n/i18nCatalog.ts";

export interface MessageTimeLabel {
  /** Short label: time only for today, date and time otherwise. */
  short: string;
  /** Full date and time, for the tooltip. */
  full: string;
  /** ISO 8601 value for the `<time dateTime>` attribute. */
  iso: string;
}

/** True for a value that can be shown as a message time; older conversations have none. */
export function validMessageTime(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && !Number.isNaN(new Date(value).getTime());
}

function sameDay(left: Date, right: Date) {
  return left.getFullYear() === right.getFullYear() && left.getMonth() === right.getMonth() && left.getDate() === right.getDate();
}

/** Formats when a message was sent, in the reader's locale and time zone. */
export function formatMessageTime(createdAt: unknown, locale: Locale, now: number = Date.now()): MessageTimeLabel | null {
  if (!validMessageTime(createdAt)) return null;
  const date = new Date(createdAt);
  const today = new Date(now);
  const intlLocale = intlLocales[locale];
  const time: Intl.DateTimeFormatOptions = { hour: "numeric", minute: "2-digit" };
  const short = sameDay(date, today)
    ? new Intl.DateTimeFormat(intlLocale, time).format(date)
    : new Intl.DateTimeFormat(intlLocale, {
      ...(date.getFullYear() === today.getFullYear() ? {} : { year: "numeric" }),
      month: "short",
      day: "numeric",
      ...time,
    }).format(date);
  const full = new Intl.DateTimeFormat(intlLocale, { dateStyle: "full", timeStyle: "medium" }).format(date);
  return { short, full, iso: date.toISOString() };
}
