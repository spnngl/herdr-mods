import { mergeBlockers, mergeText, someNames } from "./blockers";
import type { Blocker } from "./blockers";
import { runJobs } from "./detail";
import { byCiRank } from "./model";
import type { CiState, Detail, DiffSize, Job, PullRequest } from "./model";
import { sorted } from "./sorted";
import { REVIEW_TEXT } from "./view";
import type { Row } from "./view";

/** How a line of the card reads: `bad` needs you, `wait` needs time. */
export type Tone = "plain" | "muted" | "good" | "wait" | "bad";

export interface CardLine {
  readonly text: string;
  readonly tone: Tone;
}

/** What resting the pointer on a row shows. */
export interface CardView {
  readonly ref: string;
  /** Whole: the row cuts it. */
  readonly title: string;
  readonly lines: readonly CardLine[];
}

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

/** `1 failed, 6 running, 7 passed`, worst first; `null` without jobs. */
export function jobCounts(jobs: readonly Job[]): string | null {
  const counts = new Map<CiState, number>();
  for (const { state } of jobs) counts.set(state, (counts.get(state) ?? 0) + 1);
  if (counts.size === 0) return null;
  return sorted([...counts], ([a], [b]) => byCiRank(a, b))
    .map(([state, count]) => `${count} ${COUNTED[state]}`)
    .join(", ");
}

/** `+51 −11, 4 files`. */
export const sizeText = ({ additions, deletions, files }: DiffSize): string =>
  `+${additions} −${deletions}, ${files === 1 ? "1 file" : `${files} files`}`;

const line = (text: string, tone: Tone = "plain"): CardLine => ({ text, tone });

const LOADING = line("Loading…", "muted");

function ciLines(jobs: readonly Job[], none = "No checks"): CardLine[] {
  const counts = jobCounts(jobs);
  if (counts === null) return [line(none, "muted")];
  const failing = jobs.filter((job) => job.state === "failure").map((job) => job.name);
  return [
    line(`CI: ${counts}`),
    ...(failing.length === 0 ? [] : [line(`Failing: ${someNames(failing)}`, "bad")]),
  ];
}

/** Nothing is wrong: the PR waits for time, or for someone. */
const WAITS: ReadonlySet<Blocker["kind"]> = new Set([
  "draft",
  "review_required",
  "checks_running",
  "other",
]);

function mergeLine(pr: PullRequest, detail: Detail | null): CardLine {
  const blockers = mergeBlockers(pr, detail);
  const text = `Merge: ${mergeText(pr, detail)}`;
  if (blockers.length > 0)
    return line(text, blockers.every(({ kind }) => WAITS.has(kind)) ? "wait" : "bad");
  return line(text, pr.mergeable === "clean" ? "good" : "muted");
}

function prLines(pr: PullRequest, detail: Detail | null, restack: string | null): CardLine[] {
  const comments = detail?.discussions.length ?? 0;
  const facts = [
    ...(pr.review === "none" ? [] : [REVIEW_TEXT[pr.review]]),
    ...(detail === null || detail.size === null ? [] : [sizeText(detail.size)]),
    ...(comments === 0 ? [] : [comments === 1 ? "1 comment" : `${comments} comments`]),
  ];
  return [
    line(`${pr.head.branch} → ${pr.base}`, "muted"),
    mergeLine(pr, detail),
    ...(facts.length === 0 ? [] : [line(facts.join(" · "))]),
    ...(detail === null ? [LOADING] : ciLines(detail.jobs)),
    ...(restack === null ? [] : [line(`Restack: ${restack}`, "wait")]),
  ];
}

/**
 * The card of `row`: `pr` is the PR it shows, `null` for another row or once
 * it left the listings; `detail` is `null` until fetched.
 */
export function cardView(row: Row, pr: PullRequest | null, detail: Detail | null): CardView | null {
  switch (row.kind) {
    case "pr":
      return pr === null
        ? null
        : {
            ref: `${row.repo}${row.numberLabel}`,
            title: row.title,
            lines: prLines(pr, detail, row.restack),
          };
    case "branch":
      return {
        ref: row.repo,
        title: row.branch,
        lines: detail === null ? [LOADING] : ciLines(detail.jobs),
      };
    case "run":
      return {
        ref: row.repo,
        title: row.subject,
        lines: [
          line(`${row.workflow} · ${row.event.replaceAll("_", " ")}`, "muted"),
          ...(detail === null ? [LOADING] : ciLines(runJobs(detail.jobs, row.run), "No job ran")),
        ],
      };
    case "inbox":
      return {
        ref: row.repo,
        title: row.title,
        lines: [line(row.reason.replaceAll("_", " "), "muted")],
      };
    default:
      row satisfies never;
      throw new Error("unknown row");
  }
}
