import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { ALL } from "../src/core/filter";
import { spaceRepos } from "../src/core/git";
import { branchKey, prKey } from "../src/core/model";
import type { CiState, Detail, ForgeError, Job, Run } from "../src/core/model";
import { ok } from "../src/core/result";
import { latestRuns, runsView } from "../src/core/runs";
import type { RunsState } from "../src/core/runs";
import { NO_HISTORY } from "../src/core/stats";
import { targetOf } from "../src/core/target";
import type { CiRow, ListInput, SpaceInput } from "../src/core/view";
import { account } from "./accounts";
import { MAIN, NOW, REPO, detailIn, fetched, filterOf, gh, listing, pr, prRow } from "./rows";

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

const spaceOn = (branch: string): SpaceInput => ({
  id: "s1",
  name: "space s1",
  repos: ok(
    spaceRepos(
      {
        top: "/repo",
        remotes: [{ name: "origin", url: "git@github.com:org/repo.git" }],
        head: { branch, upstream: { remote: "origin", branch } },
        defaults: [],
        sshHosts: {},
      },
      [gh],
    ),
  ),
});

const INPUT: ListInput = {
  accounts: [{ account: gh, state: fetched(listing([pr(1)], [MAIN])), busy: false }],
  hidden: new Set(),
  sections: [],
  spaces: [],
  focusedSpace: null,
  pipelines: [],
  filter: ALL,
  folds: [],
  now: NOW,
};

const noPast = () => NO_HISTORY;
const noDetail = () => null;

const view = (runs: readonly Run[], input: Partial<ListInput> = {}) =>
  runsView({ ...INPUT, ...input }, () => read(runs), noPast, noDetail, true);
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

const notes = (state: RunsState | null) =>
  runsView(INPUT, () => state, noPast, noDetail, true).notes;

const ON_PR1 = `ci:gh:${PR1}`;
const ON_BRANCH = `ci:gh:${ON_MAIN}`;

const rowOf = (runs: readonly Run[], input: Partial<ListInput> = {}): CiRow => {
  const [row] = view(runs, input).rows;
  if (row?.kind !== "ci") throw new Error("no row");
  return row;
};

describe("runsView", () => {
  test("has a row per PR or branch, in the section of its worst workflow", () => {
    const heads = STATES.map((_, i) => pr(i + 1));
    const all = view(
      STATES.map((state, i) => run(i, { state, head: prKey(gh.id, REPO, i + 1) })),
      { accounts: [{ account: gh, state: fetched(listing(heads)), busy: false }] },
    );
    expect(all.sections.map(({ title, rows }) => [title, rows.length])).toEqual([
      ["Failed", 1],
      ["Running", 1],
      ["Waiting", 2],
      ["Canceled", 1],
      ["Passed", 3],
    ]);
    expect(all.rows).toEqual(all.sections.flatMap((section) => section.rows));
    const together = view(STATES.map((state, i) => run(i, { state })));
    expect(together.sections.map(({ id, rows }) => [id, rows.length])).toEqual([["failed", 1]]);
  });

  test("lists the workflows of a head worst first, then by name", () => {
    const { workflows, ci } = rowOf([
      run(1, { workflow: "b", state: "success" }),
      run(2, { workflow: "a", state: "success" }),
      run(3, { workflow: "s", state: "skipped" }),
      run(4, { workflow: "c", state: "canceled" }),
      run(5, { workflow: "m", state: "manual" }),
      run(6, { workflow: "q", state: "queued" }),
      run(7, { workflow: "r", state: "running" }),
    ]);
    expect(workflows.map(({ name }) => name).join("")).toBe("rqmcabs");
    expect(ci).toBe("running");
  });

  test("tells two events of a workflow apart", () => {
    const { workflows } = rowOf([
      run(1, { workflow: "ci" }),
      run(2, { workflow: "ci", event: "push" }),
      run(3, { workflow: "lint" }),
    ]);
    expect(workflows.map(({ name }) => name)).toEqual(["ci (pull request)", "ci (push)", "lint"]);
  });

  test("puts the newest first, by when its worst workflows moved", () => {
    const both = (one: Partial<Run>, two: Partial<Run>) =>
      ids([run(1, one), run(2, { head: ON_MAIN, ...two })]);
    const early = times("08:00", "11:50");
    const late = times("09:00", "11:30");
    expect(both(late, early)).toEqual([ON_BRANCH, ON_PR1]);
    const running = { state: "running" } as const;
    expect(both({ ...early, ...running }, { ...late, ...running })).toEqual([ON_BRANCH, ON_PR1]);
    expect(rowOf([run(1, early)]).age).toBe("10m");
    expect(rowOf([run(1, { ...early, ...running })]).age).toBe("4h");
    const failure = { state: "failure" } as const;
    const failures = [run(1, { ...late, ...failure }), run(2, { ...early, ...failure }), run(3)];
    expect(rowOf(failures).age).toBe("10m");
    const swapped = [run(1, { ...early, ...failure }), run(2, { ...late, ...failure })];
    expect(rowOf(swapped).age).toBe("10m");
    expect(rowOf([run(1, { ...late, ...failure }), run(2, early)]).age).toBe("30m");
  });

  test("names the PR or the branch, and the spaces there", () => {
    const { rows } = view([run(1), run(2, { head: ON_MAIN, event: "push" })], {
      spaces: [spaceOn("feature")],
    });
    expect(rows).toEqual([
      {
        kind: "ci",
        id: ON_PR1,
        key: PR1,
        repo: "org/repo",
        subject: "#1 Title 1",
        ci: "success",
        url: "https://github.com/org/repo/pull/1",
        age: "1h",
        bar: [{ state: "success", count: 1 }],
        summary: "1 passed · took 1h",
        workflows: [{ run: 1, name: "w1", state: "success", time: "took 1h", progress: null }],
        spaces: [{ id: "s1", name: "space s1" }],
      },
      expect.objectContaining({ id: ON_BRANCH, subject: "main", url: MAIN.url, spaces: [] }),
    ]);
  });

  test("names the spaces on a branch", () => {
    const spaces = [spaceOn("main")];
    expect(rowOf([run(1, { head: ON_MAIN })], { spaces }).spaces).toEqual([
      { id: "s1", name: "space s1" },
    ]);
  });

  test("says when pending workflows should be done, from their account's past runs", () => {
    const past = Array.from({ length: 5 }, () => ({ event: "pull_request", ms: 3 * 3_600_000 }));
    const shown = (states: readonly CiState[]) =>
      runsView(
        INPUT,
        () => read(states.map((state, i) => run(i + 1, { state }))),
        (of) => (id) => (of.id === gh.id && id === "W1" ? past : null),
        noDetail,
        true,
      ).rows;
    expect(shown(["running", "success"])).toMatchObject([
      {
        summary: "1 running, 1 passed · done in 1h",
        workflows: [
          { run: 1, time: "done in 1h", progress: 2 / 3 },
          { run: 2, time: "took 1h", progress: null },
        ],
      },
    ]);
    // One of them cannot be told, so neither can the whole.
    expect(shown(["running", "queued"])).toMatchObject([
      { summary: "1 running, 1 queued", workflows: [{ run: 1 }, { run: 2, time: null }] },
    ]);
  });

  test("folds what passed, until unfolded or filtered", () => {
    const runs = [run(1), run(2, { head: ON_MAIN, state: "failure" })];
    const shown = (unfolded: boolean, filter = "") =>
      runsView(
        { ...INPUT, filter: filterOf(filter) },
        () => read(runs),
        noPast,
        noDetail,
        unfolded,
      );
    expect(shown(false).rows.map((row) => row.id)).toEqual([ON_BRANCH]);
    expect(shown(false).sections.map(({ id, fold }) => [id, fold])).toEqual([
      ["failed", null],
      ["passed", { folded: true, count: 1 }],
    ]);
    expect(shown(true).rows.map((row) => row.id)).toEqual([ON_BRANCH, ON_PR1]);
    expect(shown(true).sections[1]?.fold).toEqual({ folded: false, count: 1 });
    expect(shown(false, "title").rows.map((row) => row.id)).toEqual([ON_PR1]);
    expect(shown(false, "title").sections[0]?.fold).toBeNull();
    expect(shown(false, " ").rows).toHaveLength(1);
  });

  test("drops a head that left the listing", () => {
    expect(ids([run(1, { head: prKey(gh.id, REPO, 9) })])).toEqual([]);
  });

  test.each([
    ["ORG/", [ON_PR1, ON_BRANCH]],
    [" title 1 ", [ON_PR1]],
    ["#1", [ON_PR1]],
    ["feature", [ON_PR1]],
    ["me", [ON_PR1]],
    ["w2", [ON_BRANCH]],
    ["main", [ON_BRANCH]],
    ["author:me", [ON_PR1]],
    ["repo:!images workflow:/^w2$/", [ON_BRANCH]],
    ["branch:main", [ON_BRANCH]],
    ["nothing", []],
  ])("filters by %p", (filter, kept) => {
    expect(ids([run(1), run(2, { head: ON_MAIN })], { filter: filterOf(filter) })).toEqual(kept);
  });

  test("says what is missing, and why", () => {
    expect(notes(read([]))).toEqual([]);
    expect(notes({ status: "loading" })).toEqual(["gh: reading runs…"]);
    expect(notes(failed(null))).toEqual(["gh: rate limited"]);
    expect(notes(null)).toEqual(["gh: not on Forgejo yet."]);
  });

  test("keeps the last runs beside a failure", () => {
    const shown = runsView(INPUT, () => failed([run(1)]), noPast, noDetail, true);
    expect(shown.rows).toHaveLength(1);
    expect(shown.notes).toEqual(["gh: rate limited"]);
  });

  test("names every account without runs in one line, but the hidden ones", () => {
    const accounts = ["a", "b", "c"].map((id) => ({
      account: account(id),
      state: fetched(listing([])),
      busy: false,
    }));
    const hidden = new Set([account("b").id]);
    const shown = runsView({ ...INPUT, accounts, hidden }, () => null, noPast, noDetail, true);
    expect(shown.notes).toEqual(["a, c: not on Forgejo yet."]);
    expect(shown.accounts.map((chip) => chip.hidden)).toEqual([false, true, false]);
  });

  test("keeps the runs of an account whose listing failed since", () => {
    const accounts = [{ account: gh, state: failed(listing([pr(1)])), busy: false }];
    expect(ids([run(1)], { accounts })).toEqual([ON_PR1]);
  });

  test("waits for the runs while the listing loads", () => {
    const accounts = [{ account: gh, state: { status: "loading" } as const, busy: false }];
    const shown = runsView(
      { ...INPUT, accounts },
      () => ({ status: "loading" }),
      noPast,
      noDetail,
      true,
    );
    expect(shown.notes).toEqual(["gh: reading runs…"]);
  });

  test("does not wait for the runs of an account whose listing failed", () => {
    const accounts = [{ account: gh, state: failed(null), busy: false }];
    const shown = runsView(
      { ...INPUT, accounts },
      () => ({ status: "loading" }),
      noPast,
      noDetail,
      true,
    );
    expect(shown.notes).toEqual([]);
  });
});

describe("a row's target and detail", () => {
  test("are its PR's", () => {
    const row = rowOf([run(1)]);
    expect(targetOf(INPUT.accounts, row)).toMatchObject({
      key: PR1,
      subject: { kind: "pr", pr: { number: 1 } },
    });
    expect(detailIn(INPUT.accounts, row, NOW)).toEqual(detailIn(INPUT.accounts, prRow(1), NOW));
  });

  test("or its branch's", () => {
    const row = rowOf([run(1, { head: ON_MAIN })]);
    expect(targetOf(INPUT.accounts, row)).toMatchObject({
      key: ON_MAIN,
      subject: { kind: "branch", branch: MAIN },
    });
    expect(detailIn(INPUT.accounts, row, NOW)).toEqual({
      title: "main",
      ref: "org/repo",
      url: MAIN.url,
      facts: [
        { label: "CI", value: "success" },
        { label: "Spaces", value: "none" },
      ],
    });
  });
});

const jobIn = (id: string, runId: number, state: CiState): Job => ({
  id,
  name: id,
  group: "CI",
  stage: null,
  state,
  url: "u",
  time: null,
  control: { kind: "run", repo: REPO, runId, jobId: 1, playable: false },
});
const detailOf = (runs: readonly Run[], jobs: readonly Job[]): Detail => ({
  body: null,
  discussions: [],
  jobs,
  runs,
  rules: null,
  changes: [],
});

const shown = (listed: Run, read_: Detail | null) => {
  const detail = (key: string) => (key === PR1 ? read_ : null);
  const [row] = runsView(INPUT, () => read([listed]), noPast, detail, true).rows;
  if (row?.kind !== "ci") throw new Error("no CI row");
  return { bar: row.bar, counts: row.summary.split(" · ")[0] };
};

describe("what a row counts", () => {
  const JOBS = [
    jobIn("deploy", 1, "manual"),
    jobIn("build", 1, "success"),
    jobIn("test", 1, "success"),
    jobIn("old", 9, "failure"),
  ];
  const WORKFLOWS = { bar: [{ state: "success", count: 1 }], counts: "1 passed" };

  test("the jobs of its runs, once read", () => {
    expect(shown(run(1), detailOf([run(1)], JOBS))).toEqual({
      bar: [
        { state: "success", count: 2 },
        { state: "manual", count: 1 },
      ],
      counts: "2 passed, 1 manual",
    });
  });

  test.each<[string, Detail | null]>([
    ["they are not read", null],
    ["they are of another run", detailOf([run(9)], JOBS)],
    ["they are older than the list", detailOf([run(1, { state: "running" })], JOBS)],
    ["it has none", detailOf([run(1)], [])],
  ])("its workflows while %s", (_why, detail) => {
    expect<unknown>(shown(run(1), detail)).toEqual(WORKFLOWS);
  });
});
