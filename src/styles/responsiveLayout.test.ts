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
  const dashboard = css("../features/dashboard/Dashboard.css");

  it("gives the loaded model list its rows' height when zones stack instead of a zero flex basis", () => {
    const stacked = rule(dashboard, "@container dashboard (max-width: 1020px)", ".dashboard-sessions-list");
    expect(stacked).toMatchObject({ flex: "0 1 auto", "min-height": "auto", "max-height": "260px" });
  });

  it("lets the page scroll alone carry the list at phone width", () => {
    expect(rule(dashboard, "@container dashboard (max-width: 520px)", ".dashboard-sessions-list"))
      .toMatchObject({ "max-height": "none", "overflow-y": "visible" });
  });
});

describe("long translations", () => {
  it("wraps the session switcher's footer actions as whole buttons", () => {
    const shell = css("./app-shell.css");
    expect(rule(shell, null, ".aiolm-session-popover__foot")).toMatchObject({ "flex-wrap": "wrap" });
    expect(rule(shell, null, ".aiolm-session-popover__foot > .app-button")).toMatchObject({ "white-space": "nowrap" });
  });

  it("gives the API status sentence two lines instead of cutting it to one", () => {
    const status = rule(css("../features/developer/api-server.css"), null, ".api-server-control .developer-api-status p");
    expect(status["-webkit-line-clamp"]).toBe("2");
    expect(status["white-space"]).toBeUndefined();
  });
});

describe("contrast", () => {
  it("darkens the running badge on the loaded model row's accent wash", () => {
    const badge = rule(css("./app-execution.css"), null, ".models-model-row.is-loaded .models-model-actions .app-badge--success");
    expect(badge.color).toBe("color-mix(in oklab, var(--tone-success-ink) 80%, var(--ui-ink))");
  });
});
