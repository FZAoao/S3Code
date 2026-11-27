/**
 * S3Code — interactive input.
 *
 * Wraps `readline` in a small async queue so no line is ever lost when the
 * user pastes a block or types faster than the agent consumes prompts. On a
 * non-TTY stdin (pipes, CI) it degrades to a plain line iterator.
 */

import { createInterface, type Interface } from "node:readline";
import { stdin, stdout } from "node:process";

const SIGINT_MARKER = "\u0003__S3CODE_SIGINT__";

export class Input {
  private rl: Interface | undefined;
  private closed = false;
  /** Lines received but not yet consumed. */
  private readonly queue: string[] = [];
  private pending: ((line: string | null) => void) | undefined;
  private readonly isTty = !!stdin.isTTY;

  private ensureOpen(): Interface {
    if (this.rl) return this.rl;
    const rl = createInterface({
      input: stdin,
      output: this.isTty ? stdout : undefined,
      terminal: this.isTty,
      historySize: 500,
      removeHistoryDuplicates: true,
    });
    rl.on("line", (line) => {
      if (this.pending) {
        const resolve = this.pending;
        this.pending = undefined;
        resolve(line);
      } else {
        this.queue.push(line);
      }
    });
    rl.on("close", () => {
      this.closed = true;
      if (this.pending) {
        const resolve = this.pending;
        this.pending = undefined;
        resolve(null);
      }
    });
    rl.on("SIGINT", () => {
      // Clear the current partial line, then hand the marker to the reader.
      if (this.isTty) stdout.write("\n");
      if (this.pending) {
        const resolve = this.pending;
        this.pending = undefined;
        resolve(SIGINT_MARKER);
      }
    });
    this.rl = rl;
    return rl;
  }

  /**
   * Read one logical line. A trailing backslash continues onto the next line,
   * which is how multi-line prompts are entered in the REPL.
   */
  async readLine(prompt: string, continuation = "… "): Promise<string | null> {
    const rl = this.ensureOpen();
    let buffer = "";
    for (;;) {
      const line = await this.next(rl, buffer ? continuation : prompt);
      if (line === null) return buffer.trim() ? buffer : null;
      if (line === SIGINT_MARKER) return SIGINT_MARKER;
      if (line.endsWith("\\")) {
        buffer += line.slice(0, -1) + "\n";
        continue;
      }
      return buffer + line;
    }
  }

  private next(rl: Interface, prompt: string): Promise<string | null> {
    if (this.queue.length) return Promise.resolve(this.queue.shift()!);
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => {
      this.pending = resolve;
      if (this.isTty) {
        rl.setPrompt(prompt);
        rl.prompt();
      }
    });
  }

  async confirm(question: string): Promise<boolean> {
    const answer = await this.readLine(question);
    return !!answer && /^(y|yes)$/i.test(answer.trim());
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.rl?.close();
    this.rl = undefined;
  }

  get tty(): boolean {
    return this.isTty;
  }
}

export const SIGINT = SIGINT_MARKER;

export function isSigint(value: string | null | undefined): boolean {
  return value === SIGINT_MARKER;
}