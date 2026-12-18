import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { I18nProvider } from "@/shared/i18n/i18n";
import { defaultPreferences, type AppPreferences } from "@/shared/config/preferences";
import * as notifications from "@/shared/lib/notifications";
import * as chatTools from "@/shared/api/chatTools";
import { IpcError } from "@/shared/api/ipcError";
import SettingsPanel from "./Settings";

vi.mock("@/shared/api/index", () => ({ isNativeRuntimeAvailable: () => true }));
vi.mock("@/shared/api/chatTools", () => ({
  chatNewProjectMode: vi.fn(async () => "ask"),
  chatSetNewProjectMode: vi.fn(),
}));
vi.mock("@/shared/lib/notifications", () => ({
  getNotificationPermission: vi.fn(),
  requestNotificationPermission: vi.fn(),
  sendTestNotification: vi.fn(),
}));

const mount = (preferences: AppPreferences = defaultPreferences(), locale: AppPreferences["locale"] = "en") => {
  const update = vi.fn();
  render(<I18nProvider initialLocale={locale}><SettingsPanel preferences={preferences} update={update} reset={vi.fn()} /></I18nProvider>);
  return update;
};
// The visible caption names each preview; the selected font or leading styles the sample inside it.
const previewPart = (name: string, selector: string) => screen.getByRole("figure", { name }).querySelector<HTMLElement>(selector)!;
const choose = (combobox: string, option: string) => {
  fireEvent.click(screen.getByRole("combobox", { name: combobox }));
  fireEvent.click(screen.getByRole("option", { name: option }));
};

describe("resetting preferences", () => {
  it("asks once, without a scope choice, before restoring every app preference", () => {
    const update = vi.fn(); const reset = vi.fn();
    render(<I18nProvider initialLocale="en"><SettingsPanel preferences={defaultPreferences()} update={update} reset={reset} /></I18nProvider>);
    fireEvent.click(screen.getByRole('tab', { name: 'Advanced' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reset settings' }));
    const dialog = screen.getByRole('dialog', { name: 'Reset app preferences?' });
    expect(within(dialog).queryByRole('radio')).not.toBeInTheDocument();
    // Settings held by the backend or the operating system are named as kept.
    expect(dialog).toHaveTextContent(/the login, API server, tray, and new project approval settings are kept/);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(reset).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Reset settings' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Reset app preferences?' })).getByRole('button', { name: 'Reset settings' }));
    expect(reset).toHaveBeenCalledOnce(); expect(update).not.toHaveBeenCalled();
    expect(screen.getByRole('status')).toHaveTextContent('Saved');
  });
});

describe("typography preferences", () => {
  it("patches the app font and previews it immediately, with no code font choice", () => {
    const update = mount({ ...defaultPreferences(), appearance: { ...defaultPreferences().appearance, fontFamily: "serif" } });
    fireEvent.click(screen.getByRole("tab", { name: "Appearance" }));
    expect(previewPart("Font preview", ".settings-preview__card").style.fontFamily).toMatch(/serif$/);
    expect(screen.queryByRole("combobox", { name: "Code font" })).not.toBeInTheDocument();

    choose("App font", "System sans-serif");
    expect(update).toHaveBeenLastCalledWith({ appearance: expect.objectContaining({ fontFamily: "system", density: "comfortable" }) as unknown });
  });

  it("previews the default font through the stylesheet token", () => {
    mount();
    fireEvent.click(screen.getByRole("tab", { name: "Appearance" }));
    expect(previewPart("Font preview", ".settings-preview__card").style.fontFamily).toBe("var(--font-sans)");
  });

  it("patches chat line spacing and previews the chosen leading", () => {
    const update = mount({ ...defaultPreferences(), chat: { ...defaultPreferences().chat, lineSpacing: "relaxed" } });
    fireEvent.click(screen.getByRole("tab", { name: "Chat" }));
    expect(previewPart("Line spacing preview", ".settings-preview__chat").style.lineHeight).toBe("1.9");
    choose("Chat line spacing", "Compact");
    expect(update).toHaveBeenLastCalledWith({ chat: { ...defaultPreferences().chat, lineSpacing: "compact" } });
  });

  it("patches automatic expansion of the model's thinking", () => {
    const update = mount();
    fireEvent.click(screen.getByRole("tab", { name: "Chat" }));
    const toggle = screen.getByRole("switch", { name: "Expand thinking automatically" });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    expect(update).toHaveBeenLastCalledWith({ chat: { ...defaultPreferences().chat, expandReasoning: true } });
  });

  it("patches automatic chat title generation (enabled by default)", () => {
    const update = mount();
    fireEvent.click(screen.getByRole("tab", { name: "Chat" }));
    const toggle = screen.getByRole("switch", { name: "Generate chat titles automatically" });
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    expect(update).toHaveBeenLastCalledWith({ chat: { ...defaultPreferences().chat, autoTitle: false } });
  });

  it("patches what sending does while a reply is running", () => {
    const update = mount();
    fireEvent.click(screen.getByRole("tab", { name: "Chat" }));
    expect(screen.getByRole("combobox", { name: "While a reply is running" })).toHaveTextContent("Queue the message");
    choose("While a reply is running", "Stop the reply and send now");
    expect(update).toHaveBeenLastCalledWith({ chat: { ...defaultPreferences().chat, busySubmit: "steer" } });
  });

  it("keeps the new-project approval default when the native prompt is declined and saves it once allowed", async () => {
    vi.mocked(chatTools.chatSetNewProjectMode)
      .mockRejectedValueOnce(new IpcError("denied", "the access change was declined"))
      .mockResolvedValueOnce("workspace");
    const update = mount();
    fireEvent.click(screen.getByRole("tab", { name: "Chat" }));
    const select = screen.getByRole("combobox", { name: "Approvals for new projects" });
    await waitFor(() => expect(select).toBeEnabled());
    expect(select).toHaveTextContent("Ask");
    fireEvent.click(select);
    // Full access stays a per-chat choice.
    expect(screen.queryByRole("option", { name: /Full access/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: "Work folder" }));
    expect(await screen.findByText("The access change was declined.")).toBeInTheDocument();
    expect(select).toHaveTextContent("Ask");

    choose("Approvals for new projects", "Work folder");
    await waitFor(() => expect(select).toHaveTextContent("Work folder"));
    expect(chatTools.chatSetNewProjectMode).toHaveBeenLastCalledWith("workspace");
    expect(screen.queryByText("The access change was declined.")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Saved");
    // The default lives natively, not in the app preferences.
    expect(update).not.toHaveBeenCalled();
  });

  it("leaves streaming and message spacing out of the chat settings", () => {
    mount();
    fireEvent.click(screen.getByRole("tab", { name: "Chat" }));
    expect(screen.queryByRole("switch", { name: "Stream responses" })).not.toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: "Compact messages" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "General" }));
    expect(screen.getByText("Adjust spacing across settings, panels, and chat messages.")).toBeInTheDocument();
  });
});

describe("notification preferences", () => {
  beforeEach(() => {
    vi.mocked(notifications.getNotificationPermission).mockResolvedValue("default");
    vi.mocked(notifications.requestNotificationPermission).mockResolvedValue("granted");
    vi.mocked(notifications.sendTestNotification).mockResolvedValue(true);
  });
  afterEach(() => vi.clearAllMocks());

  it("reads notification access and requests it explicitly from the Allow button", async () => {
    mount();
    expect(notifications.getNotificationPermission).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("tab", { name: "Notifications" }));
    expect(await screen.findByText("Not allowed yet")).toBeInTheDocument();
    expect(notifications.requestNotificationPermission).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Send test notification" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Allow notifications" }));
    expect(await screen.findByText("Ready to send")).toBeInTheDocument();
    expect(notifications.requestNotificationPermission).toHaveBeenCalledTimes(1);
    // Submission readiness cannot confirm system approval or alert display.
    expect(screen.getByText(/Your system may ask for permission on the first notification, including a test/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Send test notification" }));
    expect(await screen.findByText(/Test notification submitted to the system/)).toBeInTheDocument();
  });

  it.each([
    { locale: "en", tab: "Notifications", ready: "Ready to send", oldGranted: "Allowed", firstPrompt: "Your system may ask for permission on the first notification, including a test", send: "Send test notification", submitted: "Test notification submitted to the system." },
    { locale: "ko", tab: "알림", ready: "전송 가능", oldGranted: "허용됨", firstPrompt: "시스템이 테스트를 포함한 첫 알림에서 권한을 물을 수 있으며", send: "테스트 알림 보내기", submitted: "시스템에 테스트 알림 전송을 요청했습니다." },
    { locale: "ja", tab: "通知", ready: "送信可能", oldGranted: "許可済み", firstPrompt: "テストを含む最初の通知でシステムが許可を求める場合があり", send: "テスト通知を送信", submitted: "システムにテスト通知の送信を依頼しました。" },
    { locale: "zh", tab: "通知", ready: "可发送", oldGranted: "已允许", firstPrompt: "系统可能在首次通知（包括测试通知）时请求权限", send: "发送测试通知", submitted: "已向系统提交测试通知。" },
  ] as const)("describes available notification submission without claiming system approval in $locale", async (copy) => {
    vi.mocked(notifications.getNotificationPermission).mockResolvedValue("granted");
    const update = mount(defaultPreferences(), copy.locale);
    fireEvent.click(screen.getByRole("tab", { name: copy.tab }));
    expect(await screen.findByText(copy.ready)).toBeInTheDocument();
    expect(screen.queryByText(copy.oldGranted)).not.toBeInTheDocument();
    expect(screen.getByText((text) => text.includes(copy.firstPrompt))).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Allow notifications" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: copy.send }));
    expect(await screen.findByText((text) => text.startsWith(copy.submitted))).toBeInTheDocument();
    expect(notifications.sendTestNotification).toHaveBeenCalledTimes(1);
    expect(notifications.requestNotificationPermission).not.toHaveBeenCalled();
    expect(screen.getAllByRole("switch")).toHaveLength(3);
    for (const category of screen.getAllByRole("switch")) expect(category).toHaveAttribute("aria-checked", "true");
    expect(update).not.toHaveBeenCalled();
  });

  it("reports test failures without raw error details", async () => {
    vi.mocked(notifications.getNotificationPermission).mockResolvedValue("granted");
    vi.mocked(notifications.sendTestNotification).mockRejectedValueOnce(new Error("plugin:notification|notify failed"));
    mount();
    fireEvent.click(screen.getByRole("tab", { name: "Notifications" }));
    fireEvent.click(await screen.findByRole("button", { name: "Send test notification" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The test notification could not be sent.");
    expect(alert).not.toHaveTextContent("plugin:");

    vi.mocked(notifications.sendTestNotification).mockResolvedValueOnce(false);
    fireEvent.click(screen.getByRole("button", { name: "Send test notification" }));
    expect(await screen.findByText("No test notification was submitted. Check your system notification settings and try again.")).toBeInTheDocument();
  });

  it("explains blocked notifications and offers a recheck instead of a prompt", async () => {
    vi.mocked(notifications.getNotificationPermission).mockResolvedValue("denied");
    mount();
    fireEvent.click(screen.getByRole("tab", { name: "Notifications" }));
    expect(await screen.findByText(/Notifications are blocked for AioLM/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Allow notifications" })).not.toBeInTheDocument();
    vi.mocked(notifications.getNotificationPermission).mockResolvedValue("granted");
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(await screen.findByText("Ready to send")).toBeInTheDocument();
    expect(notifications.requestNotificationPermission).not.toHaveBeenCalled();
  });

  it("keeps categories configurable where notifications are unavailable", async () => {
    vi.mocked(notifications.getNotificationPermission).mockResolvedValue("unavailable");
    const update = mount();
    fireEvent.click(screen.getByRole("tab", { name: "Notifications" }));
    expect(await screen.findByText(/System notifications work in the AioLM desktop app/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send test notification" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Allow notifications" })).not.toBeInTheDocument();

    const chat = screen.getByRole("switch", { name: "Chat responses" });
    expect(chat).toHaveAttribute("aria-checked", "true");
    expect(chat).toBeEnabled();
    fireEvent.click(chat);
    expect(update).toHaveBeenLastCalledWith({ notifications: { chat: false, downloads: true, benchmark: true } });
    fireEvent.click(screen.getByRole("switch", { name: "Downloads" }));
    expect(update).toHaveBeenLastCalledWith({ notifications: { chat: true, downloads: false, benchmark: true } });
    fireEvent.click(screen.getByRole("switch", { name: "Benchmarks" }));
    expect(update).toHaveBeenLastCalledWith({ notifications: { chat: true, downloads: true, benchmark: false } });
  });

  it("is localized", async () => {
    mount(defaultPreferences(), "ko");
    fireEvent.click(screen.getByRole("tab", { name: "알림" }));
    expect(await screen.findByRole("button", { name: "알림 허용" })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "채팅 응답" })).toBeInTheDocument();
  });
});
