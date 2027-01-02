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

describe("window header", () => {
  const shell = css("./app-shell.css");
  const responsive = css("./app-responsive.css");

  it("keeps the menu words whole and lets only the current place shorten", () => {
    expect(rule(shell, null, ".app-nav-item")).toMatchObject({ flex: "none", "white-space": "nowrap" });
    expect(rule(shell, null, ".app-header__end").flex).toBe("none");
    expect(rule(shell, null, ".app-header__location")).toMatchObject({ "min-width": "0", overflow: "hidden", "text-overflow": "ellipsis" });
  });

  it("keeps search, downloads and notices in a narrow window, and in the narrowest one while they hold something", () => {
    const narrow = block(responsive, "@media (max-width: 719px)");
    expect(narrow).toContain(".app-header__end > .app-header__theme");
    expect(narrow).not.toContain(".app-header__search");
    expect(narrow).not.toContain(".aiolm-header-center");
    expect(rule(responsive, "@media (max-width: 479px)", '.aiolm-header-center:not(:has(> .has-items, > [aria-expanded="true"]))')).toMatchObject({ display: "none" });
  });
});

describe("status panel", () => {
  const shell = css("./app-shell.css");

  it("scrolls by itself so the page beside it never moves", () => {
    expect(rule(shell, null, ".app-status").flex).toBe("none");
    expect(rule(shell, null, ".status-panel")).toMatchObject({ "max-height": "100%", "overflow-y": "auto", "overscroll-behavior": "contain" });
  });

  it("wraps a long model name over as many lines as it needs and keeps the action beside its state", () => {
    const name = rule(shell, null, ".status-session__name");
    expect(name["overflow-wrap"]).toBe("anywhere");
    expect(name).not.toHaveProperty("text-overflow");
    expect(name).not.toHaveProperty("white-space");
    expect(rule(shell, null, ".status-session__action")).toMatchObject({ position: "absolute", "inset-inline-end": "0" });
  });

  it("scrolls only the list of models, so the button that loads another stays in view", () => {
    expect(rule(shell, null, ".status-sessions__list")).toMatchObject({ overflow: "hidden auto", "scrollbar-gutter": "stable" });
    expect(rule(shell, null, ".status-sessions > :not(.status-sessions__list)").flex).toBe("none");
  });

  it("lets menus opened in the narrow window's sheet reach past its edge", () => {
    expect(rule(shell, null, ".app-status-sheet").overflow).toBe("visible");
  });
});

describe("monitor", () => {
  const dashboard = css("../features/dashboard/dashboard.css");

  it("gives the three speeds equal tracks that can shrink, with each figure on one line", () => {
    expect(rule(dashboard, null, ".speed-row__readings")["grid-template-columns"]).toBe("repeat(3, minmax(0, 1fr))");
    expect(rule(dashboard, null, ".speed-row__value")["white-space"]).toBe("nowrap");
    expect(rule(dashboard, "@container workspace (max-width: 760px)", ".speed-row")["grid-template-columns"]).toBe("minmax(0, 1fr)");
  });

  it("scrolls the log inside its own surface and never lets it collapse", () => {
    expect(rule(dashboard, null, ".log-panel")).toMatchObject({ "min-height": "220px", overflow: "hidden" });
    expect(rule(dashboard, null, ".log-panel__list")).toMatchObject({ "min-height": "0", overflow: "auto" });
  });
});

describe("benchmark results", () => {
  it("lets the result columns shrink below their widest table", () => {
    const columns = ".performance-setup-column, .performance-results-column, .performance-results-area, .performance-sharing";
    expect(rule(css("../features/bench/bench.css"), null, columns)).toMatchObject({ "grid-template-columns": "minmax(0, 1fr)", "min-width": "0" });
  });
});

describe("download transfer layout stability", () => {
  const shell = css("./app-shell.css");
  const discover = css("../features/discover/discover.css");

  it("keeps fixed metric tracks in DownloadsCenter active rows", () => {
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
    const title = rule(chat, null, ".chat-page-title-button > span");
    expect(title).toMatchObject({ "min-width": "0", overflow: "hidden", "white-space": "nowrap", "text-overflow": "ellipsis" });
    expect(rule(chat, null, ".chat-page-title-button")["max-width"]).toBe("100%");
    expect(rule(chat, null, ".chat-page-title")["min-width"]).toBe("0");
  });
});

describe("model settings single-column option layout", () => {
  const modelSettings = css("../features/model-settings/components/model-settings.css");
  const components = css("./app-components.css");

  it("uses a 4-step flow without a left sidebar tablist and renders all option lists in one column", () => {
    expect(rule(modelSettings, null, ".model-settings-flow ol")).toMatchObject({ display: "flex", "flex-wrap": "wrap" });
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
