import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { defaultPreferences } from "@/shared/config/preferences";
import { I18nProvider } from "@/shared/i18n/i18n";
import { getHfTokenStatusSnapshot, resetHfTokenStoreForTests } from "@/shared/state/hfTokenStore";
import * as api from "@/shared/api/index";
import SettingsPanel from "../Settings";

vi.mock("@/shared/api/index", () => ({
  isNativeRuntimeAvailable: () => true,
  getLaunchAtLogin: vi.fn(async () => false),
  setLaunchAtLogin: vi.fn(),
  hfTokenStatus: vi.fn(async () => ({ configured: false })),
  hfSetToken: vi.fn(async () => ({ configured: true })),
  hfClearToken: vi.fn(async () => ({ configured: false })),
  hfCheckToken: vi.fn(async () => ({ valid: true, account: null })),
}));

function renderAdvancedSettings() {
  render(
    <I18nProvider initialLocale="en">
      <SettingsPanel preferences={defaultPreferences()} update={vi.fn()} reset={vi.fn()} />
    </I18nProvider>,
  );
  fireEvent.click(screen.getByRole("tab", { name: "Advanced" }));
}

describe("Hugging Face token settings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.hfTokenStatus).mockResolvedValue({ configured: false });
    vi.mocked(api.hfSetToken).mockResolvedValue({ configured: true });
    vi.mocked(api.hfClearToken).mockResolvedValue({ configured: false });
    resetHfTokenStoreForTests();
  });

  afterEach(() => {
    resetHfTokenStoreForTests();
  });

  it("places Hugging Face token controls in Advanced settings and surfaces them in search", async () => {
    render(
      <I18nProvider initialLocale="en">
        <SettingsPanel preferences={defaultPreferences()} update={vi.fn()} reset={vi.fn()} />
      </I18nProvider>,
    );

    expect(screen.queryByText("Hugging Face access token")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "Advanced" }));
    expect(await screen.findByText("Hugging Face access token")).toBeVisible();
    expect(screen.getByText("Not set")).toBeVisible();
    await waitFor(() => expect(api.hfTokenStatus).toHaveBeenCalledOnce());

    const search = screen.getByRole("searchbox", { name: "Search settings" });
    fireEvent.change(search, { target: { value: "Hugging Face" } });
    expect(screen.getByText("Hugging Face access token")).toBeVisible();

    fireEvent.change(search, { target: { value: "token" } });
    expect(screen.getByText("Hugging Face access token")).toBeVisible();

    fireEvent.change(search, { target: { value: "unrelated-query" } });
    expect(screen.queryByText("Hugging Face access token")).not.toBeInTheDocument();
  });

  it("saves, clears, reports errors, and updates the shared token status", async () => {
    vi.mocked(api.hfTokenStatus).mockResolvedValueOnce({ configured: true });
    vi.mocked(api.hfSetToken).mockRejectedValueOnce(new Error("Hugging Face access token format is invalid"));

    render(
      <I18nProvider initialLocale="en">
        <SettingsPanel preferences={defaultPreferences()} update={vi.fn()} reset={vi.fn()} />
      </I18nProvider>,
    );

    fireEvent.click(screen.getByRole("tab", { name: "Advanced" }));
    expect(await screen.findByText("Token saved")).toBeVisible();
    expect(getHfTokenStatusSnapshot().configured).toBe(true);

    const saveButton = screen.getByRole("button", { name: "Save token" });
    expect(saveButton).toBeDisabled();

    const input = screen.getByLabelText("Access token");
    expect(input).toHaveAttribute("type", "password");

    fireEvent.change(input, { target: { value: "short" } });
    expect(saveButton).toBeEnabled();
    fireEvent.click(saveButton);
    expect(await screen.findByRole("alert")).toHaveTextContent("Hugging Face access token format is invalid");

    fireEvent.change(input, { target: { value: "hf_synthetic_settings_token" } });
    fireEvent.click(saveButton);
    await waitFor(() => expect(api.hfSetToken).toHaveBeenLastCalledWith("hf_synthetic_settings_token"));
    expect(await screen.findByText("Hugging Face access token saved.")).toBeVisible();
    expect(input).toHaveValue("");
    expect(getHfTokenStatusSnapshot().configured).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Clear token" }));
    await waitFor(() => expect(api.hfClearToken).toHaveBeenCalledOnce());
    expect(await screen.findByText("Hugging Face access token removed.")).toBeVisible();
    expect(screen.getByText("Not set")).toBeVisible();
    expect(getHfTokenStatusSnapshot().configured).toBe(false);
    expect(screen.queryByRole("button", { name: "Check token" })).not.toBeInTheDocument();
  });

  it("offers no token check until a token is saved and never checks on save", async () => {
    renderAdvancedSettings();
    expect(await screen.findByText("Not set")).toBeVisible();
    await waitFor(() => expect(api.hfTokenStatus).toHaveBeenCalledOnce());
    expect(screen.queryByRole("button", { name: "Check token" })).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Access token"), { target: { value: "hf_synthetic_settings_token" } });
    fireEvent.click(screen.getByRole("button", { name: "Save token" }));
    expect(await screen.findByRole("button", { name: "Check token" })).toBeEnabled();
    expect(api.hfCheckToken).not.toHaveBeenCalled();
  });

  it("reports the account Hugging Face accepted and blocks token actions while checking", async () => {
    vi.mocked(api.hfTokenStatus).mockResolvedValueOnce({ configured: true });
    let finish!: (value: api.HfTokenCheck) => void;
    vi.mocked(api.hfCheckToken).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    renderAdvancedSettings();

    const check = await screen.findByRole("button", { name: "Check token" });
    fireEvent.click(check);
    await waitFor(() => expect(check).toBeDisabled());
    expect(screen.getByRole("button", { name: "Clear token" })).toBeDisabled();
    expect(screen.getByLabelText("Access token")).toBeDisabled();

    finish({ valid: true, account: "synthetic-user" });
    expect(await screen.findByRole("status")).toHaveTextContent("Hugging Face accepted this token (account: synthetic-user).");
    expect(check).toBeEnabled();
    expect(api.hfCheckToken).toHaveBeenCalledOnce();
  });

  it("reports acceptance without an account name when Hugging Face gives none", async () => {
    vi.mocked(api.hfTokenStatus).mockResolvedValueOnce({ configured: true });
    vi.mocked(api.hfCheckToken).mockResolvedValueOnce({ valid: true, account: null });
    renderAdvancedSettings();

    fireEvent.click(await screen.findByRole("button", { name: "Check token" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Hugging Face accepted this token.");
  });

  it("reports a rejected token as an error", async () => {
    vi.mocked(api.hfTokenStatus).mockResolvedValueOnce({ configured: true });
    vi.mocked(api.hfCheckToken).mockResolvedValueOnce({ valid: false, account: null });
    renderAdvancedSettings();

    fireEvent.click(await screen.findByRole("button", { name: "Check token" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Hugging Face rejected this token. Create a new token or check its permissions.",
    );
    expect(getHfTokenStatusSnapshot().configured).toBe(true);
  });

  it("reports a failed check as an error without judging the token", async () => {
    vi.mocked(api.hfTokenStatus).mockResolvedValueOnce({ configured: true });
    vi.mocked(api.hfCheckToken).mockRejectedValueOnce(new Error("Hugging Face token check failed: connection refused"));
    renderAdvancedSettings();

    fireEvent.click(await screen.findByRole("button", { name: "Check token" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Hugging Face token check failed: connection refused");
    expect(alert).not.toHaveTextContent("rejected");
    expect(screen.getByRole("button", { name: "Check token" })).toBeEnabled();
  });

  it("finds the token settings when searching for a check", async () => {
    renderAdvancedSettings();
    expect(await screen.findByText("Hugging Face access token")).toBeVisible();
    const search = screen.getByRole("searchbox", { name: "Search settings" });
    for (const query of ["verify", "check"]) {
      fireEvent.change(search, { target: { value: query } });
      expect(screen.getByText("Hugging Face access token")).toBeVisible();
    }
  });
});
