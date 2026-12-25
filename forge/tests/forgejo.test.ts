import { describe, expect, test } from "bun:test";
import { createForgejo } from "../src/core/forges/forgejo";
import type { ListQuery } from "../src/core/forges/adapter";
import { prKey } from "../src/core/model";
import type { ControlledJob, Job, PullRequest, Role } from "../src/core/model";
import type { Exec, Fetch, Http, HttpRequest } from "../src/core/ports";
import { err, ok } from "../src/core/result";
import { account } from "./accounts";
import { NOW, pr } from "./rows";

const fj = account("fj", {
  forge: "forgejo",
  host: "forge.example.io",
  api: "https://forge.example.io/api/v1",
});
const WEB = "https://forge.example.io";
const REPO = { host: "forge.example.io", path: "org/repo" };
const UPDATED = "2026-12-01T10:00:00Z";
const MAX_AGE = 600_000;

type Json = Readonly<Record<string, unknown>>;
type Answer = { readonly status: number; readonly text: string };

const json = (body: unknown, status = 200): Answer => ({ status, text: JSON.stringify(body) });
const refusal = (status: number, message: string): Answer => json({ message, url: WEB }, status);

/** What the fake forge serves; tests change it between polls. */
interface Data {
  /** Search hits per role flag, such as `created`. */
  search: Record<string, Json[]>;
  /** PRs by `owner/repo/number`, lowercase. */
  pulls: Record<string, Json>;
  reviews: Record<string, Json[]>;
  comments: Record<string, Json[]>;
  /** Line comments by review id. */
  lines: Record<string, Json[]>;
  /** Combined statuses by `owner/repo@ref`, lowercase repo. */
  status: Record<string, Json>;
  notifications: Json[];
  /** Answers that win over the above, by `METHOD /path` with a lowercase path. */
  answers: Record<string, Answer>;
}

interface Sent {
  readonly method: string;
  /** The path under the API, as sent. */
  readonly path: string;
  readonly query: string;
  readonly body: unknown;
}

const OPTIONS = {
  full_name: "Org/Repo",
  allow_merge_commits: true,
  allow_squash_merge: true,
  allow_rebase: true,
  default_merge_style: "merge",
};

const issue = (number: number, updatedAt = UPDATED, repo = "Org/Repo"): Json => ({
  number,
  title: `PR ${number}`,
  updated_at: updatedAt,
  repository: { full_name: repo },
});

const pull = (number: number, fields: Json = {}): Json => ({
  id: 100 + number,
  number,
  title: `PR ${number}`,
  body: `Body ${number}`,
  html_url: `${WEB}/org/repo/pulls/${number}`,
  draft: false,
  updated_at: UPDATED,
  mergeable: true,
  user: { login: "me" },
  head: { ref: `feat-${number}`, sha: `sha${number}`, repo: { full_name: "Org/Repo" } },
  base: { ref: "main", repo: OPTIONS },
  requested_reviewers: [],
  ...fields,
});

const combined = (state: string, statuses: readonly Json[] | null, sha = "sha1"): Json => ({
  state,
  sha,
  statuses,
});

const status = (
  state: string,
  context = "ci / build",
  target: string | null = "https://ci.example/1",
): Json => ({
  status: state,
  context,
  target_url: target,
});

const GREEN = combined("success", [status("success")]);

const review = (id: number, state: string, fields: Json = {}): Json => ({
  id,
  state,
  body: "",
  user: { login: "you" },
  dismissed: false,
  submitted_at: UPDATED,
  html_url: `${WEB}/org/repo/pulls/1#issuecomment-${id}`,
  comments_count: 0,
  ...fields,
});

const notification = (id: number, subject: Json): Json => ({
  id,
  updated_at: UPDATED,
  subject: {
    title: `Item ${id}`,
    type: "Pull",
    html_url: `${WEB}/org/repo/pulls/${id}`,
    ...subject,
  },
  repository: { full_name: "Org/Repo", html_url: `${WEB}/org/repo` },
});

/** Your PRs `numbers` in org/repo, green and without reviews. */
function data(numbers: readonly number[] = [1]): Data {
  return {
    search: { created: numbers.map((number) => issue(number)) },
    pulls: Object.fromEntries(numbers.map((number) => [`org/repo/${number}`, pull(number)])),
    reviews: {},
    comments: {},
    lines: {},
    status: Object.fromEntries(
      numbers.map((number) => [`org/repo@sha${number}`, { ...GREEN, sha: `sha${number}` }]),
    ),
    notifications: [],
    answers: {},
  };
}

const ROLE_FLAGS = ["created", "review_requested", "assigned", "mentioned"];

function page<T>(items: readonly T[], query: URLSearchParams): T[] {
  const limit = Number(query.get("limit"));
  const start = (Number(query.get("page")) - 1) * limit;
  return items.slice(start, start + limit);
}

const PULL = /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/;
const REVIEWS = /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/reviews$/;
const LINES = /^\/repos\/[^/]+\/[^/]+\/pulls\/\d+\/reviews\/(\d+)\/comments$/;
const PULLS = /^\/repos\/([^/]+\/[^/]+)\/pulls$/;
const COMMENTS = /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/comments$/;
const STATUS = /^\/repos\/([^/]+\/[^/]+)\/commits\/([^/]+)\/status$/;

/** The fake forge's answer, by path. */
function route(forge: Data, request: Sent): Answer {
  const path = request.path.toLowerCase();
  const fixed = forge.answers[`${request.method} ${path}`];
  if (fixed !== undefined) return fixed;
  const query = new URLSearchParams(request.query);
  if (request.method !== "GET") return json({});
  if (path === "/repos/issues/search") {
    const flag = ROLE_FLAGS.find((name) => query.get(name) === "true") ?? "";
    return json(page(forge.search[flag] ?? [], query));
  }
  if (path === "/notifications") return json(page(forge.notifications, query));
  let match = PULL.exec(path);
  if (match !== null) {
    const found = forge.pulls[`${match[1]}/${match[2]}`];
    return found === undefined ? refusal(404, "pull not found") : json(found);
  }
  match = REVIEWS.exec(path);
  if (match !== null) return json(page(forge.reviews[`${match[1]}/${match[2]}`] ?? [], query));
  match = LINES.exec(path);
  if (match !== null) return json(forge.lines[match[1] ?? ""] ?? []);
  match = PULLS.exec(path);
  if (match !== null)
    return json(
      Object.entries(forge.pulls)
        .filter(([key]) => key.startsWith(`${match?.[1]}/`))
        .map(([, found]) => found),
    );
  match = COMMENTS.exec(path);
  if (match !== null) return json(forge.comments[`${match[1]}/${match[2]}`] ?? []);
  match = STATUS.exec(request.path);
  if (match !== null) {
    const ref = decodeURIComponent(match[2] ?? "");
    return json(forge.status[`${match[1]?.toLowerCase()}@${ref}`] ?? combined("", null, ""));
  }
  return refusal(404, "not found");
}

const sent = (request: HttpRequest): Sent => {
  const url = new URL(request.url);
  return {
    method: request.method,
    path: url.pathname.replace(/^\/api\/v1/, ""),
    query: url.search,
    body: request.body === undefined ? null : JSON.parse(request.body),
  };
};

/** A fake Forgejo over `forge`, an adapter on a clock you move, and what it was asked. */
function fake(forge: Data) {
  const clock = { now: NOW };
  const seen: Sent[] = [];
  const http: Http = async (request) => {
    const asked = sent(request);
    seen.push(asked);
    return ok(route(forge, asked));
  };
  const adapter = createForgejo(() => clock.now);
  /** The `METHOD /path` asked since the last call. */
  const asked = (() => {
    let read = 0;
    return () => {
      const fresh = seen.slice(read).map((request) => `${request.method} ${request.path}`);
      read = seen.length;
      return fresh;
    };
  })();
  return { adapter, http, seen, clock, asked };
}

const MINE: ListQuery = { roles: ["author"], inbox: true };

async function listed(forge: Data, query: ListQuery = MINE) {
  const { adapter, http } = fake(forge);
  const answer = await adapter.list(fj, http, query);
  if (!answer.ok) throw new Error(`listing failed: ${JSON.stringify(answer.error)}`);
  return answer.value;
}

async function onlyPr(forge: Data): Promise<PullRequest> {
  const { prs } = await listed(forge);
  const [first] = prs;
  if (first === undefined) throw new Error("no PR listed");
  return first;
}

/** Forge `data()` with PR 1 changed by `fields`. */
function withPull(fields: Json): Data {
  const forge = data();
  forge.pulls["org/repo/1"] = pull(1, fields);
  return forge;
}

const offline: Http = async () => err({ kind: "network", message: "offline" });
const noFetch: Fetch = async () => err("no fetch in this test");
const noExec: Exec = async () => err("no exec in this test");

const FIRST_POLL = [
  "GET /repos/issues/search",
  "GET /notifications",
  "GET /repos/Org/Repo/pulls/1",
  "GET /repos/Org/Repo/pulls/1/reviews",
  "GET /repos/Org/Repo/commits/sha1/status",
];
const QUIET_POLL = ["GET /repos/issues/search", "GET /notifications"];

describe("list", () => {
  test("maps a PR", async () => {
    expect(await onlyPr(data())).toEqual({
      key: prKey(fj.id, REPO, 1),
      account: fj.id,
      id: "101",
      number: 1,
      forge: "forgejo",
      title: "PR 1",
      url: `${WEB}/org/repo/pulls/1`,
      author: "me",
      draft: false,
      repo: REPO,
      head: { repo: REPO, branch: "feat-1", sha: "sha1" },
      base: "main",
      review: "none",
      mergeable: "clean",
      ci: { kind: "known", state: "success", url: `${WEB}/org/repo/pulls/1` },
      roles: ["author"],
      mergeMethods: ["merge", "squash", "rebase"],
      autoMerge: false,
      size: null,
      updatedAt: UPDATED,
      unread: 0,
    });
  });

  test("reads the size of the diff where Forgejo counts it", async () => {
    const counted = { additions: 5, deletions: 1, changed_files: 2 };
    expect((await onlyPr(withPull(counted))).size).toEqual({
      additions: 5,
      deletions: 1,
      files: 2,
    });
    for (const missing of ["additions", "deletions", "changed_files"])
      expect((await onlyPr(withPull({ ...counted, [missing]: null }))).size).toBeNull();
  });

  test("asks each role's search for open PRs, then the PR, its reviews and statuses", async () => {
    const { adapter, http, seen } = fake(data());
    await adapter.list(fj, http, {
      roles: ["author", "reviewer", "assignee", "mentioned"],
      inbox: true,
    });
    expect(seen.map((request) => `${request.method} ${request.path}${request.query}`)).toEqual([
      "GET /repos/issues/search?type=pulls&state=open&created=true&limit=50&page=1",
      "GET /repos/issues/search?type=pulls&state=open&review_requested=true&limit=50&page=1",
      "GET /repos/issues/search?type=pulls&state=open&assigned=true&limit=50&page=1",
      "GET /repos/issues/search?type=pulls&state=open&mentioned=true&limit=50&page=1",
      "GET /notifications?status-types=unread&limit=50&page=1",
      "GET /repos/Org/Repo/pulls/1",
      "GET /repos/Org/Repo/pulls/1/reviews?limit=50&page=1",
      "GET /repos/Org/Repo/commits/sha1/status?limit=50",
    ]);
  });

  test("asks nothing when nothing is shown", async () => {
    const { adapter, http, seen } = fake(data());
    expect(await adapter.list(fj, http, { roles: [], inbox: false })).toEqual(
      ok({ prs: [], inbox: [] }),
    );
    expect(seen).toEqual([]);
  });

  test("merges the roles of a PR found by several searches", async () => {
    const forge = data();
    forge.search["mentioned"] = [issue(1)];
    forge.search["assigned"] = [issue(1)];
    const { prs } = await listed(forge, {
      roles: ["mentioned", "author", "assignee"],
      inbox: false,
    });
    expect(prs.map((found) => found.roles)).toEqual([["author", "assignee", "mentioned"]]);
  });

  test("reads further pages until a short one", async () => {
    const numbers = Array.from({ length: 60 }, (_, i) => i + 1);
    const { adapter, http, seen } = fake(data(numbers));
    const answer = await adapter.list(fj, http, { roles: ["author"], inbox: false });
    expect(answer.ok && answer.value.prs.length).toBe(60);
    expect(seen.filter((request) => request.path === "/repos/issues/search").length).toBe(2);
  });

  test("reads 4 pages at most", async () => {
    const forge = data([]);
    forge.notifications = Array.from({ length: 250 }, (_, i) => notification(i + 1, {}));
    const { adapter, http, seen } = fake(forge);
    const answer = await adapter.list(fj, http, { roles: [], inbox: true });
    expect(answer.ok && answer.value.inbox.length).toBe(200);
    expect(seen.length).toBe(4);
  });

  test("reads 10 PRs at once", async () => {
    const numbers = Array.from({ length: 12 }, (_, i) => i + 1);
    const forge = data(numbers);
    let reading = 0;
    let most = 0;
    const http: Http = async (request) => {
      const asked = sent(request);
      const counted = PULL.test(asked.path.toLowerCase());
      if (counted) reading += 1;
      most = Math.max(most, reading);
      await new Promise((resolve) => setTimeout(resolve, 1));
      if (counted) reading -= 1;
      return ok(route(forge, asked));
    };
    const answer = await createForgejo(() => NOW).list(fj, http, MINE);
    expect(answer.ok && answer.value.prs.length).toBe(12);
    expect(most).toBe(10);
  });

  test("maps a fork's head and a deleted fork's", async () => {
    const fork = await onlyPr(
      withPull({ head: { ref: "fix", sha: "sha1", repo: { full_name: "You/Repo" } } }),
    );
    expect(fork.head.repo).toEqual({ host: "forge.example.io", path: "you/repo" });
    const gone = await onlyPr(withPull({ head: { ref: "fix", sha: "sha1", repo: null } }));
    expect(gone.head.repo).toBeNull();
  });

  test("an older Forgejo without drafts has none", async () => {
    expect((await onlyPr(withPull({ draft: undefined }))).draft).toBe(false);
  });

  test("asks for JSON", async () => {
    const headers: Record<string, string>[] = [];
    const forge = data();
    const http: Http = async (request) => {
      headers.push({ ...request.headers });
      return ok(route(forge, sent(request)));
    };
    await createForgejo(() => NOW).list(fj, http, MINE);
    expect(headers.every((sentHeaders) => sentHeaders["Accept"] === "application/json")).toBe(true);
    expect(headers.length).toBe(FIRST_POLL.length);
  });

  test("names a deleted author ghost, and reads a draft as blocked, never conflicting", async () => {
    const found = await onlyPr(withPull({ user: null, draft: true, mergeable: false }));
    expect([found.author, found.draft, found.mergeable]).toEqual(["ghost", true, "blocked"]);
  });

  test.each([
    ["no review asked", [], [], "none"],
    ["a reviewer asked", [{ login: "you" }], [], "required"],
    ["a review requested", null, [review(1, "REQUEST_REVIEW")], "required"],
    ["an approval", [], [review(1, "APPROVED")], "approved"],
    ["changes asked", [], [review(1, "REQUEST_CHANGES")], "changes_requested"],
    [
      "changes then approval",
      [],
      [review(1, "REQUEST_CHANGES"), review(2, "APPROVED")],
      "approved",
    ],
    [
      "one approves, another asks changes",
      [],
      [review(1, "APPROVED"), review(2, "REQUEST_CHANGES", { user: { login: "them" } })],
      "changes_requested",
    ],
    ["a comment keeps the last say", [], [review(1, "APPROVED"), review(2, "COMMENT")], "approved"],
    [
      "a dismissed review is forgotten",
      [],
      [review(1, "REQUEST_CHANGES"), review(2, "REQUEST_CHANGES", { dismissed: true })],
      "none",
    ],
    ["a ghost's approval counts", [], [review(1, "APPROVED", { user: null })], "approved"],
    [
      "one asks changes, another approves",
      [],
      [review(1, "REQUEST_CHANGES"), review(2, "APPROVED", { user: { login: "them" } })],
      "changes_requested",
    ],
    ["no reviewer list", null, [], "none"],
    [
      "an older Forgejo without dismissals",
      [],
      [{ ...review(1, "APPROVED"), dismissed: undefined }],
      "approved",
    ],
  ] as const)("review: %s", async (_label, requested, reviews, expected) => {
    const forge = withPull({ requested_reviewers: requested });
    forge.reviews["org/repo/1"] = [...reviews];
    expect((await onlyPr(forge)).review).toBe(expected);
  });

  test("reads every page of reviews: a late change request counts", async () => {
    const forge = withPull({ requested_reviewers: [] });
    forge.reviews["org/repo/1"] = [
      ...Array.from({ length: 50 }, (_, i) => review(i + 1, "APPROVED")),
      review(51, "REQUEST_CHANGES"),
    ];
    expect((await onlyPr(forge)).review).toBe("changes_requested");
  });

  test.each([
    ["all, merge first", OPTIONS, ["merge", "squash", "rebase"]],
    [
      "the default first",
      { ...OPTIONS, default_merge_style: "squash" },
      ["squash", "merge", "rebase"],
    ],
    [
      "rebase default",
      { ...OPTIONS, default_merge_style: "rebase" },
      ["rebase", "merge", "squash"],
    ],
    [
      "only allowed ones",
      { ...OPTIONS, allow_merge_commits: false, allow_rebase: false },
      ["squash"],
    ],
    [
      "an older Forgejo without merge options",
      { full_name: "Org/Repo" },
      ["merge", "squash", "rebase"],
    ],
    [
      "a default it does not know",
      { ...OPTIONS, default_merge_style: "fast-forward-only" },
      ["merge", "squash", "rebase"],
    ],
  ] as const)("merge methods: %s", async (_label, options, expected) => {
    const found = await onlyPr(withPull({ base: { ref: "main", repo: options } }));
    expect(found.mergeMethods).toEqual([...expected]);
  });

  test.each([
    ["pending", "running"],
    ["success", "success"],
    ["failure", "failure"],
    ["error", "failure"],
    ["warning", "neutral"],
    ["odd", "neutral"],
  ] as const)("CI %s reads %s", async (state, expected) => {
    const forge = data();
    forge.status["org/repo@sha1"] = combined(state, [status(state)]);
    expect((await onlyPr(forge)).ci).toEqual({
      kind: "known",
      state: expected,
      url: `${WEB}/org/repo/pulls/1`,
    });
  });

  test.each([[null], [[]]])("no status %p is no CI", async (statuses) => {
    const forge = data();
    forge.status["org/repo@sha1"] = combined("", statuses);
    expect((await onlyPr(forge)).ci).toEqual({ kind: "none" });
  });

  test("maps the inbox", async () => {
    const forge = data([]);
    forge.notifications = [
      notification(1, {}),
      notification(2, { type: "Issue", html_url: `${WEB}/org/repo/issues/2` }),
      notification(3, { type: "Repository", html_url: "" }),
      notification(4, { html_url: `${WEB}/org/repo/pulls/4/files` }),
    ];
    const { inbox } = await listed(forge, { roles: [], inbox: true });
    expect(inbox).toEqual([
      {
        id: "1",
        account: fj.id,
        title: "Item 1",
        reason: "pull",
        repo: REPO,
        subject: { kind: "pr", key: prKey(fj.id, REPO, 1), url: `${WEB}/org/repo/pulls/1` },
        updatedAt: UPDATED,
      },
      {
        id: "2",
        account: fj.id,
        title: "Item 2",
        reason: "issue",
        repo: REPO,
        subject: { kind: "other", url: `${WEB}/org/repo/issues/2` },
        updatedAt: UPDATED,
      },
      {
        id: "3",
        account: fj.id,
        title: "Item 3",
        reason: "repository",
        repo: REPO,
        subject: { kind: "other", url: `${WEB}/org/repo` },
        updatedAt: UPDATED,
      },
      {
        id: "4",
        account: fj.id,
        title: "Item 4",
        reason: "pull",
        repo: REPO,
        subject: {
          kind: "pr",
          key: prKey(fj.id, REPO, 4),
          url: `${WEB}/org/repo/pulls/4/files`,
        },
        updatedAt: UPDATED,
      },
    ]);
  });

  test.each([
    ["the search", "get /repos/issues/search"],
    ["the inbox", "get /notifications"],
    ["the PR", "get /repos/org/repo/pulls/1"],
    ["its reviews", "get /repos/org/repo/pulls/1/reviews"],
    ["its statuses", "get /repos/org/repo/commits/sha1/status"],
  ])("fails when %s fails", async (_label, request) => {
    const forge = data();
    const [method = "", path = ""] = request.split(" ");
    forge.answers[`${method.toUpperCase()} ${path}`] = refusal(500, "boom");
    const { adapter, http } = fake(forge);
    expect(await adapter.list(fj, http, MINE)).toEqual(
      err({ kind: "http", status: 500, message: "boom" }),
    );
  });

  test("fails offline", async () => {
    const { adapter } = fake(data());
    expect(await adapter.list(fj, offline, MINE)).toEqual(
      err({ kind: "network", message: "offline" }),
    );
  });

  test("fails on a PR it cannot read", async () => {
    const forge = withPull({ mergeable: "maybe" });
    const { adapter, http } = fake(forge);
    const answer = await adapter.list(fj, http, MINE);
    expect(!answer.ok && answer.error.kind).toBe("schema");
  });
});

describe("list keeps what did not change", () => {
  test("an unchanged account asks only its searches and inbox", async () => {
    const { adapter, http, asked } = fake(data());
    await adapter.list(fj, http, MINE);
    expect(asked()).toEqual(FIRST_POLL);
    const again = await adapter.list(fj, http, MINE);
    expect(asked()).toEqual(QUIET_POLL);
    expect(again.ok && again.value.prs.map((found) => found.ci)).toEqual([
      { kind: "known", state: "success", url: `${WEB}/org/repo/pulls/1` },
    ]);
  });

  test("a PR whose updated_at moved is read again", async () => {
    const forge = data();
    const { adapter, http, asked } = fake(forge);
    await adapter.list(fj, http, MINE);
    asked();
    const later = "2026-12-01T11:00:00Z";
    forge.search["created"] = [issue(1, later)];
    forge.pulls["org/repo/1"] = pull(1, { updated_at: later, title: "Renamed" });
    const answer = await adapter.list(fj, http, MINE);
    expect(asked()).toEqual([
      ...QUIET_POLL,
      "GET /repos/Org/Repo/pulls/1",
      "GET /repos/Org/Repo/pulls/1/reviews",
    ]);
    expect(answer.ok && answer.value.prs.map((found) => found.title)).toEqual(["Renamed"]);
  });

  test("pending statuses are asked again until they settle", async () => {
    const forge = data();
    forge.status["org/repo@sha1"] = combined("pending", [status("pending")]);
    const { adapter, http, asked } = fake(forge);
    await adapter.list(fj, http, MINE);
    asked();
    forge.status["org/repo@sha1"] = GREEN;
    await adapter.list(fj, http, MINE);
    expect(asked()).toEqual([...QUIET_POLL, "GET /repos/Org/Repo/commits/sha1/status"]);
    await adapter.list(fj, http, MINE);
    expect(asked()).toEqual(QUIET_POLL);
  });

  test("a young unmergeable PR is read again: Forgejo may still be checking it", async () => {
    const young = new Date(NOW - 60_000).toISOString();
    const forge = data();
    forge.search["created"] = [issue(1, young)];
    forge.pulls["org/repo/1"] = pull(1, { updated_at: young, mergeable: false });
    const { adapter, http, asked } = fake(forge);
    await adapter.list(fj, http, MINE);
    asked();
    forge.pulls["org/repo/1"] = pull(1, { updated_at: young });
    const answer = await adapter.list(fj, http, MINE);
    expect(asked()).toContain("GET /repos/Org/Repo/pulls/1");
    expect(answer.ok && answer.value.prs.map((found) => found.mergeable)).toEqual(["clean"]);
  });

  test("an unmergeable PR untouched for a while is a conflict, not read again", async () => {
    const old = new Date(NOW - MAX_AGE).toISOString();
    const forge = data();
    forge.search["created"] = [issue(1, old)];
    forge.pulls["org/repo/1"] = pull(1, { updated_at: old, mergeable: false });
    const { adapter, http, asked } = fake(forge);
    await adapter.list(fj, http, MINE);
    asked();
    await adapter.list(fj, http, MINE);
    expect(asked()).not.toContain("GET /repos/Org/Repo/pulls/1");
  });

  test("a young PR without statuses is asked again: CI posts after the push", async () => {
    const young = new Date(NOW - 60_000).toISOString();
    const forge = data();
    forge.search["created"] = [issue(1, young)];
    forge.pulls["org/repo/1"] = pull(1, { updated_at: young });
    forge.status["org/repo@sha1"] = combined("", null, "");
    const { adapter, http, asked } = fake(forge);
    await adapter.list(fj, http, MINE);
    asked();
    await adapter.list(fj, http, MINE);
    expect(asked()).toEqual([...QUIET_POLL, "GET /repos/Org/Repo/commits/sha1/status"]);
  });

  test("an old PR without statuses is not", async () => {
    const old = new Date(NOW - MAX_AGE).toISOString();
    const forge = data();
    forge.search["created"] = [issue(1, old)];
    forge.pulls["org/repo/1"] = pull(1, { updated_at: old });
    forge.status["org/repo@sha1"] = combined("", null, "");
    const { adapter, http, asked } = fake(forge);
    await adapter.list(fj, http, MINE);
    asked();
    await adapter.list(fj, http, MINE);
    expect(asked()).toEqual(QUIET_POLL);
  });

  test("everything is read again once too old", async () => {
    const { adapter, http, asked, clock } = fake(data());
    await adapter.list(fj, http, MINE);
    asked();
    clock.now += MAX_AGE - 1;
    await adapter.list(fj, http, MINE);
    expect(asked()).toEqual(QUIET_POLL);
    clock.now += 1;
    await adapter.list(fj, http, MINE);
    expect(asked()).toEqual(FIRST_POLL);
  });

  test("a failed status is asked again", async () => {
    const forge = data();
    forge.answers["GET /repos/org/repo/commits/sha1/status"] = refusal(500, "boom");
    const { adapter, http, asked } = fake(forge);
    await adapter.list(fj, http, MINE);
    asked();
    delete forge.answers["GET /repos/org/repo/commits/sha1/status"];
    expect((await adapter.list(fj, http, MINE)).ok).toBe(true);
    expect(asked()).toEqual([...QUIET_POLL, "GET /repos/Org/Repo/commits/sha1/status"]);
  });

  test("each commit keeps its own statuses", async () => {
    const forge = data([1, 2]);
    forge.status["org/repo@sha2"] = combined("failure", [status("failure")], "sha2");
    const { adapter, http } = fake(forge);
    await adapter.list(fj, http, MINE);
    const again = await adapter.list(fj, http, MINE);
    expect(
      again.ok && again.value.prs.map((found) => found.ci.kind === "known" && found.ci.state),
    ).toEqual(["success", "failure"]);
  });

  test("a PR found by its branch is the one just read", async () => {
    const forge = data();
    const { adapter, http } = fake(forge);
    const refs = [{ repo: REPO, branch: "feat-1" }];
    await adapter.branchPrs(fj, http, refs);
    forge.pulls["org/repo/1"] = pull(1, { mergeable: false });
    const again = await adapter.branchPrs(fj, http, refs);
    expect(again.ok && again.value.map((found) => found.mergeable)).toEqual(["conflicts"]);
  });

  test("a PR found by its branch keeps the read it got", async () => {
    const forge = data();
    const { adapter, http, asked } = fake(forge);
    const refs = [{ repo: REPO, branch: "feat-1" }];
    await adapter.branchPrs(fj, http, refs);
    expect(asked()).toEqual([
      "GET /repos/org/repo/pulls",
      "GET /repos/Org/Repo/pulls/1/reviews",
      "GET /repos/Org/Repo/commits/sha1/status",
    ]);
    await adapter.branchPrs(fj, http, refs);
    expect(asked()).toEqual(["GET /repos/org/repo/pulls"]);
    await adapter.list(fj, http, MINE);
    expect(asked()).toEqual(QUIET_POLL);
  });
});

describe("branches", () => {
  test("finds a branch's open PRs, without roles", async () => {
    const forge = data([1, 2]);
    forge.pulls["other/repo/3"] = pull(3, { head: { ref: "feat-1", sha: "sha3", repo: null } });
    const { adapter, http, seen } = fake(forge);
    const answer = await adapter.branchPrs(fj, http, [
      { repo: REPO, branch: "feat-1" },
      { repo: REPO, branch: "nothing" },
    ]);
    expect(answer.ok && answer.value.map((found) => [found.number, found.roles])).toEqual([
      [1, []],
    ]);
    expect(seen[0]?.query).toBe("?state=open&limit=50");
  });

  test("a repo that is not there has no PR", async () => {
    const forge = data();
    forge.answers["GET /repos/gone/repo/pulls"] = refusal(404, "no repo");
    const { adapter, http } = fake(forge);
    expect(
      await adapter.branchPrs(fj, http, [
        { repo: { host: "forge.example.io", path: "gone/repo" }, branch: "b" },
      ]),
    ).toEqual(ok([]));
  });

  test("other failures fail", async () => {
    const forge = data();
    forge.answers["GET /repos/org/repo/pulls"] = refusal(500, "boom");
    const { adapter, http } = fake(forge);
    expect(await adapter.branchPrs(fj, http, [{ repo: REPO, branch: "b" }])).toEqual(
      err({ kind: "http", status: 500, message: "boom" }),
    );
  });

  test("reads branch CI from the branch's commit", async () => {
    const forge = data();
    forge.status["org/repo@feat/x"] = combined("failure", [status("failure")], "cafe");
    const { adapter, http, seen } = fake(forge);
    const url = `${WEB}/org/repo/commit/cafe`;
    const ref = { repo: REPO, branch: "feat/x" };
    expect(await adapter.branchCi(fj, http, [ref, { repo: REPO, branch: "gone" }])).toEqual(
      ok([{ ref, url, ci: { kind: "known", state: "failure", url } }]),
    );
    expect(seen[0]?.path).toBe("/repos/org/repo/commits/feat%2Fx/status");
  });

  test("a repo that is not there has no branch CI; other failures fail", async () => {
    const forge = data();
    forge.answers["GET /repos/gone/repo/commits/b/status"] = refusal(404, "no repo");
    forge.answers["GET /repos/org/repo/commits/b/status"] = refusal(500, "boom");
    const { adapter, http } = fake(forge);
    const gone = { repo: { host: "forge.example.io", path: "gone/repo" }, branch: "b" };
    expect(await adapter.branchCi(fj, http, [gone])).toEqual(ok([]));
    expect(await adapter.branchCi(fj, http, [{ repo: REPO, branch: "b" }])).toEqual(
      err({ kind: "http", status: 500, message: "boom" }),
    );
  });

  test("a branch's detail is its statuses", async () => {
    const forge = data();
    forge.status["org/repo@main"] = combined("success", [status("success", "lint", "")], "cafe");
    const { adapter, http } = fake(forge);
    expect(await adapter.branchDetail(fj, http, { repo: REPO, branch: "main" })).toEqual(
      ok({
        body: null,
        runs: [],
        rules: null,
        changes: [],
        discussions: [],
        jobs: [
          {
            id: "status:lint",
            name: "lint",
            group: null,
            stage: null,
            state: "success",
            url: `${WEB}/org/repo/commit/cafe`,
            time: null,
            control: { kind: "external" },
          },
        ],
      }),
    );
  });

  test("a branch without statuses has no job", async () => {
    const forge = data();
    forge.status["org/repo@main"] = combined("", null, "cafe");
    const { adapter, http } = fake(forge);
    expect(await adapter.branchDetail(fj, http, { repo: REPO, branch: "main" })).toEqual(
      ok({ body: null, discussions: [], jobs: [], runs: [], rules: null, changes: [] }),
    );
  });

  test("a gone branch has no detail", async () => {
    const forge = data();
    forge.answers["GET /repos/org/repo/commits/b/status"] = refusal(500, "boom");
    const { adapter, http } = fake(forge);
    expect(await adapter.branchDetail(fj, http, { repo: REPO, branch: "gone" })).toEqual(
      err({ kind: "http", status: 404, message: "the branch is gone" }),
    );
    expect(await adapter.branchDetail(fj, http, { repo: REPO, branch: "b" })).toEqual(
      err({ kind: "http", status: 500, message: "boom" }),
    );
  });
});

const PR = pr(1, { repo: REPO, head: { repo: REPO, branch: "feat-1", sha: "sha1" } });

const comment = (id: number, at: string, fields: Json = {}): Json => ({
  id,
  body: `Comment ${id}`,
  user: { login: "you" },
  created_at: at,
  html_url: `${WEB}/org/repo/pulls/1#issuecomment-${id}`,
  ...fields,
});

const line = (id: number, at: string, fields: Json = {}): Json => ({
  ...comment(id, at),
  path: "b.txt",
  position: 3,
  original_position: 3,
  resolver: null,
  ...fields,
});

const said = (id: number, at: string, author = "you") => ({
  author,
  body: `Comment ${id}`,
  createdAt: at,
  url: `${WEB}/org/repo/pulls/1#issuecomment-${id}`,
});

function conversation(): Data {
  const forge = data();
  forge.comments["org/repo/1"] = [comment(1, "2026-12-01T11:00:00Z")];
  // Out of order: line comments are put in order before they make threads.
  forge.reviews["org/repo/1"] = [
    review(11, "COMMENT", { submitted_at: "2026-12-01T12:00:00Z", comments_count: 1 }),
    review(10, "REQUEST_CHANGES", {
      body: "Fix it",
      submitted_at: "2026-12-01T10:30:00Z",
      comments_count: 2,
    }),
    review(12, "APPROVED", { dismissed: true, submitted_at: "2026-12-01T13:00:00Z", user: null }),
    review(13, "REQUEST_REVIEW"),
    review(14, "COMMENT", { body: "Nice", submitted_at: "2026-12-01T14:00:00Z" }),
    review(15, "APPROVED", { body: "Ship it", submitted_at: "2026-12-01T15:00:00Z" }),
  ];
  forge.lines["10"] = [
    line(20, "2026-12-01T10:31:00Z", { original_position: 2 }),
    line(21, "2026-12-01T10:32:00Z", {
      path: "a.txt",
      position: 0,
      original_position: 5,
      resolver: { login: "me" },
    }),
  ];
  forge.lines["11"] = [
    line(22, "2026-12-01T12:00:00Z", { user: null, resolver: { login: "me" } }),
    line(23, "2026-12-01T12:01:00Z", { path: "c.txt", position: 0, original_position: 0 }),
  ];
  forge.status["org/repo@sha1"] = combined("failure", [
    status("failure", "ci / test", "https://ci.example/2"),
    status("pending", "deploy", null),
    status("warning", "lint", ""),
    status("odd", "x / y / z", "https://ci.example/3"),
  ]);
  return forge;
}

describe("detail", () => {
  test("reads the body, the conversation in order and the statuses", async () => {
    const { adapter, http } = fake(conversation());
    const external = { kind: "external" } as const;
    expect(await adapter.detail(fj, http, PR)).toEqual(
      ok({
        body: "Body 1",
        runs: [],
        rules: null,
        changes: [],
        discussions: [
          {
            kind: "review",
            id: "review:10",
            verdict: "changes_requested",
            comment: {
              author: "you",
              body: "Fix it",
              createdAt: "2026-12-01T10:30:00Z",
              url: `${WEB}/org/repo/pulls/1#issuecomment-10`,
            },
          },
          {
            kind: "thread",
            id: "thread:20",
            path: "b.txt",
            line: 3,
            resolved: true,
            comments: [said(20, "2026-12-01T10:31:00Z"), said(22, "2026-12-01T12:00:00Z", "ghost")],
          },
          {
            kind: "thread",
            id: "thread:21",
            path: "a.txt",
            line: 5,
            resolved: true,
            comments: [said(21, "2026-12-01T10:32:00Z")],
          },
          { kind: "comment", id: "comment:1", comment: said(1, "2026-12-01T11:00:00Z") },
          {
            kind: "thread",
            id: "thread:23",
            path: "c.txt",
            line: null,
            resolved: false,
            comments: [said(23, "2026-12-01T12:01:00Z")],
          },
          {
            kind: "review",
            id: "review:12",
            verdict: "dismissed",
            comment: {
              author: "ghost",
              body: "",
              createdAt: "2026-12-01T13:00:00Z",
              url: `${WEB}/org/repo/pulls/1#issuecomment-12`,
            },
          },
          {
            kind: "review",
            id: "review:14",
            verdict: "commented",
            comment: {
              author: "you",
              body: "Nice",
              createdAt: "2026-12-01T14:00:00Z",
              url: `${WEB}/org/repo/pulls/1#issuecomment-14`,
            },
          },
          {
            kind: "review",
            id: "review:15",
            verdict: "approved",
            comment: {
              author: "you",
              body: "Ship it",
              createdAt: "2026-12-01T15:00:00Z",
              url: `${WEB}/org/repo/pulls/1#issuecomment-15`,
            },
          },
        ],
        jobs: [
          {
            id: "status:ci / test",
            name: "test",
            group: "ci",
            stage: null,
            state: "failure",
            url: "https://ci.example/2",
            time: null,
            control: external,
          },
          {
            id: "status:deploy",
            name: "deploy",
            group: null,
            stage: null,
            state: "running",
            url: PR.url,
            time: null,
            control: external,
          },
          {
            id: "status:lint",
            name: "lint",
            group: null,
            stage: null,
            state: "neutral",
            url: PR.url,
            time: null,
            control: external,
          },
          {
            id: "status:x / y / z",
            name: "y / z",
            group: "x",
            stage: null,
            state: "neutral",
            url: "https://ci.example/3",
            time: null,
            control: external,
          },
        ],
      }),
    );
  });

  test("reads line comments only of reviews that have some", async () => {
    const { adapter, http, seen } = fake(conversation());
    await adapter.detail(fj, http, PR);
    expect(seen.filter((request) => LINES.test(request.path)).map((r) => r.path)).toEqual([
      "/repos/org/repo/pulls/1/reviews/11/comments",
      "/repos/org/repo/pulls/1/reviews/10/comments",
    ]);
  });

  test("an empty body reads empty", async () => {
    const { adapter, http } = fake(withPull({ body: null }));
    const answer = await adapter.detail(fj, http, PR);
    expect(answer.ok && answer.value.body).toBe("");
  });

  test.each([
    "get /repos/org/repo/pulls/1",
    "get /repos/org/repo/issues/1/comments",
    "get /repos/org/repo/pulls/1/reviews",
    "get /repos/org/repo/commits/sha1/status",
    "get /repos/org/repo/pulls/1/reviews/10/comments",
  ])("fails when %s fails", async (request) => {
    const forge = conversation();
    forge.answers[request.replace("get", "GET")] = refusal(500, "boom");
    const { adapter, http } = fake(forge);
    expect(await adapter.detail(fj, http, PR)).toEqual(
      err({ kind: "http", status: 500, message: "boom" }),
    );
  });
});

const STATUS_JOB: Job = {
  id: "status:ci / test",
  name: "test",
  group: "ci",
  stage: null,
  state: "failure",
  url: "https://ci.example/2",
  time: null,
  control: { kind: "external" },
};

const RUN_JOB: ControlledJob = {
  ...STATUS_JOB,
  time: null,
  control: { kind: "run", repo: REPO, runId: 1, jobId: 2, playable: true },
};

const UNCONTROLLED = err({
  kind: "http" as const,
  status: 501,
  message: "Forgejo CI is run from its web page",
});

describe("CI", () => {
  test("a log is read on its page", async () => {
    const { adapter, http, seen } = fake(data());
    expect(await adapter.log(fj, { http, fetch: noFetch, exec: noExec }, STATUS_JOB)).toEqual({
      kind: "browser",
      url: "https://ci.example/2",
      error: null,
    });
    expect(seen).toEqual([]);
  });

  test.each(["retry", "cancel", "play"] as const)(
    "%s is refused without a request",
    async (kind) => {
      const { adapter, http, seen } = fake(data());
      const answer =
        kind === "retry"
          ? await adapter.retry(fj, http, RUN_JOB, "failed")
          : await adapter[kind](fj, http, RUN_JOB);
      expect(answer).toEqual(UNCONTROLLED);
      expect(seen).toEqual([]);
    },
  );

  test("a fork's head is under refs/pull", () => {
    expect(createForgejo(() => NOW).pullRef(7)).toBe("refs/pull/7/head");
  });
});

const write = (request: Sent) => ({
  request: `${request.method} ${request.path}${request.query}`,
  body: request.body,
});

describe("writes", () => {
  test.each([
    ["merge", false],
    ["squash", true],
    ["rebase", false],
  ] as const)(
    "merges with %s, the head sha and branch deletion %p",
    async (method, deleteBranch) => {
      const { adapter, http, seen } = fake(data());
      expect(await adapter.merge(fj, http, PR, method, deleteBranch)).toEqual(ok(undefined));
      expect(seen.map(write)).toEqual([
        {
          request: "POST /repos/org/repo/pulls/1/merge",
          body: { Do: method, head_commit_id: "sha1", delete_branch_after_merge: deleteBranch },
        },
      ]);
    },
  );

  test("a head that moved is a change", async () => {
    const forge = data();
    forge.answers["POST /repos/org/repo/pulls/1/merge"] = refusal(409, "head out of date");
    const { adapter, http } = fake(forge);
    expect(await adapter.merge(fj, http, PR, "merge", false)).toEqual(err({ kind: "changed" }));
  });

  test("another 409, such as a conflict, says the forge's message", async () => {
    const forge = data();
    forge.answers["POST /repos/org/repo/pulls/1/merge"] = refusal(409, "merge conflict");
    const { adapter, http } = fake(forge);
    expect(await adapter.merge(fj, http, PR, "merge", false)).toEqual(
      err({ kind: "http", status: 409, message: "merge conflict" }),
    );
  });

  test("other refusals say the forge's message", async () => {
    const forge = data();
    forge.answers["POST /repos/org/repo/pulls/1/merge"] = refusal(405, "not mergeable");
    forge.answers["POST /repos/org/repo/pulls/1/reviews"] = refusal(
      422,
      "approve your own pull is not allowed",
    );
    const { adapter, http } = fake(forge);
    expect(await adapter.merge(fj, http, PR, "merge", false)).toEqual(
      err({ kind: "http", status: 405, message: "not mergeable" }),
    );
    expect(await adapter.approve(fj, http, PR)).toEqual(
      err({ kind: "http", status: 422, message: "approve your own pull is not allowed" }),
    );
  });

  test("approves the head it saw", async () => {
    const { adapter, http, seen } = fake(data());
    expect(await adapter.approve(fj, http, PR)).toEqual(ok(undefined));
    expect(seen.map(write)).toEqual([
      {
        request: "POST /repos/org/repo/pulls/1/reviews",
        body: { event: "APPROVED", body: "", commit_id: "sha1" },
      },
    ]);
  });

  test("comments on the PR", async () => {
    const { adapter, http, seen } = fake(data());
    expect(await adapter.comment(fj, http, PR, "Thanks")).toEqual(ok(undefined));
    expect(seen.map(write)).toEqual([
      { request: "POST /repos/org/repo/issues/1/comments", body: { body: "Thanks" } },
    ]);
  });

  test("marks each thread read", async () => {
    const { adapter, http, seen } = fake(data());
    expect(await adapter.markRead(fj, http, ["1", "2"])).toEqual(ok(undefined));
    expect(seen.map(write)).toEqual([
      { request: "PATCH /notifications/threads/1?to-status=read", body: null },
      { request: "PATCH /notifications/threads/2?to-status=read", body: null },
    ]);
  });

  test("says why a thread stays unread", async () => {
    const forge = data();
    forge.answers["PATCH /notifications/threads/2"] = refusal(404, "no thread");
    const { adapter, http } = fake(forge);
    expect(await adapter.markRead(fj, http, ["1", "2"])).toEqual(
      err({ kind: "http", status: 404, message: "no thread" }),
    );
  });
});

/** Roles are listed in their fixed order whatever the searches' order. */
test("roles keep their order", async () => {
  const forge = data();
  forge.search["review_requested"] = [issue(1)];
  const roles: Role[] = ["reviewer", "author"];
  const { prs } = await listed(forge, { roles, inbox: false });
  expect(prs.map((found) => found.roles)).toEqual([["author", "reviewer"]]);
});

const pullAt = (number: number) => pr(number, { repo: REPO });

describe("states", () => {
  test("open, merged or closed; a PR that is gone is left out", async () => {
    const forge = data();
    forge.pulls["org/repo/2"] = pull(2, { state: "closed", merged: true });
    forge.pulls["org/repo/3"] = pull(3, { state: "closed", merged: false });
    forge.pulls["org/repo/1"] = pull(1, { state: "open", merged: false });
    const { adapter, http, asked } = fake(forge);
    const found = await adapter.states(fj, http, [pullAt(1), pullAt(2), pullAt(3), pullAt(4)]);
    expect(found).toEqual(
      ok(
        new Map([
          [pullAt(1).key, "open"],
          [pullAt(2).key, "merged"],
          [pullAt(3).key, "closed"],
        ]),
      ),
    );
    expect(asked()).toEqual([1, 2, 3, 4].map((n) => `GET /repos/org/repo/pulls/${n}`));
  });

  test("fails on any other refusal", async () => {
    const forge = data();
    forge.answers["GET /repos/org/repo/pulls/1"] = refusal(500, "boom");
    const { adapter, http } = fake(forge);
    expect(await adapter.states(fj, http, [pullAt(1)])).toEqual(
      err({ kind: "http", status: 500, message: "boom" }),
    );
  });
});
