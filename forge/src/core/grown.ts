import { mergeBlockers, someNames } from "./blockers";
import type { Blocker } from "./blockers";
import { byCiRank } from "./model";
import type { CiState, Detail, DiffSize, Job, PullRequest } from "./model";
import { sorted } from "./sorted";
import { ciText, mergeStatus, pending, runJobs } from "./stats";
import type { HistoryOf } from "./stats";
import { REVIEW_TEXT } from "./view";
import type { Row, RunRow } from "./view";

/** How a line reads: `bad` needs you, `wait` needs time. */
export type Tone = "plain" | "muted" | "good" | "wait" | "bad";

export interface GrownLine {
  readonly text: string;
  readonly tone: Tone;
}

/** The jobs in one state: a part of the bar, as wide as its count. */
export interface BarPart {
  readonly state: CiState;
  readonly count: number;
}

/** What a row shows under itself while the pointer rests on it. */
export interface GrownView {
  /** Worst first; empty without jobs, or until they are read. */
  readonly bar: readonly BarPart[];
  /** At most `GROWN_LINES`. */
  readonly lines: readonly GrownLine[];
}

/** Every row grows by as many lines: the list then never slides under the pointer. */
export const GROWN_LINES = 3;

const COUNTED: Readonly<Record<CiState, string>> = {
  failure: "failed",
  canceled: "canceled",
  running: "running",
  queued: "queued",
  manual: "manual",
  success: "passed",
  neutral: "neutral",
  skipped: "skipped",
};

/** How many jobs are in each state, worst first. */
export function barOf(jobs: readonly Job[]): BarPart[] {
  const counts = new Map<CiState, number>();
  for (const { state } of jobs) counts.set(state, (counts.get(state) ?? 0) + 1);
  return sorted([...counts], ([a], [b]) => byCiRank(a, b)).map(([state, count]) => ({
    state,
    count,
  }));
}

/** `1 failed (lint), 6 running, 7 passed`; empty without jobs. */
export function jobCounts(jobs: readonly Job[]): string {
  const failed = jobs.filter((job) => job.state === "failure").map((job) => job.name);
  return barOf(jobs)
    .map(({ state, count }) => {
      const names = state === "failure" ? ` (${someNames(failed)})` : "";
      return `${count} ${COUNTED[state]}${names}`;
    })
    .join(", ");
}

/** `+51 −11, 4 files`. */
export const sizeText = ({ additions, deletions, files }: DiffSize): string =>
  `+${additions} −${deletions}, ${files === 1 ? "1 file" : `${files} files`}`;

const line = (text: string, tone: Tone = "plain"): GrownLine => ({ text, tone });

function noJobs(run: RunRow | null): string {
  if (run === null) return "No checks";
  return pending({ state: run.ci }) ? "No job yet" : "No job ran";
}

/** The checks of `detail`, or of its run `row` alone, and what they took, once there is something to say. */
function ciView(
  detail: Detail | null,
  row: RunRow | null,
  past: HistoryOf,
  now: number,
): { readonly bar: BarPart[]; readonly ci: GrownLine; readonly times: string | null } {
  if (detail === null) return { bar: [], ci: line("Loading…", "muted"), times: null };
  const run = row?.run ?? null;
  const jobs = runJobs(detail.jobs, run);
  if (jobs.length === 0) return { bar: [], ci: line(noJobs(row), "muted"), times: null };
  const failed = jobs.some((job) => job.state === "failure");
  return {
    bar: barOf(jobs),
    ci: line(jobCounts(jobs), failed ? "bad" : "plain"),
    times: ciText(detail, run, past, now),
  };
}

const timesLine = (times: string | null): GrownLine[] => (times === null ? [] : [line(times)]);

/** Nothing is wrong: the PR waits for time, or for someone. */
const WAITS: ReadonlySet<Blocker["kind"]> = new Set([
  "draft",
  "review_required",
  "checks_running",
  "other",
]);

function mergeTone(pr: PullRequest, detail: Detail | null): Tone {
  const blockers = mergeBlockers(pr, detail);
  if (blockers.length > 0) return blockers.every(({ kind }) => WAITS.has(kind)) ? "wait" : "bad";
  return pr.mergeable === "clean" ? "good" : "muted";
}

/** What the row has no room for in a side panel. */
function factsText(pr: PullRequest, detail: Detail | null): string {
  const comments = detail?.discussions.length ?? 0;
  return [
    ...(pr.review === "none" ? [] : [REVIEW_TEXT[pr.review]]),
    ...(pr.size === null ? [] : [sizeText(pr.size)]),
    ...(comments === 0 ? [] : [comments === 1 ? "1 comment" : `${comments} comments`]),
    pr.author,
    `${pr.head.branch} → ${pr.base}`,
  ].join(" · ");
}

/**
 * What `row` grows to show: `pr` is the PR it shows, `null` for another row or
 * once it left the listings; `detail` is `null` until fetched.
 */
export function grownView(
  row: Row,
  pr: PullRequest | null,
  detail: Detail | null,
  past: HistoryOf,
  now: number,
): GrownView | null {
  switch (row.kind) {
    case "pr": {
      if (pr === null) return null;
      const { bar, ci, times } = ciView(detail, null, past, now);
      const checks = times === null ? ci : { ...ci, text: `${ci.text} · ${times}` };
      const restack = row.restack === null ? "" : ` · restack: ${row.restack}`;
      const merge = `Merge: ${mergeStatus(pr, detail, past, now)}${restack}`;
      return {
        bar,
        lines: [line(merge, mergeTone(pr, detail)), checks, line(factsText(pr, detail), "muted")],
      };
    }
    case "branch": {
      const { bar, ci, times } = ciView(detail, null, past, now);
      return { bar, lines: [ci, ...timesLine(times), line(row.repo, "muted")] };
    }
    case "run": {
      const { bar, ci, times } = ciView(detail, row, past, now);
      const from = line(`${row.event.replaceAll("_", " ")} · ${row.repo}`, "muted");
      return { bar, lines: [ci, ...timesLine(times), from] };
    }
    case "inbox":
      return {
        bar: [],
        lines: [line(row.reason.replaceAll("_", " ")), line(row.repo, "muted")],
      };
    default:
      row satisfies never;
      throw new Error("unknown row");
  }
}
