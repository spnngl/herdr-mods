import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import {
  CHECKS_ID,
  detailSource,
  discussionViews,
  extraView,
  jobGroups,
  jobOrder,
  passedChecks,
} from "../src/core/detail";
import type { CiState, Comment, Detail, Discussion, ForgeError, Job } from "../src/core/model";
import { sorted } from "../src/core/sorted";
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
  state,
  url: `https://ci/${id}`,
  time: null,
  control: external
    ? { kind: "external" }
    : { kind: "run", repo: REPO, runId: 1, jobId: 1, playable: false },
});

describe("jobGroups", () => {
  test("groups the same jobs once", () => {
    const jobs = [job("lint", "CI", "success")];
    expect(jobGroups(jobs)).toBe(jobGroups(jobs));
    expect(jobGroups([...jobs])).not.toBe(jobGroups(jobs));
  });

  test("groups by workflow, worst group and job first, commit statuses last as Other", () => {
    const groups = jobGroups([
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
    const groups = jobGroups([job("b", "Beta", "success"), job("a", "Alpha", "success")]);
    expect(groups.map((group) => group.name)).toEqual(["Alpha", "Beta"]);
  });

  test("marks the jobs it can read the log of", () => {
    const [group] = jobGroups([job("mine", "CI", "success"), job("theirs", "CI", "success", true)]);
    expect(group?.jobs).toEqual([
      { id: "mine", name: "mine", state: "success", url: "https://ci/mine", log: true, time: null },
      {
        id: "theirs",
        name: "theirs",
        state: "success",
        url: "https://ci/theirs",
        log: false,
        time: null,
      },
    ]);
  });

  test("keeps every job once, and each group's state is its jobs' rollup", () => {
    const groupName = fc.constantFrom(null, "CI", "Lint", "Netlify");
    const jobs = fc.uniqueArray(
      fc.record({ id: fc.string(), group: groupName, state: fc.constantFrom(...CI_STATES) }),
      { selector: (one) => one.id },
    );
    fc.assert(
      fc.property(jobs, (drawn) => {
        const groups = jobGroups(drawn.map((one) => job(one.id, one.group, one.state)));
        const listed = groups.flatMap((group) => group.jobs.map((one) => one.id));
        expect(sorted(listed, byText)).toEqual(
          sorted(
            drawn.map((one) => one.id),
            byText,
          ),
        );
        for (const group of groups) {
          expect(group.jobs.length).toBeGreaterThan(0);
          expect<unknown>(group.state).toBe(group.jobs[0]?.state);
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
    expect(extraView(null, new Set(), NOW)).toEqual({ kind: "none" });
    expect(extraView({ status: "loading" }, new Set(), NOW)).toEqual({ kind: "loading" });
  });

  test("shows a fetched detail", () => {
    const view = extraView({ status: "ok", value: DETAIL, at: NOW, signature: "" }, new Set(), NOW);
    expect(view).toMatchObject({ kind: "ok", body: "Body", stale: null });
    expect(view.kind === "ok" && view.groups.map((group) => group.name)).toEqual(["CI", "Other"]);
    expect(view.kind === "ok" && view.discussions.map((one) => one.id)).toEqual(["c"]);
  });

  test("keeps the last detail under the error, else shows the error", () => {
    expect(extraView(failed(DETAIL), new Set(), NOW)).toMatchObject({
      kind: "ok",
      stale: "rate limited",
    });
    expect(extraView(failed(null), new Set(), NOW)).toEqual({
      kind: "error",
      message: "rate limited",
    });
  });
});

describe("jobOrder", () => {
  test("lists the jobs as the pane does, and none before the detail is there", () => {
    const view = extraView({ status: "ok", value: DETAIL, at: NOW, signature: "" }, new Set(), NOW);
    expect(jobOrder(view).map((one) => one.id)).toEqual(["build", "lint", "ext"]);
    expect(jobOrder({ kind: "loading" })).toEqual([]);
  });

  test("lists none while the passed checks are folded, all once unfolded", () => {
    const passed: Detail = { ...DETAIL, jobs: [job("lint", "CI", "success")] };
    const state = { status: "ok", value: passed, at: NOW, signature: "" } as const;
    const folded = extraView(state, new Set(), NOW);
    expect(folded).toMatchObject({ kind: "ok", checks: "1 check passed" });
    expect(jobOrder(folded)).toEqual([]);
    const unfolded = extraView(state, new Set([CHECKS_ID]), NOW);
    expect(unfolded).toMatchObject({ kind: "ok", checks: null });
    expect(jobOrder(unfolded).map((one) => one.id)).toEqual(["lint"]);
  });
});

describe("passedChecks", () => {
  test.each([
    [[], null],
    [["success", "success"], "All 2 checks passed"],
    [["success", "skipped", "neutral"], "1 check passed, 2 skipped"],
    [["success", "success", "skipped"], "2 checks passed, 1 skipped"],
    [["success", "failure"], null],
    [["success", "running"], null],
    [["queued"], null],
    [["manual"], null],
    [["canceled"], null],
  ] as const)("%j", (states, text) => {
    expect(passedChecks(states.map((state, i) => job(String(i), "CI", state)))).toBe(text);
  });

  test("folds exactly when no check failed, runs, or waits", () => {
    fc.assert(
      fc.property(fc.array(fc.constantFrom(...CI_STATES), { minLength: 1 }), (states) => {
        const jobs = states.map((state, i) => job(String(i), "CI", state));
        const quiet = states.every((state) => ["success", "skipped", "neutral"].includes(state));
        expect(passedChecks(jobs) !== null).toBe(quiet);
      }),
    );
  });
});
