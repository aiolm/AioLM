// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { APP_UPDATE_TASK_ID, AppUpdateCancelled, createUpdateStore } from "./updateStore";
import { getDownloadCenterSnapshot, getModelDownloadSnapshot, getTaskSnapshot, removeTask } from "../../shared/state/taskRegistry";
import type { AppUpdateInfo, AppUpdateProgress } from "../../shared/api/appUpdates";

afterEach(() => {
  for (const task of getTaskSnapshot()) removeTask(task.id);
});

const release: AppUpdateInfo = {
  current_version: "1.0.0", latest_version: "1.1.0", available: true, can_install: true,
  release_url: "https://github.com/aiolm/AioLM/releases/tag/v1.1.0", published_at: null, notes: "Update notes",
};

function fixture(native = true) {
  let progress: ((value: AppUpdateProgress) => void) | undefined;
  const unlisten = vi.fn();
  const client = {
    isNative: () => native,
    check: vi.fn(async (): Promise<AppUpdateInfo> => release),
    install: vi.fn(async (_version: string, _operationId: string) => undefined),
    cancel: vi.fn(async (_operationId: string) => undefined),
    newOperationId: () => "update-op",
    listen: vi.fn(async (callback: (value: AppUpdateProgress) => void) => { progress = callback; return unlisten; }),
  };
  return { store: createUpdateStore(client), client, unlisten, emit: (value: AppUpdateProgress) => progress?.(value) };
}

describe("application update lifecycle", () => {
  it("checks once at startup and shares an in-flight request with manual checks", async () => {
    const { store, client } = fixture();
    const first = store.checkOnStartup();
    const manual = store.check();
    await Promise.all([first, manual, store.checkOnStartup()]);
    expect(client.check).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot()).toMatchObject({ phase: "checked", info: release });
    await store.check();
    expect(client.check).toHaveBeenCalledTimes(2);
    expect(client.install).not.toHaveBeenCalled();
  });

  it("does not contact the native updater in a browser preview", async () => {
    const { store, client } = fixture(false);
    await store.checkOnStartup(); await store.check(); await store.install();
    expect(client.check).not.toHaveBeenCalled(); expect(client.listen).not.toHaveBeenCalled(); expect(client.install).not.toHaveBeenCalled();
    expect(store.getSnapshot().phase).toBe("idle");
  });

  it("keeps failures actionable and allows a manual retry after a failed startup check", async () => {
    const { store, client } = fixture();
    client.check.mockRejectedValueOnce(new Error("Network unavailable"));
    await store.checkOnStartup();
    expect(store.getSnapshot()).toMatchObject({ phase: "error", errorKind: "check", error: "Network unavailable" });
    await store.checkOnStartup();
    expect(client.check).toHaveBeenCalledTimes(1);
    await store.check();
    expect(store.getSnapshot()).toMatchObject({ phase: "checked", error: null, info: release });
  });

  it("dismisses only the announced version and replaces stale availability after a check", async () => {
    const { store, client } = fixture();
    await store.check(); store.dismiss();
    expect(store.getSnapshot().dismissedVersion).toBe("1.1.0");
    client.check.mockResolvedValueOnce({ ...release, latest_version: "1.2.0" });
    await store.check();
    expect(store.getSnapshot().info?.latest_version).not.toBe(store.getSnapshot().dismissedVersion);
    client.check.mockResolvedValueOnce({ ...release, latest_version: "1.0.0", available: false });
    await store.check();
    expect(store.getSnapshot().info?.available).toBe(false);
  });

  it("subscribes before installation, reports progress, and blocks duplicate installs and checks", async () => {
    const { store, client, emit, unlisten } = fixture();
    await store.check();
    let complete!: () => void;
    client.install.mockImplementation(() => new Promise(resolve => { complete = () => resolve(undefined); }));
    const first = store.install();
    expect(store.install()).toBe(first);
    await Promise.resolve();
    expect(client.install).toHaveBeenCalledExactlyOnceWith("1.1.0", "update-op");
    expect(client.listen).toHaveBeenCalledTimes(1);
    await store.check();
    expect(client.check).toHaveBeenCalledTimes(1);
    emit({ phase: "downloading", downloaded: 50, total: 100 });
    expect(store.getSnapshot().progress).toEqual({ phase: "downloading", downloaded: 50, total: 100 });
    emit({ phase: "verifying", downloaded: 100, total: 100 });
    expect(store.getSnapshot().phase).toBe("verifying");
    complete(); await first;
    expect(unlisten).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().phase).toBe("installer-started");
    await store.install();
    expect(client.install).toHaveBeenCalledTimes(1);
  });

  it("retains the update and releases the listener after installation fails so the user can retry", async () => {
    const { store, client, unlisten, emit } = fixture();
    await store.check();
    client.install.mockRejectedValueOnce("Checksum mismatch");
    await store.install();
    expect(store.getSnapshot()).toMatchObject({ phase: "error", errorKind: "install", error: "Checksum mismatch", info: release });
    expect(unlisten).toHaveBeenCalledTimes(1);
    emit({ phase: "downloading", downloaded: 10, total: 100 });
    expect(store.getSnapshot().phase).toBe("error");
    await store.install();
    expect(client.install).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot().phase).toBe("installer-started");
  });

  it("never installs when a new release is absent or installation is unsupported", async () => {
    const { store, client } = fixture();
    await store.install();
    client.check.mockResolvedValueOnce({ ...release, can_install: false });
    await store.check(); await store.install();
    client.check.mockResolvedValueOnce({ ...release, available: false });
    await store.check(); await store.install();
    expect(client.install).not.toHaveBeenCalled();
    expect(client.listen).not.toHaveBeenCalled();
  });

  it("publishes installer download progress into DownloadsCenter with speed and settles on completion or failure", async () => {
    const { store, client, emit } = fixture();
    await store.check();
    let rejectInstall!: (reason?: unknown) => void;
    let resolveInstall!: () => void;
    let now = 1000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    client.install
      .mockImplementationOnce(() => new Promise<undefined>((_, reject) => { rejectInstall = reject; }))
      .mockImplementationOnce(() => new Promise<undefined>((resolve) => { resolveInstall = () => resolve(undefined); }));

    try {
      const failedInstall = store.install();
      await Promise.resolve();
      await Promise.resolve();
      expect(getModelDownloadSnapshot()).toHaveLength(0);
      expect(getDownloadCenterSnapshot().map(task => task.id)).toContain(APP_UPDATE_TASK_ID);

      now = 1000;
      emit({ phase: "downloading", downloaded: 0, total: 10_000_000 });
      now = 2000;
      emit({ phase: "downloading", downloaded: 2_500_000, total: 10_000_000 });
      expect(getDownloadCenterSnapshot().find(task => task.id === APP_UPDATE_TASK_ID)).toMatchObject({
        label: "AioLM 1.1.0",
        downloadKind: "app-update",
        phase: "downloading",
        received: 2_500_000,
        total: 10_000_000,
        speedBps: 2_500_000,
      });

      rejectInstall(new Error("Download interrupted"));
      await failedInstall;
      expect(getTaskSnapshot().find(task => task.id === APP_UPDATE_TASK_ID)).toMatchObject({
        state: "failed",
        detail: "Download interrupted",
      });

      // Retry after error verifies speed state resets cleanly and settles as completed.
      const retryInstall = store.install();
      await Promise.resolve();
      await Promise.resolve();
      emit({ phase: "verifying", downloaded: 10_000_000, total: 10_000_000 });
      expect(getDownloadCenterSnapshot().find(task => task.id === APP_UPDATE_TASK_ID)?.speedBps).toBeUndefined();

      resolveInstall();
      await retryInstall;
      expect(getTaskSnapshot().find(task => task.id === APP_UPDATE_TASK_ID)?.state).toBe("completed");
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("cancels a download from the download center and lets the user install again", async () => {
    const { store, client, emit, unlisten } = fixture();
    await store.check();
    let rejectInstall!: (reason?: unknown) => void;
    client.install.mockImplementationOnce(() => new Promise<undefined>((_, reject) => { rejectInstall = reject; }));
    client.cancel.mockImplementationOnce(async () => { rejectInstall(new AppUpdateCancelled()); });
    const install = store.install();
    await Promise.resolve(); await Promise.resolve();
    emit({ phase: "downloading", downloaded: 10, total: 100 });
    const task = getDownloadCenterSnapshot().find(item => item.id === APP_UPDATE_TASK_ID)!;
    expect(task.cancel).toBeTypeOf("function");
    await task.cancel!();
    await install;
    expect(client.cancel).toHaveBeenCalledExactlyOnceWith("update-op");
    expect(store.getSnapshot()).toMatchObject({ phase: "cancelled", error: null, progress: null, info: release });
    expect(getTaskSnapshot().find(item => item.id === APP_UPDATE_TASK_ID)?.state).toBe("cancelled");
    expect(unlisten).toHaveBeenCalledTimes(1);
    await store.install();
    expect(client.install).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot().phase).toBe("installer-started");
  });

  it("offers cancel until the installer opens and keeps the install running when the backend refuses", async () => {
    const { store, client, emit } = fixture();
    await store.check();
    let complete!: () => void;
    client.install.mockImplementationOnce(() => new Promise<undefined>(resolve => { complete = () => resolve(undefined); }));
    client.cancel.mockRejectedValueOnce(new Error("the installer is already opening"));
    const install = store.install();
    await Promise.resolve(); await Promise.resolve();
    emit({ phase: "verifying", downloaded: 100, total: 100 });
    await store.cancel();
    // A refused cancel leaves the install running and says why.
    expect(getTaskSnapshot().find(item => item.id === APP_UPDATE_TASK_ID)).toMatchObject({ state: "running" });
    expect(store.getSnapshot()).toMatchObject({ phase: "verifying", error: "the installer is already opening" });
    emit({ phase: "installing", downloaded: 100, total: 100 });
    expect(getTaskSnapshot().find(item => item.id === APP_UPDATE_TASK_ID)?.cancel).toBeUndefined();
    await store.cancel();
    expect(client.cancel).toHaveBeenCalledTimes(1);
    complete(); await install;
    expect(store.getSnapshot().phase).toBe("installer-started");
  });

  it("clears cancelling state when installing progress arrives before an in-flight cancel rejects", async () => {
    const { store, client, emit } = fixture();
    await store.check();
    let complete!: () => void;
    let rejectCancel!: (reason?: unknown) => void;
    client.install.mockImplementationOnce(() => new Promise<undefined>(resolve => { complete = () => resolve(undefined); }));
    client.cancel.mockImplementationOnce(() => new Promise<undefined>((_, reject) => { rejectCancel = reject; }));
    const install = store.install();
    await Promise.resolve(); await Promise.resolve();
    emit({ phase: "verifying", downloaded: 100, total: 100 });

    const cancelPromise = store.cancel();
    expect(getTaskSnapshot().find(item => item.id === APP_UPDATE_TASK_ID)?.state).toBe("cancelling");

    emit({ phase: "installing", downloaded: 100, total: 100 });
    expect(getTaskSnapshot().find(item => item.id === APP_UPDATE_TASK_ID)).toMatchObject({ state: "running", cancel: undefined });

    rejectCancel(new Error("the installer is already opening"));
    await cancelPromise;
    expect(getTaskSnapshot().find(item => item.id === APP_UPDATE_TASK_ID)).toMatchObject({ state: "running", cancel: undefined });

    complete();
    await install;
  });
});
