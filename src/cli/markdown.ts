/**
 * S3Code — markdown-lite renderer for assistant text.
 *
 * Streaming already prints raw text as it arrives; this module is used for
 * non-streamed blocks (banners, help, final answers in verbose mode) and keeps
 * code fences, headings and bullets looking sane in a terminal.
 */

import { Theme } from "./theme.js";

interface State {
  inFence: boolean;
  fenceLang: string;
}

export function renderMarkdown(text: string, theme: Theme, width: number): string {
  const state: State = { inFence: false, fenceLang: "" };
  const out: string[] = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.replace(/\t/g, "  ");
    if (/^\s*```/.test(line)) {
      if (!state.inFence) {
        state.inFence = true;
        state.fenceLang = line.replace(/^\s*```/, "").trim();
        if (state.fenceLang) out.push(theme.gray(`  ${state.fenceLang}`));
        out.push(theme.gray("  ┌" + "─".repeat(Math.max(8, Math.min(width - 6, 60)))));
      } else {
        state.inFence = false;
        state.fenceLang = "";
        out.push(theme.gray("  └" + "─".repeat(Math.max(8, Math.min(width - 6, 60)))));
      }
      continue;
    }
    if (state.inFence) {
      out.push(theme.gray("  │ ") + theme.cyan(line));
      continue;
    }
    if (/^\s*#{1,6}\s+/.test(line)) {
      out.push(theme.bold(theme.cyan(inline(line.replace(/^\s*#+\s+/, ""), theme))));
      continue;
    }
    if (/^\s*[-*+]\s+/.test(line)) {
      out.push("  " + theme.cyan("•") + " " + inline(line.replace(/^\s*[-*+]\s+/, ""), theme));
      continue;
    }
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const [, num, rest] = line.match(/^\s*(\d+[.)])\s+(.*)$/) ?? [];
      if (num) {
        out.push("  " + theme.cyan(num) + " " + inline(rest ?? "", theme));
        continue;
      }
    }
    if (/^\s*>\s?/.test(line)) {
      out.push(theme.gray("  │ ") + theme.italic(inline(line.replace(/^\s*>\s?/, ""), theme)));
      continue;
    }
    if (/^\s*[-*_]{3,}\s*$/.test(line)) {
      out.push(theme.gray("  " + "─".repeat(Math.max(8, Math.min(width - 4, 60)))));
      continue;
    }
    out.push(inline(line, theme));
  }
  return out.join("\n");
}

function inline(text: string, theme: Theme): string {
  let out = text;
  // inline code first so backticks win over other markers
  out = out.replace(/`([^`]+)`/g, (_m, code: string) => theme.cyan(code));
  out = out.replace(/\*\*([^*]+)\*\*/g, (_m, bold: string) => theme.bold(bold));
  out = out.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,:;!?]|$)/g, (_m, pre: string, em: string) => pre + theme.italic(em));
  out = out.replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,:;!?]|$)/g, (_m, pre: string, em: string) => pre + theme.italic(em));
  out = out.replace(/~~([^~]+)~~/g, (_m, strike: string) => theme.dim(strike));
  out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label: string, href: string) => `${label} ${theme.gray(href)}`);
  return out;
}
