import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { grownView } from "../src/core/grown";
import { spaceRepos } from "../src/core/git";
import { branchKey, prKey } from "../src/core/model";
import type { CiState, ForgeError, Run } from "../src/core/model";
import { ok } from "../src/core/result";
import { latestRuns, runsView } from "../src/core/runs";
import type { RunsState } from "../src/core/runs";
import { NO_HISTORY } from "../src/core/stats";
import { targetOf } from "../src/core/target";
import type { ListInput, SpaceInput } from "../src/core/view";
import { account } from "./accounts";
import { MAIN, NOW, REPO, detailIn, fetched, gh, listing, pr } from "./rows";

const PR1 = prKey(gh.id, REPO, 1);
const ON_MAIN = branchKey(MAIN.ref);
const STATES = [
  "skipped",
  "success",
  "neutral",
  "canceled",
  "manual",
  "queued",
  "running",
  "failure",
] as const satisfies readonly CiState[];

const run = (id: number, fields: Partial<Run> = {}): Run => ({
  id,
  workflowId: `W${id}`,
  firstAttempt: true,
  head: PR1,
  workflow: `w${id}`,
  event: "pull_request",
  state: "success",
  url: `https://run/${id}`,
  createdAt: "2026-12-02T10:00:00Z",
  updatedAt: "2026-12-02T11:00:00Z",
  ...fields,
});

const read = (runs: readonly Run[]): RunsState => ({
  status: "ok",
  value: runs,
  at: NOW,
  signature: "",
});

const ERROR: ForgeError = { kind: "rate_limited" };
const failed = <T>(last: T | null) =>
  ({ status: "error", error: ERROR, last, failures: 1, retryAt: NOW, signature: "" }) as const;

const onFeature: SpaceInput = {
  id: "s1",
  name: "space s1",
  repos: ok(
    spaceRepos(
      {
        top: "/repo",
        remotes: [{ name: "origin", url: "git@github.com:org/repo.git" }],
        head: { branch: "feature", upstream: { remote: "origin", branch: "feature" } },
        defaults: [],
        sshHosts: {},
      },
      [gh],
    ),
  ),
};

const INPUT: ListInput = {
  accounts: [{ account: gh, state: fetched(listing([pr(1)], [MAIN])), busy: false }],
  hidden: new Set(),
  sections: [],
  spaces: [],
  focusedSpace: null,
  pipelines: [],
  filter: "",
  folds: [],
  now: NOW,
};

const noPast = () => NO_HISTORY;

const view = (runs: readonly Run[], input: Partial<ListInput> = {}) =>
  runsView({ ...INPUT, ...input }, () => read(runs), noPast);
const ids = (runs: readonly Run[], input: Partial<ListInput> = {}) =>
  view(runs, input).rows.map((row) => row.id);

describe("latestRuns", () => {
  test("keeps the latest run of a workflow, in either order", () => {
    const old = run(1, { workflow: "ci", state: "failure" });
    const now = run(2, { workflow: "ci" });
    expect(latestRuns([old, now])).toEqual([now]);
    expect(latestRuns([now, old])).toEqual([now]);
  });

  test("tells heads, workflows and events apart", () => {
    const runs = [
      run(1, { workflow: "ci" }),
      run(2, { workflow: "lint" }),
      run(3, { workflow: "ci", event: "push" }),
      run(4, { workflow: "ci", head: ON_MAIN }),
    ];
    expect(latestRuns(runs)).toEqual(runs);
  });

  test("keeps a run two heads share once, for the first", () => {
    const shared = run(1);
    expect(latestRuns([shared, { ...shared, head: ON_MAIN }])).toEqual([shared]);
  });

  test("never lists a run twice, nor two of one workflow on a head", () => {
    const anyRun = fc
      .record({
        id: fc.integer({ min: 1, max: 9 }),
        head: fc.constantFrom(PR1, ON_MAIN),
        workflow: fc.constantFrom("ci", "lint"),
        event: fc.constantFrom("push", "pull_request"),
      })
      .map(({ id, ...fields }) => run(id, fields));
    fc.assert(
      fc.property(fc.array(anyRun), (runs) => {
        const kept = latestRuns(runs);
        expect(new Set(kept.map((one) => one.id)).size).toBe(kept.length);
        const keys = kept.map((one) => `${one.head} ${one.workflow} ${one.event}`);
        expect(new Set(keys).size).toBe(keys.length);
        for (const one of kept) expect(runs).toContain(one);
      }),
    );
  });
});

const times = (createdAt: string, updatedAt: string) => ({
  createdAt: `2026-12-02T${createdAt}:00Z`,
  updatedAt: `2026-12-02T${updatedAt}:00Z`,
});

const notes = (state: RunsState | null) => runsView(INPUT, () => state, noPast).notes;

describe("runsView", () => {
  test("sorts by state, failures first, and leaves empty sections out", () => {
    const all = view(STATES.map((state, i) => run(i, { state })));
    expect(all.sections.map(({ title, rows }) => [title, rows.length])).toEqual([
      ["Failed", 1],
      ["Running", 1],
      ["Waiting", 2],
      ["Canceled", 1],
      ["Passed", 1],
      ["Skipped", 2],
    ]);
    expect(all.rows).toEqual(all.sections.flatMap((section) => section.rows));
    expect(view([run(1)]).sections.map((section) => section.id)).toEqual(["passed"]);
  });

  test("puts the newest first: by its end once done, by its start before", () => {
    const early = times("08:00", "11:50");
    const late = times("09:00", "11:30");
    expect(ids([run(1, late), run(2, early)])).toEqual(["run:gh:2", "run:gh:1"]);
    const running = { state: "running" } as const;
    expect(ids([run(1, { ...early, ...running }), run(2, { ...late, ...running })])).toEqual([
      "run:gh:2",
      "run:gh:1",
    ]);
    expect(view([run(1, early)]).rows[0]).toMatchObject({ age: "10m" });
    expect(view([run(1, { ...early, ...running })]).rows[0]).toMatchObject({ age: "4h" });
  });

  test("names the PR or the branch it ran on, and the spaces there", () => {
    const { rows } = view([run(1), run(2, { head: ON_MAIN, event: "push" })], {
      spaces: [onFeature],
    });
    expect(rows).toEqual([
      {
        kind: "run",
        id: "run:gh:1",
        key: PR1,
        run: 1,
        repo: "org/repo",
        workflow: "w1",
        subject: "#1 Title 1",
        event: "pull_request",
        ci: "success",
        url: "https://run/1",
        age: "1h",
        time: "took 1h",
        progress: null,
        spaces: [{ id: "s1", name: "space s1" }],
      },
      expect.objectContaining({ id: "run:gh:2", subject: "main", event: "push", spaces: [] }),
    ]);
  });

  test("says when a pending run should be done, from its account's past runs", () => {
    const past = Array.from({ length: 5 }, () => ({ event: "pull_request", ms: 3 * 3_600_000 }));
    const shown = runsView(
      INPUT,
      () => read([run(1, { state: "running" }), run(2, { state: "queued" })]),
      (of) => (id) => (of.id === gh.id && id === "W1" ? past : null),
    );
    expect(shown.rows).toMatchObject([
      { run: 1, time: "done in 1h", progress: 2 / 3 },
      { run: 2, time: null, progress: null },
    ]);
  });

  test("drops a run whose PR left the listing", () => {
    expect(ids([run(1, { head: prKey(gh.id, REPO, 9) })])).toEqual([]);
  });

  test.each([
    ["ORG/", ["run:gh:1", "run:gh:2"]],
    [" title 1 ", ["run:gh:1"]],
    ["#1", ["run:gh:1"]],
    ["feature", ["run:gh:1"]],
    ["me", ["run:gh:1"]],
    ["w2", ["run:gh:2"]],
    ["main", ["run:gh:2"]],
    ["nothing", []],
  ])("filters by %p", (filter, kept) => {
    expect(ids([run(1), run(2, { head: ON_MAIN })], { filter })).toEqual(kept);
  });

  test("says what is missing, and why", () => {
    expect(notes(read([]))).toEqual([]);
    expect(notes({ status: "loading" })).toEqual(["gh: reading runs…"]);
    expect(notes(failed(null))).toEqual(["gh: rate limited"]);
    expect(notes(null)).toEqual(["gh: GitHub only for now."]);
  });

  test("keeps the last runs beside a failure", () => {
    const shown = runsView(INPUT, () => failed([run(1)]), noPast);
    expect(shown.rows).toHaveLength(1);
    expect(shown.notes).toEqual(["gh: rate limited"]);
  });

  test("names every account without runs in one line, but the hidden ones", () => {
    const other = (id: string) => ({ ...INPUT.accounts[0], account: account(id) });
    const accounts = ["a", "b", "c"].map((id) => ({
      ...other(id),
      state: fetched(listing([])),
      busy: false,
    }));
    const hidden = new Set([account("b").id]);
    const shown = runsView({ ...INPUT, accounts, hidden }, () => null, noPast);
    expect(shown.notes).toEqual(["a, c: GitHub only for now."]);
    expect(shown.accounts.map((chip) => chip.hidden)).toEqual([false, true, false]);
  });

  test("does not wait for the runs of an account whose listing failed", () => {
    const accounts = [{ account: gh, state: failed(null), busy: false }];
    expect(runsView({ ...INPUT, accounts }, () => ({ status: "loading" }), noPast).notes).toEqual(
      [],
    );
  });
});

const rowOf = (fields: Partial<Run>) => {
  const [row] = view([run(1, fields)]).rows;
  if (row === undefined) throw new Error("no row");
  return row;
};

const job = (id: number, runId: number, state: CiState) => ({
  id: String(id),
  name: `j${id}`,
  group: null,
  state,
  url: "",
  time: null,
  control: { kind: "run", repo: REPO, runId, jobId: id, playable: false } as const,
});

describe("a run's row", () => {
  test("stands for its PR, or its branch", () => {
    expect(targetOf(INPUT.accounts, rowOf({}))).toMatchObject({
      key: PR1,
      subject: { kind: "pr", pr: { number: 1 } },
    });
    expect(targetOf(INPUT.accounts, rowOf({ head: ON_MAIN }))).toMatchObject({
      key: ON_MAIN,
      subject: { kind: "branch", branch: MAIN },
    });
  });

  test("has its own detail", () => {
    expect(detailIn(INPUT.accounts, rowOf({}), NOW)).toEqual({
      title: "w1",
      ref: "org/repo",
      url: "https://run/1",
      facts: [
        { label: "For", value: "#1 Title 1" },
        { label: "Event", value: "pull request" },
        { label: "CI", value: "success" },
        { label: "Spaces", value: "none" },
        { label: "Updated", value: "1h" },
      ],
    });
  });

  test("grows to count its own jobs", () => {
    const jobs = [job(1, 1, "failure"), job(2, 1, "success"), job(3, 2, "failure")];
    const detail = {
      body: null,
      discussions: [],
      jobs,
      runs: [],
      rules: null,
      changes: [],
    };
    expect(grownView(rowOf({}), null, detail, NO_HISTORY, NOW)).toEqual({
      bar: [
        { state: "failure", count: 1 },
        { state: "success", count: 1 },
      ],
      lines: [
        { text: "1 failed (j1), 1 passed", tone: "bad" },
        { text: "pull request · org/repo", tone: "muted" },
      ],
    });
    expect(grownView(rowOf({}), null, null, NO_HISTORY, NOW)?.lines[0]?.text).toBe("Loading…");
    const others = { ...detail, jobs: [job(3, 2, "failure")] };
    expect(grownView(rowOf({}), null, others, NO_HISTORY, NOW)?.lines[0]?.text).toBe("No job ran");
    const started = rowOf({ state: "running" });
    expect(grownView(started, null, others, NO_HISTORY, NOW)?.lines[0]?.text).toBe("No job yet");
  });
});
