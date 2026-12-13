import { invoke } from "./transport.ts";

/** Opens an http, https or mailto link in the system browser or mail client. */
export const openExternalUrl = (url: string) => invoke<void>("open_external_url", { url });
/**
 * Opens a file or folder with its default application. A relative `path`
 * resolves against `base`; files that would run as programs ask natively first.
 */
export const openPath = (path: string, base?: string) => invoke<void>("open_path", base ? { path, base } : { path });
/** Shows a file selected in the system file manager. */
export const revealPath = (path: string, base?: string) => invoke<void>("reveal_path", base ? { path, base } : { path });
