import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { I18nProvider } from "@/shared/i18n/i18n";
import { modelSettingsContext, type ModelSettingsContext } from "@/shared/state/modelSettingsContext";
import { captureProfile, defaultSettingsProfile, emptyProfileLibrary, materializeProfileApplication, profileTargetKey } from "@/shared/config/profiles/settingsProfiles";
import { defaultPreferences } from "@/shared/config/preferences";
import SettingsPanel from "./Settings";
import { createTestStore } from "@/testing/appStore";
import * as api from "@/shared/api/index";

vi.mock("@/shared/api/index", () => ({
  isNativeRuntimeAvailable: () => true,
  getLaunchAtLogin: vi.fn(async () => false),
  setLaunchAtLogin: vi.fn(),
  rtList: vi.fn(async () => []),
  providerCatalog: vi.fn(async () => []),
  providerRuntimes: vi.fn(async () => []),
}));

describe("desktop settings", () => {
  it("keeps API port configuration on the API server page", () => {
    const store = createTestStore({ port: 8080 });
    render(<I18nProvider initialLocale="en"><SettingsPanel preferences={defaultPreferences()} update={vi.fn()} reset={vi.fn()} store={store} /></I18nProvider>);
    fireEvent.click(screen.getByRole("tab", { name: "Startup and exit" }));
    expect(screen.queryByRole("spinbutton", { name: "API port" })).not.toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Load model on app launch" })).toBeInTheDocument();
    expect(store.updateConfig).not.toHaveBeenCalled();
  });

  it("closes to the tray by default, saves a change before applying it, and keeps the old value when saving fails", async () => {
    const store = createTestStore();
    render(<I18nProvider initialLocale="en"><SettingsPanel preferences={defaultPreferences()} update={vi.fn()} reset={vi.fn()} store={store} /></I18nProvider>);
    fireEvent.click(screen.getByRole("tab", { name: "Startup and exit" }));
    const toggle = screen.getByRole("switch", { name: "Close to system tray" });
    const description = "Closing the window hides AioLM in the system tray and leaves running servers up. Use the tray icon to bring the window back or to quit.";
    expect(toggle).toHaveAccessibleDescription(description);
    // A configuration without the field takes the backend default: on.
    expect(toggle).toHaveAttribute("aria-checked", "true");
    fireEvent.click(toggle);
    await waitFor(() => expect(store.updateConfig).toHaveBeenCalledWith({ close_to_tray: false }));
    expect(store.cfg?.close_to_tray).toBe(false);

    // The backend puts the tray on screen before it writes the setting, so a
    // machine with no usable tray reports why and changes nothing.
    vi.mocked(store.updateConfig).mockRejectedValueOnce(new Error("failed to create the tray icon"));
    fireEvent.click(screen.getByRole("switch", { name: "Close to system tray" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("failed to create the tray icon");
    expect(screen.getByRole("switch", { name: "Close to system tray" })).toHaveAccessibleDescription(description);
    expect(store.cfg?.close_to_tray).toBe(false);
  });

  it("leaves the API stopped at launch by default, saves the opt-in, and keeps the old value when saving fails", async () => {
    const store = createTestStore();
    render(<I18nProvider initialLocale="en"><SettingsPanel preferences={defaultPreferences()} update={vi.fn()} reset={vi.fn()} store={store} /></I18nProvider>);
    fireEvent.click(screen.getByRole("tab", { name: "Startup and exit" }));
    const toggle = () => screen.getByRole("switch", { name: "Start API server on app launch" });
    // A configuration without the field takes the backend default: off.
    expect(toggle()).toHaveAttribute("aria-checked", "false");
    fireEvent.click(toggle());
    await waitFor(() => expect(store.updateConfig).toHaveBeenCalledWith({ start_api_on_launch: true }));
    expect(store.cfg?.start_api_on_launch).toBe(true);

    vi.mocked(store.updateConfig).mockRejectedValueOnce(new Error("settings file is read-only"));
    fireEvent.click(toggle());
    expect(await screen.findByRole("alert")).toHaveTextContent("settings file is read-only");
    expect(store.cfg?.start_api_on_launch).toBe(true);
  });

  it("shows the operating system's startup registration and reports a refused change", async () => {
    vi.mocked(api.getLaunchAtLogin).mockResolvedValueOnce(false);
    vi.mocked(api.setLaunchAtLogin).mockResolvedValueOnce(true).mockRejectedValueOnce(new Error("access denied"));
    render(<I18nProvider initialLocale="en"><SettingsPanel preferences={defaultPreferences()} update={vi.fn()} reset={vi.fn()} /></I18nProvider>);
    fireEvent.click(screen.getByRole("tab", { name: "Startup and exit" }));
    const toggle = () => screen.getByRole("switch", { name: "Start when the computer starts" });
    await waitFor(() => expect(toggle()).toBeEnabled());
    expect(toggle()).toHaveAttribute("aria-checked", "false");
    fireEvent.click(toggle());
    await waitFor(() => expect(toggle()).toHaveAttribute("aria-checked", "true"));
    expect(api.setLaunchAtLogin).toHaveBeenLastCalledWith(true);
    fireEvent.click(toggle());
    expect(await screen.findByRole("alert")).toHaveTextContent("access denied");
    expect(toggle()).toHaveAttribute("aria-checked", "true");
  });

  it("offers the tray setting only where a real tray exists", () => {
    render(<I18nProvider initialLocale="en"><SettingsPanel preferences={defaultPreferences()} update={vi.fn()} reset={vi.fn()} /></I18nProvider>);
    fireEvent.click(screen.getByRole("tab", { name: "Startup and exit" }));
    // Without a saved configuration to write to there is nothing to toggle.
    expect(screen.queryByRole("switch", { name: "Close to system tray" })).not.toBeInTheDocument();
  });

  it("explains mandatory exit cleanup instead of offering a nonfunctional toggle", () => {
    const update = vi.fn();
    render(<I18nProvider initialLocale="en"><SettingsPanel preferences={defaultPreferences()} update={update} reset={vi.fn()} /></I18nProvider>);
    fireEvent.click(screen.getByRole("tab", { name: "Startup and exit" }));
    expect(screen.queryByRole("switch", { name: "Unload model on app exit" })).not.toBeInTheDocument();
    expect(screen.getByText("Managed processes stop on exit")).toBeInTheDocument();
    expect(screen.getByText(/switching tabs does not stop them/i)).toBeInTheDocument();
    expect(update).not.toHaveBeenCalled();
  });

  it("keeps Close to system tray enabled while store.busy is true", () => {
    const store = createTestStore();
    store.busy = true;
    render(<I18nProvider initialLocale="en"><SettingsPanel preferences={defaultPreferences()} update={vi.fn()} reset={vi.fn()} store={store} /></I18nProvider>);
    fireEvent.click(screen.getByRole("tab", { name: "Startup and exit" }));
    expect(screen.getByRole("switch", { name: "Close to system tray" })).toBeEnabled();
  });

  it("offers no way to skip destructive confirmations and no preferences backup", () => {
    const { container } = render(<I18nProvider initialLocale="en"><SettingsPanel preferences={defaultPreferences()} update={vi.fn()} reset={vi.fn()} store={createTestStore()} /></I18nProvider>);
    fireEvent.click(screen.getByRole("tab", { name: "Advanced" }));
    expect(screen.queryByRole("switch", { name: "Confirm destructive actions" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Export settings" })).not.toBeInTheDocument();
    expect(container.querySelector('input[type="file"]')).toBeNull();
    expect(screen.getByRole("button", { name: "Reset settings" })).toBeVisible();
  });

  it("deep-links to a specific setting section, clears local search, focuses the control, and highlights the row", async () => {
    const view = render(
      <I18nProvider initialLocale="en">
        <SettingsPanel preferences={defaultPreferences()} update={vi.fn()} reset={vi.fn()} navigationRequest={null} />
      </I18nProvider>,
    );

    fireEvent.change(screen.getByRole("searchbox", { name: "Search settings" }), { target: { value: "theme" } });
    view.rerender(
      <I18nProvider initialLocale="en">
        <SettingsPanel
          preferences={defaultPreferences()}
          update={vi.fn()}
          reset={vi.fn()}
          navigationRequest={{ section: "appearance", focusId: "settings-reduce-motion", revision: 1 }}
        />
      </I18nProvider>,
    );

    const toggle = await screen.findByRole("switch", { name: "Reduce motion" });
    await waitFor(() => expect(toggle).toHaveFocus());
    expect(screen.getByRole("searchbox", { name: "Search settings" })).toHaveValue("");
    expect(toggle.closest("[data-setting]")).toHaveClass("settings-row--highlighted");
  });

  it("shows the auto-start switch and the startup model setup it loads in one row", async () => {
    const custom = captureProfile(createTestStore({ temperature: 0.3 }).cfg!, "Fast setup", "global", "");
    const store = createTestStore({
      active_provider: "llama.cpp",
      active_backend: "vulkan",
      active_build: "b456",
      active_model: "C:/models/qwen-3.gguf",
    });
    store.cfg!.settings_profiles = {
      ...emptyProfileLibrary(),
      entries: [defaultSettingsProfile(), custom],
      applied: {
        [profileTargetKey("C:/models/qwen-3.gguf", "default", "llama.cpp")]: materializeProfileApplication(store.cfg!, "", custom),
      },
    };
    const open = vi.fn();
    const ctx: ModelSettingsContext = {
      open,
      suspended: false,
      resume: vi.fn(),
      getRequestConfig: vi.fn(),
      getRequestProfile: vi.fn(),
    };
    const prefs = { ...defaultPreferences(), server: { autoStart: true } };
    const view = render(
      <I18nProvider initialLocale="en">
        <modelSettingsContext.Provider value={ctx}>
          <SettingsPanel preferences={prefs} update={vi.fn()} reset={vi.fn()} store={store} />
        </modelSettingsContext.Provider>
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole("tab", { name: "Startup and exit" }));

    expect(screen.getAllByRole("switch", { name: "Load model on app launch" })).toHaveLength(1);
    const toggle = screen.getByRole("switch", { name: "Load model on app launch" });
    // The switch is described by its explanation and by the setup it will load.
    expect(toggle).toHaveAccessibleDescription(/^Automatically load the default startup setup \(runtime, profile, and model\) shown below when the desktop app opens\. Model: qwen-3\.gguf/);
    const row = toggle.closest("[data-setting]") as HTMLElement;
    expect(screen.getByRole("group", { name: "Load model on app launch" }).closest("[data-setting]")).toBe(row);
    expect(row).toHaveTextContent("Model: qwen-3.gguf");
    expect(row).toHaveTextContent("Runtime: llama.cpp · vulkan · b456");
    expect(row).toHaveTextContent("Profile: Fast setup");
    expect(Array.from(row.querySelectorAll(".settings-auto-start-line"), (el) => el.textContent?.trim())).toEqual([
      "Model: qwen-3.gguf",
      "Runtime: llama.cpp · vulkan · b456",
      "Profile: Fast setup",
    ]);

    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    expect(open).toHaveBeenCalledWith({ target: { kind: "default" }, section: "runtime", config: store.cfg });

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    await waitFor(() => expect(store.updateConfig).toHaveBeenCalledWith({
      active_provider: "llama.cpp",
      active_model: "",
      active_runtime: "",
      active_backend: "",
      active_build: "",
    }));

    view.rerender(
      <I18nProvider initialLocale="en">
        <modelSettingsContext.Provider value={ctx}>
          <SettingsPanel preferences={prefs} update={vi.fn()} reset={vi.fn()} store={store} />
        </modelSettingsContext.Provider>
      </I18nProvider>,
    );
    expect(await screen.findByText("Select both a runtime and a model before enabling auto-load on launch.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Configure" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Clear" })).not.toBeInTheDocument();
  });

  it("lets the user configure tool rounds before pausing in Chat settings", () => {
    const update = vi.fn();
    const prefs = defaultPreferences();
    render(<I18nProvider initialLocale="en"><SettingsPanel preferences={prefs} update={update} reset={vi.fn()} store={createTestStore()} /></I18nProvider>);
    fireEvent.click(screen.getByRole("tab", { name: "Chat" }));

    const select = screen.getByRole("combobox", { name: "Tool rounds before pausing" });
    expect(select).toHaveTextContent("100 rounds");

    fireEvent.click(select);
    fireEvent.click(screen.getByRole("option", { name: "50 rounds" }));
    expect(update).toHaveBeenCalledWith({ chat: { ...prefs.chat, toolRoundLimit: 50 } });

    fireEvent.click(select);
    fireEvent.click(screen.getByRole("option", { name: "Unlimited" }));
    expect(update).toHaveBeenLastCalledWith({ chat: { ...prefs.chat, toolRoundLimit: 0 } });
  });
});
