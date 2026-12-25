import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import type {
  CiState,
  Detail,
  Job,
  JobTime,
  PastRun,
  PullRequest,
  Run,
  RunOrigin,
} from "../src/core/model";
import {
  NO_HISTORY,
  ciStats,
  ciText,
  jobMs,
  leftText,
  mergeStatus,
  pending,
  pendingRuns,
  readyLeft,
  runJobs,
  runLeft,
  runProgress,
  runsTime,
  span,
  statsText,
} from "../src/core/stats";
import type { CiStats, HistoryOf, TimeLeft } from "../src/core/stats";
import { NOW, REPO, pr } from "./rows";

const MIN = 60_000;
/** `minutes` before now. */
const ago = (minutes: number): string => new Date(NOW - minutes * MIN).toISOString();

const origin = (id: number, minutes: number, fields: Partial<RunOrigin> = {}): RunOrigin => ({
  id,
  workflowId: `W${id}`,
  event: "push",
  createdAt: ago(minutes),
  firstAttempt: true,
  state: "success",
  url: "u",
  ...fields,
});

const job = (name: string, runId: number | null, state: CiState, time: JobTime | null): Job => ({
  id: name,
  name,
  group: null,
  stage: null,
  state,
  url: "u",
  control:
    runId === null
      ? { kind: "external" }
      : { kind: "run", repo: REPO, runId, jobId: 1, playable: false },
  time,
});

const ran = (from: number, to: number | null): JobTime => ({
  startedAt: ago(from),
  endedAt: to === null ? null : ago(to),
});

const detail = (fields: Partial<Detail>): Detail => ({
  body: null,
  discussions: [],
  jobs: [],
  runs: [],
  rules: { checks: ["ci"], threads: false },
  changes: [],
  ...fields,
});

const minutes = (...times: number[]): PastRun[] =>
  times.map((time) => ({ event: "push", ms: time * MIN }));
/** Half of these take 5 min or less, nine in ten 9 min or less. */
const TEN = minutes(10, 1, 9, 2, 8, 3, 7, 4, 6, 5);
const past =
  (byWorkflow: Readonly<Record<string, readonly PastRun[]>>): HistoryOf =>
  (id) =>
    byWorkflow[id] ?? null;
const range = (low: number, high: number): TimeLeft => ({
  kind: "range",
  low: low * MIN,
  high: high * MIN,
});

test.each([
  [-5, "0s"],
  [59_999, "59s"],
  [MIN, "1m"],
  [60 * MIN - 1, "59m"],
  [60 * MIN, "1h"],
  [65 * MIN, "1h 5m"],
  [24 * 60 * MIN - 1, "23h 59m"],
  [24 * 60 * MIN, "1d"],
  [75 * 60 * MIN, "3d"],
])("span(%p) is %p", (ms, text) => {
  expect(span(ms)).toBe(text);
});

test("only running and queued end by themselves", () => {
  const states: CiState[] = ["running", "queued", "manual", "success", "failure", "canceled"];
  expect(states.filter((state) => pending({ state }))).toEqual(["running", "queued"]);
});

test("a job's time runs until it ends, and is never negative", () => {
  expect(jobMs(ran(5, 2), NOW)).toBe(3 * MIN);
  expect(jobMs(ran(5, null), NOW)).toBe(5 * MIN);
  expect(jobMs(ran(2, 5), NOW)).toBe(0);
});

describe("runLeft", () => {
  test("is a range from half of the past runs to nine in ten", () => {
    const history = past({ W1: TEN });
    expect(runLeft(origin(1, 0), history, NOW)).toEqual(range(5, 9));
    expect(runLeft(origin(1, 2), history, NOW)).toEqual(range(3, 7));
    expect(runLeft(origin(1, 6), history, NOW)).toEqual(range(0, 3));
    expect(runLeft(origin(1, 9), history, NOW)).toEqual({ kind: "late" });
  });

  test("needs five past runs of the same event", () => {
    const four = minutes(1, 2, 3, 4);
    const other = { event: "schedule", ms: 90 * MIN };
    expect(runLeft(origin(1, 0), past({ W1: [...four, other] }), NOW)).toBeNull();
    const five = [...four, other, ...minutes(5)];
    expect(runLeft(origin(1, 0), past({ W1: five }), NOW)).toEqual(range(3, 5));
  });

  test("says nothing of a re-run, nor without past runs", () => {
    const again = origin(1, 0, { firstAttempt: false });
    expect(runLeft(again, past({ W1: TEN }), NOW)).toBeNull();
    expect(runLeft(origin(1, 0), NO_HISTORY, NOW)).toBeNull();
  });

  test("never gives a range that is over or upside down", () => {
    fc.assert(
      fc.property(
        fc.array(fc.nat(200), { minLength: 5 }),
        fc.integer({ min: -5, max: 300 }),
        (times, elapsed) => {
          const left = runLeft(origin(1, elapsed), past({ W1: minutes(...times) }), NOW);
          if (left === null) throw new Error("enough runs to tell");
          if (left.kind === "late") return;
          expect(left.low).toBeGreaterThanOrEqual(0);
          expect(left.high).toBeGreaterThan(0);
          expect(left.high).toBeGreaterThanOrEqual(left.low);
        },
      ),
    );
  });
});

test.each([
  [{ kind: "late" }, "later than usual"],
  [{ kind: "range", low: 12 * MIN, high: 29 * MIN }, "in 12m–29m"],
  [{ kind: "range", low: 12 * MIN, high: 12.5 * MIN }, "in 12m"],
  [{ kind: "range", low: MIN - 1, high: 29 * MIN }, "within 29m"],
  [{ kind: "range", low: MIN, high: 29 * MIN }, "in 1m–29m"],
] as const)("leftText(%j) is %p", (left, text) => {
  expect(leftText(left)).toBe(text);
});

test("picks a run's jobs, and the runs still pending", () => {
  const jobs = [
    job("a", 1, "success", null),
    job("b", 2, "queued", null),
    job("c", null, "running", null),
    job("d", 3, "manual", null),
  ];
  expect(runJobs(jobs, null)).toBe(jobs);
  expect(runJobs(jobs, 2).map((one) => one.name)).toEqual(["b"]);
  const runs = [origin(1, 0), origin(2, 0), origin(3, 0)];
  expect(pendingRuns({ jobs, runs }).map((run) => run.id)).toEqual([2]);
});

const none: CiStats = { runners: 0, waitMs: null, runnerMs: null, tookMs: null, left: null };
const stats = (jobs: Job[], runs: RunOrigin[], history = NO_HISTORY) =>
  ciStats(jobs, runs, history, NOW);

describe("ciStats", () => {
  test("has nothing to say of no job, nor of another CI's", () => {
    expect(stats([], [origin(1, 5)])).toEqual(none);
    expect(stats([job("x", null, "running", ran(5, null))], [])).toEqual(none);
  });

  test("counts the runners, the wait and the time of a pending run", () => {
    const jobs = [
      job("lint", 1, "success", ran(18, 14)),
      job("unit", 1, "running", ran(17, null)),
      // It waited for lint, not for a runner.
      job("e2e", 1, "running", ran(3, null)),
      job("deploy", 1, "queued", null),
    ];
    expect(stats(jobs, [origin(1, 20)], past({ W1: minutes(30, 30, 30, 30, 40) }))).toEqual({
      runners: 2,
      waitMs: 2 * MIN,
      runnerMs: 24 * MIN,
      tookMs: null,
      left: range(10, 20),
    });
  });

  test("a job that starts another run uses no runner, but its run is still timed", () => {
    const trigger: Job = {
      ...job("deploy", 1, "running", ran(5, null)),
      control: { kind: "logless", runId: 1 },
    };
    const history = past({ W1: minutes(30, 30, 30, 30, 40) });
    expect(stats([trigger], [origin(1, 20)], history)).toMatchObject({
      runners: 0,
      runnerMs: null,
      left: range(10, 20),
    });
  });

  test("a run with no job started still waits; one that waits for you does not", () => {
    expect(stats([job("a", 1, "queued", null)], [origin(1, 11)]).waitMs).toBe(11 * MIN);
    expect(stats([job("a", 1, "manual", null)], [origin(1, 11)]).waitMs).toBeNull();
    // Its next jobs are queued behind the one you start.
    const waiting = origin(1, 11, { state: "manual" });
    const jobs = [job("a", 1, "manual", null), job("b", 1, "queued", null)];
    expect(stats(jobs, [waiting], past({ W1: TEN }))).toEqual(none);
  });

  test("takes the longest wait and the longest run", () => {
    const jobs = [
      job("a", 1, "success", ran(18, 10)),
      job("b", 1, "failure", ran(16, 15)),
      job("c", 2, "success", ran(25, 24)),
    ];
    expect(stats(jobs, [origin(1, 20), origin(2, 30)])).toEqual({
      runners: 0,
      waitMs: 5 * MIN,
      runnerMs: 10 * MIN,
      tookMs: 10 * MIN,
      left: null,
    });
  });

  test("does not date a re-run, but counts its jobs", () => {
    const again = origin(1, 500, { firstAttempt: false });
    const ended = stats([job("a", 1, "success", ran(18, 10))], [again]);
    expect(ended).toEqual({ ...none, runnerMs: 8 * MIN });
  });

  test("a clock that is behind gives no negative wait", () => {
    expect(stats([job("a", 1, "running", ran(6, null))], [origin(1, 5)]).waitMs).toBe(0);
    expect(stats([job("a", 1, "queued", null)], [origin(1, -5)]).waitMs).toBe(0);
  });

  test("is done when the slowest run is; unknown when one is, late when one is", () => {
    const jobs = [job("a", 1, "running", null), job("b", 2, "queued", null)];
    const runs = [origin(1, 0), origin(2, 0)];
    const left = (one: PastRun[], two: PastRun[]) =>
      stats(jobs, runs, past({ W1: one, W2: two })).left;
    const slow = minutes(7, 7, 7, 7, 8);
    expect(left(TEN, slow)).toEqual(range(7, 9));
    expect(left(slow, TEN)).toEqual(range(7, 9));
    expect(left(TEN, [])).toBeNull();
    const instant = minutes(0, 0, 0, 0, 0);
    expect(left(TEN, instant)).toEqual({ kind: "late" });
    expect(left(instant, TEN)).toEqual({ kind: "late" });
    expect(left(instant, [])).toBeNull();
  });
});

test("statsText leaves out what is unknown, and a wait under a minute", () => {
  expect(statsText(none)).toBeNull();
  expect(statsText({ ...none, waitMs: MIN - 1 })).toBeNull();
  expect(statsText({ ...none, runners: 1, waitMs: MIN })).toBe("1 runner · waited 1m");
  expect(
    statsText({
      ...none,
      runners: 6,
      waitMs: 11 * MIN,
      runnerMs: 48 * MIN,
      left: { kind: "late" },
    }),
  ).toBe("done later than usual · 6 runners · waited 11m · 48m of runner time");
  expect(statsText({ ...none, tookMs: 51 * MIN, runnerMs: 90 * MIN })).toBe(
    "took 51m · 1h 30m of runner time",
  );
});

test("ciText is about one run, or all of them", () => {
  const read = detail({
    jobs: [job("a", 1, "running", ran(5, null)), job("b", 2, "success", ran(9, 7))],
    runs: [origin(1, 5), origin(2, 9)],
  });
  expect(ciText(null, null, NO_HISTORY, NOW)).toBeNull();
  expect(ciText(read, null, NO_HISTORY, NOW)).toBe("1 runner · 7m of runner time");
  expect(ciText(read, 2, NO_HISTORY, NOW)).toBe("took 2m · 2m of runner time");
});

describe("readyLeft", () => {
  const history = past({ W1: TEN, W2: minutes(30, 30, 30, 30, 30) });
  const runs = [origin(1, 0), origin(2, 0)];
  const slow = job("mutants", 2, "running", null);
  const ready = (jobs: Job[], fields: Partial<PullRequest> = {}) =>
    readyLeft(pr(1, { mergeable: "blocked", ...fields }), detail({ jobs, runs }), history, NOW);

  test("waits for the runs of the required checks only", () => {
    expect(ready([job("ci", 1, "queued", null), slow])).toEqual(range(5, 9));
  });

  test("waits for every pending run while a required check is not reported", () => {
    expect(ready([job("lint", 1, "running", null), slow])).toEqual(range(30, 30));
  });

  test("cannot tell for another CI's check", () => {
    expect(ready([job("ci", null, "running", null), slow])).toBeNull();
  });

  test("cannot tell for a check behind a job you start", () => {
    const jobs = [job("ci", 1, "queued", null), slow];
    const waiting = [origin(1, 0, { state: "manual" }), origin(2, 0)];
    const one = pr(1, { mergeable: "blocked" });
    expect(readyLeft(one, detail({ jobs, runs: waiting }), history, NOW)).toBeNull();
  });

  test("is only for a PR that nothing else blocks", () => {
    const jobs = [job("ci", 1, "queued", null)];
    expect(ready(jobs, { review: "required" })).toBeNull();
    expect(ready(jobs, { mergeable: "clean" })).toBeNull();
    expect(ready([job("ci", 1, "failure", null), slow])).toBeNull();
    expect(readyLeft(pr(1, { mergeable: "blocked" }), null, history, NOW)).toBeNull();
  });

  test("ends the merge line", () => {
    const one = pr(1, { mergeable: "blocked" });
    const read = detail({ jobs: [job("ci", 1, "queued", null)], runs });
    expect(mergeStatus(one, read, history, NOW)).toBe("waiting for ci · ready in 5m–9m");
    expect(mergeStatus(one, read, NO_HISTORY, NOW)).toBe("waiting for ci");
  });
});

const run = (state: CiState, fields: Partial<Run> = {}): Run => ({
  ...origin(1, 20),
  head: "h",
  workflow: "ci",
  state,
  updatedAt: ago(8),
  ...fields,
});

test("runProgress is the share of the longest usual time a pending run used", () => {
  const history = past({ W1: minutes(30, 30, 30, 30, 40) });
  // Created 20 minutes ago, and nine in ten took up to 40.
  expect(runProgress(run("running"), history, NOW)).toBe(0.5);
  expect(runProgress(run("queued", { createdAt: ago(0) }), history, NOW)).toBe(0);
  expect(runProgress(run("queued", { createdAt: ago(-1) }), history, NOW)).toBe(0);
  expect(runProgress(run("running", { createdAt: ago(41) }), history, NOW)).toBe(1);
  expect(runProgress(run("success"), history, NOW)).toBeNull();
  expect(runProgress(run("running"), NO_HISTORY, NOW)).toBeNull();
});

const runTime = (one: Run, known: HistoryOf, now: number) => runsTime([one], known, now);

test("runsTime is what runs took, or when the pending ones should be done", () => {
  const history = past({ W1: minutes(30, 30, 30, 30, 40) });
  expect(runTime(run("failure"), history, NOW)).toBe("took 12m");
  expect(runTime(run("running"), history, NOW)).toBe("done in 10m–20m");
  expect(runTime(run("queued"), NO_HISTORY, NOW)).toBeNull();
  expect(runTime(run("manual"), history, NOW)).toBeNull();
  const day = 24 * 60;
  expect(runTime(run("failure", { createdAt: ago(day + 7) }), history, NOW)).toBe("took 23h 59m");
  expect(runTime(run("failure", { createdAt: ago(day + 8) }), history, NOW)).toBeNull();
  expect(runTime(run("success", { firstAttempt: false }), history, NOW)).toBeNull();
  const long = run("success", { createdAt: ago(38) });
  expect(runsTime([run("failure"), long, run("manual")], history, NOW)).toBe("took 30m");
  expect(runsTime([long, run("running")], history, NOW)).toBe("done in 10m–20m");
  expect(runsTime([], history, NOW)).toBeNull();
});
