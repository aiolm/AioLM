import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MigratedPath } from "@/shared/storage/storageMigration";

const migratedPaths: MigratedPath[] = [{ from: "C:/test/old-data", to: "C:/test/new-data" }];
const migrate = vi.fn<(paths: MigratedPath[]) => Promise<void>>();
const migrationPaths = vi.fn<() => Promise<MigratedPath[]>>();
const moduleLoaded = vi.fn<(name: string) => void>();
const appRendered = vi.fn();
const loadPreferences = vi.fn();
const applyTheme = vi.fn();
const applyTypography = vi.fn();
const loadFont = vi.fn();
const titleBarMounted = vi.fn<() => void>();

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const originalFonts = Object.getOwnPropertyDescriptor(document, "fonts");
let originalHtmlAttributes: Array<[string, string | null]>;

beforeEach(() => {
  // Fresh mock factories make eager imports observable on every bootstrap attempt.
  vi.resetModules();
  for (const mock of [migrate, migrationPaths, moduleLoaded, appRendered, loadPreferences, applyTheme, applyTypography, loadFont, titleBarMounted]) mock.mockReset();
  migrationPaths.mockResolvedValue(migratedPaths);
  loadFont.mockResolvedValue([]);
  loadPreferences.mockReturnValue({
    locale: "ko", theme: "dark",
    chat: { lineSpacing: "normal" },
    appearance: { density: "compact", reduceMotion: true, fontFamily: "default", codeFontFamily: "default" },
  });
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  vi.spyOn(navigator, "language", "get").mockReturnValue("en-US");
  Object.defineProperty(document, "fonts", { configurable: true, value: { load: loadFont } });
  originalHtmlAttributes = ["lang", "data-density", "class"].map(name => [name, document.documentElement.getAttribute(name)]);

  vi.doMock("@/shared/api/desktop", () => ({ migrationPaths }));
  vi.doMock("@/shared/storage/storageMigration", () => ({ migrateBrowserStorage: migrate }));
  vi.doMock("@/shared/components/feedback/InitialSurface", () => ({
    default: ({ children }: { children: ReactNode }) => children,
    SurfaceLoading: () => <div role="status">Starting application</div>,
  }));
  vi.doMock("./App", () => {
    moduleLoaded("app");
    return { default: () => { appRendered(); return <main>Application ready</main>; } };
  });
  vi.doMock("@/shared/components/feedback/ErrorBoundary", () => ({
    default: ({ children }: { children: ReactNode }) => children,
  }));
  vi.doMock("@/shared/i18n/i18n", () => {
    moduleLoaded("i18n");
    return { detectLocale: () => "en", loadLocale: vi.fn(async () => undefined), I18nProvider: ({ children, initialLocale }: { children: ReactNode; initialLocale: string }) => <div lang={initialLocale}>{children}</div> };
  });
  vi.doMock("@/shared/config/preferences", () => {
    moduleLoaded("preferences");
    return { loadPreferences };
  });
  vi.doMock("@/shared/config/theme", () => ({ applyTheme }));
  vi.doMock("@/shared/config/typography", () => ({ applyTypography }));
  vi.doMock("./components/TitleBar", () => ({ default: function TitleBar() { useEffect(() => titleBarMounted(), []); return <div data-testid="title-bar" />; } }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (originalFonts) Object.defineProperty(document, "fonts", originalFonts);
  else Reflect.deleteProperty(document, "fonts");
  for (const [name, value] of originalHtmlAttributes) {
    if (value === null) document.documentElement.removeAttribute(name);
    else document.documentElement.setAttribute(name, value);
  }
});

async function renderBootstrap() {
  const { default: Bootstrap } = await import("./Bootstrap");
  return render(<Bootstrap />);
}

function expectApplicationDeferred() {
  expect(moduleLoaded).not.toHaveBeenCalled();
  expect(loadPreferences).not.toHaveBeenCalled();
  expect(appRendered).not.toHaveBeenCalled();
  expect(applyTheme).not.toHaveBeenCalled();
  expect(screen.queryByRole("main")).not.toBeInTheDocument();
}

describe("Bootstrap migration boundary", () => {
  it("waits for migration before importing application modules or reading preferences", async () => {
    const migration = deferred();
    migrate.mockReturnValueOnce(migration.promise);
    await renderBootstrap();
    await waitFor(() => expect(migrate).toHaveBeenCalledWith(migratedPaths));

    expect(migrationPaths).toHaveBeenCalledExactlyOnceWith();
    expect(screen.getByRole("status")).toHaveTextContent("Starting application");
    expectApplicationDeferred();
    expect(loadFont).not.toHaveBeenCalled();

    await act(async () => migration.resolve());
    expect(await screen.findByRole("main")).toHaveTextContent("Application ready");
    expect(moduleLoaded.mock.calls.map(([name]) => name).sort()).toEqual(["app", "i18n", "preferences"]);
    expect(loadPreferences).toHaveBeenCalledTimes(1);
    expect(loadFont).toHaveBeenCalledWith('14px "SUIT Variable"');
    expect(applyTheme).toHaveBeenCalledWith("dark");
    expect(applyTypography).toHaveBeenCalledWith(document.documentElement, {
      locale: "ko",
      theme: "dark",
      chat: { lineSpacing: "normal" },
      appearance: { density: "compact", reduceMotion: true, fontFamily: "default", codeFontFamily: "default" },
    });
    expect(document.documentElement).toHaveAttribute("lang", "ko");
    expect(document.documentElement).toHaveAttribute("data-density", "compact");
    expect(document.documentElement).toHaveClass("app-reduce-motion");
  });

  it("keeps application data unread after migration fails and mounts after a successful retry", async () => {
    const failedMigration = deferred();
    const retriedMigration = deferred();
    migrate.mockReturnValueOnce(failedMigration.promise).mockReturnValueOnce(retriedMigration.promise);
    await renderBootstrap();
    await waitFor(() => expect(migrate).toHaveBeenCalledTimes(1));
    await act(async () => failedMigration.reject(new Error("Migration test failure")));

    expect(await screen.findByRole("alert")).toHaveTextContent("Migration test failure");
    // A frameless window must stay movable and closable on the failure screen.
    expect(screen.getByTestId("title-bar")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Your data could not be migrated" })).toBeInTheDocument();
    expectApplicationDeferred();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(migrate).toHaveBeenCalledTimes(2));
    expect(migrate).toHaveBeenLastCalledWith(migratedPaths);
    expect(migrationPaths).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Starting application");
    expectApplicationDeferred();

    await act(async () => retriedMigration.resolve());
    expect(await screen.findByRole("main")).toHaveTextContent("Application ready");
    expect(moduleLoaded.mock.calls.map(([name]) => name).sort()).toEqual(["app", "i18n", "preferences"]);
    expect(loadPreferences).toHaveBeenCalledTimes(1);
    expect(applyTheme).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    // One title bar from the first loading screen through the mounted app.
    expect(screen.getByTestId("title-bar")).toBeInTheDocument();
    expect(titleBarMounted).toHaveBeenCalledTimes(1);
  });

  it("boots with fallback fonts when document.fonts.load rejects and labels post-migration errors accurately", async () => {
    loadFont.mockRejectedValueOnce(new Error("Font asset missing"));
    await renderBootstrap();
    expect(await screen.findByRole("main")).toHaveTextContent("Application ready");

    vi.resetModules();
    loadPreferences.mockImplementationOnce(() => { throw new Error("Corrupt preferences cache"); });
    await renderBootstrap();
    expect(await screen.findByRole("alert")).toHaveTextContent("Corrupt preferences cache");
    expect(screen.getByRole("heading", { name: "AioLM could not start" })).toBeInTheDocument();
  });

  it("mounts without waiting on an unresolved font load promise", async () => {
    const pendingFont = deferred();
    loadFont.mockReturnValueOnce(pendingFont.promise);
    await renderBootstrap();
    expect(await screen.findByRole("main")).toHaveTextContent("Application ready");
    expect(loadFont).toHaveBeenCalledWith('14px "SUIT Variable"');
  });
});
