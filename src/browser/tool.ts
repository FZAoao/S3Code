/**
 * S3Code — browser tool ("computer use" over the web).
 *
 * One tool, many actions. Every action returns a fresh screenshot so the model
 * sees the result of what it just did — that closed loop (see → act → see) is
 * what makes it usable with a vision model.
 *
 * Actions: navigate, screenshot, elements, click, click_index, type, press,
 * scroll, evaluate, text, back.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Tool, ToolResult } from "../core/types.js";
import { CdpBrowser, findBrowserExecutable } from "./cdp.js";
import { ToolError } from "../tools/fs-utils.js";

export interface BrowserToolOptions {
  /** Directory for the Chromium profile and saved screenshots. */
  stateDir: string;
  executable?: string;
  width?: number;
  height?: number;
  /** Only "auto" (default) or "yolo" may launch a browser in one-shot runs. */
  headless?: boolean;
}

interface SharedState {
  browser?: CdpBrowser;
  lastIndexList?: Array<{ index: number; tag: string; text: string; box: { x: number; y: number; width: number; height: number } }>;
}

const ACTIONS = [
  "navigate",
  "screenshot",
  "elements",
  "click",
  "click_index",
  "type",
  "press",
  "scroll",
  "evaluate",
  "text",
  "back",
] as const;

type Action = (typeof ACTIONS)[number];

/** Every browser started by any browser tool in this process. */
const liveBrowsers = new Set<CdpBrowser>();

/** Child-process handles, exposed for synchronous exit-time cleanup. */
export const browserChildren = new Set<{ kill: (signal?: NodeJS.Signals) => boolean }>();

/** Close every browser S3Code launched (called on exit and in tests). */
export async function shutdownBrowsers(): Promise<void> {
  const browsers = [...liveBrowsers];
  liveBrowsers.clear();
  await Promise.all(browsers.map((browser) => browser.close().catch(() => undefined)));
}

export function createBrowserTool(options: BrowserToolOptions): Tool {
  const shared: SharedState = {};

  const ensureBrowser = async (ctx: { signal: AbortSignal }): Promise<CdpBrowser> => {
    if (shared.browser?.closed) shared.browser = undefined;
    if (shared.browser) return shared.browser;
    if (!findBrowserExecutable(options.executable)) {
      throw new ToolError(
        "no Chromium/Chrome binary found",
        "Install Chromium, or set S3CODE_BROWSER to the executable path.",
      );
    }
    const profileDir = join(options.stateDir, "browser-profile");
    mkdirSync(profileDir, { recursive: true });
    const browser = new CdpBrowser({
      profileDir,
      ...(options.executable ? { executable: options.executable } : {}),
      ...(options.width ? { width: options.width } : {}),
      ...(options.height ? { height: options.height } : {}),
      headless: options.headless ?? true,
    });
    await browser.launch();
    liveBrowsers.add(browser);
    browserChildren.add(browser);
    ctx.signal.addEventListener("abort", () => void browser.close(), { once: true });
    shared.browser = browser;
    return browser;
  };

  const capture = async (
    browser: CdpBrowser,
    caption: string,
  ): Promise<{
    image: { mediaType: string; data: string; caption?: string };
    path: string;
    size: { width: number; height: number };
  }> => {
    const data = await browser.screenshot();
    const size = await browser.layoutMetrics();
    const dir = join(options.stateDir, "screenshots");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `shot-${Date.now()}.png`);
    writeFileSync(file, Buffer.from(data, "base64"));
    const rel = `Screenshot: ${caption} (${size.width}x${size.height} CSS px, devicePixelRatio ${size.dpr}). Coordinates are CSS pixels.`;
    return {
      image: { mediaType: "image/png", data, caption },
      path: file,
      size: { width: size.width, height: size.height },
    };
  };

  return {
    spec: {
      name: "browser",
      description:
        "Control a real headless Chromium browser: navigate, look at the page (screenshot), read interactable elements, click, type, scroll and evaluate JS. " +
        "Every action except `text`/`elements` returns a fresh screenshot of the page after the action. " +
        "Workflow: navigate → screenshot/elements → click or type → screenshot to confirm. " +
        "Coordinates are CSS pixels of the viewport, with the origin at the top-left.",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: [...ACTIONS], description: "What to do." },
          url: { type: "string", description: "Target URL for `navigate`." },
          x: { type: "number", description: "Viewport x for click/scroll." },
          y: { type: "number", description: "Viewport y for click/scroll." },
          index: { type: "number", description: "Element index from `elements`, for `click_index`." },
          text: { type: "string", description: "Text to type (`type`) or JS expression (`evaluate`)." },
          key: { type: "string", description: "Key for `press`: Enter, Tab, Escape, Backspace, ArrowDown…" },
          delta_y: { type: "number", description: "Scroll amount in CSS pixels (negative scrolls up)." },
          wait_ms: { type: "number", description: "Extra settle time before the screenshot (default 250)." },
        },
        required: ["action"],
        additionalProperties: false,
      },
    },
    async run(input, ctx): Promise<ToolResult> {
      const action = String(input.action ?? "") as Action;
      if (!ACTIONS.includes(action)) {
        throw new ToolError(`unknown action "${action}"`, `Valid actions: ${ACTIONS.join(", ")}`);
      }

      if (action === "text" || action === "evaluate" || action === "elements") {
        // read-only actions against an already running browser still count as
        // automation; only `navigate` and mutating actions ask for permission.
        const verdict = await ctx.can({
          tool: "browser",
          detail: `${action} on the page`,
          preview: `action=${action}`,
        });
        if (verdict === "deny") return { ok: false, output: "User denied the browser action.", summary: "denied" };
      } else {
        const verdict = await ctx.can({
          tool: "browser",
          detail: describeAction(input, action),
          preview: `action=${action} ${JSON.stringify(input).slice(0, 400)}`,
        });
        if (verdict === "deny") return { ok: false, output: "User denied the browser action.", summary: "denied" };
      }

      const browser = await ensureBrowser(ctx);
      const settle = Math.max(0, Math.min(Number(input.wait_ms ?? 250) || 0, 10_000));

      try {
        switch (action) {
          case "navigate": {
            const url = normalizeUrl(String(input.url ?? ""));
            if (!url) throw new ToolError("url is required for navigate");
            await browser.navigate(url);
            await sleep(settle);
            const snap = await capture(browser, `after navigating to ${url}`);
            const title = await browser.evaluate<string>("document.title");
            return {
              ok: true,
              summary: `navigated to ${truncate(url, 60)}`,
              output: `Navigated to ${url}\nTitle: ${title || "(none)"}\n${snap.image.caption}`,
              images: [snap.image],
            };
          }

          case "screenshot": {
            const snap = await capture(browser, "current page");
            return {
              ok: true,
              summary: "screenshot",
              output: snap.image.caption ?? "screenshot captured",
              images: [snap.image],
            };
          }

          case "elements": {
            const items = await browser.interactiveElements();
            shared.lastIndexList = items;
            const list = items
              .slice(0, 120)
              .map(
                (item) =>
                  `[${item.index}] <${item.tag}> "${item.text}" at (${Math.round(item.box.x + item.box.width / 2)}, ${Math.round(item.box.y + item.box.height / 2)})`,
              )
              .join("\n");
            return {
              ok: true,
              summary: `${items.length} interactive element(s)`,
              output: items.length ? list : "No interactive elements found.",
            };
          }

          case "click":
          case "click_index": {
            let x = Number(input.x);
            let y = Number(input.y);
            if (action === "click_index") {
              const index = Number(input.index);
              const entry = (shared.lastIndexList ?? []).find((item) => item.index === index);
              if (!entry) {
                throw new ToolError(
                  `no element with index ${index}`,
                  "Call `elements` first; indexes come from its output.",
                );
              }
              x = entry.box.x + entry.box.width / 2;
              y = entry.box.y + entry.box.height / 2;
            }
            if (!Number.isFinite(x) || !Number.isFinite(y)) {
              throw new ToolError("x and y are required for click");
            }
            await browser.click(x, y);
            await sleep(settle);
            const snap = await capture(browser, `after clicking (${Math.round(x)}, ${Math.round(y)})`);
            return {
              ok: true,
              summary: `clicked (${Math.round(x)}, ${Math.round(y)})`,
              output: `Clicked at (${Math.round(x)}, ${Math.round(y)}).\n${snap.image.caption}`,
              images: [snap.image],
            };
          }

          case "type": {
            const text = String(input.text ?? "");
            if (!text) throw new ToolError("text is required for type");
            await browser.type(text);
            await sleep(settle);
            const snap = await capture(browser, `after typing ${text.length} character(s)`);
            return {
              ok: true,
              summary: `typed ${text.length} char(s)`,
              output: `Typed ${JSON.stringify(text.slice(0, 80))}.\n${snap.image.caption}`,
              images: [snap.image],
            };
          }

          case "press": {
            const key = String(input.key ?? "");
            if (!key) throw new ToolError("key is required for press");
            await browser.pressKey(key);
            await sleep(settle);
            const snap = await capture(browser, `after pressing ${key}`);
            return {
              ok: true,
              summary: `pressed ${key}`,
              output: `Pressed ${key}.\n${snap.image.caption}`,
              images: [snap.image],
            };
          }

          case "scroll": {
            const deltaY = Number(input.delta_y ?? 600);
            await browser.scroll(Number(input.x ?? 640), Number(input.y ?? 400), deltaY);
            await sleep(settle);
            const snap = await capture(browser, `after scrolling ${deltaY}px`);
            return {
              ok: true,
              summary: `scrolled ${deltaY}px`,
              output: `Scrolled ${deltaY}px.\n${snap.image.caption}`,
              images: [snap.image],
            };
          }

          case "evaluate": {
            const expression = String(input.text ?? "");
            if (!expression) throw new ToolError("text is required for evaluate (the JS expression)");
            const value = await browser.evaluate(expression);
            return {
              ok: true,
              summary: "evaluated JS",
              output: typeof value === "string" ? value : JSON.stringify(value, null, 2),
            };
          }

          case "text": {
            const text = await browser.snapshotText();
            return { ok: true, summary: "page text", output: text };
          }

          case "back": {
            await browser.evaluate("history.back()");
            await sleep(Math.max(settle, 400));
            const snap = await capture(browser, "after going back");
            return {
              ok: true,
              summary: "went back",
              output: `Navigated back.\n${snap.image.caption}`,
              images: [snap.image],
            };
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // A crashed browser must not poison later calls.
        await shared.browser?.close().catch(() => undefined);
        shared.browser = undefined;
        throw new ToolError(`browser ${action} failed: ${message}`);
      }
    },
  };
}

function describeAction(input: Record<string, unknown>, action: Action): string {
  switch (action) {
    case "navigate":
      return `navigate to ${String(input.url ?? "")}`;
    case "click":
      return `click at (${input.x}, ${input.y})`;
    case "click_index":
      return `click element #${input.index}`;
    case "type":
      return `type ${JSON.stringify(String(input.text ?? "").slice(0, 60))}`;
    case "press":
      return `press ${input.key}`;
    case "scroll":
      return `scroll ${input.delta_y ?? 600}px`;
    default:
      return action;
  }
}

function normalizeUrl(raw: string): string {
  const value = raw.trim();
  if (!value) return "";
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return value;
  if (value.startsWith("//")) return `https:${value}`;
  return `https://${value}`;
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

export { ACTIONS as BROWSER_ACTIONS };