import { isCheck, mergeBlockers, mergeText } from "./blockers";
import { controlled, runIdOf } from "./model";
import type { CiState, Detail, Job, JobTime, PastRun, PullRequest, Run, RunOrigin } from "./model";
import { sorted } from "./sorted";

/** The past runs of a workflow; `null` until they are read, or where the forge has none to give. */
export type HistoryOf = (workflowId: string) => readonly PastRun[] | null;

export const NO_HISTORY: HistoryOf = () => null;

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** `38s`, `11m`, `1h 5m`, `3d`. */
export function span(ms: number): string {
  if (ms < MINUTE) return `${Math.floor(Math.max(ms, 0) / SECOND)}s`;
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)}m`;
  if (ms >= DAY) return `${Math.floor(ms / DAY)}d`;
  const minutes = Math.floor((ms % HOUR) / MINUTE);
  return `${Math.floor(ms / HOUR)}h${minutes === 0 ? "" : ` ${minutes}m`}`;
}

const PENDING: ReadonlySet<CiState> = new Set(["running", "queued"]);

/** Runs or queued: it ends by itself. A manual one waits for someone. */
export const pending = ({ state }: { readonly state: CiState }): boolean => PENDING.has(state);

/** How long a job ran, so far for one still running. */
export const jobMs = ({ startedAt, endedAt }: JobTime, now: number): number =>
  Math.max((endedAt === null ? now : Date.parse(endedAt)) - Date.parse(startedAt), 0);

/** Fewer past runs than this predict nothing. */
const MIN_PAST = 5;

/** When something pending will be done, in ms from now. */
export type TimeLeft =
  /** Half of the past runs were done by `low`, nine in ten by `high`. */
  | { readonly kind: "range"; readonly low: number; readonly high: number }
  /** It already took longer than nine past runs in ten. */
  | { readonly kind: "late" };

/** The value a share `q` of `values` does not exceed; `values` is sorted and not empty. */
const quantile = (values: readonly number[], q: number): number =>
  values[Math.ceil(values.length * q) - 1] ?? 0;

/**
 * When an unfinished run should be done, from the past runs that the same
 * event started; `null` when they are too few to tell.
 */
export function runLeft(run: RunOrigin, past: HistoryOf, now: number): TimeLeft | null {
  // A re-run keeps the first attempt's creation time: nothing says when it started.
  if (!run.firstAttempt) return null;
  const times = (past(run.workflowId) ?? []).flatMap(({ event, ms }) =>
    event === run.event ? [ms] : [],
  );
  if (times.length < MIN_PAST) return null;
  const ordered = sorted(times, (a, b) => a - b);
  const elapsed = now - Date.parse(run.createdAt);
  const high = quantile(ordered, 0.9) - elapsed;
  if (high <= 0) return { kind: "late" };
  return { kind: "range", low: Math.max(quantile(ordered, 0.5) - elapsed, 0), high };
}

/** When all of `runs` should be done; `null` without any, or when one cannot be told. */
function allLeft(runs: readonly RunOrigin[], past: HistoryOf, now: number): TimeLeft | null {
  const lefts = runs.map((run) => runLeft(run, past, now));
  if (lefts.length === 0) return null;
  let low = 0;
  let high = 0;
  let late = false;
  for (const left of lefts) {
    if (left === null) return null;
    if (left.kind === "late") {
      late = true;
      continue;
    }
    low = Math.max(low, left.low);
    high = Math.max(high, left.high);
  }
  return late ? { kind: "late" } : { kind: "range", low, high };
}

/** `in 12m–29m`, `within 29m`, or `later than usual`. */
export function leftText(left: TimeLeft): string {
  if (left.kind === "late") return "later than usual";
  const low = span(left.low);
  const high = span(left.high);
  if (left.low < MINUTE) return `within ${high}`;
  return low === high ? `in ${high}` : `in ${low}–${high}`;
}

/** The jobs of `run` alone, or all of them without one. */
export const runJobs = (jobs: readonly Job[], run: number | null): readonly Job[] =>
  run === null ? jobs : jobs.filter((job) => runIdOf(job) === run);

/** The runs of `detail` with a job still pending, but for those that wait for someone. */
export function pendingRuns({ jobs, runs }: Pick<Detail, "jobs" | "runs">): readonly RunOrigin[] {
  const ids = new Set(jobs.filter(pending).map(runIdOf));
  return runs.filter((run) => run.state !== "manual" && ids.has(run.id));
}

/** What the jobs of a head commit took, on the forge's runners. */
export interface CiStats {
  /** Jobs running now, each on its runner. */
  readonly runners: number;
  /** The longest a run waited for its first runner; `null` when the forge does not say. */
  readonly waitMs: number | null;
  /** The time of every job, added up; `null` when the forge does not say. */
  readonly runnerMs: number | null;
  /** The longest run, from its creation to its last job's end; `null` while one is pending. */
  readonly tookMs: number | null;
  /** When the pending runs should be done. */
  readonly left: TimeLeft | null;
}

const longest = (times: readonly number[]): number | null =>
  times.length === 0 ? null : Math.max(...times);

/** `jobs` may be some of the detail's: only their runs count. */
export function ciStats(
  jobs: readonly Job[],
  runs: readonly RunOrigin[],
  past: HistoryOf,
  now: number,
): CiStats {
  const own = jobs.filter((job) => runIdOf(job) !== null);
  // Another CI's checks, and what only starts another run, use no runner of the forge.
  const onRunners = own.filter(controlled);
  const times = onRunners.flatMap(({ time }) => (time === null ? [] : [time]));
  const waits: number[] = [];
  const took: number[] = [];
  for (const run of runs) {
    if (!run.firstAttempt) continue;
    const members = own.filter((job) => runIdOf(job) === run.id);
    const ran = members.flatMap(({ time }) => (time === null ? [] : [time]));
    const created = Date.parse(run.createdAt);
    // Only the first job: a later one may have waited for another job instead.
    if (ran.length > 0)
      waits.push(Math.max(Math.min(...ran.map((time) => Date.parse(time.startedAt))) - created, 0));
    else if (run.state !== "manual" && members.some(pending))
      waits.push(Math.max(now - created, 0));
    const ends = ran.flatMap(({ endedAt }) => (endedAt === null ? [] : [Date.parse(endedAt)]));
    if (ends.length > 0) took.push(Math.max(...ends) - created);
  }
  return {
    runners: onRunners.filter((job) => job.state === "running").length,
    waitMs: longest(waits),
    runnerMs: times.length === 0 ? null : times.reduce((sum, time) => sum + jobMs(time, now), 0),
    tookMs: own.some(pending) ? null : longest(took),
    left: allLeft(pendingRuns({ jobs: own, runs }), past, now),
  };
}

/** `done in 12m–29m · 6 runners · waited 11m · 48m of runner time`; `null` with nothing to say. */
export function statsText({ runners, waitMs, runnerMs, tookMs, left }: CiStats): string | null {
  const parts = [
    ...(tookMs === null ? [] : [`took ${span(tookMs)}`]),
    ...(left === null ? [] : [`done ${leftText(left)}`]),
    ...(runners === 0 ? [] : [runners === 1 ? "1 runner" : `${runners} runners`]),
    ...(waitMs === null || waitMs < MINUTE ? [] : [`waited ${span(waitMs)}`]),
    ...(runnerMs === null ? [] : [`${span(runnerMs)} of runner time`]),
  ];
  return parts.length === 0 ? null : parts.join(" · ");
}

/** What the CI of `detail` took, or of its run `run` alone; `null` with nothing to say. */
export const ciText = (
  detail: Detail | null,
  run: number | null,
  past: HistoryOf,
  now: number,
): string | null =>
  detail === null ? null : statsText(ciStats(runJobs(detail.jobs, run), detail.runs, past, now));

/**
 * When `pr` can be merged, if only required checks keep it: the end of their
 * runs. A check nothing reported yet may come from any of the pending runs,
 * so all of them count. `null` when something else blocks, or it cannot be told.
 */
export function readyLeft(
  pr: PullRequest,
  detail: Detail | null,
  past: HistoryOf,
  now: number,
): TimeLeft | null {
  if (detail === null) return null;
  const [blocker, ...others] = mergeBlockers(pr, detail);
  if (blocker?.kind !== "checks_running" || others.length > 0) return null;
  const runs = pendingRuns(detail);
  const awaited = new Set<number>();
  for (const name of blocker.names) {
    const reported = detail.jobs.filter((job) => isCheck(name, job.name));
    for (const job of reported.filter(pending)) {
      const id = runIdOf(job);
      // Another CI's check, or a run that waits for someone: nothing says how long it takes.
      if (id === null || !runs.some((run) => run.id === id)) return null;
      awaited.add(id);
    }
    if (reported.length === 0) for (const run of runs) awaited.add(run.id);
  }
  return allLeft(
    runs.filter((run) => awaited.has(run.id)),
    past,
    now,
  );
}

/** What blocks the merge, and when it should be ready if only time does. */
export function mergeStatus(
  pr: PullRequest,
  detail: Detail | null,
  past: HistoryOf,
  now: number,
): string {
  const left = readyLeft(pr, detail, past, now);
  const text = mergeText(pr, detail);
  return left === null ? text : `${text} · ready ${leftText(left)}`;
}

/**
 * How far a pending run is, from 0 to 1, against the time nine in ten past
 * runs took; `null` once it ended, or when that cannot be told.
 */
export function runProgress(run: Run, past: HistoryOf, now: number): number | null {
  const left = pending(run) ? runLeft(run, past, now) : null;
  if (left === null) return null;
  if (left.kind === "late") return 1;
  const elapsed = Math.max(now - Date.parse(run.createdAt), 0);
  return elapsed / (elapsed + left.high);
}

/** How long an ended run took; none when its dates do not say. */
function runMs(run: Run): number[] {
  // It waits for someone, or was re-run: its dates are not its run time.
  if (run.state === "manual" || !run.firstAttempt) return [];
  const took = Date.parse(run.updatedAt) - Date.parse(run.createdAt);
  // GitHub fails a run nobody approved after 30 days: that long, it waited for someone.
  return took < DAY ? [took] : [];
}

/**
 * When the pending ones of `runs` should be done, else how long the longest
 * took; `null` when it cannot be told.
 */
export function runsTime(runs: readonly Run[], past: HistoryOf, now: number): string | null {
  const unfinished = runs.filter(pending);
  if (unfinished.length > 0) {
    const left = allLeft(unfinished, past, now);
    return left === null ? null : `done ${leftText(left)}`;
  }
  const took = longest(runs.flatMap(runMs));
  return took === null ? null : `took ${span(took)}`;
}
