import { isNativeRuntimeAvailable } from "../api/transport.ts";
import { openExternalUrl } from "../api/openTargets.ts";

/** Links that leave the app: the main webview must never navigate to them. */
const EXTERNAL_SCHEME = /^(?:https?|mailto):/i;

function externalHref(anchor: HTMLAnchorElement): string | null {
  const href = anchor.getAttribute("href");
  if (!href || !EXTERNAL_SCHEME.test(href.trim())) return null;
  return anchor.href;
}

/**
 * Sends clicks on external links to the system browser. The main window is
 * created from the static configuration, so a `target="_blank"` link would
 * otherwise open a second app webview with no navigation guard. Handlers that
 * already called `preventDefault` keep the click.
 */
export function installExternalLinkHandler(
  root: Document = document,
  open: (url: string) => Promise<void> = openExternalUrl,
): () => void {
  const handle = (event: MouseEvent) => {
    if (event.defaultPrevented) return;
    if (event.type === "auxclick" && event.button !== 1) return;
    if (event.type === "click" && event.button !== 0) return;
    const anchor = event.target instanceof Element ? event.target.closest("a[href]") : null;
    if (!(anchor instanceof HTMLAnchorElement)) return;
    const url = externalHref(anchor);
    if (!url || !isNativeRuntimeAvailable()) return;
    event.preventDefault();
    void open(url).catch((cause: unknown) => {
      console.warn("could not open the link in the system browser", cause);
    });
  };
  root.addEventListener("click", handle);
  root.addEventListener("auxclick", handle);
  return () => {
    root.removeEventListener("click", handle);
    root.removeEventListener("auxclick", handle);
  };
}
