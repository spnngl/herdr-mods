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

// ESC [ parameters, intermediates, final byte: colors, cursor moves, erases;
// and ESC ] ... BEL or ESC \: links and window titles.
// oxlint-disable-next-line no-control-regex -- matching ESC is the point.
const ANSI = /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\))/g;
/** GitHub Actions stamps each line: `2026-11-20T06:38:42.4300812Z `. */
const TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/;
/**
 * A GitLab runner stamps each line with its time and stream,
 * `2026-12-02T21:13:03.641558Z 00O `, and `+` instead of the space when the
 * line goes on from the one before.
 */
const RUNNER_STAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z [0-9a-f]{2}[EO]([ +])/;
/**
 * GitLab folds a log in sections: `section_start:<time>:<name>[options]\r`,
 * then its header. One section may end where the next starts: the last
 * marker counts.
 */
const SECTION = /^(?:section_(?:start|end):\d+:[^\r]*\r)*section_(start|end):\d+:[^\r]*\r/;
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
const shown = (text: string): string =>
  text
    .split("\r")
    .filter((part) => part.trim() !== "")
    .at(-1) ?? "";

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

/** The most of a log kept, in characters: progress bars write megabytes on one line. */
export const LOG_CHARS = 256 * 1024;

/**
 * Cuts a log read to the raw lines `logLines` can need, once, when it
 * arrives: a log runs to megabytes, and a render that works through it is
 * interrupted.
 */
export function keepTail(result: LogResult, max: number = LOG_LINES): LogResult {
  if (result.kind !== "text") return result;
  const { text } = result;
  // Twice the lines shown: group ends and trailing blank lines are dropped.
  // The line break before the kept lines, found from the end without splitting megabytes.
  let at = text.length;
  for (let n = 0; n < 2 * max && at >= 0; n++) at = at === 0 ? -1 : text.lastIndexOf("\n", at - 1);
  const start = Math.max(at + 1, text.length - LOG_CHARS);
  return start === 0 ? result : { kind: "text", text: text.slice(start) };
}

/** The last `max` lines of a log, without colors, timestamps or group ends. */
/** A shown line is cut here: a minified bundle on one line would be laid out every frame. */
export const LINE_CHARS = 2000;

export function logLines(text: string, max: number = LOG_LINES): LogLine[] {
  const lines = rawLines(text).flatMap((raw) => {
    const line = toLine(raw);
    if (line === null) return [];
    return line.text.length > LINE_CHARS
      ? [{ ...line, text: `${line.text.slice(0, LINE_CHARS)}…` }]
      : [line];
  });
  while (lines.at(-1)?.text === "") lines.pop();
  return lines.slice(-max);
}

/** The log pane of a job. */
export type LogView =
  | { readonly kind: "loading" }
  | { readonly kind: "text"; readonly lines: readonly LogLine[]; readonly copy: string }
  | { readonly kind: "browser"; readonly url: string; readonly message: string | null };

/** Views already made, by the result they show: a render must not parse a log again. */
const views = new WeakMap<LogResult, LogView>();

export function logView(state: EntryState<LogResult, never>): LogView {
  if (state.status !== "ok") return { kind: "loading" };
  const result = state.value;
  const known = views.get(result);
  if (known !== undefined) return known;
  const view = makeView(result);
  views.set(result, view);
  return view;
}

function makeView(result: LogResult): LogView {
  if (result.kind === "browser")
    return {
      kind: "browser",
      url: result.url,
      message: result.error === null ? null : describeError(result.error),
    };
  const lines = logLines(result.text);
  return { kind: "text", lines, copy: lines.map((line) => line.text).join("\n") };
}
