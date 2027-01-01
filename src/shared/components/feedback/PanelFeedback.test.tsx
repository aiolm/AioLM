import { useState } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import PanelFeedback, { ActivePanelContext, PanelFeedbackOutlet, PanelFeedbackProvider, usePanelFeedbackSummary } from "./PanelFeedback";
import ActivityCenter from "@/app/components/centers/ActivityCenter";
import FeedbackBanner from "./FeedbackBanner";
import { I18nProvider } from "../../i18n/i18n";

describe("panel notices", () => {
  it("opens the activity drawer automatically when a page publishes a notice", () => {
    function Fixture() {
      const [notice, setNotice] = useState(false);
      return <PanelFeedbackProvider>
        <button onClick={() => setNotice(true)}>Notify</button>
        <ActivityCenter hasActivity={false} attentionMessage="Check notices" globalError={false}><PanelFeedbackOutlet /></ActivityCenter>
        <PanelFeedback>{notice && <div role="alert">Save failed<button onClick={() => setNotice(false)}>Dismiss</button></div>}</PanelFeedback>
      </PanelFeedbackProvider>;
    }
    render(<I18nProvider initialLocale="en"><Fixture /></I18nProvider>);
    const trigger = screen.getByRole("button", { name: "Notifications" });
    expect(trigger).toHaveAccessibleName("Notifications");
    fireEvent.click(screen.getByText('Notify'));
    expect(trigger).toHaveAccessibleName("Notifications: Check notices (1)");
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole('alert')).toBeVisible();
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(trigger).toHaveAccessibleName("Notifications");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });
  it("keeps notices actionable in the shared drawer and only includes the active page", () => {
    const retry = vi.fn();
    function Fixture() {
      const [active, setActive] = useState(true);
      const [error, setError] = useState(true);
      return <PanelFeedbackProvider>
        <button onClick={() => setActive(value => !value)}>Navigate</button>
        <div data-testid="page"><ActivePanelContext.Provider value={active}>
          <PanelFeedback>{error && <div role="alert">Load failed<button onClick={retry}>Retry</button><button onClick={() => setError(false)}>Dismiss</button></div>}</PanelFeedback>
        </ActivePanelContext.Provider></div>
        <ActivityCenter hasActivity={false} attentionMessage="Check notices" globalError={false}><PanelFeedbackOutlet /></ActivityCenter>
      </PanelFeedbackProvider>;
    }
    render(<I18nProvider initialLocale="en"><Fixture /></I18nProvider>);
    expect(within(screen.getByTestId("page")).queryByRole("alert")).not.toBeInTheDocument();
    expect(within(screen.getByTestId("activity-center-popover")).getByRole("alert")).toHaveTextContent("Load failed");
    expect(screen.getByTestId("activity-center-trigger")).toHaveAccessibleName("Notifications: Check notices (1)");
    fireEvent.click(screen.getByText("Retry"));
    expect(retry).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByText("Navigate"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByTestId("activity-center-trigger")).toHaveAccessibleName("Notifications");
    fireEvent.click(screen.getByText("Navigate"));
    expect(screen.getByRole("alert")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Dismiss"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByTestId("activity-center-trigger")).toHaveAccessibleName("Notifications");
  });

  it("shows successful saves as notices and updates severity even when the notice count stays the same", () => {
    function Fixture() {
      const [tone, setTone] = useState<"info" | "success" | "error">("info");
      const [globalError, setGlobalError] = useState(false);
      return <I18nProvider initialLocale="en"><PanelFeedbackProvider>
        <button onClick={() => setTone("success")}>Success</button>
        <button onClick={() => setTone("error")}>Fail</button>
        <button onClick={() => setGlobalError(true)}>Global error</button>
        <PanelFeedback><FeedbackBanner tone={tone}>Save result</FeedbackBanner></PanelFeedback>
        <ActivityCenter hasActivity={false} attentionMessage="Check notices" globalError={globalError}><PanelFeedbackOutlet /></ActivityCenter>
      </PanelFeedbackProvider></I18nProvider>;
    }
    render(<Fixture />);
    const trigger = screen.getByTestId("activity-center-trigger");
    expect(trigger).toHaveAccessibleName("Notifications (1)");
    fireEvent.click(screen.getByText("Success"));
    expect(trigger).toHaveAccessibleName("Notifications (1)");
    fireEvent.click(screen.getByText("Fail"));
    expect(trigger).toHaveAccessibleName("Notifications: Check notices (1)");
    fireEvent.click(screen.getByText("Success"));
    expect(trigger).toHaveAccessibleName("Notifications (1)");
    fireEvent.click(screen.getByText("Global error"));
    expect(trigger).toHaveAccessibleName("Notifications: Check notices (1)");
  });

  it("renders standalone notices inline and renders nothing for empty children", () => {
    const { rerender, container } = render(<PanelFeedback>{false}{null}</PanelFeedback>);
    expect(container).toBeEmptyDOMElement();
    rerender(<PanelFeedback><div role="status">Saved</div></PanelFeedback>);
    expect(screen.getByRole("status")).toHaveTextContent("Saved");
  });

  it("registers only drawer banners with a dismiss action as clear-all targets", () => {
    const clearDrawer = vi.fn();
    const clearInline = vi.fn();
    function ClearProbe() {
      const { clearNotices, dismissibleNotices } = usePanelFeedbackSummary();
      return <button type="button" onClick={clearNotices}>Clear {dismissibleNotices}</button>;
    }
    render(<I18nProvider initialLocale="en"><PanelFeedbackProvider>
      <FeedbackBanner tone="info" onDismiss={clearInline}>Inline hint</FeedbackBanner>
      <PanelFeedback><FeedbackBanner tone="error" onDismiss={clearDrawer}>Save failed</FeedbackBanner></PanelFeedback>
      <PanelFeedbackOutlet />
      <ClearProbe />
    </PanelFeedbackProvider></I18nProvider>);
    // Only the portaled banner with onDismiss joins the registry.
    fireEvent.click(screen.getByRole("button", { name: "Clear 1" }));
    expect(clearDrawer).toHaveBeenCalledOnce();
    expect(clearInline).not.toHaveBeenCalled();
  });
});
