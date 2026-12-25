import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import {
  detailSource,
  discussionViews,
  extraView,
  jobGroups,
  openId,
  runGroupId,
  shutId,
  stopsOf,
} from "../src/core/detail";
import { rollupCi } from "../src/core/model";
import type {
  CiState,
  Comment,
  Detail,
  Discussion,
  ForgeError,
  Job,
  RunOrigin,
} from "../src/core/model";
import { sorted } from "../src/core/sorted";
import { NO_HISTORY } from "../src/core/stats";
import type { EntryState } from "../src/core/store";
import { targetOf } from "../src/core/target";
import type { AccountInput, Row } from "../src/core/view";
import { account } from "./accounts";
import { MAIN, NOW, REPO, branchRow, fetched, gh, inboxRow, listing, pr, prRow } from "./rows";

const CI_STATES: readonly CiState[] = [
  "queued",
  "running",
  "success",
  "failure",
  "canceled",
  "skipped",
  "manual",
  "neutral",
];
const byText = (a: string, b: string) => a.localeCompare(b);
const work = account("work", { host: "ghe.example.io" });
const ok = fetched;
const INBOX = inboxRow("1");

// The source of the target a row finds.
const sourceOf = (accounts: readonly AccountInput[], row: Row) => {
  const target = targetOf(accounts, row);
  return target === null ? null : detailSource(target);
};

describe("detailSource", () => {
  const accounts: AccountInput[] = [
    { account: work, state: { status: "loading" }, busy: true },
    {
      account: gh,
      state: ok(listing([pr(1), pr(2, { ci: { kind: "none" } })], [MAIN])),
      busy: false,
    },
  ];

  test("finds a PR row's PR and account, signed by its update and CI", () => {
    expect(sourceOf(accounts, prRow(1))).toEqual({
      key: "gh:org/repo!1",
      signature: "2026-12-01T12:00:00Z\0success",
      account: gh,
      target: { kind: "pr", pr: pr(1) },
    });
    expect(sourceOf(accounts, prRow(2))?.signature).toBe("2026-12-01T12:00:00Z\0none");
  });

  test("finds a branch row's branch, signed by its head commit and CI", () => {
    expect(sourceOf(accounts, branchRow("github.com/org/repo@main"))).toEqual({
      key: "github.com/org/repo@main",
      signature: "https://github.com/org/repo/commit/abc\0failure",
      account: gh,
      target: { kind: "branch", ref: MAIN.ref },
    });
  });

  test("reads the last listing of a failed account", () => {
    const failed: AccountInput[] = [
      {
        account: gh,
        state: {
          status: "error",
          error: { kind: "auth" },
          last: listing([pr(1)], [{ ...MAIN, ci: { kind: "none" } }]),
          failures: 1,
          retryAt: NOW,
          signature: "",
        },
        busy: false,
      },
    ];
    expect(sourceOf(failed, prRow(1))?.account).toBe(gh);
    expect(sourceOf(failed, branchRow("github.com/org/repo@main"))?.signature).toBe(
      "https://github.com/org/repo/commit/abc\0none",
    );
  });

  test.each([
    ["an inbox item", INBOX],
    ["a PR no listing has", prRow(9)],
    ["a branch no listing has", branchRow("github.com/org/repo@gone")],
  ])("has none for %s", (_, row) => {
    expect(sourceOf(accounts, row)).toBeNull();
  });

  test("has none from a failed account with no listing yet", () => {
    const failed: AccountInput[] = [
      {
        account: gh,
        state: {
          status: "error",
          error: { kind: "auth" },
          last: null,
          failures: 1,
          retryAt: NOW,
          signature: "",
        },
        busy: false,
      },
    ];
    expect(sourceOf(failed, prRow(1))).toBeNull();
  });
});

const job = (id: string, group: string | null, state: CiState, external = false): Job => ({
  id,
  name: id,
  group,
  stage: null,
  state,
  url: `https://ci/${id}`,
  time: null,
  control: external
    ? { kind: "external" }
    : { kind: "run", repo: REPO, runId: 1, jobId: 1, playable: false },
});

const origin = (id: number, event: string, firstAttempt = true): RunOrigin => ({
  id,
  workflowId: `W${id}`,
  event,
  createdAt: "2026-12-02T11:00:00Z",
  firstAttempt,
  state: "success",
  url: `https://run/${id}`,
});

const grouped = (jobs: readonly Job[], runs: readonly RunOrigin[] = []) =>
  jobGroups({ jobs, runs });

describe("jobGroups", () => {
  test("groups the same jobs once", () => {
    const jobs = [job("lint", "CI", "success")];
    expect(grouped(jobs)).toBe(grouped(jobs));
    expect(grouped([...jobs])).not.toBe(grouped(jobs));
  });

  test("groups by workflow, worst group and job first, commit statuses last as Other", () => {
    const groups = grouped([
      job("status", null, "failure", true),
      job("lint", "CI", "success"),
      job("e2e", "Nightly", "success"),
      job("build", "CI", "failure"),
      job("deploy", "Netlify", "running", true),
      job("audit", "CI", "success"),
    ]);
    expect(
      groups.map((group) => [group.name, group.state, group.jobs.map((one) => one.id)]),
    ).toEqual([
      ["CI", "failure", ["build", "audit", "lint"]],
      ["Netlify", "running", ["deploy"]],
      ["Nightly", "success", ["e2e"]],
      ["Other", "failure", ["status"]],
    ]);
  });

  test("orders groups of the same state by name", () => {
    const groups = grouped([job("b", "Beta", "success"), job("a", "Alpha", "success")]);
    expect(groups.map((group) => group.name)).toEqual(["Alpha", "Beta"]);
  });

  test("keeps two runs of a workflow apart, and names their events", () => {
    const jobs = [inRun("a", 1), inRun("b", 2), inRun("c", 1), inRun("d", 3, "Lint")];
    const runs = [origin(1, "push"), origin(2, "pull_request"), origin(3, "push")];
    expect(
      grouped(jobs, runs).map(({ id, name, run, members }) => [
        id,
        name,
        run?.id,
        members.map((one) => one.id),
      ]),
    ).toEqual([
      ["run:2", "CI (pull request)", 2, ["b"]],
      ["run:1", "CI (push)", 1, ["a", "c"]],
      ["run:3", "Lint", 3, ["d"]],
    ]);
    // Where forge reads no runs, the name alone groups.
    expect(grouped([...jobs]).map(({ id }) => id)).toEqual(["group:CI", "group:Lint"]);
  });

  test("marks the jobs it can read the log of", () => {
    const [group] = grouped([job("mine", "CI", "success"), job("theirs", "CI", "success", true)]);
    expect(group?.jobs).toEqual([
      {
        id: "mine",
        name: "mine",
        stage: null,
        state: "success",
        url: "https://ci/mine",
        log: true,
        time: null,
      },
      {
        id: "theirs",
        name: "theirs",
        stage: null,
        state: "success",
        url: "https://ci/theirs",
        log: false,
        time: null,
      },
    ]);
  });

  test("shows the stage of a job, and keeps the one that starts a run with its own", () => {
    const trigger: Job = {
      ...job("deploy", "CI", "success"),
      stage: "ship",
      control: { kind: "logless", runId: 1 },
    };
    const groups = grouped([job("build", "CI", "success"), trigger], [origin(1, "push")]);
    expect(
      groups.map(({ id, jobs }) => [id, jobs.map(({ name, stage, log }) => [name, stage, log])]),
    ).toEqual([
      [
        "run:1",
        [
          ["build", null, true],
          ["deploy", "ship", false],
        ],
      ],
    ]);
  });

  test("a run's state is the forge's, and the jobs nobody started come after those that ran", () => {
    const jobs = [
      job("deploy", "CI", "manual"),
      job("skip", "CI", "skipped"),
      job("build", "CI", "success"),
    ];
    const [passed] = grouped(jobs, [origin(1, "push")]);
    expect(passed?.state).toBe("success");
    expect(passed?.jobs.map(({ name, log }) => [name, log])).toEqual([
      ["build", true],
      ["deploy", false],
      ["skip", true],
    ]);
    const next = [...jobs, job("after", "CI", "queued")];
    const [waiting] = grouped(next, [{ ...origin(1, "push"), state: "manual" }]);
    expect(waiting?.state).toBe("manual");
    expect(waiting?.jobs.map(({ name }) => name)).toEqual(["deploy", "after", "build", "skip"]);
  });

  test("keeps every job once, and each group's state is its jobs' rollup", () => {
    const groupName = fc.constantFrom(null, "CI", "Lint", "Netlify");
    const jobs = fc.uniqueArray(
      fc.record({ id: fc.string(), group: groupName, state: fc.constantFrom(...CI_STATES) }),
      { selector: (one) => one.id },
    );
    fc.assert(
      fc.property(jobs, (drawn) => {
        const groups = grouped(drawn.map((one) => job(one.id, one.group, one.state)));
        const listed = groups.flatMap((group) => group.jobs.map((one) => one.id));
        expect(sorted(listed, byText)).toEqual(
          sorted(
            drawn.map((one) => one.id),
            byText,
          ),
        );
        for (const group of groups) {
          expect(group.jobs.length).toBeGreaterThan(0);
          expect<unknown>(group.state).toBe(rollupCi(group.members.map((one) => one.state)));
        }
        const other = groups.findIndex((group) => group.name === "Other");
        expect(other === -1 || other === groups.length - 1).toBe(true);
      }),
    );
  });
});

const said = (body: string, createdAt = "2026-12-02T11:00:00Z"): Comment => ({
  author: "ann",
  body,
  createdAt,
  url: `https://github.com/org/repo/pull/1#${body}`,
});

const thread = (id: string, resolved: boolean, line: number | null): Discussion => ({
  kind: "thread",
  id,
  path: "src/a.ts",
  line,
  resolved,
  comments: [said("why"), said("because", "2026-11-30T12:00:00Z")],
});

describe("discussionViews", () => {
  test("says what each author did", () => {
    const views = discussionViews(
      [
        { kind: "comment", id: "c", comment: said("hi") },
        { kind: "review", id: "a", verdict: "approved", comment: said("ok") },
        { kind: "review", id: "r", verdict: "changes_requested", comment: said("no") },
        { kind: "review", id: "m", verdict: "commented", comment: said("hm") },
        { kind: "review", id: "d", verdict: "dismissed", comment: said("old") },
      ],
      new Set(),
      NOW,
    );
    expect(views.map((view) => (view.kind === "comment" ? view.action : null))).toEqual([
      "commented",
      "approved",
      "requested changes",
      "reviewed",
      "review dismissed",
    ]);
    expect(views[0]).toEqual({
      kind: "comment",
      id: "c",
      action: "commented",
      comment: {
        author: "ann",
        body: "hi",
        age: "1h",
        url: "https://github.com/org/repo/pull/1#hi",
      },
    });
  });

  test("folds resolved threads until expanded, and places each thread", () => {
    const views = discussionViews(
      [thread("open", false, 4), thread("done", true, 4), thread("seen", true, null)],
      new Set(["seen"]),
      NOW,
    );
    expect(
      views.map((view) =>
        view.kind === "thread" ? [view.where, view.resolved, view.folded] : null,
      ),
    ).toEqual([
      ["src/a.ts:4", false, false],
      ["src/a.ts:4", true, true],
      ["src/a.ts", true, false],
    ]);
    expect(views[0]?.kind === "thread" && views[0].comments.map((one) => one.age)).toEqual([
      "1h",
      "2d",
    ]);
  });
});

const DETAIL: Detail = {
  body: "Body",
  runs: [],
  rules: null,
  changes: [],
  discussions: [{ kind: "comment", id: "c", comment: said("hi") }],
  jobs: [
    job("build", "CI", "failure"),
    job("lint", "CI", "success"),
    job("ext", null, "success", true),
  ],
};

const failed = (last: Detail | null): EntryState<Detail, ForgeError> => ({
  status: "error",
  error: { kind: "rate_limited" },
  last,
  failures: 1,
  retryAt: NOW,
  signature: "",
});

describe("extraView", () => {
  test("has nothing for a row without detail, and says when it loads", () => {
    expect(extraView(null, new Set(), NO_HISTORY, NOW)).toEqual({ kind: "none" });
    expect(extraView({ status: "loading" }, new Set(), NO_HISTORY, NOW)).toEqual({
      kind: "loading",
    });
  });

  test("shows a fetched detail", () => {
    const view = extraView(
      { status: "ok", value: DETAIL, at: NOW, signature: "" },
      new Set(),
      NO_HISTORY,
      NOW,
    );
    expect(view).toMatchObject({ kind: "ok", body: "Body", stale: null });
    expect(view.kind === "ok" && view.groups.map((group) => group.name)).toEqual(["CI", "Other"]);
    expect(view.kind === "ok" && view.discussions.map((one) => one.id)).toEqual(["c"]);
  });

  test("keeps the last detail under the error, else shows the error", () => {
    expect(extraView(failed(DETAIL), new Set(), NO_HISTORY, NOW)).toMatchObject({
      kind: "ok",
      stale: "rate limited",
    });
    expect(extraView(failed(null), new Set(), NO_HISTORY, NOW)).toEqual({
      kind: "error",
      message: "rate limited",
    });
  });
});

const read = (value: Detail) => ({ status: "ok", value, at: NOW, signature: "" }) as const;
const groupsOf = (value: Detail, expanded: readonly string[] = []) => {
  const view = extraView(read(value), new Set(expanded), NO_HISTORY, NOW);
  if (view.kind !== "ok") throw new Error("not read");
  return view.groups;
};
const stops = (value: Detail, expanded: readonly string[] = []) =>
  stopsOf(extraView(read(value), new Set(expanded), NO_HISTORY, NOW)).map(({ id }) => id);

const folds = (value: Detail, id: string) => groupsOf(value, [id]).map((one) => one.folded);

const inRun = (id: string, runId: number, group = "CI"): Job => ({
  ...job(id, group, "success"),
  control: { kind: "run", repo: REPO, runId, jobId: 1, playable: false },
});

const at = (state: CiState): Detail => ({ ...DETAIL, jobs: [job("a", "CI", state)] });

describe("the groups of checks", () => {
  test.each([
    ["success", true],
    ["skipped", true],
    ["neutral", true],
    ["failure", false],
    ["canceled", false],
    ["running", false],
    ["queued", false],
    ["manual", false],
  ] satisfies [CiState, boolean][])(
    "one that is %s is folded: %p, until toggled",
    (state, folded) => {
      const value: Detail = { ...DETAIL, jobs: [job("a", "CI", state)] };
      const [group] = groupsOf(value);
      expect(group?.folded).toBe(folded);
      expect(groupsOf(value, [group?.toggle ?? ""])[0]?.folded).toBe(!folded);
    },
  );

  test("one folded by hand while it ran is folded once it passed, not opened", () => {
    const toggled = [groupsOf(at("running"))[0]?.toggle ?? ""];
    expect(groupsOf(at("running"), toggled)[0]?.folded).toBe(true);
    expect(groupsOf(at("success"), toggled)[0]?.folded).toBe(true);
  });

  test("toggling one leaves the others", () => {
    const passed: Detail = {
      ...DETAIL,
      jobs: [job("a", "CI", "success"), job("b", "Lint", "success")],
    };
    const running: Detail = {
      ...DETAIL,
      jobs: [job("a", "CI", "running"), job("b", "Lint", "running")],
    };
    expect(folds(passed, openId("group:CI"))).toEqual([false, true]);
    expect(folds(running, shutId("group:CI"))).toEqual([true, false]);
  });

  test("a run says what started it and what it took; another check does not", () => {
    const time = { startedAt: "2026-12-02T11:00:00Z", endedAt: "2026-12-02T11:20:00Z" };
    const value: Detail = {
      ...DETAIL,
      runs: [origin(1, "pull_request")],
      jobs: [{ ...job("a", "CI", "success"), time }, job("b", "Netlify", "success", true)],
    };
    const [ci, netlify] = groupsOf(value);
    expect(ci).toMatchObject({
      id: runGroupId(1),
      toggle: openId(runGroupId(1)),
      counts: "1 passed",
      facts: "pull request · took 20m · 20m of runner time",
    });
    expect(netlify).toMatchObject({ id: "group:Netlify", run: null, facts: null });
    const queued: Detail = { ...value, jobs: [job("a", "CI", "queued")] };
    expect(groupsOf({ ...queued, runs: [origin(1, "push", false)] })[0]?.facts).toBe("push");
  });

  test("the keyboard stops on each group, and on the jobs of the open ones", () => {
    expect(stops(DETAIL)).toEqual(["group:CI", "build", "lint", "group:Other"]);
    expect(stops(DETAIL, [openId("group:Other")])).toEqual([
      "group:CI",
      "build",
      "lint",
      "group:Other",
      "ext",
    ]);
    expect(stops(DETAIL, [shutId("group:CI")])).toEqual(["group:CI", "group:Other"]);
    const view = extraView(read(DETAIL), new Set(), NO_HISTORY, NOW);
    expect(stopsOf(view).map(({ kind }) => kind)).toEqual(["group", "job", "job", "group"]);
    expect(stopsOf({ kind: "loading" })).toEqual([]);
  });
});
