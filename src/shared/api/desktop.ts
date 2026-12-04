import { getCurrentWindow } from '@tauri-apps/api/window';
import { invoke, withNativeRuntime, type UnlistenFn } from './transport.ts';
import type { MigratedPath } from '../storage/storageMigration.ts';

export const migrationPaths = (): Promise<MigratedPath[]> => invoke<MigratedPath[]>('migration_paths');
export type WindowChrome = 'frameless' | 'overlay' | 'native';
export type WindowTheme = 'light' | 'dark' | null;

export interface WindowIdentity {
  productName: string;
  isolatedDev: boolean;
}

export interface FrameWindow {
  chrome: WindowChrome;
  identity?: WindowIdentity;
  window: {
    isMaximized(): Promise<boolean>;
    onResized(callback: () => void): Promise<UnlistenFn>;
    minimize(): Promise<void>;
    toggleMaximize(): Promise<void>;
    close(): Promise<void>;
  };
  setTheme(theme: WindowTheme): Promise<void>;
}

export async function frameWindow(): Promise<FrameWindow> {
  const [chrome, identity] = await Promise.all([
    invoke<WindowChrome>('window_chrome'),
    invoke<WindowIdentity>('window_identity').catch(() => undefined),
  ]);
  const window = getCurrentWindow();
  return {
    chrome,
    identity,
    window: {
      isMaximized: () => withNativeRuntime(() => window.isMaximized()),
      onResized: callback => withNativeRuntime(() => window.onResized(callback)),
      minimize: () => withNativeRuntime(() => window.minimize()),
      toggleMaximize: () => withNativeRuntime(() => window.toggleMaximize()),
      close: () => withNativeRuntime(() => window.close()),
    },
    // Linux needs the native System policy rather than tao's setTheme(null).
    setTheme: theme => invoke<void>('window_theme', { theme }),
  };
}

/**
 * Report whether the main window is minimized now and after every change.
 * Minimizing and restoring arrive as resizes on Windows and Linux; focus
 * changes cover platforms that minimize without one. Resolves to a function
 * that stops watching.
 */
export function watchWindowMinimized(onChange: (minimized: boolean) => void): Promise<UnlistenFn> {
  return withNativeRuntime(async () => {
    const window = getCurrentWindow();
    const sync = () => { void window.isMinimized().then(onChange, () => undefined); };
    sync();
    const stopResized = await window.onResized(sync);
    const stopFocus = await window.onFocusChanged(sync).catch((error: unknown) => {
      stopResized();
      throw error;
    });
    return () => {
      stopResized();
      stopFocus();
    };
  });
}
