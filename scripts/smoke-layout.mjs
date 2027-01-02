/* global WebSocket */
// Press the built interface where its controls are drawn. A control that another
// layer covers still answers a scripted click, so every press here is a real
// pointer event at a position, in the window frames and sizes the app runs in.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { installSyntheticRuntime } from "./layout-runtime.mjs";

/** @typedef {"frameless" | "overlay" | "native"} Chrome */

const dist = resolve("dist");
assert.ok(existsSync(join(dist, "index.html")), "Build the frontend first: npm run build");
const browserPath = [
  process.env.CHROME_PATH,
  "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ...[process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA].flatMap(root => root ? [join(root, "Google/Chrome/Application/chrome.exe")] : []),
].find(path => path && existsSync(path));
assert.ok(browserPath, "Chrome was not found; set CHROME_PATH to its executable");

/** @type {Record<string, string>} */
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".json": "application/json" };
const server = createServer(async (request, response) => {
  const path = resolve(dist, `.${decodeURIComponent(new URL(request.url ?? "/", "http://localhost").pathname)}`);
  const file = path === dist ? join(dist, "index.html") : path;
  try {
    assert.ok(file.startsWith(dist + sep));
    const body = await readFile(file);
    response.writeHead(200, { "Content-Type": types[extname(file)] ?? "application/octet-stream" }).end(body);
  } catch { response.writeHead(404).end(); }
});
await new Promise(ready => server.listen(0, "127.0.0.1", () => ready(undefined)));
const origin = `http://127.0.0.1:${/** @type {import("node:net").AddressInfo} */ (server.address()).port}/`;

const profile = mkdtempSync(join(tmpdir(), "aiolm-layout-"));
const browser = spawn(browserPath, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
/** @type {string} */
const endpoint = await new Promise((found, failed) => {
  let output = "";
  const timer = setTimeout(() => failed(new Error(`Chrome did not start: ${output}`)), 30_000);
  browser.once("exit", code => failed(new Error(`Chrome exited with ${code}: ${output}`)));
  browser.stderr.on("data", chunk => {
    output += String(chunk);
    const match = /DevTools listening on (ws:\S+)/.exec(output);
    if (match?.[1]) { clearTimeout(timer); found(match[1]); }
  });
});

const socket = new WebSocket(endpoint);
await new Promise((open, failed) => { socket.addEventListener("open", open, { once: true }); socket.addEventListener("error", failed, { once: true }); });
let sent = 0;
/** @type {Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>} */
const waiting = new Map();
socket.addEventListener("message", event => {
  const reply = JSON.parse(String(event.data));
  const request = waiting.get(reply.id);
  if (!request) return;
  waiting.delete(reply.id);
  if (reply.error) request.reject(new Error(reply.error.message)); else request.resolve(reply.result);
});
/** @param {string} method @param {object} [params] @param {string} [sessionId] @returns {Promise<any>} */
const send = (method, params = {}, sessionId) => new Promise((done, failed) => {
  waiting.set(++sent, { resolve: done, reject: failed });
  socket.send(JSON.stringify({ id: sent, method, params, ...(sessionId ? { sessionId } : {}) }));
});

// Helpers every page gets. A control is found by its role's element and its name.
const pageHelpers = `
  window.named = (selector, name) => [...document.querySelectorAll(selector)].find(element => element.checkVisibility({ visibilityProperty: true })
    && (!name || (element.getAttribute("aria-label") ?? element.innerText).trim().startsWith(name)));
  window.reached = element => {
    const box = element.getBoundingClientRect();
    return [[.5, .5], [.15, .5], [.85, .5], [.5, .2], [.5, .8]].every(([x, y]) => {
      const top = document.elementFromPoint(box.left + box.width * x, box.top + box.height * y);
      return top !== null && element.contains(top);
    });
  };`;

/**
 * One page with its own storage.
 * @param {{ width: number; height: number; chrome?: Chrome; loaded?: boolean; locale?: string }} options
 */
async function openPage({ width, height, chrome = "frameless", loaded = true, locale = "en" }) {
  const { browserContextId } = await send("Target.createBrowserContext");
  const { targetId } = await send("Target.createTarget", { url: "about:blank", browserContextId, width, height });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  /** @param {string} method @param {object} [params] */
  const call = (method, params) => send(method, params, sessionId);
  /** @param {string} expression @returns {Promise<any>} */
  const read = async expression => {
    const { result, exceptionDetails } = await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(`${expression}: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
    return result.value;
  };
  /** @param {string} expression @param {string} message */
  const until = async (expression, message) => {
    for (const end = Date.now() + 10_000; Date.now() < end; await delay(40)) if (await read(`Boolean(${expression})`)) return;
    assert.fail(`${message} (${chrome} ${width}×${height})`);
  };
  // Opening and closing layers move, so a position counts once it stays the same
  // over drawn frames; a page that draws none yet still answers after the delay.
  /** @param {string} target @param {[number, number]} [at] */
  const place = async (target, at = [0.5, 0.5]) => {
    await until(target, `Missing ${target}`);
    let last = "";
    for (let attempt = 0; attempt < 60; attempt++) {
      await read("Promise.race([new Promise(drawn => requestAnimationFrame(() => requestAnimationFrame(() => drawn(true)))), new Promise(late => setTimeout(late, 500, true))])");
      const box = await read(`(() => { const r = (${target})?.getBoundingClientRect(); return r ? [r.x, r.y, r.width, r.height] : null; })()`);
      if (box && JSON.stringify(box) === last) return [box[0] + box[2] * at[0], box[1] + box[3] * at[1]];
      last = JSON.stringify(box);
      await delay(20);
    }
    assert.fail(`${target} never settled`);
  };
  /** @param {string} target @param {[number, number]} [at] */
  const press = async (target, at) => {
    const [x, y] = await place(target, at);
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await call("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" ? "none" : "left", clickCount: type === "mouseMoved" ? 0 : 1 });
  };
  /** @param {string} key @param {{ ctrl?: boolean; code?: number }} [options] */
  const key = async (key, { ctrl = false, code = key.toUpperCase().charCodeAt(0) } = {}) => {
    for (const type of ["rawKeyDown", "keyUp"]) await call("Input.dispatchKeyEvent", { type, key, windowsVirtualKeyCode: code, modifiers: ctrl ? 2 : 0 });
  };
  /** @param {number} width @param {number} height */
  const resize = (width, height) => call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await resize(width, height);
  await call("Page.enable");
  await call("Page.addScriptToEvaluateOnNewDocument", { source: `(${installSyntheticRuntime.toString()})(${JSON.stringify({ chrome, loaded, locale })});${pageHelpers}` });
  await call("Page.navigate", { url: origin });
  await until(`document.querySelector(".app-header") && document.querySelector(".app-page-title")`, "The app did not open");
  await read("document.fonts.ready.then(() => true)");
  return {
    read, until, press, resize,
    escape: () => key("Escape", { code: 27 }),
    shortcut: (/** @type {string} */ letter) => key(letter, { ctrl: true }),
    type: (/** @type {string} */ text) => call("Input.insertText", { text }),
    /** @param {string} selector @param {string} message */
    allReached: async (selector, message) => {
      await place(`named(${JSON.stringify(selector)})`);
      assert.deepEqual(
        await read(`[...document.querySelectorAll(${JSON.stringify(selector)})].filter(e => e.checkVisibility({ visibilityProperty: true }) && !reached(e)).map(e => e.getAttribute("aria-label") ?? e.innerText)`),
        [], `${message} (${chrome} ${width}×${height})`);
    },
    /** @param {string} name */
    visit: async name => {
      await until(`named(".app-header > button") || named(".app-header__nav button")`, "Navigation is missing");
      if (await read(`Boolean(named(".app-header > button"))`)) {
        await press(`named(".app-header > button")`);
        await press(`named(".app-menu-sheet__nav button", ${JSON.stringify(name)})`);
        await until(`!document.querySelector("dialog[open]")`, "The menu stayed open");
      } else await press(`named(".app-header__nav button", ${JSON.stringify(name)})`);
    },
    close: () => send("Target.disposeBrowserContext", { browserContextId }),
  };
}

const menuButton = `named(".app-header > button")`;
const menuOpen = `document.querySelector(".app-menu-sheet[open]")`;
const statusOpen = `document.querySelector(".app-status-sheet[open]")`;
/** @type {{ name: string; run: () => Promise<void> }[]} */
const checks = [];

for (const chrome of /** @type {Chrome[]} */ (["frameless", "overlay", "native"])) {
  for (const [width, height] of /** @type {[number, number][]} */ ([[360, 520], [800, 600], [1179, 600], [1180, 600]])) {
    checks.push({ name: `header and menu, ${chrome} ${width}×${height}`, run: async () => {
      const page = await openPage({ width, height, chrome });
      await page.allReached(".app-header button, .app-titlebar-host button", "Header controls are covered");
      if (width < 1180) {
        for (const at of /** @type {[number, number][]} */ ([[0.5, 0.5], [0.9, 0.5], [0.5, 0.1]])) {
          await page.press(menuButton);
          await page.until(menuOpen, "The menu did not open");
          await page.press(`document.querySelector(".app-menu-sheet__head button")`, at);
          await page.until(`!${menuOpen}`, "The close button left the menu open");
          assert.ok(await page.read(`document.activeElement === ${menuButton}`), "Closing the menu lost the focus");
        }
        await page.press(menuButton);
        await page.until(menuOpen, "The menu did not open");
        await page.resize(1180, height);
        await page.until(`document.activeElement?.matches('.app-header__nav [aria-current="page"]')`, "Widening the window lost the focus");
      }
      assert.deepEqual(await page.read("window.__windowCommands"), [], "A press in the app reached the window buttons");
      await page.close();
    } });
  }
}

checks.push({ name: "status sheet shortcut and session menu", run: async () => {
  const page = await openPage({ width: 800, height: 600 });
  await page.shortcut("b");
  await page.until(statusOpen, "Ctrl+B did not open the status sheet");
  await page.allReached(".status-panel__head button", "Status panel controls are covered");
  await page.press(`named(".app-status-sheet button", "Session actions")`);
  await page.until(`named("[role=menuitem]")`, "The session menu did not open");
  await page.allReached("[role=menuitem]", "Session menu entries are covered");
  await page.escape();
  await page.until(`!named("[role=menuitem]")`, "Escape did not close the session menu");
  assert.ok(await page.read(`Boolean(${statusOpen})`), "Escape closed the sheet under the menu");
  await page.shortcut("b");
  await page.until(`!${statusOpen}`, "Ctrl+B did not close the status sheet");
  await page.close();
} });

for (const chrome of /** @type {Chrome[]} */ (["frameless", "overlay"])) {
  checks.push({ name: `the status panel folds away whole, ${chrome}`, run: async () => {
    const page = await openPage({ width: 1180, height: 600, chrome });
    const fold = `document.querySelector(".app-status [data-status-toggle]")`;
    const unfold = `named(".app-header__status")`;
    await page.press(fold);
    await page.until(`!document.querySelector(".status-panel") && ${unfold}`, "The status panel did not fold");
    assert.ok(await page.read(`document.querySelector("#main-content").getBoundingClientRect().right >= innerWidth - 1`), "The page did not take the panel's room");
    assert.ok(await page.read(`document.activeElement === ${unfold}`), "Folding lost the focus");
    await page.allReached(".app-header button, .app-titlebar-host button", "Header controls are covered");
    await page.press(unfold);
    await page.until(`${fold} && !${unfold}`, "The status panel did not return");
    assert.ok(await page.read(`document.activeElement === ${fold}`), "Unfolding lost the focus");
    await page.close();
  } });
}

for (const locale of ["ko", "en", "ja", "zh"]) {
  checks.push({ name: `the menu row clears the header buttons with the status panel folded, ${locale}`, run: async () => {
    const page = await openPage({ width: 1180, height: 600, locale });
    await page.shortcut("b");
    await page.until(`named(".app-header__status")`, "The status panel did not fold");
    // Both sides of each width where the row changes its spacing or its pictures.
    for (const width of [1180, 1240, 1241, 1300, 1301, 1360, 1361, 1460, 1461]) {
      await page.resize(width, 600);
      await page.until(`innerWidth === ${width}`, "The window did not resize");
      const room = await page.read(`document.querySelector(".app-header__end > :first-child").getBoundingClientRect().left - document.querySelector(".app-header__nav button:last-child").getBoundingClientRect().right`);
      assert.ok(room >= 8, `The menu row runs into the header buttons at ${width}: ${room}px`);
    }
    await page.close();
  } });
}

checks.push({ name: "the front layer closes first", run: async () => {
  const page = await openPage({ width: 800, height: 600 });
  const popover = `named(".aiolm-header-popover")`;
  await page.press(`named(".aiolm-header-center > button")`);
  await page.until(popover, "The header popover did not open");
  await page.shortcut("k");
  await page.until(`document.querySelector("dialog[open]")`, "The command palette did not open");
  await page.escape();
  await page.until(`!document.querySelector("dialog[open]")`, "Escape did not close the command palette");
  assert.ok(await page.read(`Boolean(${popover})`), "Escape closed the popover behind the palette");
  await page.escape();
  await page.until(`!${popover}`, "Escape did not close the popover");
  await page.close();
} });

for (const [width, height] of /** @type {[number, number][]} */ ([[360, 520], [800, 600]])) {
  checks.push({ name: `lists and panels stay in reach, ${width}×${height}`, run: async () => {
    const page = await openPage({ width, height });
    await page.visit("Settings");
    await page.press(`named(".settings-nav [role=tab]", "Appearance")`);
    await page.until(`[...document.querySelectorAll(".settings-nav [role=tab]")].find(e => e.ariaSelected === "true")?.innerText.includes("Appearance")`, "The tab was not chosen");
    await page.press(`named("main [role=combobox], main button[aria-haspopup=listbox]")`);
    await page.until(`named("[role=option]")`, "The list did not open");
    assert.ok(await page.read(`named("[role=listbox]").getBoundingClientRect().top >= document.querySelector(".app-titlebar-host").getBoundingClientRect().bottom`), "The list runs under the window buttons");
    await page.allReached("[role=option]", "List entries are covered");
    await page.escape();

    await page.visit("Chat");
    await page.press(`document.querySelector(".chat-heading-controls > details > summary")`);
    const box = `document.querySelector(".chat-settings-popover").getBoundingClientRect()`;
    assert.ok(await page.read(`${box}.left >= 0 && ${box}.right <= innerWidth && ${box}.bottom <= innerHeight`), "Chat settings leave the window");
    await page.escape();
    await page.press(`named(".chat-page textarea")`);
    await page.type("/");
    await page.until(`named(".chat-cli-palette [role=option]")`, "The command list did not open");
    await page.read(`document.querySelector(".chat-cli-palette [role=option]").scrollIntoView({ block: "nearest" })`);
    assert.ok(await page.read(`reached(document.querySelector(".chat-cli-palette [role=option]"))`), "The first command is covered");
    await page.close();
  } });
  checks.push({ name: `the log narrows and the load form keeps its choices, ${width}×${height}`, run: async () => {
    const page = await openPage({ width, height, loaded: false });
    await page.press(`document.querySelector(".model-load__field--wide button")`);
    await page.press(`named("[role=option]", "Synthetic-beta")`);
    const chosen = `document.querySelector(".speed-section").textContent.includes("Synthetic-beta")`;
    await page.until(chosen, "The model was not chosen");
    await page.read(`document.querySelector(".log-panel").scrollIntoView({ block: "end" })`);
    await page.press(`named(".log-panel__tools button", "Expand logs")`);
    await page.press(`named(".log-panel__filter button, .log-panel__filter [role=tab], .log-panel__filter label", "Errors")`);
    await page.until(`!document.querySelector(".log-panel").innerText.includes("Synthetic info entry")`, "The log filter did nothing");
    await page.press(`named(".log-panel__tools button", "Show speeds")`);
    await page.until(`named(".speed-section")`, "The load form did not return");
    assert.ok(await page.read(chosen), "The load form lost the chosen model");
    await page.close();
  } });
}

checks.push({ name: "the first new conversation is new", run: async () => {
  const page = await openPage({ width: 1180, height: 700 });
  await page.shortcut("k");
  await page.until(`document.querySelector("dialog[open] input")`, "The command palette did not open");
  await page.type("New chat");
  await page.press(`named(".aiolm-palette__item", "New chat")`);
  await page.until(`named(".chat-page textarea")`, "The chat did not open");
  await page.until(`document.querySelector(".chat-page").textContent.includes("Saved conversation")`, "The saved conversation is missing");
  await delay(300);
  assert.ok(!await page.read(`document.querySelector(".chat-page").innerText.includes("Synthetic answer")`), "The saved conversation opened instead of a new one");
  await page.close();
} });

const only = process.argv[2];
const queue = checks.filter(check => !only || check.name.includes(only));
assert.ok(queue.length > 0, `No check matches ${only}`);
/** @type {string[]} */
const failures = [];
try {
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let check = queue.shift(); check; check = queue.shift()) {
      try {
        await check.run();
        console.log(`ok   ${check.name}`);
      } catch (error) {
        failures.push(check.name);
        console.error(`FAIL ${check.name}\n     ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }));
} finally {
  const gone = browser.exitCode === null ? new Promise(closed => browser.once("exit", closed)) : undefined;
  await Promise.race([send("Browser.close").catch(() => undefined), delay(2000)]);
  socket.close();
  await Promise.race([gone, delay(5000)]);
  if (browser.exitCode === null) browser.kill();
  server.close();
  server.closeAllConnections();
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
assert.deepEqual(failures, [], "Layout checks failed");
