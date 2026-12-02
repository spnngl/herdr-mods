import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { LOG_LINES, keepTail, logLines, logView } from "../src/core/log";
import type { ForgeError, LogResult } from "../src/core/model";

const ESC = "\u001B";

describe("logLines", () => {
  test("drops colors, timestamps, the byte order mark and group ends", () => {
    const text = [
      "\uFEFF2026-11-20T06:38:42.4300812Z ##[group]Run build",
      `2026-11-20T06:38:42Z ${ESC}[1;31mred${ESC}[0m text   `,
      "2026-11-20T06:38:43.1Z ##[endgroup]",
      "##[warning]careful",
      "##[error]Process completed with exit code 1.",
      "plain ##[error] in the middle",
      "",
      "",
    ].join("\r\n");
    expect(logLines(text)).toEqual([
      { text: "Run build", tone: "group" },
      { text: "red text", tone: "plain" },
      { text: "careful", tone: "warning" },
      { text: "Process completed with exit code 1.", tone: "error" },
      { text: "plain ##[error] in the middle", tone: "plain" },
    ]);
  });

  test("keeps the last lines", () => {
    const text = Array.from({ length: 10 }, (_, i) => `line ${i}`).join("\n");
    expect(logLines(text, 3).map((line) => line.text)).toEqual(["line 7", "line 8", "line 9"]);
    expect(logLines("a\nb")).toHaveLength(2);
  });

  test("keeps blank lines inside the log", () => {
    expect(logLines("a\n\nb\n").map((line) => line.text)).toEqual(["a", "", "b"]);
    expect(logLines("a\n2026-11-20T06:38:42Z\nb").map((line) => line.text)).toEqual(["a", "", "b"]);
  });

  test("drops only a leading timestamp and byte order mark", () => {
    expect(logLines("x\n\uFEFFdate 2026-11-20T06:38:42Z done").map((line) => line.text)).toEqual([
      "x",
      "\uFEFFdate 2026-11-20T06:38:42Z done",
    ]);
  });

  test("never returns more than asked, nor a trailing blank line", () => {
    fc.assert(
      fc.property(fc.string(), fc.integer({ min: 1, max: 20 }), (text, max) => {
        const lines = logLines(text, max);
        expect(lines.length).toBeLessThanOrEqual(max);
        expect(lines.at(-1)?.text).not.toBe("");
        for (const line of lines) expect(line.text).not.toContain(ESC + "[");
      }),
    );
  });
});

const text = (lines: number): LogResult => ({
  kind: "text",
  text: Array.from({ length: lines }, (_, i) => `line ${i}`).join("\n"),
});

describe("keepTail", () => {
  test("keeps twice the lines shown, from the end", () => {
    const kept = keepTail(text(10), 3);
    expect(kept).toEqual({ kind: "text", text: "line 4\nline 5\nline 6\nline 7\nline 8\nline 9" });
  });

  test("leaves a short log and a browser answer as they are", () => {
    const short = text(6);
    expect(keepTail(short, 3)).toBe(short);
    const browser: LogResult = { kind: "browser", url: "https://ci", error: null };
    expect(keepTail(browser)).toBe(browser);
  });

  test("shows the same lines as the whole log", () => {
    const line = fc.oneof(fc.constantFrom("", "##[endgroup]", "##[error]x"), fc.string());
    fc.assert(
      fc.property(
        fc.array(line, { maxLength: 40 }),
        fc.integer({ min: 1, max: 10 }),
        (lines, max) => {
          // Only while at most half the kept lines are dropped ones, as in real logs.
          const dropped = lines
            .slice(-2 * max)
            .filter((one) => one === "" || one === "##[endgroup]");
          fc.pre(dropped.length * 2 <= Math.min(lines.length, 2 * max));
          const whole = lines.join("\n");
          const kept = keepTail({ kind: "text", text: whole }, max);
          if (kept.kind !== "text") throw new Error("not text");
          expect(logLines(kept.text, max)).toEqual(logLines(whole, max));
        },
      ),
    );
  });

  test("defaults to the lines the pane shows", () => {
    const kept = keepTail(text(3 * LOG_LINES));
    expect(kept.kind === "text" && kept.text.split("\n")).toHaveLength(2 * LOG_LINES);
  });
});

const browser = (error: ForgeError | null) =>
  logView({
    status: "ok",
    value: { kind: "browser", url: "https://ci", error },
    at: 0,
    signature: "",
  });

describe("logView", () => {
  test("waits for the log", () => {
    expect(logView({ status: "loading" })).toEqual({ kind: "loading" });
  });

  test("shows the lines, and copies them as shown", () => {
    const view = logView({
      status: "ok",
      value: { kind: "text", text: "##[error]boom\nnext" },
      at: 0,
      signature: "",
    });
    expect(view).toEqual({
      kind: "text",
      lines: [
        { text: "boom", tone: "error" },
        { text: "next", tone: "plain" },
      ],
      copy: "boom\nnext",
    });
  });

  test("sends the browser, saying why when a read failed", () => {
    expect(browser(null)).toEqual({ kind: "browser", url: "https://ci", message: null });
    expect(browser({ kind: "http", status: 410, message: "gone" })).toEqual({
      kind: "browser",
      url: "https://ci",
      message: "HTTP 410: gone",
    });
  });
});
