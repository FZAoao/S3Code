/**
 * S3Code — minimal Chrome DevTools Protocol client.
 *
 * Talks to a headless Chromium over its WebSocket endpoint using Node's
 * built-in `WebSocket` (Node 22+). Only the domains S3Code needs are used:
 * Page, Runtime, Input, Target and DOM-free evaluation.
 *
 * The point is to give a model a *computer-use* loop cheaply: screenshots in,
 * mouse/keyboard actions out, and the DOM text as a fallback for anything that
 * is easier to read than to see.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";

export interface BrowserLaunchOptions {
  executable?: string;
  headless?: boolean;
  width?: number;
  height?: number;
  /** Directory for the Chromium profile. */
  profileDir: string;
  extraArgs?: string[];
  timeoutMs?: number;
}

export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string };
  sessionId?: string;
}

const DEFAULT_ARGS = [
  "--headless=new",
  "--no-sandbox",
  "--disable-gpu",
  "--disable-dev-shm-usage",
  "--hide-scrollbars",
  "--mute-audio",
  "--no-first-run",
  "--disable-extensions",
  "--disable-background-networking",
  "--disable-features=Translate,BackForwardCache",
];

/** Candidate Chromium binaries, in order of preference. */
export function findBrowserExecutable(explicit?: string): string | undefined {
  const candidates = [
    explicit,
    process.env.S3CODE_BROWSER,
    process.env.CHROME_PATH,
    "chromium",
    "chromium-browser",
    "google-chrome",
    "google-chrome-stable",
    "microsoft-edge",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].filter((value): value is string => !!value);

  const searchPath = (process.env.PATH ?? "").split(":").filter(Boolean);
  for (const candidate of candidates) {
    if (candidate.includes("/")) {
      if (existsSync(candidate)) return candidate;
      continue;
    }
    for (const dir of searchPath) {
      if (existsSync(join(dir, candidate))) return join(dir, candidate);
    }
  }
  return undefined;
}

export class CdpBrowser {
  private child: ChildProcess | undefined;
  private ws: WebSocket | undefined;
  private endpoint = "";
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >();
  /** Flat-mode session id for the page target (CDP 1.4). */
  private sessionId: string | undefined;
  private viewport = { width: 1280, height: 800 };
  private readonly requestTimeoutMs: number;

  /** Child-process handle, so a synchronous exit handler can kill it. */
  kill(signal: NodeJS.Signals = "SIGKILL"): boolean {
    const child = this.child;
    if (!child) return false;
    try {
      return child.kill(signal);
    } catch {
      return false;
    }
  }

  constructor(private readonly options: BrowserLaunchOptions) {
    this.viewport = { width: options.width ?? 1280, height: options.height ?? 800 };
    this.requestTimeoutMs = options.timeoutMs ?? 30_000;
  }

  get size(): { width: number; height: number } {
    return { ...this.viewport };
  }

  async launch(): Promise<void> {
    if (this.child) return;
    const executable = findBrowserExecutable(this.options.executable);
    if (!executable) {
      throw new Error(
        "no Chromium/Chrome binary found; set S3CODE_BROWSER to its path",
      );
    }
    const args = [
      ...DEFAULT_ARGS,
      ...(this.options.headless === false ? [] : []),
      `--user-data-dir=${this.options.profileDir}`,
      `--window-size=${this.viewport.width},${this.viewport.height}`,
      "--remote-debugging-port=0",
      "about:blank",
      ...(this.options.extraArgs ?? []),
    ];

    const child = spawn(executable, args, { stdio: ["ignore", "pipe", "pipe"] });
    this.child = child;

    const wsUrl = await waitForDevtoolsUrl(child, this.requestTimeoutMs);
    this.endpoint = wsUrl;
    this.ws = await this.openSocket(wsUrl);
    await this.attachToPage();
  }

  /**
   * Chromium's own endpoint is browser-scoped, where `Page.*` does not exist.
   * Attach to the first page target and send everything inside that flat
   * session. If the `/json/list` HTTP endpoint is unavailable, register the
   * already-open `about:blank` tab as a target instead.
   */
  private async attachToPage(): Promise<void> {
    const httpBase = this.endpoint.replace(/^ws:/, "http:").replace(/\/devtools\/browser\/.*$/, "");
    let pageTarget: { webSocketDebuggerUrl?: string } | undefined;
    try {
      const res = await fetch(`${httpBase}/json/list`, { signal: AbortSignal.timeout(5000) });
      const targets = (await res.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
      pageTarget = targets.find((target) => target.type === "page" && target.webSocketDebuggerUrl);
    } catch {
      pageTarget = undefined;
    }

    if (pageTarget?.webSocketDebuggerUrl) {
      // Swap the browser socket for the page socket: simplest and universally
      // supported, and S3Code never needs browser-level domains.
      this.ws?.close();
      this.ws = await this.openSocket(pageTarget.webSocketDebuggerUrl);
      this.sessionId = undefined;
      return;
    }

    const targets = (await this.send("Target.getTargets")) as {
      targetInfos?: Array<{ targetId: string; type: string }>;
    };
    const page = targets.targetInfos?.find((info) => info.type === "page");
    if (!page) throw new Error("no page target found");
    const attached = (await this.send("Target.attachToTarget", {
      targetId: page.targetId,
      flatten: true,
    })) as { sessionId?: string };
    if (!attached.sessionId) throw new Error("could not attach to the page target");
    this.sessionId = attached.sessionId;
  }

  private openSocket(url: string): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      const timer = setTimeout(() => reject(new Error("timed out connecting to DevTools")), this.requestTimeoutMs);
      socket.addEventListener("open", () => {
        clearTimeout(timer);
        resolve(socket);
      });
      socket.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("failed to open DevTools WebSocket"));
      });
      socket.addEventListener("message", (event) => this.onMessage(String(event.data)));
      socket.addEventListener("close", () => {
        for (const [, pending] of this.pending) {
          clearTimeout(pending.timer);
          pending.reject(new Error("DevTools connection closed"));
        }
        this.pending.clear();
      });
    });
  }

  private onMessage(data: string): void {
    let message: CdpMessage;
    try {
      message = JSON.parse(data) as CdpMessage;
    } catch {
      return;
    }
    if (typeof message.id !== "number") return; // events are not used yet
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) pending.reject(new Error(`${message.error.message} (code ${message.error.code})`));
    else pending.resolve(message.result);
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const socket = this.ws;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("browser is not running"));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, this.requestTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      socket.send(
        JSON.stringify({
          id,
          method,
          params,
          ...(this.sessionId ? { sessionId: this.sessionId } : {}),
        }),
      );
    });
  }

  // ---- high level actions ------------------------------------------------

  async navigate(url: string): Promise<void> {
    await this.send("Page.enable");
    await this.send("Page.navigate", { url });
    // Wait for load; ignore timeouts on pages that never fire `load`.
    await this.send("Runtime.evaluate", {
      expression: `new Promise((resolve) => {
        if (document.readyState === "complete") return resolve(true);
        window.addEventListener("load", () => resolve(true), { once: true });
        setTimeout(() => resolve(true), 8000);
      })`,
      awaitPromise: true,
    }).catch(() => undefined);
  }

  /** PNG screenshot as base64, clipped to the viewport. */
  async screenshot(): Promise<string> {
    const result = (await this.send("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: false,
    })) as { data?: string };
    if (!result?.data) throw new Error("screenshot failed");
    return result.data;
  }

  async layoutMetrics(): Promise<{ width: number; height: number; dpr: number }> {
    const metrics = (await this.send("Page.getLayoutMetrics")) as {
      cssLayoutViewport?: { clientWidth: number; clientHeight: number };
      layoutViewport?: { clientWidth: number; clientHeight: number };
    };
    const viewport = metrics.cssLayoutViewport ?? metrics.layoutViewport;
    const dpr = (await this.send("Runtime.evaluate", {
      expression: "window.devicePixelRatio || 1",
      returnByValue: true,
    }).catch(() => undefined)) as { result?: { value?: number } } | undefined;
    return {
      width: viewport?.clientWidth ?? this.viewport.width,
      height: viewport?.clientHeight ?? this.viewport.height,
      dpr: Number(dpr?.result?.value ?? 1) || 1,
    };
  }

  async click(x: number, y: number, button: "left" | "right" | "middle" = "left", clicks = 1): Promise<void> {
    const base = { x: Math.round(x), y: Math.round(y), button, clickCount: clicks };
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: base.x, y: base.y, button: "none" });
    await this.send("Input.dispatchMouseEvent", { ...base, type: "mousePressed" });
    await this.send("Input.dispatchMouseEvent", { ...base, type: "mouseReleased" });
  }

  async moveMouse(x: number, y: number): Promise<void> {
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: Math.round(x), y: Math.round(y), button: "none" });
  }

  async scroll(x: number, y: number, deltaY: number): Promise<void> {
    await this.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: Math.round(x),
      y: Math.round(y),
      deltaX: 0,
      deltaY: Math.round(deltaY),
      button: "none",
    });
  }

  async type(text: string): Promise<void> {
    // `insertText` handles unicode and is far more reliable than per-key events.
    await this.send("Input.insertText", { text });
  }

  async pressKey(key: string): Promise<void> {
    const windowsVirtualKeyCode = KEY_CODES[key] ?? 0;
    const keyDown = {
      type: "keyDown" as const,
      key,
      code: KEY_CODES_NAMES[key] ?? key,
      windowsVirtualKeyCode,
      nativeVirtualKeyCode: windowsVirtualKeyCode,
    };
    await this.send("Input.dispatchKeyEvent", keyDown);
    await this.send("Input.dispatchKeyEvent", { ...keyDown, type: "keyUp" });
  }

  async evaluate<T = unknown>(expression: string): Promise<T> {
    const result = (await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    })) as { result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
    if (result?.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "evaluation failed");
    }
    return result?.result?.value as T;
  }

  /** Readable snapshot of the page for models that shouldn't need eyes. */
  async snapshotText(maxChars = 12_000): Promise<string> {
    const text = await this.evaluate<string>(`(() => {
      const title = document.title || "";
      const url = location.href;
      const body = (document.body?.innerText || "").replace(/\\n{3,}/g, "\\n\\n").trim();
      return 'URL: ' + url + '\\nTITLE: ' + title + '\\n\\n' + body;
    })()`);
    const value = String(text ?? "");
    return value.length > maxChars ? value.slice(0, maxChars) + "\n… (truncated)" : value;
  }

  /** Interactable elements with index + box, so the model can click by index. */
  async interactiveElements(): Promise<Array<{ index: number; tag: string; text: string; box: BoundingBox }>> {
    const items = await this.evaluate<Array<{ tag: string; text: string; box: BoundingBox }>>(`(() => {
      const selector = 'a,button,input,select,textarea,[role="button"],[role="link"],[role="tab"],[onclick]';
      const nodes = Array.from(document.querySelectorAll(selector));
      return nodes.slice(0, 200).map((el) => {
        const r = el.getBoundingClientRect();
        const text = (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').trim().replace(/\\s+/g, ' ').slice(0, 80);
        return { tag: el.tagName.toLowerCase(), text, box: { x: r.x, y: r.y, width: r.width, height: r.height } };
      }).filter((item) => item.box.width > 0 && item.box.height > 0);
    })()`);
    return (items ?? []).map((item, index) => ({ index, ...item }));
  }

  async screenshotBytes(): Promise<Buffer> {
    return Buffer.from(await this.screenshot(), "base64");
  }

  get devtoolsEndpoint(): string {
    return this.endpoint;
  }

  /** True once the browser process has exited (possibly crashed). */
  get closed(): boolean {
    return !this.child || this.child.exitCode !== null || this.child.signalCode !== null;
  }

  async close(): Promise<void> {
    const socket = this.ws;
    this.ws = undefined;
    this.sessionId = undefined;
    try {
      // Browser.close() is only valid on a browser-scoped socket.
      if (!this.sessionId && socket) await this.send("Browser.close").catch(() => undefined);
    } finally {
      socket?.close();
      const child = this.child;
      this.child = undefined;
      if (child && child.exitCode === null) {
        child.kill("SIGKILL");
      }
    }
  }
}

const KEY_CODES: Record<string, number> = {
  Enter: 13,
  Tab: 9,
  Escape: 27,
  Backspace: 8,
  Delete: 46,
  ArrowUp: 38,
  ArrowDown: 40,
  ArrowLeft: 37,
  ArrowRight: 39,
  Home: 36,
  End: 35,
  PageUp: 33,
  PageDown: 34,
};

const KEY_CODES_NAMES: Record<string, string> = {
  Enter: "Enter",
  Tab: "Tab",
  Escape: "Escape",
  Backspace: "Backspace",
  Delete: "Delete",
  ArrowUp: "ArrowUp",
  ArrowDown: "ArrowDown",
  ArrowLeft: "ArrowLeft",
  ArrowRight: "ArrowRight",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
};

function waitForDevtoolsUrl(child: ChildProcess, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(() => {
      cleanup();
      child.kill("SIGKILL");
      reject(new Error(`browser did not expose a DevTools endpoint in ${timeoutMs}ms\n${stderr.slice(-600)}`));
    }, timeoutMs);

    const onData = (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderr);
      if (match?.[1]) {
        cleanup();
        resolve(match[1]);
      }
    };
    const onExit = (code: number | null) => {
      cleanup();
      reject(new Error(`browser exited early (code ${code})\n${stderr.slice(-600)}`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.stderr?.off("data", onData);
      child.off("exit", onExit);
    };

    child.stderr?.on("data", onData);
    child.on("exit", onExit);
  });
}