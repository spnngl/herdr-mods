import type { Job, LogResult } from "./model";
import type { EntryState } from "./store";
import { describeError } from "./view";

/** Lines of a job log the detail shows: the end, where a failure usually is. */
export const LOG_LINES = 300;

/** A running job's open log is read again this often. */
export const LIVE_LOG_MS = 15_000;

/** A job still writing its log: `queued` or `running`. */
export const writing = (job: Pick<Job, "state">): boolean =>
  job.state === "running" || job.state === "queued";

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
/**
 * A GitLab runner stamps each line with its time and stream,
 * `2026-12-02T21:13:03.641558Z 00O `, and `+` instead of the space when the
 * line goes on from the one before.
 */
const RUNNER_STAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z [0-9a-f]{2}[EO]([ +])/;
/** GitLab folds a log in sections: `section_start:<time>:<name>[options]\r`, then its header. */
const SECTION = /^section_(start|end):\d+:[^\r]*\r/;
/** GitHub Actions workflow commands that mark a line, and the tone each gives it. */
const MARKS: readonly (readonly [string, LogTone])[] = [
  ["##[error]", "error"],
  ["##[warning]", "warning"],
  ["##[group]", "group"],
];

/** The raw lines, a GitLab runner's continued lines joined to the line they go on. */
function rawLines(text: string): string[] {
  const lines: string[] = [];
  for (const raw of text.replace(/^\uFEFF/, "").split("\n")) {
    const stamp = RUNNER_STAMP.exec(raw);
    const rest = stamp === null ? raw : raw.slice(stamp[0].length);
    if (stamp?.[1] === "+" && lines.length > 0) lines[lines.length - 1] += rest;
    else lines.push(rest);
  }
  return lines;
}

/** What a terminal shows of a line that returns to its start: the last thing written. */
function shown(text: string): string {
  const parts = text.split("\r");
  for (let i = parts.length - 1; i > 0; i -= 1) {
    const part = parts[i];
    if (part !== undefined && part.trim() !== "") return part;
  }
  return parts[0] ?? "";
}

function toLine(raw: string): LogLine | null {
  let text = raw.replace(ANSI, "").replace(TIMESTAMP, "");
  const section = SECTION.exec(text);
  if (section !== null) text = text.slice(section[0].length);
  text = shown(text).trimEnd();
  if (section !== null)
    return section[1] === "start" && text !== "" ? { text, tone: "group" } : null;
  if (text === "##[endgroup]") return null;
  for (const [mark, tone] of MARKS) {
    if (text.startsWith(mark)) return { text: text.slice(mark.length), tone };
  }
  if (text.startsWith("ERROR:")) return { text, tone: "error" };
  if (text.startsWith("WARNING:")) return { text, tone: "warning" };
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
  const lines = rawLines(text).flatMap((raw) => {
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
