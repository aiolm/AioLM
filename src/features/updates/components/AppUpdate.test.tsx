import { StrictMode } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/shared/i18n/i18n";
import { PanelFeedbackOutlet, PanelFeedbackProvider } from "@/shared/components/feedback/PanelFeedback";
import ActivityCenter from "@/app/components/centers/ActivityCenter";
import { AppUpdateCancelled, createUpdateStore } from "../lib/updateStore";
import type { AppUpdateInfo, AppUpdateProgress } from "@/shared/api/appUpdates";
import AppUpdateNotice from "./AppUpdateNotice";
import AppUpdateSettings from "./AppUpdateSettings";

const release: AppUpdateInfo = {
  current_version: "1.0.0", latest_version: "1.1.0", available: true, can_install: true,
  release_url: "https://github.com/aiolm/AioLM/releases/tag/v1.1.0", published_at: null, notes: "Improved startup.",
};

function fixture(info = release, native = true) {
  let emit!: (progress: AppUpdateProgress) => void;
  const check = vi.fn(async () => info);
  const install = vi.fn(async (_version: string, _operationId: string) => undefined);
  const cancel = vi.fn(async (_operationId: string) => undefined);
  const updater = createUpdateStore({ isNative: () => native, check, install, cancel, newOperationId: () => "update-op", listen: async callback => { emit = callback; return () => undefined; } });
  return { updater, check, install, cancel, emit: (progress: AppUpdateProgress) => emit(progress) };
}

describe("application update surfaces", () => {
  it("counts a newer version in the activity drawer once without covering the page across StrictMode replay and preserves its actions", async () => {
    const { updater, check, install } = fixture();
    const open = vi.fn();
    render(<StrictMode><I18nProvider initialLocale="en"><PanelFeedbackProvider>
      <div data-testid="startup-notice"><AppUpdateNotice updater={updater} onOpenSettings={open} /></div>
      <ActivityCenter hasActivity={false} attentionMessage="Check notices" globalError={false}>
        <PanelFeedbackOutlet />
      </ActivityCenter>
    </PanelFeedbackProvider></I18nProvider></StrictMode>);
    const trigger = screen.getByRole("button", { name: "Notifications" });
    const drawer = screen.getByTestId("activity-center-popover");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    await waitFor(() => expect(trigger).toHaveAccessibleName("Notifications (1)"));
    expect(screen.getByTestId("startup-notice")).toBeEmptyDOMElement();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(trigger);
    expect(within(drawer).getByText("A new AioLM version is available")).toBeVisible();
    expect(within(drawer).getByText("1.0.0 → 1.1.0")).toBeVisible();
    expect(check).toHaveBeenCalledTimes(1); expect(install).not.toHaveBeenCalled();
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    await act(() => updater.check());
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(trigger);
    expect(within(drawer).getByText("A new AioLM version is available")).toBeVisible();
    fireEvent.click(within(drawer).getByRole("button", { name: "View update" }));
    expect(open).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText("A new AioLM version is available")).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger).toHaveAccessibleName("Notifications");
    await act(() => updater.check());
    expect(screen.queryByText("A new AioLM version is available")).not.toBeInTheDocument();
  });

  it("keeps startup network failures out of app notifications while displaying a retry in settings", async () => {
    const { updater, check } = fixture();
    check.mockRejectedValueOnce(new Error("Offline"));
    const { container } = render(<I18nProvider initialLocale="en"><AppUpdateNotice updater={updater} onOpenSettings={vi.fn()} /></I18nProvider>);
    await waitFor(() => expect(updater.getSnapshot().phase).toBe("error"));
    expect(container).toBeEmptyDOMElement();
    render(<I18nProvider initialLocale="en"><AppUpdateSettings updater={updater} /></I18nProvider>);
    expect(screen.getByRole("alert")).toHaveTextContent("Offline");
    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    expect(await screen.findByRole("button", { name: "Download and install" })).toBeEnabled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("requires confirmation before installing and exposes download progress without claiming completion", async () => {
    const { updater, install, emit } = fixture();
    let finish!: () => void;
    install.mockImplementation(() => new Promise(resolve => { finish = () => resolve(undefined); }));
    render(<I18nProvider initialLocale="en"><AppUpdateSettings updater={updater} /></I18nProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    fireEvent.click(await screen.findByRole("button", { name: "Download and install" }));
    expect(install).not.toHaveBeenCalled();
    const dialog = screen.getByRole("dialog", { name: "Install AioLM update?" });
    expect(dialog).toHaveTextContent("Running chats, servers and tasks will stop.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(install).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Download and install" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Download and install" }));
    await waitFor(() => expect(install).toHaveBeenCalledExactlyOnceWith("1.1.0", "update-op"));
    expect(screen.getByRole("button", { name: "Check for updates" })).toBeDisabled();
    act(() => emit({ phase: "downloading", downloaded: 25, total: null }));
    expect(screen.getByRole("progressbar", { name: "Update download progress" })).not.toHaveAttribute("value");
    expect(screen.queryByText("0%")).not.toBeInTheDocument();
    expect(screen.queryByText("100%")).not.toBeInTheDocument();
    act(() => emit({ phase: "downloading", downloaded: 25, total: 100 }));
    expect(screen.getByRole("progressbar", { name: "Update download progress" })).toHaveAttribute("value", "25");
    expect(screen.getByText("25%")).toBeVisible();
    act(() => emit({ phase: "verifying", downloaded: 100, total: 100 }));
    expect(screen.getByRole("status")).toHaveTextContent("Verifying download…");
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Check for updates" })).toBeDisabled();
    await act(async () => { finish(); });
    expect(screen.getByText("Installer opened. Follow its instructions to finish updating.")).toBeVisible();
  });

  it("disables unsupported installation but still allows update checks", async () => {
    const { updater } = fixture({ ...release, can_install: false });
    const openRelease = vi.fn(async () => undefined);
    render(<I18nProvider initialLocale="en"><AppUpdateSettings updater={updater} openRelease={openRelease} /></I18nProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    expect(await screen.findByRole("button", { name: "Download and install" })).toBeDisabled();
    expect(screen.getByText(/In-app installation is unavailable/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Check for updates" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Open release page" }));
    expect(openRelease).toHaveBeenCalledTimes(1);
  });

  it("distinguishes an up-to-date app from a repository with no published release", async () => {
    const { updater, check } = fixture({ ...release, latest_version: "1.0.0", available: false });
    render(<I18nProvider initialLocale="en"><AppUpdateSettings updater={updater} /></I18nProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    expect(await screen.findByText("AioLM is up to date.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Download and install" })).not.toBeInTheDocument();
    check.mockResolvedValueOnce({ ...release, latest_version: null, available: false });
    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    expect(await screen.findByText("No published release is available yet.")).toBeVisible();
  });

  it("shows localized desktop-only guidance in a browser preview", () => {
    const { updater, check } = fixture(release, false);
    render(<I18nProvider initialLocale="ko"><AppUpdateSettings updater={updater} /></I18nProvider>);
    expect(screen.getByText("데스크톱 앱에서 업데이트를 확인할 수 있습니다.")).toBeVisible();
    expect(screen.getByRole("button", { name: "업데이트 확인" })).toBeDisabled();
    expect(check).not.toHaveBeenCalled();
  });

  it("ignores hidden confirmation/error text during Settings search and keeps Open release page enabled while downloading", async () => {
    const { updater, install } = fixture(release);
    const openRelease = vi.fn().mockRejectedValueOnce(new Error("browser launch failed")).mockResolvedValueOnce(undefined);
    const { rerender } = render(<I18nProvider initialLocale="en"><AppUpdateSettings query="chat" updater={updater} openRelease={openRelease} /></I18nProvider>);
    expect(screen.queryByText("Application updates")).not.toBeInTheDocument();

    install.mockImplementationOnce(() => new Promise(() => undefined));
    rerender(<I18nProvider initialLocale="en"><AppUpdateSettings query="" updater={updater} openRelease={openRelease} /></I18nProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    fireEvent.click(await screen.findByRole("button", { name: "Download and install" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Download and install" }));
    await waitFor(() => expect(install).toHaveBeenCalledOnce());

    const releaseBtn = screen.getByRole("button", { name: "Open release page" });
    expect(releaseBtn).toBeEnabled();
    fireEvent.click(releaseBtn);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("browser launch failed");
    fireEvent.click(releaseBtn);
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  });

  it("cancels the download from settings until the installer opens", async () => {
    const { updater, install, cancel, emit } = fixture();
    let stop!: (reason: unknown) => void;
    install.mockImplementationOnce(() => new Promise((_, reject) => { stop = reject; }));
    cancel.mockImplementationOnce(async () => { stop(new AppUpdateCancelled()); });
    render(<I18nProvider initialLocale="en"><AppUpdateSettings updater={updater} /></I18nProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    fireEvent.click(await screen.findByRole("button", { name: "Download and install" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Download and install" }));
    await waitFor(() => expect(install).toHaveBeenCalledOnce());
    act(() => emit({ phase: "downloading", downloaded: 25, total: 100 }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Update download cancelled."));
    expect(cancel).toHaveBeenCalledExactlyOnceWith("update-op");
    expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Download and install" })).toBeEnabled();

    install.mockImplementationOnce(() => new Promise(() => undefined));
    fireEvent.click(screen.getByRole("button", { name: "Download and install" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Download and install" }));
    await waitFor(() => expect(install).toHaveBeenCalledTimes(2));
    act(() => emit({ phase: "installing", downloaded: 100, total: 100 }));
    expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
  });
});
