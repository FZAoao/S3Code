/**
 * S3Code — terminal styling.
 *
 * A tiny ANSI helper instead of a dependency: we need colors, bold/dim and a
 * handful of box glyphs, nothing more. `NO_COLOR` and non-TTY output disable
 * everything automatically.
 */

const ESC = "\u001b[";

export interface ThemeOptions {
  color: boolean;
}

export class Theme {
  private readonly color: boolean;
  private readonly stdoutTty: boolean;

  constructor(options: ThemeOptions) {
    this.color = options.color && !process.env.NO_COLOR;
    this.stdoutTty = !!process.stdout.isTTY;
  }

  private paint(open: string, close: string) {
    return (text: string): string => (this.color ? `${ESC}${open}m${text}${ESC}${close}m` : text);
  }

  readonly bold = this.paint("1", "22");
  readonly dim = this.paint("2", "22");
  readonly italic = this.paint("3", "23");
  readonly underline = this.paint("4", "24");
  readonly red = this.paint("31", "39");
  readonly green = this.paint("32", "39");
  readonly yellow = this.paint("33", "39");
  readonly blue = this.paint("34", "39");
  readonly magenta = this.paint("35", "39");
  readonly cyan = this.paint("36", "39");
  readonly gray = this.paint("90", "39");
  readonly bgBlue = this.paint("44", "49");
  readonly bgMagenta = this.paint("45", "49");

  /** `●` bullet used for assistant/tool markers. */
  bullet(color: "cyan" | "green" | "yellow" | "red" | "gray" | "magenta" = "cyan"): string {
    const fn = {
      cyan: this.cyan,
      green: this.green,
      yellow: this.yellow,
      red: this.red,
      gray: this.gray,
      magenta: this.magenta,
    }[color];
    return fn("●");
  }

  get isInteractive(): boolean {
    return this.stdoutTty;
  }

  strip(text: string): string {
    return text.replace(/\u001b\[[0-9;]*m/g, "");
  }

  /** Visible width of a string (ignores ANSI, counts CJK as 2 cells). */
  width(text: string): number {
    const plain = this.strip(text);
    let width = 0;
    for (const char of plain) {
      const code = char.codePointAt(0) ?? 0;
      width += isWide(code) ? 2 : 1;
    }
    return width;
  }

  /** Pad to a visible width, accounting for escape codes. */
  pad(text: string, width: number): string {
    const missing = width - this.width(text);
    return missing > 0 ? text + " ".repeat(missing) : text;
  }

  /** Wrap a string into lines no wider than `width` visible cells. */
  wrap(text: string, width: number, indent = ""): string[] {
    if (width <= 0) return [text];
    const out: string[] = [];
    for (const paragraph of text.split("\n")) {
      if (!paragraph) {
        out.push("");
        continue;
      }
      let line = "";
      for (const word of tokenize(paragraph)) {
        if (!line) {
          line = word;
        } else if (this.width(line + word) <= width) {
          line += word;
        } else {
          out.push(line);
          line = indent + word.trimStart();
        }
      }
      if (line) out.push(line);
    }
    return out;
  }
}

function tokenize(text: string): string[] {
  // Split on spaces but keep words intact; wide characters make grapheme-level
  // wrapping necessary, which `width` handles.
  return text.match(/\S+\s*/g) ?? [text];
}

function isWide(code: number): boolean {
  return (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1f64f) ||
    (code >= 0x1f900 && code <= 0x1f9ff) ||
    (code >= 0x20000 && code <= 0x3fffd)
  );
}

export const glyphs = {
  bullet: "●",
  bulletOpen: "○",
  tool: "⏺",
  success: "✓",
  failure: "✗",
  warn: "!",
  arrow: "›",
  prompt: "❯",
  cursor: "▌",
  vline: "│",
  corner: "└",
  branch: "├",
  ellipsis: "…",
} as const;
