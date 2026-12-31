import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * jsdom does not lay pages out, so these checks pin the CSS rules that fixed
 * layout breaks found by rendering every workspace at 1440, 1024, 800 and 390
 * pixels wide in four languages and both themes.
 */
const css = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8").replace(/\r\n/g, "\n");

/** The body of the first block whose prelude (selector or at-rule) is exactly `prelude`. */
function block(source: string, prelude: string): string {
  const pattern = new RegExp(`(^|[}\\n;])\\s*${prelude.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{`, "m");
  const match = pattern.exec(source);
  if (!match) throw new Error(`missing block: ${prelude}`);
  let depth = 0;
  const open = match.index + match[0].length - 1;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    else if (source[index] === "}" && (depth -= 1) === 0) return source.slice(open + 1, index);
  }
  throw new Error(`unclosed block: ${prelude}`);
}

/** Declarations of one rule, without comments. */
function declarations(body: string): Record<string, string> {
  const entries = body.replace(/\/\*[\s\S]*?\*\//g, "").split(";").map(part => part.trim()).filter(Boolean)
    .map(part => { const colon = part.indexOf(":"); return [part.slice(0, colon).trim(), part.slice(colon + 1).trim()] as const; });
  return Object.fromEntries(entries);
}

const rule = (source: string, at: string | null, selector: string) => declarations(block(at ? block(source, at) : source, selector));

describe("responsive header", () => {
  const responsive = css("./app-responsive.css");

  it("sizes the end column to its icon buttons once the sidebar folds, so they cannot cover the model bar", () => {
    const columns = rule(responsive, "@media (max-width: 959px)", ".aiolm-header")["grid-template-columns"]!;
    expect(columns.split(/\s+(?![^(]*\))/).at(-1)).toBe("max-content");
    expect(columns).not.toMatch(/minmax\(\d+px, 1fr\)$/);
  });

  it("shows the status as its dot while keeping the label as the accessible name", () => {
    const folded = "@media (max-width: 959px)";
    expect(rule(responsive, folded, ".aiolm-runtime-context .aiolm-status-sizer")).toMatchObject({ display: "none" });
    const label = rule(responsive, folded, ".aiolm-runtime-context .aiolm-status-label");
    expect(label).toMatchObject({ position: "absolute", "clip-path": "inset(50%)" });
    expect(label.display).toBeUndefined();
  });

  it("keeps only the runtime icon where the bar still shares a line with the title", () => {
    const mid = "@media (min-width: 640px) and (max-width: 767px)";
    expect(rule(responsive, mid, ".aiolm-context-runtime .aiolm-context-label")).toMatchObject({ display: "none" });
    expect(rule(responsive, mid, ".aiolm-runtime-context")["grid-template-columns"]).toBe("auto minmax(0, 1fr) auto auto");
  });
});

describe("dashboard stacking", () => {
  const dashboard = css("../features/dashboard/dashboard.css");

  it("gives the loaded model list its rows' height when zones stack instead of a zero flex basis", () => {
    const stacked = rule(dashboard, "@container dashboard (max-width: 1020px)", ".dashboard-sessions-list");
    expect(stacked).toMatchObject({ flex: "0 1 auto", "min-height": "auto", "max-height": "260px" });
  });

  it("lets the page scroll alone carry the list at phone width", () => {
    expect(rule(dashboard, "@container dashboard (max-width: 520px)", ".dashboard-sessions-list"))
      .toMatchObject({ "max-height": "none", "overflow-y": "visible" });
  });
});

describe("dashboard session row alignment", () => {
  const dashboard = css("../features/dashboard/dashboard.css");

  it("aligns in-progress counts and status badges on non-wrapping subgrid columns", () => {
    // A reserved gutter would stop the selected row's background short of the card edge.
    expect(rule(dashboard, null, ".dashboard-sessions-list")["scrollbar-gutter"]).toBeUndefined();
    expect(rule(dashboard, null, ".dashboard-session-items")).toMatchObject({
      display: "grid",
      "grid-template-columns": "minmax(0, 1fr) max-content max-content",
    });
    expect(rule(dashboard, null, ".dashboard-session-items > li")).toMatchObject({
      "grid-column": "1 / -1",
      "grid-template-columns": "subgrid",
    });
    expect(rule(dashboard, null, ".dashboard-session-row")).toMatchObject({
      "grid-column": "1 / -1",
      "grid-template-columns": "subgrid",
    });
    expect(rule(dashboard, null, ".dashboard-session-counts")).toMatchObject({
      "grid-column": "2",
      "flex-wrap": "nowrap",
      "white-space": "nowrap",
    });
    expect(rule(dashboard, null, ".dashboard-session-active-count")).toMatchObject({
      "white-space": "nowrap",
    });
    expect(rule(dashboard, null, ".dashboard-session-queued-count")).toMatchObject({
      "white-space": "nowrap",
    });
    expect(rule(dashboard, null, ".dashboard-session-status")).toMatchObject({
      "grid-column": "3",
      "white-space": "nowrap",
      "overflow-wrap": "normal",
    });
  });
});

describe("long translations", () => {
  it("wraps the session switcher's footer actions as whole buttons", () => {
    const shell = css("./app-shell.css");
    expect(rule(shell, null, ".aiolm-session-popover__foot")).toMatchObject({ "flex-wrap": "wrap" });
    expect(rule(shell, null, ".aiolm-session-popover__foot > .app-button")).toMatchObject({ "white-space": "nowrap" });
  });

  it("gives the API status sentence two lines instead of cutting it to one", () => {
    const status = rule(css("../features/developer/developer.css"), null, ".api-server-control .developer-api-status p");
    expect(status["-webkit-line-clamp"]).toBe("2");
    expect(status["white-space"]).toBeUndefined();
  });
});

describe("header model status", () => {
  const shell = css("./app-shell.css");
  const trigger = (tone: string) => rule(shell, null, `.aiolm-runtime-context .aiolm-status-trigger.app-badge--${tone}`);

  it("tells no model, loading and ready apart by their whole badge, not only the dot", () => {
    const neutral = rule(shell, null, ".aiolm-runtime-context .aiolm-status-trigger");
    const loading = trigger("warning");
    const ready = trigger("success");
    expect(loading).toMatchObject({ background: "var(--tone-warning-bg)", color: "var(--tone-warning-ink)" });
    expect(ready).toMatchObject({ background: "var(--tone-success-bg)", color: "var(--tone-success-ink)" });
    expect(new Set([neutral.background, loading.background, ready.background, trigger("danger").background]).size).toBe(4);
    expect(new Set([neutral.color, loading.color, ready.color]).size).toBe(3);
  });

  it("keeps each tone while hovered", () => {
    for (const [tone, ink] of [["warning", "warning"], ["success", "success"], ["danger", "error"]] as const) {
      const hovered = rule(shell, null, `.aiolm-runtime-context .aiolm-status-trigger.app-badge--${tone}:hover:not(:disabled)`);
      expect(hovered.color).toBe(`var(--tone-${ink}-ink)`);
      expect(hovered.background).toContain(`var(--tone-${ink}-bg)`);
    }
  });

  it("marks no model with a hollow dot and loading with a blinking one", () => {
    expect(rule(shell, null, ".aiolm-status.app-badge--neutral .app-status-badge__dot")).toMatchObject({ background: "transparent" });
    const motion = "@media (prefers-reduced-motion: no-preference)";
    const blinking = [...shell.matchAll(new RegExp(`${motion.replace(/[()]/g, "\\$&")}\\s*\\{`, "g"))]
      .map(match => block(shell.slice(match.index), motion))
      .find(body => body.includes(".aiolm-status.app-badge--warning .app-status-badge__dot"));
    expect(blinking).toBeDefined();
    expect(rule(blinking!, null, ":root:not(.app-reduce-motion) .aiolm-status.app-badge--warning .app-status-badge__dot").animation)
      .toContain("aiolm-status-loading");
  });
});

describe("contrast", () => {
  it("darkens the running badge on the loaded model row's accent wash", () => {
    const badge = rule(css("./app-execution.css"), null, ".models-model-row.is-loaded .models-model-actions .app-badge--success");
    expect(badge.color).toBe("color-mix(in oklab, var(--tone-success-ink) 80%, var(--ui-ink))");
  });
});

describe("download transfer layout stability", () => {
  const shell = css("./app-shell.css");
  const discover = css("../features/discover/discover.css");

  it("reserves scrollbar space and fixed metric tracks in DownloadsCenter active rows", () => {
    expect(rule(shell, null, ".aiolm-header-popover__body")["scrollbar-gutter"]).toBe("stable");
    expect(rule(shell, null, ".aiolm-center-item__foot")).toMatchObject({
      display: "grid",
      container: "download-foot / inline-size",
    });
    expect(rule(shell, null, ".aiolm-center-item__transfer")).toMatchObject({
      display: "grid",
      "min-height": "3em",
      "grid-template-columns": "minmax(11.5ch, auto) 1.5ch minmax(12.5ch, auto)",
    });
    expect(rule(shell, null, ".aiolm-center-item__bytes")["grid-column"]).toBe("1 / 3");
    expect(rule(shell, null, ".aiolm-center-item__percent")["grid-column"]).toBe("3");
    expect(rule(shell, null, ".aiolm-center-item__speed")["grid-column"]).toBe("1");
    expect(rule(shell, null, ".aiolm-center-item__eta")["grid-column"]).toBe("3");
    expect(shell).not.toContain("@container download-foot (max-width: 359px)");
  });

  it("uses fixed metric tracks and a dedicated action column in Discover inline transfers", () => {
    expect(rule(discover, null, ".discover-row-transfer").container).toBe("discover-transfer / inline-size");
    expect(rule(discover, null, ".discover-row-transfer__meta")).toMatchObject({
      display: "grid",
      "grid-template-columns": "minmax(0, 1fr) auto",
    });
    expect(rule(discover, null, ".discover-row-transfer__stats")).toMatchObject({
      display: "grid",
      "grid-template-columns": "minmax(0, 1fr) minmax(12ch, auto)",
    });
    expect(discover).not.toContain("@container discover-transfer (max-width: 519px)");
  });
});

describe("chat header title", () => {
  const chat = css("../features/chat/chat.css");

  it("keeps a short title whole and shows an ellipsis only past one line", () => {
    const title = rule(chat, null, ".chat-page-title");
    expect(title).toMatchObject({ overflow: "hidden", "white-space": "nowrap", "text-overflow": "ellipsis" });

    // The button covers the title edge with a 6px negative start margin, so its
    // width cap has to include that margin; otherwise every title loses 6px and
    // is ellipsized even when the text fits on one line.
    const button = rule(chat, null, ".chat-page-title-button");
    expect(button["margin-inline-start"]).toBe("-6px");
    expect(button["max-width"]).toBe("calc(100% + 6px)");
  });
});

describe("model settings single-column option layout", () => {
  const modelSettings = css("../features/model-settings/components/model-settings.css");
  const components = css("./app-components.css");

  it("uses a 4-step flow without a left sidebar tablist and renders all option lists in one column", () => {
    expect(rule(modelSettings, null, ".model-settings-flow ol")["grid-template-columns"]).toBe("repeat(4, minmax(0, 1fr))");
    expect(rule(modelSettings, null, ".model-settings-layout")["grid-template-columns"]).toBe("minmax(0, 1fr)");
    expect(modelSettings).not.toContain(".model-settings-nav");
    expect(rule(modelSettings, null, ".model-settings-body .schema-option-grid,\n.model-settings-body .tuning-field-list,\n.model-settings-option-list")).toMatchObject({
      display: "flex",
      "flex-direction": "column",
    });
  });

  it("aligns sliders and generic option rows on shared control and reset tracks", () => {
    expect(rule(modelSettings, null, ".model-settings-body")["--option-control-width"]).toBe("min(22rem, 42cqi)");
    expect(rule(modelSettings, null, ".model-settings-body")["--option-reset-width"]).toBe("28px");
    expect(rule(components, "@container tuning-field (min-width: 560px)", ".tuning-slider-field,\n    .tuning-option-row")["grid-template-columns"])
      .toBe("minmax(0, 1fr) var(--option-control-width, minmax(180px, 22rem)) var(--option-reset-width, 28px)");
    expect(rule(modelSettings, "@container model-editor (min-width: 560px)", ".model-settings-body .tuning-slider-field,\n  .model-settings-body .tuning-option-row")["grid-template-columns"])
      .toBe("minmax(0, 1fr) var(--option-control-width, 220px) var(--option-reset-width, 28px)");
  });

  it("starts runtime-reported options and schema controls on the same line as the tuning controls", () => {
    const wide = "@container model-editor (min-width: 560px)";
    expect(rule(modelSettings, null, ".model-settings-body")["--option-control-span"])
      .toBe("calc(var(--option-control-width) + var(--option-reset-width) + 12px)");
    expect(rule(modelSettings, wide, ".model-settings-option > p")["grid-template-columns"])
      .toBe("minmax(0, 1fr) var(--option-control-span)");
    expect(rule(modelSettings, wide, ".model-settings-body .schema-option:has(> .schema-option__info):has(> .schema-option__control)")["grid-template-columns"])
      .toBe("minmax(0, 1fr) var(--option-control-span)");
  });
});
