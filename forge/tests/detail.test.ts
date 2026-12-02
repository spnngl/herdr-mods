import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { detailSource, discussionViews, extraView, jobGroups, jobOrder } from "../src/core/detail";
import { prKey } from "../src/core/model";
import type {
  BranchCi,
  CiState,
  Comment,
  Detail,
  Discussion,
  ForgeError,
  Job,
  Listing,
  PullRequest,
} from "../src/core/model";
import { sorted } from "../src/core/sorted";
import type { EntryState } from "../src/core/store";
import type { AccountInput, BranchRow, InboxRow, PrRow } from "../src/core/view";
import { account } from "./accounts";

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
const NOW = Date.parse("2026-12-02T12:00:00Z");
const gh = account("gh");
const work = account("work", { host: "ghe.example.io" });
const REPO = { host: "github.com", path: "org/repo" };

function pr(number: number, fields: Partial<PullRequest> = {}): PullRequest {
  return {
    key: prKey(gh.id, REPO, number),
    account: gh.id,
    id: `id${number}`,
    number,
    title: `Title ${number}`,
    url: `https://github.com/org/repo/pull/${number}`,
    author: "me",
    draft: false,
    repo: REPO,
    head: { repo: REPO, branch: "feature", sha: "abc" },
    base: "main",
    review: "none",
    mergeable: "clean",
    ci: { kind: "known", state: "success", url: "https://ci" },
    roles: ["author"],
    mergeMethods: ["merge"],
    updatedAt: "2026-12-01T12:00:00Z",
    unread: 0,
    ...fields,
  };
}

const MAIN: BranchCi = {
  ref: { repo: REPO, branch: "main" },
  url: "https://github.com/org/repo/commit/abc",
  ci: { kind: "known", state: "failure", url: "https://github.com/org/repo/commit/abc" },
};

const listing = (prs: readonly PullRequest[], branches: readonly BranchCi[] = []): Listing => ({
  prs,
  inbox: [],
  branches,
});

const ok = (value: Listing): EntryState<Listing, ForgeError> => ({
  status: "ok",
  value,
  at: NOW,
  signature: "",
});

const prRow = (number: number): PrRow => ({
  kind: "pr",
  id: `mine:${number}`,
  key: prKey(gh.id, REPO, number),
  repo: REPO.path,
  number,
  title: "",
  author: "me",
  draft: false,
  ci: null,
  review: "none",
  conflicts: false,
  unread: 0,
  age: "1d",
  url: "",
  actionable: false,
  spaces: [],
});

const branchRow = (key: string): BranchRow => ({
  kind: "branch",
  id: `pipelines:${key}`,
  key,
  repo: REPO.path,
  branch: "main",
  ci: null,
  url: "",
  spaces: [],
});

const INBOX: InboxRow = {
  kind: "inbox",
  id: "inbox:gh:1",
  repo: REPO.path,
  title: "",
  reason: "mention",
  age: "1d",
  url: "",
  key: null,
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
    expect(detailSource(accounts, prRow(1))).toEqual({
      key: "gh:org/repo!1",
      signature: "2026-12-01T12:00:00Z\0success",
      account: gh,
      target: { kind: "pr", pr: pr(1) },
    });
    expect(detailSource(accounts, prRow(2))?.signature).toBe("2026-12-01T12:00:00Z\0none");
  });

  test("finds a branch row's branch, signed by its head commit and CI", () => {
    expect(detailSource(accounts, branchRow("github.com/org/repo@main"))).toEqual({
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
    expect(detailSource(failed, prRow(1))?.account).toBe(gh);
    expect(detailSource(failed, branchRow("github.com/org/repo@main"))?.signature).toBe(
      "https://github.com/org/repo/commit/abc\0none",
    );
  });

  test.each([
    ["an inbox item", INBOX],
    ["a PR no listing has", prRow(9)],
    ["a branch no listing has", branchRow("github.com/org/repo@gone")],
  ])("has none for %s", (_, row) => {
    expect(detailSource(accounts, row)).toBeNull();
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
    expect(detailSource(failed, prRow(1))).toBeNull();
  });
});

const job = (id: string, group: string | null, state: CiState, external = false): Job => ({
  id,
  name: id,
  group,
  state,
  url: `https://ci/${id}`,
  control: external
    ? { kind: "external" }
    : { kind: "github-actions", repo: REPO, runId: 1, jobId: 1 },
});

describe("jobGroups", () => {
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
      { id: "mine", name: "mine", state: "success", url: "https://ci/mine", log: true },
      { id: "theirs", name: "theirs", state: "success", url: "https://ci/theirs", log: false },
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
  discussions: [{ kind: "comment", id: "c", comment: said("hi") }],
  jobs: [
    job("build", "CI", "failure"),
    job("lint", "CI", "success"),
    job("ext", null, "success", true),
  ],
};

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
    const failed = (last: Detail | null): EntryState<Detail, ForgeError> => ({
      status: "error",
      error: { kind: "rate_limited" },
      last,
      failures: 1,
      retryAt: NOW,
      signature: "",
    });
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
});
