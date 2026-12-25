import { rollupCi, runIdOf } from "./model";
import type { CiState, Detail, Job, PullRequest } from "./model";

/** Something that keeps a PR from being merged. */
export type Blocker =
  | { readonly kind: "conflicts" }
  | { readonly kind: "checks_failed"; readonly names: readonly string[] }
  /** A required check waits for someone to approve or start it. */
  | { readonly kind: "checks_manual"; readonly names: readonly string[] }
  | { readonly kind: "changes_requested" }
  | { readonly kind: "draft" }
  | { readonly kind: "review_required" }
  | { readonly kind: "threads"; readonly count: number }
  /** Required checks that nothing will report: no job is left to run. */
  | { readonly kind: "checks_missing"; readonly names: readonly string[] }
  | { readonly kind: "behind"; readonly base: string }
  | { readonly kind: "checks_running"; readonly names: readonly string[] }
  /** Blocked, by nothing forge knows of. `rules`: whether it read the branch's rules. */
  | { readonly kind: "other"; readonly rules: boolean };

type RequiredState = "passed" | "failed" | "manual" | "running" | "missing";

const REQUIRED_STATE: Readonly<Record<CiState, RequiredState>> = {
  success: "passed",
  neutral: "passed",
  skipped: "passed",
  failure: "failed",
  canceled: "failed",
  manual: "manual",
  running: "running",
  queued: "running",
};

const pending = (job: Job): boolean => REQUIRED_STATE[job.state] === "running";

/** GitHub cuts the long names in a branch's rules, and ends them with dots. */
const CUT = "...";

/** Whether the job `name` reports the check a branch's rules call `required`. */
export const isCheck = (required: string, name: string): boolean =>
  required.endsWith(CUT) ? name.startsWith(required.slice(0, -CUT.length)) : name === required;

/** Each required check and where it is. Of a run that must pass, only what its jobs say counts. */
function requiredChecks(
  required: number | readonly string[],
  jobs: readonly Job[],
): { readonly name: string; readonly state: RequiredState }[] {
  if (typeof required === "number")
    return (
      jobs
        .filter((job) => runIdOf(job) === required)
        .map((job) => ({ name: job.name, state: REQUIRED_STATE[job.state] }))
        // A manual job may be optional: the pipeline can pass without it.
        .filter(({ state }) => state !== "manual")
    );
  // A check a job creates at the end is not reported while others run.
  const unreported = jobs.some(pending) ? "running" : "missing";
  return required.map((name) => {
    const state = rollupCi(jobs.filter((job) => isCheck(name, job.name)).map((job) => job.state));
    return { name, state: state === null ? unreported : REQUIRED_STATE[state] };
  });
}

/**
 * Why `pr` cannot be merged, what needs you first; empty when it can, or
 * while the forge has not said. `detail` is `null` until it is fetched.
 */
export function mergeBlockers(pr: PullRequest, detail: Detail | null): Blocker[] {
  if (pr.mergeable === "clean" || pr.mergeable === "unknown")
    return pr.draft ? [{ kind: "draft" }] : [];
  const rules = detail?.rules ?? null;
  const checks = requiredChecks(rules?.checks ?? [], detail?.jobs ?? []);
  const named = (state: RequiredState): string[] =>
    checks.filter((check) => check.state === state).map((check) => check.name);
  const failed = named("failed");
  const manual = named("manual");
  const missing = named("missing");
  const running = named("running");
  const open =
    rules?.threads === true
      ? (detail?.discussions ?? []).filter((item) => item.kind === "thread" && !item.resolved)
      : [];

  const found: Blocker[] = [];
  if (pr.mergeable === "conflicts") found.push({ kind: "conflicts" });
  if (failed.length > 0) found.push({ kind: "checks_failed", names: failed });
  if (manual.length > 0) found.push({ kind: "checks_manual", names: manual });
  if (pr.review === "changes_requested") found.push({ kind: "changes_requested" });
  if (pr.draft) found.push({ kind: "draft" });
  if (pr.review === "required") found.push({ kind: "review_required" });
  if (open.length > 0) found.push({ kind: "threads", count: open.length });
  if (missing.length > 0) found.push({ kind: "checks_missing", names: missing });
  if (pr.mergeable === "behind") found.push({ kind: "behind", base: pr.base });
  if (running.length > 0) found.push({ kind: "checks_running", names: running });
  return found.length === 0 ? [{ kind: "other", rules: rules !== null }] : found;
}

/** Names shown before the rest is counted. */
const NAMES = 3;

/** `a, b, c +2`. */
export const someNames = (names: readonly string[]): string =>
  names.length <= NAMES
    ? names.join(", ")
    : `${names.slice(0, NAMES).join(", ")} +${names.length - NAMES}`;

export function blockerText(blocker: Blocker): string {
  switch (blocker.kind) {
    case "conflicts":
      return "conflicts";
    case "checks_failed":
      return `failed: ${someNames(blocker.names)}`;
    case "checks_manual":
      return `needs a go: ${someNames(blocker.names)}`;
    case "changes_requested":
      return "changes requested";
    case "draft":
      return "draft";
    case "review_required":
      return "needs a review";
    case "threads":
      return blocker.count === 1 ? "1 open thread" : `${blocker.count} open threads`;
    case "checks_missing":
      return `did not run: ${someNames(blocker.names)}`;
    case "behind":
      return `behind ${blocker.base}`;
    case "checks_running":
      return `waiting for ${someNames(blocker.names)}`;
    case "other":
      return blocker.rules ? "blocked by another rule" : "blocked";
    default:
      blocker satisfies never;
      throw new Error("unknown blocker");
  }
}

/** One line on whether `pr` can be merged. */
export function mergeText(pr: PullRequest, detail: Detail | null): string {
  const blockers = mergeBlockers(pr, detail);
  if (blockers.length > 0) return blockers.map(blockerText).join(" · ");
  return pr.mergeable === "clean" ? "ready" : "unknown";
}
