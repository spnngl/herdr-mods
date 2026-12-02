import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { SECTIONS } from "../src/core/config";
import { prKey } from "../src/core/model";
import type { ForgeError, InboxItem, PullRequest } from "../src/core/model";
import type { AccountState } from "../src/core/store";
import { actionable, age, describeError, detailView, listQuery, listView } from "../src/core/view";
import type { ListInput } from "../src/core/view";
import { account } from "./accounts";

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

const listed = (prs: readonly PullRequest[], inbox: readonly InboxItem[] = []): AccountState => ({
  status: "ok",
  listing: { prs, inbox, at: NOW },
});

const view = (state: AccountState, fields: Partial<ListInput> = {}) =>
  listView({
    accounts: [{ account: gh, state, busy: false }],
    sections: SECTIONS,
    filter: "",
    now: NOW,
    ...fields,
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

describe("listQuery", () => {
  test.each([
    [SECTIONS, { roles: ["author", "reviewer", "assignee", "mentioned"], inbox: true }],
    [["mentioned", "mine"], { roles: ["author", "mentioned"], inbox: false }],
    [["this_space", "pipelines"], { roles: [], inbox: false }],
    [["inbox"], { roles: [], inbox: true }],
  ] as const)("%j fetches %j", (sections, query) => {
    expect(listQuery(sections)).toEqual(query);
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
      ["review_requested", "Review requested", ["review_requested:gh:org/repo!2"]],
      ["mine", "Mine", ["mine:gh:org/repo!2", "mine:gh:org/repo!1"]],
      ["assigned", "Assigned", ["assigned:gh:org/repo!2"]],
      ["mentioned", "Mentioned", ["mentioned:gh:org/repo!2"]],
      ["inbox", "Inbox", ["inbox:gh:9"]],
    ]);
    expect(ids(result.rows)).toEqual(result.sections.flatMap((section) => ids(section.rows)));
  });

  test("shows only the configured sections, in their order", () => {
    const result = view(listed([pr(1, { roles: ["author", "reviewer"] })]), {
      sections: ["inbox", "mine", "this_space"],
    });
    expect(result.sections.map((section) => section.id)).toEqual(["inbox", "mine"]);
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
    expect(result.rows.map((row) => row.kind === "pr" && row.number)).toEqual([3, 2, 1]);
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
      number: 4,
      title: "Title 4",
      author: "me",
      draft: true,
      ci: null,
      review: "approved",
      conflicts: true,
      unread: 2,
      age: "1d",
      url: "https://github.com/org/repo/pull/4",
      actionable: true,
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
      { sections: ["mine"], filter },
    );
    expect(result.rows.map((row) => row.kind === "pr" && row.number)).toEqual(numbers);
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
        filter: "deploy",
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
    };
    const result = listView({
      accounts: [
        { account: gh, state: { status: "loading" }, busy: true },
        { account: other, state: failed, busy: false },
        { account: account("ok"), state: listed([]), busy: true },
        { account: account("late"), state: { ...failed, retryAt: NOW - 1 }, busy: true },
      ],
      sections: SECTIONS,
      filter: "",
      now: NOW,
    });
    expect(result.accounts).toEqual([
      { id: gh.id, status: "loading" },
      { id: other.id, status: "error", message: "rate limited", retryInMin: 2 },
      { id: account("ok").id, status: "ok", busy: true },
      { id: account("late").id, status: "error", message: "rate limited", retryInMin: 0 },
    ]);
  });

  test("keeps a failed account's last listing on screen", () => {
    const last = { prs: [pr(1)], inbox: [item("1")], at: NOW };
    const failed: AccountState = {
      status: "error",
      error: { kind: "auth" },
      last,
      failures: 1,
      retryAt: NOW,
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
  const row = listView({
    accounts: accounts(prs, inbox),
    sections: SECTIONS,
    filter: "",
    now: NOW,
  }).rows[0];
  if (row === undefined) throw new Error("no row");
  return row;
}

describe("detailView", () => {
  test("describes a PR", () => {
    const one = pr(4, { roles: ["author", "reviewer"], review: "changes_requested", unread: 1 });
    expect(detailView(accounts([one]), firstRow([one]), NOW)).toEqual({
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
    [{ ci: { kind: "none" } }, "CI", "none"],
    [{ review: "required" }, "Review", "review required"],
    [{ review: "approved" }, "Review", "approved"],
    [{ review: "none" }, "Review", "none"],
    [{ mergeable: "conflicts" }, "Merge", "conflicts"],
    [{ mergeable: "blocked" }, "Merge", "blocked"],
    [{ mergeable: "behind" }, "Merge", "behind its base"],
    [{ mergeable: "unknown" }, "Merge", "unknown"],
  ] satisfies [Partial<PullRequest>, string, string][])(
    "%j shows %s %s",
    (fields, label, value) => {
      const one = pr(1, fields);
      const detail = detailView(accounts([one]), firstRow([one]), NOW);
      const shown =
        label === "title"
          ? detail?.title
          : detail?.facts.find((fact) => fact.label === label)?.value;
      expect(shown).toBe(value);
    },
  );

  test("describes an inbox item", () => {
    const row = firstRow([], [item("1", { reason: "review_requested" })]);
    expect(detailView(accounts([]), row, NOW)).toEqual({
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
    expect(detailView(accounts([]), firstRow([pr(1)]), NOW)).toBeNull();
  });
});
