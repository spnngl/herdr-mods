import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { SECTIONS } from "../src/core/config";
import { ALL } from "../src/core/filter";
import { NO_GIT, spaceRepos } from "../src/core/git";
import type { SpaceGit } from "../src/core/git";
import { prKey } from "../src/core/model";
import type { BranchCi, ForgeError, InboxItem, Listing, PullRequest } from "../src/core/model";
import { err, ok } from "../src/core/result";
import type { EntryState } from "../src/core/store";
import { actionable, age, describeError, listView, readRepos, repoNames } from "../src/core/view";
import type { ListInput, SpaceInput } from "../src/core/view";
import { account } from "./accounts";
import { detailIn, filterOf } from "./rows";

type AccountState = EntryState<Listing, ForgeError>;

const NOW = Date.parse("2026-12-02T12:00:00Z");
const gh = account("gh");

/** A PR you authored, green and quiet; `fields` override the defaults. */
function pr(number: number, fields: Partial<PullRequest> = {}): PullRequest {
  const repo = { host: "github.com", path: "org/repo" };
  return {
    key: prKey(gh.id, repo, number),
    account: gh.id,
    id: `id${number}`,
    number,
    forge: "github",
    title: `Title ${number}`,
    url: `https://github.com/org/repo/pull/${number}`,
    author: "me",
    draft: false,
    repo,
    head: { repo, branch: "feature", sha: "abc" },
    base: "main",
    review: "none",
    mergeable: "clean",
    ci: { kind: "known", state: "success", url: "https://ci" },
    roles: ["author"],
    mergeMethods: ["merge"],
    autoMerge: false,
    size: null,
    updatedAt: "2026-12-01T12:00:00Z",
    unread: 0,
    ...fields,
  };
}

function item(id: string, fields: Partial<InboxItem> = {}): InboxItem {
  return {
    id,
    account: gh.id,
    title: `About ${id}`,
    reason: "mention",
    repo: { host: "github.com", path: "org/repo" },
    subject: { kind: "other", url: `https://github.com/org/repo/issues/${id}` },
    updatedAt: "2026-12-01T12:00:00Z",
    ...fields,
  };
}

const listed = (
  prs: readonly PullRequest[],
  inbox: readonly InboxItem[] = [],
  branches: readonly BranchCi[] = [],
): AccountState => ({
  status: "ok",
  value: { prs, inbox, branches, restacks: [], merged: [] },
  at: NOW,
  signature: "",
});

const INPUT = {
  sections: SECTIONS,
  spaces: [],
  focusedSpace: null,
  pipelines: [],
  filter: ALL,
  folds: [],
  hidden: new Set(),
  now: NOW,
} as const satisfies Omit<ListInput, "accounts">;

const view = (state: AccountState, fields: Partial<ListInput> = {}) =>
  listView({ ...INPUT, accounts: [{ account: gh, state, busy: false }], ...fields });

const REPO = { host: "github.com", path: "org/repo" };
const FORK = { host: "github.com", path: "me/repo" };

/** A space with `origin` at `remote`, on `branch` tracking `origin/<branch>`. */
function space(
  id: string,
  branch: string | null,
  remote = "git@github.com:org/repo.git",
): SpaceInput {
  const git: SpaceGit = {
    top: null,
    remotes: [{ name: "origin", url: remote }],
    head: branch === null ? null : { branch, upstream: { remote: "origin", branch } },
    defaults: [{ remote: "origin", branch: "main" }],
    sshHosts: {},
  };
  return { id, name: `space ${id}`, repos: ok(spaceRepos(git, [gh])) };
}

const ci = (path: string, branch: string, state: "success" | "failure"): BranchCi => ({
  ref: { repo: { host: "github.com", path }, branch },
  url: `https://github.com/${path}/commit/${branch}`,
  ci: { kind: "known", state, url: `https://github.com/${path}/commit/${branch}` },
});

const ids = (rows: readonly { readonly id: string }[]) => rows.map((row) => row.id);

describe("age", () => {
  test.each([
    ["2026-12-02T12:00:00Z", "now"],
    ["2026-12-02T12:00:30Z", "now"],
    ["2026-12-02T11:59:00Z", "1m"],
    ["2026-12-02T10:01:00Z", "1h"],
    ["2026-12-01T11:00:00Z", "1d"],
    ["2026-11-25T12:00:00Z", "1w"],
    ["2026-01-01T00:00:00Z", "47w"],
  ])("%s is %s", (iso, expected) => {
    expect(age(iso, NOW)).toBe(expected);
  });

  test("is now or a whole number of units", () => {
    fc.assert(
      fc.property(fc.integer({ min: -1e10, max: 1e11 }), (elapsed) =>
        /^(now|[1-9]\d*[wdhm])$/.test(age(new Date(NOW - elapsed).toISOString(), NOW)),
      ),
    );
  });
});

describe("actionable", () => {
  test.each([
    ["a quiet PR of yours", {}, false],
    ["a review request", { roles: ["reviewer"] }, true],
    ["your PR with failed CI", { ci: { kind: "known", state: "failure", url: "" } }, true],
    ["your PR with changes requested", { review: "changes_requested" }, true],
    [
      "someone else's failed CI",
      { roles: ["assignee"], ci: { kind: "known", state: "failure", url: "" } },
      false,
    ],
    [
      "someone else's changes requested",
      { roles: ["mentioned"], review: "changes_requested" },
      false,
    ],
    ["your PR without CI", { ci: { kind: "none" } }, false],
    ["unread news", { roles: ["mentioned"], unread: 1 }, true],
  ] satisfies [string, Partial<PullRequest>, boolean][])("%s: %p", (_label, fields, expected) => {
    expect(actionable(pr(1, fields))).toBe(expected);
  });
});

describe("describeError", () => {
  test.each([
    [{ kind: "auth" }, "the forge rejected the token"],
    [{ kind: "auth_command", exit: null, stderr: "" }, "token_command did not run"],
    [
      { kind: "auth_command", exit: 1, stderr: "not logged in" },
      "token_command exited with 1: not logged in",
    ],
    [{ kind: "rate_limited" }, "rate limited"],
    [{ kind: "network", message: "timed out" }, "timed out"],
    [{ kind: "http", status: 502, message: "Bad Gateway" }, "HTTP 502: Bad Gateway"],
    [{ kind: "schema", message: "no data" }, "unexpected answer: no data"],
  ] satisfies [ForgeError, string][])("%j", (error, text) => {
    expect(describeError(error)).toBe(text);
  });
});

describe("listView", () => {
  test("puts each PR in the section of each of its roles, inbox last", () => {
    const result = view(
      listed(
        [pr(1), pr(2, { roles: ["author", "reviewer", "assignee", "mentioned"] })],
        [item("9")],
      ),
    );
    expect(
      result.sections.map((section) => [section.id, section.title, ids(section.rows)]),
    ).toEqual([
      ["this_space", "This space", []],
      ["review_requested", "Review requested", ["review_requested:gh:org/repo!2"]],
      ["mine", "Mine", ["mine:gh:org/repo!2", "mine:gh:org/repo!1"]],
      ["assigned", "Assigned", ["assigned:gh:org/repo!2"]],
      ["mentioned", "Mentioned", ["mentioned:gh:org/repo!2"]],
      ["pipelines", "Pipelines", []],
      ["inbox", "Inbox", ["inbox:gh:9"]],
    ]);
    expect(ids(result.rows)).toEqual(result.sections.flatMap((section) => ids(section.rows)));
  });

  test("shows only the configured sections, in their order", () => {
    const result = view(listed([pr(1, { roles: ["author", "reviewer"] })]), {
      sections: ["inbox", "mine", "this_space"],
    });
    expect(result.sections.map((section) => section.id)).toEqual(["inbox", "mine", "this_space"]);
  });

  test("sorts actionable first, then newest", () => {
    const result = view(
      listed([
        pr(1, { updatedAt: "2026-12-01T00:00:00Z" }),
        pr(2, { updatedAt: "2026-12-02T00:00:00Z" }),
        pr(3, { updatedAt: "2026-11-01T00:00:00Z", review: "changes_requested" }),
      ]),
      { sections: ["mine"] },
    );
    expect(result.rows.map((row) => row.kind === "pr" && row.numberLabel)).toEqual([
      "#3",
      "#2",
      "#1",
    ]);
  });

  test("sorts the inbox newest first", () => {
    const result = view(
      listed(
        [],
        [
          item("old", { updatedAt: "2026-11-01T00:00:00Z" }),
          item("new", { updatedAt: "2026-12-01T00:00:00Z" }),
        ],
      ),
      { sections: ["inbox"] },
    );
    expect(ids(result.rows)).toEqual(["inbox:gh:new", "inbox:gh:old"]);
  });

  test("maps a PR row", () => {
    const row = view(
      listed([
        pr(4, {
          draft: true,
          mergeable: "conflicts",
          autoMerge: true,
          size: { additions: 51, deletions: 11, files: 4 },
          review: "approved",
          unread: 2,
          ci: { kind: "none" },
        }),
      ]),
      { sections: ["mine"] },
    ).rows[0];
    expect(row).toEqual({
      kind: "pr",
      id: "mine:gh:org/repo!4",
      key: prKey(gh.id, { host: "github.com", path: "org/repo" }, 4),
      repo: "org/repo",
      numberLabel: "#4",
      title: "Title 4",
      author: "me",
      draft: true,
      ci: null,
      review: "approved",
      conflicts: true,
      autoMerge: true,
      lines: "+51 −11",
      unread: 2,
      age: "1d",
      url: "https://github.com/org/repo/pull/4",
      actionable: true,
      spaces: [],
      stack: null,
      restack: null,
    });
  });

  test("maps an inbox row, with the PR it is about", () => {
    const key = prKey(gh.id, { host: "github.com", path: "org/repo" }, 5);
    const result = view(
      listed(
        [],
        [
          item("1", { subject: { kind: "pr", key, url: "https://github.com/org/repo/pull/5" } }),
          item("2"),
        ],
      ),
      { sections: ["inbox"] },
    );
    expect(result.rows).toEqual([
      {
        kind: "inbox",
        id: "inbox:gh:1",
        repo: "org/repo",
        title: "About 1",
        reason: "mention",
        age: "1d",
        url: "https://github.com/org/repo/pull/5",
        key,
        account: gh.id,
        thread: "1",
      },
      expect.objectContaining({
        id: "inbox:gh:2",
        key: null,
        url: "https://github.com/org/repo/issues/2",
      }),
    ]);
  });

  test.each([
    ["", [1, 2, 3]],
    ["  ", [1, 2, 3]],
    ["FIX", [1]],
    ["other/", [2]],
    ["bob", [3]],
    ["#3", [3]],
    ["repo:!(other || images) and author:me", [1]],
    ["branch:feature !author:bob", [1, 2]],
    ["nothing", []],
  ])("filters PRs on repo, title, author and #number: %j", (filter, numbers) => {
    const result = view(
      listed([
        pr(1, { title: "Fix the thing", updatedAt: "2026-12-01T03:00:00Z" }),
        pr(2, {
          repo: { host: "github.com", path: "other/repo" },
          updatedAt: "2026-12-01T02:00:00Z",
        }),
        pr(3, { author: "Bob", updatedAt: "2026-12-01T01:00:00Z" }),
      ]),
      { sections: ["mine"], filter: filterOf(filter) },
    );
    expect(result.rows.map((row) => row.kind === "pr" && row.numberLabel)).toEqual(
      numbers.map((number) => `#${number}`),
    );
  });

  test.each(["!7", "#7"])("finds a GitLab MR by %s", (filter) => {
    const result = view(listed([pr(7, { forge: "gitlab" }), pr(8)]), {
      sections: ["mine"],
      filter: filterOf(filter),
    });
    expect(result.rows.map((row) => row.kind === "pr" && row.numberLabel)).toEqual(["!7"]);
  });

  test("filters the inbox on repo and title", () => {
    const result = view(
      listed(
        [],
        [
          item("1", { title: "Deploy" }),
          item("2", { repo: { host: "h", path: "x/deploy" } }),
          item("3"),
        ],
      ),
      {
        sections: ["inbox"],
        filter: filterOf("deploy"),
      },
    );
    expect(ids(result.rows)).toEqual(["inbox:gh:1", "inbox:gh:2"]);
  });

  test("shows a chip per account", () => {
    const other = account("other");
    const failed: AccountState = {
      status: "error",
      error: { kind: "rate_limited" },
      last: null,
      failures: 1,
      retryAt: NOW + 90_000,
      signature: "",
    };
    const result = listView({
      ...INPUT,
      accounts: [
        { account: gh, state: { status: "loading" }, busy: true },
        { account: other, state: failed, busy: false },
        { account: account("ok"), state: listed([]), busy: true },
        { account: account("late"), state: { ...failed, retryAt: NOW - 1 }, busy: true },
      ],
    });
    expect(result.accounts).toEqual([
      { id: gh.id, hidden: false, status: "loading" },
      { id: other.id, hidden: false, status: "error", message: "rate limited", retryInMin: 2 },
      { id: account("ok").id, hidden: false, status: "ok", busy: true },
      {
        id: account("late").id,
        hidden: false,
        status: "error",
        message: "rate limited",
        retryInMin: 0,
      },
    ]);
  });

  test("leaves out the rows of hidden accounts, and keeps their chips", () => {
    const other = account("other");
    const theirs = pr(2, { account: other.id, key: prKey(other.id, REPO, 2) });
    const result = listView({
      ...INPUT,
      accounts: [
        { account: gh, state: listed([pr(1)]), busy: false },
        { account: other, state: listed([theirs]), busy: false },
      ],
      hidden: new Set([gh.id]),
    });
    expect(result.rows.map((row) => row.key)).toEqual([theirs.key]);
    expect(result.accounts.map((chip) => [chip.id, chip.hidden])).toEqual([
      [gh.id, true],
      [other.id, false],
    ]);
  });

  test("a chip says its error on one line", () => {
    const failed: AccountState = {
      status: "error",
      error: { kind: "http", status: 500, message: " first\n  second \n" },
      last: null,
      failures: 1,
      retryAt: NOW,
      signature: "",
    };
    const result = listView({ ...INPUT, accounts: [{ account: gh, state: failed, busy: false }] });
    expect(result.accounts[0]).toMatchObject({ message: "HTTP 500: first second" });
  });

  test("keeps a failed account's last listing on screen", () => {
    const last = { prs: [pr(1)], inbox: [item("1")], branches: [], restacks: [], merged: [] };
    const failed: AccountState = {
      status: "error",
      error: { kind: "auth" },
      last,
      failures: 1,
      retryAt: NOW,
      signature: "",
    };
    expect(ids(view(failed).rows)).toEqual(["mine:gh:org/repo!1", "inbox:gh:1"]);
    expect(view({ ...failed, last: null }).rows).toEqual([]);
    expect(view({ status: "loading" }).rows).toEqual([]);
  });
});

const accounts = (prs: readonly PullRequest[], inbox: readonly InboxItem[] = []) => [
  { account: gh, state: listed(prs, inbox), busy: false },
];

function firstRow(prs: readonly PullRequest[], inbox: readonly InboxItem[] = []) {
  const row = listView({ ...INPUT, accounts: accounts(prs, inbox) }).rows[0];
  if (row === undefined) throw new Error("no row");
  return row;
}

describe("detailView", () => {
  test("describes a PR", () => {
    const one = pr(4, { roles: ["author", "reviewer"], review: "changes_requested", unread: 1 });
    expect(detailIn(accounts([one]), firstRow([one]), NOW)).toEqual({
      title: "Title 4",
      ref: "org/repo#4",
      url: "https://github.com/org/repo/pull/4",
      facts: [
        { label: "Author", value: "me" },
        { label: "Branch", value: "feature → main" },
        { label: "Review", value: "changes requested" },
        { label: "Merge", value: "ready" },
        { label: "CI", value: "success" },
        { label: "You are", value: "author, reviewer" },
        { label: "Spaces", value: "none" },
        { label: "Updated", value: "1d" },
        { label: "Unread", value: "1" },
      ],
    });
  });

  test.each([
    [{ draft: true }, "title", "[draft] Title 1"],
    [
      { head: { repo: { host: "github.com", path: "me/repo" }, branch: "fix", sha: "a" } },
      "Branch",
      "me/repo:fix → main",
    ],
    [{ head: { repo: null, branch: "fix", sha: "a" } }, "Branch", "deleted fork:fix → main"],
    [{ ci: { kind: "none" } }, "CI", "none"],
    [{ review: "required" }, "Review", "review required"],
    [{ review: "approved" }, "Review", "approved"],
    [{ review: "none" }, "Review", "none"],
    [{ mergeable: "conflicts" }, "Merge", "conflicts"],
    [{ mergeable: "blocked" }, "Merge", "blocked"],
    [{ mergeable: "behind" }, "Merge", "behind main"],
    [{ mergeable: "unknown" }, "Merge", "unknown"],
  ] satisfies [Partial<PullRequest>, string, string][])(
    "%j shows %s %s",
    (fields, label, value) => {
      const one = pr(1, fields);
      const detail = detailIn(accounts([one]), firstRow([one]), NOW);
      const shown =
        label === "title"
          ? detail?.title
          : detail?.facts.find((fact) => fact.label === label)?.value;
      expect(shown).toBe(value);
    },
  );

  test("describes an inbox item", () => {
    const row = firstRow([], [item("1", { reason: "review_requested" })]);
    expect(detailIn(accounts([]), row, NOW)).toEqual({
      title: "About 1",
      ref: "org/repo",
      url: "https://github.com/org/repo/issues/1",
      facts: [
        { label: "Reason", value: "review requested" },
        { label: "Updated", value: "1d" },
      ],
    });
  });

  test("is null once the PR left the listings", () => {
    expect(detailIn(accounts([]), firstRow([pr(1)]), NOW)).toBeNull();
  });
});

const thisSpace = (spaces: readonly SpaceInput[], state: AccountState, focused = "s1") =>
  view(state, { sections: ["this_space"], spaces, focusedSpace: focused }).sections[0];

describe("This space", () => {
  test.each([
    ["no space is focused", [], "No space is focused."],
    ["git is not read yet", [{ id: "s1", name: "s", repos: null }], "Reading git…"],
    [
      "the folder has no forge remote",
      [{ id: "s1", name: "s", repos: ok(spaceRepos(NO_GIT, [gh])) }],
      "No forge remote here.",
    ],
    [
      "git did not run",
      [{ id: "s1", name: "s", repos: err("git took longer than 5 s") }],
      "Cannot read git: git took longer than 5 s",
    ],
    ["HEAD is detached", [space("s1", null)], "No branch checked out."],
    ["no PR has its branch", [space("s1", "other")], "No open PR for other."],
  ] satisfies [string, SpaceInput[], string][])("notes when %s", (_label, spaces, note) => {
    expect(thisSpace(spaces, listed([pr(1)]))).toEqual({
      id: "this_space",
      title: "This space",
      rows: [],
      note,
      fold: null,
    });
  });

  test("lists the PRs on the focused space's branch, yours or not", () => {
    const theirs = pr(2, { roles: [], author: "bob" });
    const elsewhere = pr(3, { head: { repo: REPO, branch: "other", sha: "c" } });
    const section = thisSpace(
      [space("s1", "feature"), space("s2", "other")],
      listed([pr(1), theirs, elsewhere]),
    );
    expect(ids(section?.rows ?? [])).toEqual([
      "this_space:gh:org/repo!1",
      "this_space:gh:org/repo!2",
    ]);
    expect(section?.note).toBeNull();
  });

  test("is about the focused space, wherever it is in the list", () => {
    const spaces = [space("s1", "feature"), space("s2", "other")];
    expect(thisSpace(spaces, listed([pr(1)]), "s2")?.note).toBe("No open PR for other.");
  });

  test("matches a fork PR by its head repo among the space's remotes", () => {
    const fromFork = pr(1, { head: { repo: FORK, branch: "feature", sha: "a" } });
    const onFork = space("s1", "feature", "git@github.com:me/repo.git");
    expect(ids(thisSpace([onFork], listed([fromFork]))?.rows ?? [])).toEqual([
      "this_space:gh:org/repo!1",
    ]);
    expect(thisSpace([space("s1", "feature")], listed([fromFork]))?.rows).toEqual([]);
  });

  test("shows the branch's CI when it has no PR", () => {
    const section = thisSpace(
      [space("s1", "wip")],
      listed([], [], [ci("org/repo", "wip", "failure"), ci("org/repo", "x", "success")]),
    );
    expect(section?.rows).toEqual([
      {
        kind: "branch",
        id: "this_space:github.com/org/repo@wip",
        key: "github.com/org/repo@wip",
        repo: "org/repo",
        branch: "wip",
        ci: "failure",
        url: "https://github.com/org/repo/commit/wip",
        spaces: [{ id: "s1", name: "space s1" }],
      },
    ]);
  });
});

describe("Pipelines", () => {
  test("shows the asked pipelines the forge has, in their order", () => {
    const result = view(
      listed(
        [],
        [],
        [
          ci("org/repo", "main", "success"),
          ci("org/b", "main", "failure"),
          ci("org/repo", "wip", "success"),
        ],
      ),
      {
        sections: ["pipelines"],
        spaces: [space("s1", "main"), space("s2", "wip")],
        pipelines: [
          { repo: { host: "github.com", path: "org/b" }, branch: "main" },
          { repo: { host: "github.com", path: "org/gone" }, branch: "main" },
          { repo: REPO, branch: "main" },
        ],
      },
    );
    expect(
      result.rows.map(
        (row) => row.kind === "branch" && [row.key, row.ci, row.spaces.map((s) => s.id)],
      ),
    ).toEqual([
      ["github.com/org/b@main", "failure", []],
      ["github.com/org/repo@main", "success", ["s1"]],
    ]);
  });

  test("filters on repo and branch", () => {
    const result = view(
      listed([], [], [ci("org/repo", "main", "success"), ci("org/b", "release", "success")]),
      {
        sections: ["pipelines"],
        pipelines: [
          { repo: REPO, branch: "main" },
          { repo: { host: "github.com", path: "org/b" }, branch: "release" },
        ],
        filter: filterOf("REL"),
      },
    );
    expect(ids(result.rows)).toEqual(["pipelines:github.com/org/b@release"]);
  });

  test("a branch without CI shows none", () => {
    const quiet: BranchCi = { ...ci("org/repo", "main", "success"), ci: { kind: "none" } };
    const result = view(listed([], [], [quiet]), {
      sections: ["pipelines"],
      pipelines: [quiet.ref],
    });
    expect(result.rows[0]).toMatchObject({ ci: null });
  });
});

test("readRepos keeps the spaces whose git is read", () => {
  const repos = spaceRepos(NO_GIT, [gh]);
  expect(
    readRepos([
      { id: "s1", name: "a", repos: null },
      { id: "s2", name: "b", repos: err("no git") },
      { id: "s3", name: "c", repos: ok(repos) },
    ]),
  ).toEqual([repos]);
});

describe("space chips", () => {
  test("a PR row names every space on its branch", () => {
    const result = view(listed([pr(1)]), {
      sections: ["mine"],
      spaces: [
        space("s1", "feature"),
        space("s2", "other"),
        space("s3", "feature"),
        { id: "s4", name: "x", repos: null },
        { id: "s5", name: "y", repos: err("no git") },
      ],
    });
    expect(result.rows[0]).toMatchObject({
      spaces: [
        { id: "s1", name: "space s1" },
        { id: "s3", name: "space s3" },
      ],
    });
  });
});

describe("detailView of the new rows", () => {
  test("describes a branch", () => {
    const state = listed([], [], [ci("org/repo", "main", "success")]);
    const input = {
      ...INPUT,
      accounts: [{ account: gh, state, busy: false }],
      spaces: [space("s1", "main")],
      pipelines: [{ repo: REPO, branch: "main" }],
    };
    const row = listView({ ...input, sections: ["pipelines"] }).rows[0];
    if (row?.kind !== "branch") throw new Error("no branch row");
    expect(detailIn(input.accounts, row, NOW)).toEqual({
      title: "main",
      ref: "org/repo",
      url: "https://github.com/org/repo/commit/main",
      facts: [
        { label: "CI", value: "success" },
        { label: "Spaces", value: "space s1" },
      ],
    });
    const none = { ...row, ci: null, spaces: [] };
    expect(detailIn(input.accounts, none, NOW)?.facts).toEqual([
      { label: "CI", value: "none" },
      { label: "Spaces", value: "none" },
    ]);
  });

  test("a PR found only by a space's branch says so, and names the space", () => {
    const theirs = pr(1, { roles: [] });
    const state = listed([theirs]);
    const input = {
      ...INPUT,
      accounts: [{ account: gh, state, busy: false }],
      spaces: [space("s1", "feature")],
      focusedSpace: "s1",
    };
    const row = listView({ ...input, sections: ["this_space"] }).rows[0];
    if (row === undefined) throw new Error("no row");
    const facts = detailIn(input.accounts, row, NOW)?.facts ?? [];
    expect(facts.filter((fact) => fact.label === "You are" || fact.label === "Spaces")).toEqual([
      { label: "You are", value: "not involved; a space has its branch" },
      { label: "Spaces", value: "space s1" },
    ]);
  });
});

const named = (...paths: string[]) => [...repoNames(paths.map((repo) => ({ repo }))).values()];

describe("repoNames", () => {
  test("keeps a repo's last part, and the groups that tell it from another", () => {
    expect(named("a/b/api", "a/web", "a/web")).toEqual(["api", "web"]);
    expect(named("a/b/api", "a/c/api", "web")).toEqual(["b/api", "c/api", "web"]);
    expect(named("api", "x/api")).toEqual(["api", "x/api"]);
  });

  test("never gives two repos one name", () => {
    const path = fc
      .array(fc.constantFrom("a", "b", "c"), { minLength: 1, maxLength: 4 })
      .map((parts) => parts.join("/"));
    fc.assert(
      fc.property(fc.uniqueArray(path), (paths) => {
        const names = named(...paths);
        expect(new Set(names).size).toBe(paths.length);
        names.forEach((name, i) => expect(paths[i]?.endsWith(name)).toBe(true));
      }),
    );
  });
});
