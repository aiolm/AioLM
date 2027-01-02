/**
 * Where the app-drawn window controls end, in CSS pixels from the top. They are
 * drawn above menus and help, so nothing may be placed under them. The strip is
 * measured: its height is a CSS expression that scripts cannot read as a number.
 */
export function windowChromeBottom(): number {
  return Math.max(0, document.querySelector(".app-titlebar-host")?.getBoundingClientRect().bottom ?? 0);
}
