import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import type { AppStore } from "../../shared/state/store";
import { I18nProvider } from "../../shared/i18n/i18n";
import { createTestStore } from "../../testing/appStore";
import DeveloperPanel from "./Developer";

vi.mock("../../shared/api/index", () => ({
  // The listed-models section scans the library; these tests start empty.
  listModels: vi.fn(async () => ({ models: [], truncated: false })),
  cancelModelScan: vi.fn(async () => undefined),
  apiServerStatus: vi.fn(async () => ({ running: false, port: 8080 })),
  localModels: vi.fn(),
  startApiServer: vi.fn(),
  stopApiServer: vi.fn(),
  setApiKey: vi.fn(),
  sessionSummaryList: vi.fn(async () => []),
  normalizeSessionList: vi.fn((value: unknown): unknown[] => Array.isArray(value) ? value : []),
}));

const store = {
  ...createTestStore(),
  status: { state: "stopped" },
} as unknown as AppStore;

function renderPanel() {
  return render(createElement(I18nProvider, {
    initialLocale: "en",
    children: createElement(DeveloperPanel, { store }),
  }));
}

describe("DeveloperPanel layout", () => {
  it("shows integrated API port settings and always-visible documentation without disclosures", async () => {
    const { container } = renderPanel();
    await waitFor(() => expect(screen.getByRole("button", { name: "Start API" })).toBeEnabled());

    expect(container.querySelectorAll("details")).toHaveLength(0);
    expect(screen.getByLabelText("API port")).toBeVisible();
    expect(screen.getByRole("heading", { name: "API reference & examples" })).toBeVisible();
    expect(screen.getByRole("region", { name: "API reference & examples" })).toBeVisible();
    expect(container.querySelector("pre.api-code")).toBeVisible();
    expect(screen.getByRole("table")).toBeVisible();
  });
});
