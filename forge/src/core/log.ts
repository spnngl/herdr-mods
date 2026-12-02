import type { LogResult } from "./model";
import type { EntryState } from "./store";
import { describeError } from "./view";

/** Lines of a job log the detail shows: the end, where a failure usually is. */
export const LOG_LINES = 300;

export type LogTone = "error" | "warning" | "group" | "plain";

export interface LogLine {
  readonly text: string;
  readonly tone: LogTone;
}

// ESC [ parameters, intermediates, final byte: colors, cursor moves, erases.
// oxlint-disable-next-line no-control-regex -- matching ESC is the point.
const ANSI = /\u001B\[[0-?]*[ -/]*[@-~]/g;
/** GitHub Actions stamps each line: `2026-11-20T06:38:42.4300812Z `. */
const TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/;
/** GitHub Actions workflow commands that mark a line, and the tone each gives it. */
const MARKS: readonly (readonly [string, LogTone])[] = [
  ["##[error]", "error"],
  ["##[warning]", "warning"],
  ["##[group]", "group"],
];

function toLine(raw: string): LogLine | null {
  const text = raw.replace(ANSI, "").replace(TIMESTAMP, "").trimEnd();
  if (text === "##[endgroup]") return null;
  for (const [mark, tone] of MARKS) {
    if (text.startsWith(mark)) return { text: text.slice(mark.length), tone };
  }
  return { text, tone: "plain" };
}

/**
 * Cuts a log read to the raw lines `logLines` can need, once, when it
 * arrives: a log runs to megabytes, and a render that works through it is
 * interrupted.
 */
export function keepTail(result: LogResult, max: number = LOG_LINES): LogResult {
  if (result.kind !== "text") return result;
  // Twice the lines shown: group ends and trailing blank lines are dropped.
  const lines = result.text.split("\n");
  return lines.length <= 2 * max
    ? result
    : { kind: "text", text: lines.slice(-2 * max).join("\n") };
}

/** The last `max` lines of a log, without colors, timestamps or group ends. */
export function logLines(text: string, max: number = LOG_LINES): LogLine[] {
  const lines = text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .flatMap((raw) => {
      const line = toLine(raw);
      return line === null ? [] : [line];
    });
  while (lines.at(-1)?.text === "") lines.pop();
  return lines.slice(-max);
}

/** The log pane of a job. */
export type LogView =
  | { readonly kind: "loading" }
  | { readonly kind: "text"; readonly lines: readonly LogLine[]; readonly copy: string }
  | { readonly kind: "browser"; readonly url: string; readonly message: string | null };

export function logView(state: EntryState<LogResult, never>): LogView {
  if (state.status !== "ok") return { kind: "loading" };
  const result = state.value;
  if (result.kind === "browser")
    return {
      kind: "browser",
      url: result.url,
      message: result.error === null ? null : describeError(result.error),
    };
  const lines = logLines(result.text);
  return { kind: "text", lines, copy: lines.map((line) => line.text).join("\n") };
}
