import { mergeBlockers, someNames } from "./blockers";
import type { Blocker } from "./blockers";
import { byJobRank } from "./model";
import type { CiState, Detail, DiffSize, Job, PullRequest } from "./model";
import { sorted } from "./sorted";
import { ciText, mergeStatus, runJobs } from "./stats";
import type { HistoryOf } from "./stats";
import { REVIEW_TEXT } from "./view";
import type { Row, WorkflowView } from "./view";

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

/** A workflow of a grown CI row, and its failed jobs by name once they are read. */
export type GrownWorkflow = WorkflowView & { readonly failed: string | null };

/** What a row shows under itself while the pointer rests on it. */
export type GrownView =
  | {
      readonly kind: "checks";
      /** Worst first; empty without jobs, or until they are read. */
      readonly bar: readonly BarPart[];
      /** At most `GROWN_LINES`. */
      readonly lines: readonly GrownLine[];
    }
  | {
      readonly kind: "workflows";
      /** Worst first; at most `GROWN_WORKFLOWS`, the line of the others included. */
      readonly workflows: readonly GrownWorkflow[];
      /** `4 passed: rapx, deep, trivy-fs +1`; `null` when all are above. */
      readonly others: string | null;
      /** What blocks the merge; `null` for a branch. */
      readonly merge: GrownLine | null;
    };

/** Every row of a list grows by as many lines: it then never slides under the pointer. */
export const GROWN_LINES = 3;
export const GROWN_WORKFLOWS = 4;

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

/** How many jobs, or workflows, are in each state, worst first. */
export function barOf(items: readonly { readonly state: CiState }[]): BarPart[] {
  const counts = new Map<CiState, number>();
  for (const { state } of items) counts.set(state, (counts.get(state) ?? 0) + 1);
  return sorted([...counts], ([a], [b]) => byJobRank(a, b)).map(([state, count]) => ({
    state,
    count,
  }));
}

/** `1 failed (lint), 6 running, 7 passed`, naming `failed` if any; empty without items. */
export const countsText = (
  items: readonly { readonly state: CiState }[],
  failed: readonly string[] = [],
): string =>
  barOf(items)
    .map(({ state, count }) => {
      const names = state === "failure" && failed.length > 0 ? ` (${someNames(failed)})` : "";
      return `${count} ${COUNTED[state]}${names}`;
    })
    .join(", ");

const failedNames = (jobs: readonly Job[]): string[] =>
  jobs.filter((job) => job.state === "failure").map((job) => job.name);

/** `+51 −11, 4 files`. */
export const sizeText = ({ additions, deletions, files }: DiffSize): string =>
  `+${additions} −${deletions}, ${files === 1 ? "1 file" : `${files} files`}`;

const line = (text: string, tone: Tone = "plain"): GrownLine => ({ text, tone });

/** The checks of `detail`, and what they took, once there is something to say. */
function ciView(
  detail: Detail | null,
  past: HistoryOf,
  now: number,
): { readonly bar: BarPart[]; readonly ci: GrownLine; readonly times: string | null } {
  if (detail === null) return { bar: [], ci: line("Loading…", "muted"), times: null };
  const { jobs } = detail;
  if (jobs.length === 0) return { bar: [], ci: line("No checks", "muted"), times: null };
  const failed = failedNames(jobs);
  return {
    bar: barOf(jobs),
    ci: line(countsText(jobs, failed), failed.length > 0 ? "bad" : "plain"),
    times: ciText(detail, null, past, now),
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

/** What blocks the merge, and why `pr` needs a restack, if it does. */
function mergeLine(
  pr: PullRequest,
  detail: Detail | null,
  restack: string | null,
  past: HistoryOf,
  now: number,
): GrownLine {
  const why = restack === null ? "" : ` · restack: ${restack}`;
  return line(`Merge: ${mergeStatus(pr, detail, past, now)}${why}`, mergeTone(pr, detail));
}

/** `workflow`'s failed jobs by name; `null` without any, or until they are read. */
function failedIn(workflow: WorkflowView, detail: Detail | null): string | null {
  const names = failedNames(runJobs(detail?.jobs ?? [], workflow.run));
  return names.length === 0 ? null : someNames(names);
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
      const { bar, ci, times } = ciView(detail, past, now);
      const checks = times === null ? ci : { ...ci, text: `${ci.text} · ${times}` };
      const merge = mergeLine(pr, detail, row.restack, past, now);
      return { kind: "checks", bar, lines: [merge, checks, line(factsText(pr, detail), "muted")] };
    }
    case "branch": {
      const { bar, ci, times } = ciView(detail, past, now);
      const lines = [ci, ...timesLine(times), line(row.repo, "muted")];
      return { kind: "checks", bar, lines };
    }
    case "ci": {
      const all = row.workflows;
      const shown = all.slice(0, all.length > GROWN_WORKFLOWS ? GROWN_WORKFLOWS - 1 : all.length);
      const others = all.slice(shown.length);
      const names = someNames(others.map((workflow) => workflow.name));
      return {
        kind: "workflows",
        workflows: shown.map((one) => ({ ...one, failed: failedIn(one, detail) })),
        others: others.length === 0 ? null : `${countsText(others)}: ${names}`,
        merge: pr === null ? null : mergeLine(pr, detail, null, past, now),
      };
    }
    case "inbox":
      return {
        kind: "checks",
        bar: [],
        lines: [line(row.reason.replaceAll("_", " ")), line(row.repo, "muted")],
      };
    default:
      row satisfies never;
      throw new Error("unknown row");
  }
}
