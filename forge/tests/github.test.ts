import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import fixture from "./fixtures/github/list.json";
import { createGithub, github, graphqlUrl } from "../src/core/forges/github";
import { ROLES } from "../src/core/model";
import type { ControlledJob, Role } from "../src/core/model";
import type { Http, HttpRequest } from "../src/core/ports";
import { err, ok } from "../src/core/result";
import { KEPT_MS } from "../src/core/forges/rest";
import { account } from "./accounts";
import { pr as openPr } from "./rows";

const gh = account("gh");
/** An adapter that has read nothing yet. */
const fresh = () => createGithub(Date.now);
const ALL = { roles: ROLES, inbox: true };

interface Sent {
  readonly method: string;
  readonly url: string;
  readonly body: unknown;
}

const sent = (request: HttpRequest): Sent => ({
  method: request.method,
  url: request.url,
  body: request.body === undefined ? null : JSON.parse(request.body),
});

/** An `Http` that answers each request from `route` and records them. */
function server(route: (request: Sent) => { status: number; text: string }) {
  const seen: Sent[] = [];
  const headers: Readonly<Record<string, string>>[] = [];
  const http: Http = async (request) => {
    seen.push(sent(request));
    headers.push(request.headers);
    return ok(route(sent(request)));
  };
  return { http, seen, headers };
}

const json = (body: unknown, status = 200) => ({ status, text: JSON.stringify(body) });

/** A PR as the `nodes` query returns it; `fields` override the defaults. */
function prNode(id: string, fields: Record<string, unknown> = {}) {
  return {
    id,
    number: Number(id.replace(/\D/g, "")) || 1,
    title: `PR ${id}`,
    url: `https://github.com/Org/Repo/pull/${id}`,
    isDraft: false,
    updatedAt: "2026-12-01T10:00:00Z",
    author: { login: "me" },
    repository: {
      nameWithOwner: "Org/Repo",
      mergeCommitAllowed: true,
      squashMergeAllowed: false,
      rebaseMergeAllowed: true,
    },
    headRepository: { nameWithOwner: "Me/Repo" },
    headRefName: "feature",
    headRefOid: "abc",
    baseRefName: "main",
    reviewDecision: null,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    autoMergeRequest: null,
    additions: 5,
    deletions: 1,
    changedFiles: 2,
    commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
    ...fields,
  };
}

const QUALIFIERS: Readonly<Record<Role, string>> = {
  author: "author:@me",
  reviewer: "review-requested:@me",
  assignee: "assignee:@me",
  mentioned: "mentions:@me",
};
const roleOf = (q: string): Role | undefined => ROLES.find((role) => q.endsWith(QUALIFIERS[role]));

interface Forge {
  /** Pages of ids per role. */
  readonly searches?: Partial<Record<Role, readonly (readonly string[])[]>>;
  readonly nodes?: Readonly<Record<string, unknown>>;
  /** Pages of notifications. */
  readonly inbox?: readonly (readonly unknown[])[];
  /** Repos by `owner/name`: their open PR ids by head branch, and their branches' heads. */
  readonly repos?: Readonly<
    Record<
      string,
      {
        readonly prs?: Readonly<Record<string, readonly string[]>>;
        readonly heads?: Readonly<Record<string, unknown>>;
      }
    >
  >;
  /** GraphQL errors to add to branch answers. */
  readonly errors?: readonly unknown[];
}

const GraphqlBody = (body: unknown) => {
  if (typeof body !== "object" || body === null || !("query" in body) || !("variables" in body)) {
    throw new Error("not a GraphQL body");
  }
  const { query, variables } = body;
  if (typeof query !== "string" || typeof variables !== "object" || variables === null)
    throw new Error("bad body");
  return { query, variables: new Map(Object.entries(variables)) };
};

/** A PR's update time as `forge` serves it. */
function updatedAt(forge: Forge, id: string): string {
  const node = forge.nodes?.[id];
  return typeof node === "object" && node !== null && "updatedAt" in node
    ? String(node.updatedAt)
    : "2026-12-01T10:00:00Z";
}

/** A fake github.com that serves `forge`. */
function fakeGithub(forge: Forge) {
  return server((request) => {
    if (request.url.startsWith("https://api.github.com/notifications?")) {
      const page = Number(new URL(request.url).searchParams.get("page"));
      return json(forge.inbox?.[page - 1] ?? []);
    }
    const { query, variables } = GraphqlBody(request.body);
    if (query.includes("search(")) {
      const role = roleOf(String(variables.get("q")));
      const pages = role === undefined ? [] : (forge.searches?.[role] ?? [[]]);
      const after = variables.get("after");
      const index = after === null ? 0 : Number(after);
      const ids = pages[index] ?? [];
      return json({
        data: {
          search: {
            pageInfo: { hasNextPage: index + 1 < pages.length, endCursor: String(index + 1) },
            nodes: ids.map((id) => ({ id, updatedAt: updatedAt(forge, id) })),
          },
        },
      });
    }
    if (query.includes("repository(")) {
      const data: Record<string, unknown> = {};
      for (let i = 0; variables.has(`o${i}`); i += 1) {
        const repo =
          forge.repos?.[`${String(variables.get(`o${i}`))}/${String(variables.get(`n${i}`))}`];
        const branch = String(variables.get(`b${i}`));
        if (repo === undefined) data[`r${i}`] = null;
        else if (query.includes("pullRequests(")) {
          const ids = repo.prs?.[branch] ?? [];
          data[`r${i}`] = { pullRequests: { nodes: ids.map((id) => forge.nodes?.[id]) } };
        } else {
          const head = repo.heads?.[branch.replace(/^refs\/heads\//, "")];
          data[`r${i}`] = { ref: head === undefined ? null : { target: head } };
        }
      }
      return json(forge.errors === undefined ? { data } : { data, errors: forge.errors });
    }
    const ids = variables.get("ids");
    if (!Array.isArray(ids)) throw new Error("no ids");
    // As GitHub does: a `null` node, and a NOT_FOUND error for it.
    const missing = ids.filter((id) => forge.nodes?.[String(id)] === undefined);
    return json({
      data: { nodes: ids.map((id) => forge.nodes?.[String(id)] ?? null) },
      errors: missing.map((id) => ({ type: "NOT_FOUND", message: `no node ${String(id)}` })),
    });
  });
}

/** Answers each request with its recorded response. */
const replay = () =>
  server((request) => {
    const exchange = fixture.find((recorded) => Bun.deepEquals(recorded.request, request));
    if (exchange === undefined) throw new Error(`not recorded: ${JSON.stringify(request)}`);
    return json(exchange.response.body, exchange.response.status);
  });

/** The one PR the fake lists, its node built from `fields`. */
async function mapped(fields: Record<string, unknown>) {
  const { http } = fakeGithub({
    searches: { author: [["x1"]] },
    nodes: { x1: prNode("x1", fields) },
  });
  const listing = await fresh().list(gh, http, { roles: ["author"], inbox: false });
  const pr = listing.ok ? listing.value.prs[0] : undefined;
  if (pr === undefined) throw new Error("no PR");
  return pr;
}

const notification = (id: string, type: string, url: string | null) => ({
  id,
  reason: "review_requested",
  updated_at: "2026-12-01T09:00:00Z",
  unread: true,
  subject: { title: `About ${id}`, type, url },
  repository: { full_name: "Org/Repo", html_url: "https://github.com/Org/Repo" },
});

const fullPage = (n: number) =>
  Array.from({ length: 50 }, (_, i) => notification(`${n}-${i}`, "Issue", null));

const failing = (answer: { status: number; text: string }) => server(() => answer).http;

const down: Http = async () => err({ kind: "network", message: "down" });

describe("list, from the recorded fixture", () => {
  test("parses a real answer into pull requests", async () => {
    const listing = await fresh().list(gh, replay().http, ALL);
    expect(listing).toMatchSnapshot();
  });
});

describe("list", () => {
  test("tells a PR that merges by itself", async () => {
    expect((await mapped({ autoMergeRequest: { enabledAt: "x" } })).autoMerge).toBe(true);
    expect((await mapped({})).autoMerge).toBe(false);
  });

  test("runs one search per role, then fetches each PR once with every role that found it", async () => {
    const { http, seen } = fakeGithub({
      searches: { author: [["a1", "b2"]], reviewer: [["b2"]], mentioned: [["b2"]] },
      nodes: { a1: prNode("a1"), b2: prNode("b2") },
    });
    const listing = await fresh().list(gh, http, { roles: ROLES, inbox: false });
    if (!listing.ok) throw new Error("failed");
    expect(listing.value.prs.map((pr) => [pr.id, pr.roles])).toEqual([
      ["a1", ["author"]],
      ["b2", ["author", "reviewer", "mentioned"]],
    ]);
    expect(listing.value.inbox).toEqual([]);
    expect(
      seen.filter((request) => JSON.stringify(request.body).includes("nodes(ids")),
    ).toHaveLength(1);
    expect(seen.some((request) => request.url.includes("notifications"))).toBe(false);
  });

  test("asks for JSON of a pinned API version", async () => {
    const { http, headers } = fakeGithub({ inbox: [[]] });
    await fresh().list(gh, http, ALL);
    const graphql = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
    expect(headers[0]).toEqual({ ...graphql, "Content-Type": "application/json" });
    expect(headers.at(-1)).toEqual(graphql);
  });

  test("searches open, unarchived PRs", async () => {
    const { http, seen } = fakeGithub({});
    await fresh().list(gh, http, { roles: ["reviewer"], inbox: false });
    expect(seen.map((request) => GraphqlBody(request.body).variables.get("q"))).toEqual([
      "is:pr is:open archived:false review-requested:@me",
    ]);
  });

  test("follows search pages, at most 4", async () => {
    const pages = [["p1"], ["p2"], ["p3"], ["p4"], ["p5"]];
    const nodes = Object.fromEntries(pages.flat().map((id) => [id, prNode(id)]));
    const { http } = fakeGithub({ searches: { author: pages }, nodes });
    const listing = await fresh().list(gh, http, { roles: ["author"], inbox: false });
    expect(listing.ok && listing.value.prs.map((pr) => pr.id)).toEqual(["p1", "p2", "p3", "p4"]);
  });

  test("fetches PRs 10 at a time and skips the ones gone since the search", async () => {
    const ids = Array.from({ length: 23 }, (_, i) => `n${i + 1}`);
    const nodes = Object.fromEntries(ids.filter((id) => id !== "n5").map((id) => [id, prNode(id)]));
    const { http, seen } = fakeGithub({ searches: { author: [ids] }, nodes });
    const listing = await fresh().list(gh, http, { roles: ["author"], inbox: false });
    const chunks = seen.flatMap((request) => {
      const asked = GraphqlBody(request.body).variables.get("ids");
      return Array.isArray(asked) ? [asked.length] : [];
    });
    expect(chunks).toEqual([10, 10, 3]);
    expect(listing.ok && listing.value.prs).toHaveLength(22);
  });

  test("maps a PR", async () => {
    const { http } = fakeGithub({ searches: { author: [["x7"]] }, nodes: { x7: prNode("x7") } });
    const listing = await fresh().list(gh, http, { roles: ["author"], inbox: false });
    expect<unknown>(listing.ok && listing.value.prs[0]).toEqual({
      key: "gh:org/repo!7",
      account: "gh",
      id: "x7",
      number: 7,
      forge: "github",
      title: "PR x7",
      url: "https://github.com/Org/Repo/pull/x7",
      author: "me",
      draft: false,
      repo: { host: "github.com", path: "org/repo" },
      head: { repo: { host: "github.com", path: "me/repo" }, branch: "feature", sha: "abc" },
      base: "main",
      review: "none",
      mergeable: "clean",
      ci: { kind: "known", state: "success", url: "https://github.com/Org/Repo/pull/x7/checks" },
      roles: ["author"],
      mergeMethods: ["merge", "rebase"],
      autoMerge: false,
      size: { additions: 5, deletions: 1, files: 2 },
      updatedAt: "2026-12-01T10:00:00Z",
      unread: 0,
    });
  });

  test("names a deleted author ghost, and a deleted fork no repo", async () => {
    const pr = await mapped({ author: null, headRepository: null });
    expect([pr.author, pr.head.repo]).toEqual(["ghost", null]);
  });

  test.each([
    [null, { kind: "none" }],
    [{ state: "SUCCESS" }, "success"],
    [{ state: "FAILURE" }, "failure"],
    [{ state: "ERROR" }, "failure"],
    [{ state: "PENDING" }, "running"],
    [{ state: "EXPECTED" }, "queued"],
    [{ state: "SOMETHING_NEW" }, "neutral"],
  ])("maps the CI rollup %j to %j", async (statusCheckRollup, state) => {
    const pr = await mapped({ commits: { nodes: [{ commit: { statusCheckRollup } }] } });
    expect<unknown>(pr.ci).toEqual(
      typeof state === "string"
        ? { kind: "known", state, url: "https://github.com/Org/Repo/pull/x1/checks" }
        : state,
    );
  });

  test("has no CI without a commit", async () => {
    expect((await mapped({ commits: { nodes: [] } })).ci).toEqual({ kind: "none" });
  });

  test.each([
    [null, "none"],
    ["APPROVED", "approved"],
    ["CHANGES_REQUESTED", "changes_requested"],
    ["REVIEW_REQUIRED", "required"],
    ["SOMETHING_NEW", "none"],
  ])("maps the review decision %j to %j", async (reviewDecision, review) => {
    expect<unknown>((await mapped({ reviewDecision })).review).toBe(review);
  });

  test.each([
    ["CONFLICTING", "CLEAN", "conflicts"],
    ["MERGEABLE", "CLEAN", "clean"],
    ["MERGEABLE", "HAS_HOOKS", "clean"],
    ["MERGEABLE", "UNSTABLE", "clean"],
    ["UNKNOWN", "DIRTY", "conflicts"],
    ["MERGEABLE", "BEHIND", "behind"],
    ["MERGEABLE", "BLOCKED", "blocked"],
    ["MERGEABLE", "DRAFT", "blocked"],
    ["UNKNOWN", "UNKNOWN", "unknown"],
    ["MERGEABLE", "SOMETHING_NEW", "unknown"],
  ])(
    "maps mergeable %s and merge state %s to %s",
    async (mergeable, mergeStateStatus, expected) => {
      expect<unknown>((await mapped({ mergeable, mergeStateStatus })).mergeable).toBe(expected);
    },
  );

  test.each([
    [
      [true, true, true],
      ["merge", "squash", "rebase"],
    ],
    [[false, true, false], ["squash"]],
    [[false, false, false], []],
  ])("offers the merge methods the repo allows: %j", async ([merge, squash, rebase], methods) => {
    const repository = {
      nameWithOwner: "Org/Repo",
      mergeCommitAllowed: merge,
      squashMergeAllowed: squash,
      rebaseMergeAllowed: rebase,
    };
    expect<unknown>((await mapped({ repository })).mergeMethods).toEqual(methods);
  });

  test("keeps draft and updatedAt", async () => {
    const pr = await mapped({ isDraft: true, updatedAt: "2026-01-02T03:04:05Z" });
    expect([pr.draft, pr.updatedAt]).toEqual([true, "2026-01-02T03:04:05Z"]);
  });
});

describe("list, inbox", () => {
  test("maps unread notifications, and leaves counting them to the core", async () => {
    const { http } = fakeGithub({
      searches: { author: [["x3"]] },
      nodes: { x3: prNode("x3", { number: 3 }) },
      inbox: [
        [
          notification("1", "PullRequest", "https://api.github.com/repos/Org/Repo/pulls/3"),
          notification("2", "PullRequest", "https://api.github.com/repos/Org/Repo/pulls/3"),
          notification("3", "Issue", "https://api.github.com/repos/Org/Repo/issues/9"),
          notification("4", "Release", null),
        ],
      ],
    });
    const listing = await fresh().list(gh, http, ALL);
    if (!listing.ok) throw new Error("failed");
    expect(listing.value.prs.map((pr) => pr.unread)).toEqual([0]);
    expect(listing.value.inbox).toEqual([
      {
        id: "1",
        account: "gh",
        title: "About 1",
        reason: "review_requested",
        repo: { host: "github.com", path: "org/repo" },
        subject: { kind: "pr", key: "gh:org/repo!3", url: "https://github.com/Org/Repo/pull/3" },
        updatedAt: "2026-12-01T09:00:00Z",
      },
      expect.objectContaining({ id: "2" }),
      expect.objectContaining({
        id: "3",
        subject: { kind: "other", url: "https://github.com/Org/Repo/issues/9" },
      }),
      expect.objectContaining({
        id: "4",
        subject: { kind: "other", url: "https://github.com/Org/Repo" },
      }),
    ]);
  });

  test("reads 50 per page while pages are full, at most 4", async () => {
    const { http, seen } = fakeGithub({
      inbox: [fullPage(1), fullPage(2), fullPage(3), fullPage(4), fullPage(5)],
    });
    const listing = await fresh().list(gh, http, { roles: [], inbox: true });
    expect(listing.ok && listing.value.inbox).toHaveLength(200);
    expect(seen.map((request) => request.url)).toEqual(
      [1, 2, 3, 4].map((n) => `https://api.github.com/notifications?per_page=50&page=${n}`),
    );
  });

  test("stops at the first page that is not full", async () => {
    const { http, seen } = fakeGithub({ inbox: [[notification("1", "Issue", null)], []] });
    await fresh().list(gh, http, { roles: [], inbox: true });
    expect(seen).toHaveLength(1);
  });
});

/** The PR ids each `nodes` query asked, in order. */
const asked = (seen: readonly Sent[]): string[] =>
  seen.flatMap((request) => {
    const ids = GraphqlBody(request.body).variables.get("ids");
    return Array.isArray(ids) ? ids.map(String) : [];
  });

const DAY = Date.parse("2026-12-02T00:00:00Z");

/** An adapter on a clock you move, and a fake github.com whose PRs you change between polls. */
function polled(nodes: Record<string, unknown>) {
  const clock = { now: DAY };
  const searches: { author: string[][] } = { author: [Object.keys(nodes)] };
  const { http, seen } = fakeGithub({ searches, nodes });
  const adapter = createGithub(() => clock.now);
  const poll = async () => {
    seen.length = 0;
    const listing = await adapter.list(gh, http, { roles: ["author"], inbox: false });
    if (!listing.ok) throw new Error("failed");
    return { asked: asked(seen), titles: listing.value.prs.map((pr) => pr.title) };
  };
  return { clock, searches, poll, adapter, http };
}

const FAILED = { commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] } };

const RUN_JOB: ControlledJob = {
  id: "check:1",
  name: "build",
  group: "CI",
  stage: null,
  state: "failure",
  url: "",
  time: null,
  control: {
    kind: "run",
    repo: { host: "github.com", path: "org/repo" },
    runId: 2,
    jobId: 3,
    playable: false,
  },
};

describe("list, polled again", () => {
  test("reads again only the PRs whose update time moved", async () => {
    const nodes: Record<string, unknown> = { a1: prNode("a1"), b2: prNode("b2") };
    const { poll } = polled(nodes);
    expect((await poll()).asked).toEqual(["a1", "b2"]);
    expect(await poll()).toEqual({ asked: [], titles: ["PR a1", "PR b2"] });
    nodes["b2"] = prNode("b2", { title: "New", updatedAt: "2026-12-01T11:00:00Z" });
    expect(await poll()).toEqual({ asked: ["b2"], titles: ["PR a1", "New"] });
  });

  test.each([
    [
      "CI pending",
      { commits: { nodes: [{ commit: { statusCheckRollup: { state: "PENDING" } } }] } },
    ],
    [
      "CI expected",
      { commits: { nodes: [{ commit: { statusCheckRollup: { state: "EXPECTED" } } }] } },
    ],
    ["mergeability not computed", { mergeable: "UNKNOWN" }],
    ["no CI yet on a young PR", { commits: { nodes: [] }, updatedAt: "2026-12-01T23:55:00Z" }],
    [
      "no CI status yet on a young PR",
      {
        commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
        updatedAt: "2026-12-01T23:55:00Z",
      },
    ],
  ])("reads again a PR with %s", async (_label, fields) => {
    const { poll } = polled({ a1: prNode("a1", fields) });
    await poll();
    expect((await poll()).asked).toEqual(["a1"]);
  });

  test.each([
    ["CI done", { commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] } }],
    ["no CI on an old PR", { commits: { nodes: [] }, updatedAt: "2026-12-01T23:50:00Z" }],
  ])("keeps a PR with %s", async (_label, fields) => {
    const { poll } = polled({ a1: prNode("a1", fields) });
    await poll();
    expect((await poll()).asked).toEqual([]);
  });

  test.each(["retry", "cancel"] as const)(
    "reads the repo's PRs again after a %s: it moves no update time",
    async (write) => {
      const { poll, adapter, http } = polled({ a1: prNode("a1", FAILED) });
      await poll();
      const posted: Http = async (request) =>
        request.method === "POST" ? ok({ status: 201, text: "" }) : http(request);
      const done =
        write === "retry"
          ? await adapter.retry(gh, posted, RUN_JOB, "failed")
          : await adapter.cancel(gh, posted, RUN_JOB);
      expect(done).toEqual(ok(undefined));
      expect((await poll()).asked).toEqual(["a1"]);
    },
  );

  test("a re-run reads again only that repo's PRs", async () => {
    const other = prNode("b2", {
      ...FAILED,
      repository: { ...prNode("b2").repository, nameWithOwner: "Org/Other" },
    });
    const { poll, adapter, http } = polled({ a1: prNode("a1", FAILED), b2: other });
    await poll();
    const posted: Http = async (request) =>
      request.method === "POST" ? ok({ status: 201, text: "" }) : http(request);
    await adapter.retry(gh, posted, RUN_JOB, "failed");
    expect((await poll()).asked).toEqual(["a1"]);
  });

  test("keeps the chunks that answered when another fails", async () => {
    const ids = Array.from({ length: 11 }, (_, i) => `a${i + 1}`);
    const { poll, adapter, http } = polled(
      Object.fromEntries(ids.map((id) => [id, prNode(id, FAILED)])),
    );
    let flaking = true;
    const flaky: Http = async (request) => {
      if (flaking && request.body?.includes('"a11"') === true) {
        flaking = false;
        return ok({ status: 502, text: "<title>502 Bad Gateway</title>" });
      }
      return http(request);
    };
    const first = await adapter.list(gh, flaky, { roles: ["author"], inbox: false });
    expect(first.ok).toBe(false);
    expect((await poll()).asked).toEqual(["a11"]);
  });

  test("reads everything again after 10 minutes", async () => {
    const { poll, clock } = polled({ a1: prNode("a1") });
    await poll();
    clock.now += KEPT_MS - 1;
    expect((await poll()).asked).toEqual([]);
    clock.now += 1;
    expect((await poll()).asked).toEqual(["a1"]);
  });

  test("drops a PR the search no longer finds, and one gone since", async () => {
    const nodes: Record<string, unknown> = {
      a1: prNode("a1"),
      b2: prNode("b2", { mergeable: "UNKNOWN" }),
    };
    const { poll, searches } = polled(nodes);
    await poll();
    searches.author = [["b2"]];
    nodes["b2"] = undefined;
    expect(await poll()).toEqual({ asked: ["b2"], titles: [] });
  });

  test("keeps each account apart", async () => {
    const nodes = { a1: prNode("a1") };
    const { http, seen } = fakeGithub({ searches: { author: [["a1"]] }, nodes });
    const adapter = createGithub(() => DAY);
    await adapter.list(gh, http, { roles: ["author"], inbox: false });
    seen.length = 0;
    await adapter.list(account("work"), http, { roles: ["author"], inbox: false });
    expect(asked(seen)).toEqual(["a1"]);
  });
});

describe("list, errors", () => {
  test.each([
    ["401", { status: 401, text: "" }, { kind: "auth" }],
    [
      "403 rate limit",
      { status: 403, text: '{"message":"API rate limit exceeded"}' },
      { kind: "rate_limited" },
    ],
    ["429 rate limit", { status: 429, text: "secondary Rate Limit" }, { kind: "rate_limited" }],
    [
      "403 JSON message",
      { status: 403, text: '{"message":"Resource not accessible"}' },
      { kind: "http", status: 403, message: "Resource not accessible" },
    ],
    [
      "502 HTML",
      { status: 502, text: "<html>\n  <body>Bad\n Gateway</body></html>" },
      { kind: "http", status: 502, message: "Bad Gateway" },
    ],
    [
      "502 nginx",
      {
        status: 502,
        text: "<html>\n<head><title> 502 Bad Gateway </title></head>\n<body><h1>502</h1></body></html>",
      },
      { kind: "http", status: 502, message: "502 Bad Gateway" },
    ],
    [
      "502 empty title",
      { status: 502, text: "<TITLE></TITLE>down" },
      { kind: "http", status: 502, message: "down" },
    ],
    [
      "500 JSON without message",
      { status: 500, text: '{"other":1}' },
      { kind: "http", status: 500, message: '{"other":1}' },
    ],
    [
      "500 long text",
      { status: 500, text: "x".repeat(300) },
      { kind: "http", status: 500, message: "x".repeat(200) },
    ],
    [
      "500 rate limit",
      { status: 500, text: "rate limit" },
      { kind: "http", status: 500, message: "rate limit" },
    ],
    [
      "403 JSON message that is no string",
      { status: 403, text: '{"message":1}' },
      { kind: "http", status: 403, message: '{"message":1}' },
    ],
    ["199", { status: 199, text: "" }, { kind: "http", status: 199, message: "" }],
    ["300", { status: 300, text: "" }, { kind: "http", status: 300, message: "" }],
    [
      "200 not JSON",
      { status: 200, text: "<html>" },
      {
        kind: "schema",
        message: "https://api.github.com/graphql answered with something that is not JSON",
      },
    ],
    [
      "200 no data",
      { status: 200, text: "{}" },
      { kind: "schema", message: "the answer has no data" },
    ],
    [
      "200 null data",
      { status: 200, text: '{"data":null,"errors":[]}' },
      { kind: "schema", message: "the answer has no data" },
    ],
    [
      "200 RATE_LIMITED",
      { status: 200, text: '{"errors":[{"type":"RATE_LIMITED","message":"slow down"}]}' },
      { kind: "rate_limited" },
    ],
    [
      "200 NOT_FOUND",
      { status: 200, text: JSON.stringify({ errors: [{ type: "NOT_FOUND", message: "gone" }] }) },
      { kind: "schema", message: "the answer has no data" },
    ],
    [
      "200 errors",
      { status: 200, text: '{"errors":[{"message":"a"},{"message":"b"}]}' },
      { kind: "http", status: 200, message: "a; b" },
    ],
  ])("maps %s", async (_label, answer, error) => {
    expect<unknown>(await fresh().list(gh, failing(answer), ALL)).toEqual(err(error));
  });

  test("reports a missing field as a schema error, not a throw", async () => {
    const node: Record<string, unknown> = prNode("x1");
    delete node["headRefOid"];
    const { http } = fakeGithub({ searches: { author: [["x1"]] }, nodes: { x1: node } });
    const listing = await fresh().list(gh, http, { roles: ["author"], inbox: false });
    expect(listing.ok ? null : listing.error.kind).toBe("schema");
    expect(listing.ok ? null : JSON.stringify(listing.error)).toContain("headRefOid");
  });

  test("reports a broken notifications page as a schema error", async () => {
    const { http } = fakeGithub({ inbox: [[{ id: 1 }]] });
    const listing = await fresh().list(gh, http, { roles: [], inbox: true });
    expect(listing.ok ? null : listing.error.kind).toBe("schema");
  });

  test("returns the http error as it is", async () => {
    expect(await fresh().list(gh, down, ALL)).toEqual(err({ kind: "network", message: "down" }));
  });

  test("fails on an inbox error even when the PRs listed", async () => {
    const { http } = server((request) =>
      request.url.includes("notifications")
        ? { status: 500, text: "" }
        : json({
            data: { search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } },
          }),
    );
    expect(await fresh().list(gh, http, { roles: ["author"], inbox: true })).toEqual(
      err({ kind: "http", status: 500, message: "" }),
    );
  });

  test("fails on a nodes error", async () => {
    const { http } = server((request) =>
      JSON.stringify(request.body).includes("nodes(ids")
        ? { status: 502, text: "" }
        : json({
            data: {
              search: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [{ id: "a", updatedAt: "2026-12-01T10:00:00Z" }],
              },
            },
          }),
    );
    expect(await fresh().list(gh, http, { roles: ["author"], inbox: false })).toEqual(
      err({ kind: "http", status: 502, message: "" }),
    );
  });
});

describe("graphqlUrl", () => {
  test.each([
    ["https://api.github.com", "https://api.github.com/graphql"],
    ["https://ghe.example.com/api/v3", "https://ghe.example.com/api/graphql"],
    ["https://ghe.example.com/v3", "https://ghe.example.com/v3/graphql"],
  ])("%s → %s", (api, url) => {
    expect(graphqlUrl(api)).toBe(url);
  });
});

const ref = (path: string, branch: string) => ({ repo: { host: "github.com", path }, branch });

describe("branchPrs", () => {
  test("finds the open PRs of each branch, with no roles", async () => {
    const { http, seen } = fakeGithub({
      nodes: {
        p1: prNode("p1", { number: 1 }),
        p2: prNode("p2", { number: 2, headRefName: "fix" }),
      },
      repos: { "org/repo": { prs: { feature: ["p1"], fix: ["p2"] } } },
    });
    const prs = await github.branchPrs(gh, http, [
      ref("org/repo", "feature"),
      ref("org/repo", "fix"),
      ref("org/none", "x"),
    ]);
    if (!prs.ok) throw new Error("failed");
    expect(prs.value.map((pr) => [pr.key, pr.roles, pr.head.branch])).toEqual([
      ["gh:org/repo!1", [], "feature"],
      ["gh:org/repo!2", [], "fix"],
    ]);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.body).toMatchObject({
      variables: { o0: "org", n0: "repo", b0: "feature", o2: "org", n2: "none", b2: "x" },
    });
    const { query } = GraphqlBody(seen[0]?.body);
    expect(query).toContain("r2: repository(owner: $o2, name: $n2)");
    expect(query).toContain("pullRequests(headRefName: $b0, states: OPEN, first: 3)");
  });

  test("asks 5 branches a query, at once", async () => {
    const { http, seen } = fakeGithub({});
    const refs = Array.from({ length: 11 }, (_, i) => ref("org/repo", `b${i}`));
    expect(await github.branchPrs(gh, http, refs)).toEqual(ok([]));
    expect(seen.map((request) => GraphqlBody(request.body).variables.size)).toEqual([15, 15, 3]);
  });

  test("takes a missing repo as no PRs, and fails on other errors", async () => {
    const missing = fakeGithub({ errors: [{ type: "NOT_FOUND", message: "Could not resolve" }] });
    expect(await github.branchPrs(gh, missing.http, [ref("org/none", "x")])).toEqual(ok([]));
    const broken = fakeGithub({ errors: [{ type: "FORBIDDEN", message: "no" }] });
    expect(await github.branchPrs(gh, broken.http, [ref("org/none", "x")])).toEqual(
      err({ kind: "http", status: 200, message: "no" }),
    );
  });
});

const commit = (state: string | null) => ({
  url: "https://github.com/org/repo/commit/abc",
  statusCheckRollup: state === null ? null : { state },
});

describe("branchCi", () => {
  test("maps each existing branch's head CI, and leaves the rest out", async () => {
    const { http, seen } = fakeGithub({
      repos: { "org/repo": { heads: { main: commit("FAILURE"), quiet: commit(null), tag: {} } } },
    });
    const found = await github.branchCi(gh, http, [
      ref("org/repo", "main"),
      ref("org/repo", "quiet"),
      ref("org/repo", "tag"),
      ref("org/repo", "gone"),
      ref("org/none", "main"),
    ]);
    expect(found).toEqual(
      ok([
        {
          ref: ref("org/repo", "main"),
          url: "https://github.com/org/repo/commit/abc",
          ci: { kind: "known", state: "failure", url: "https://github.com/org/repo/commit/abc" },
        },
        {
          ref: ref("org/repo", "quiet"),
          url: "https://github.com/org/repo/commit/abc",
          ci: { kind: "none" },
        },
      ]),
    );
    expect(seen[0]?.body).toMatchObject({ variables: { b0: "refs/heads/main" } });
    expect(GraphqlBody(seen[0]?.body).query).toContain("ref(qualifiedName: $b0)");
  });

  test("keeps refs matched to their chunk", async () => {
    const heads = Object.fromEntries(
      Array.from({ length: 7 }, (_, i) => [`b${i}`, commit("SUCCESS")]),
    );
    const { http } = fakeGithub({ repos: { "org/repo": { heads } } });
    const refs = Array.from({ length: 7 }, (_, i) => ref("org/repo", `b${i}`));
    const found = await github.branchCi(gh, http, refs);
    if (!found.ok) throw new Error("failed");
    expect(found.value.map((branch) => branch.ref.branch)).toEqual(refs.map((r) => r.branch));
  });

  test("fails on an error", async () => {
    const { http } = fakeGithub({ errors: [{ message: "boom" }] });
    expect(await github.branchCi(gh, http, [ref("org/repo", "main")])).toEqual(
      err({ kind: "http", status: 200, message: "boom" }),
    );
  });
});

describe("states", () => {
  const STATES = ["OPEN", "MERGED", "CLOSED"];

  test("maps each PR it finds, 10 at a time, and leaves the gone ones out", async () => {
    const prs = Array.from({ length: 12 }, (_, i) => openPr(i + 1));
    const { http, seen } = server((request) => {
      const ids = GraphqlBody(request.body).variables.get("ids");
      if (!Array.isArray(ids)) throw new Error("no ids");
      return json({
        data: {
          nodes: ids.map((id, i) =>
            id === "id2" ? null : { id, state: STATES[i % STATES.length] },
          ),
        },
      });
    });
    const found = await github.states(gh, http, prs);
    if (!found.ok) throw new Error("failed");
    expect([...found.value].map(([key, state]) => [key.split("!")[1], state])).toEqual([
      ["1", "open"],
      ["3", "closed"],
      ["4", "open"],
      ["5", "merged"],
      ["6", "closed"],
      ["7", "open"],
      ["8", "merged"],
      ["9", "closed"],
      ["10", "open"],
      ["11", "open"],
      ["12", "merged"],
    ]);
    expect(seen.map((one) => GraphqlBody(one.body).variables.get("ids"))).toEqual([
      prs.slice(0, 10).map((one) => one.id),
      prs.slice(10).map((one) => one.id),
    ]);
    expect(GraphqlBody(seen[0]?.body).query).toContain("... on PullRequest { id state }");
  });

  test("fails when a chunk fails", async () => {
    expect(await github.states(gh, down, [openPr(1)])).toEqual(
      err({ kind: "network", message: "down" }),
    );
  });

  test("asks nothing for no PRs", async () => {
    const { http, seen } = server(() => json({}));
    expect(await github.states(gh, http, [])).toEqual(ok(new Map()));
    expect(seen).toEqual([]);
  });
});

const runSuite = (id: number, status = "COMPLETED", conclusion: string | null = "SUCCESS") => ({
  status,
  conclusion,
  workflowRun: {
    databaseId: id,
    event: "push",
    url: `https://run/${id}`,
    createdAt: "2026-12-01T10:00:00Z",
    updatedAt: "2026-12-01T11:00:00Z",
    runAttempt: 1,
    workflow: { id: "W1", name: "ci" },
  },
});

const prWith = (id: string, suites: readonly unknown[]) => ({
  id,
  commits: { nodes: [{ commit: { checkSuites: { nodes: suites } } }] },
});

describe("runs", () => {
  const otherApp = { status: "QUEUED", conclusion: null, workflowRun: null };

  test("maps the runs of each PR, then of each branch, and leaves the rest out", async () => {
    const { http } = fakeGithub({
      nodes: {
        id1: prWith("id1", [runSuite(1), otherApp, runSuite(2, "IN_PROGRESS", null)]),
        id2: { id: "id2", commits: { nodes: [] } },
      },
      repos: {
        "org/repo": {
          heads: {
            main: { checkSuites: { nodes: [runSuite(3, "COMPLETED", "FAILURE")] } },
            tag: {},
          },
        },
      },
    });
    const found = await github.runs?.(
      gh,
      http,
      [openPr(1), openPr(2)],
      [
        ref("org/repo", "main"),
        ref("org/repo", "tag"),
        ref("org/repo", "gone"),
        ref("org/none", "main"),
      ],
    );
    const rest = {
      workflowId: "W1",
      firstAttempt: true,
      workflow: "ci",
      event: "push",
      createdAt: "2026-12-01T10:00:00Z",
      updatedAt: "2026-12-01T11:00:00Z",
    };
    const head = openPr(1).key;
    expect(found).toEqual(
      ok([
        { id: 1, head, state: "success", url: "https://run/1", ...rest },
        { id: 2, head, state: "running", url: "https://run/2", ...rest },
        {
          id: 3,
          head: "github.com/org/repo@main",
          state: "failure",
          url: "https://run/3",
          ...rest,
        },
      ]),
    );
  });

  test("leaves out a PR GitHub no longer has", async () => {
    const { http } = fakeGithub({ nodes: { id1: prWith("id1", [runSuite(1)]) } });
    const found = await github.runs?.(gh, http, [openPr(1), openPr(2)], []);
    expect(found).toMatchObject(ok([{ id: 1 }]));
  });

  test("asks nothing without a PR or a branch", async () => {
    const { http, seen } = fakeGithub({});
    expect(await github.runs?.(gh, http, [], [])).toEqual(ok([]));
    expect(seen).toEqual([]);
  });

  test("fails when the PRs or the branches fail", async () => {
    const error = err({ kind: "network", message: "down" });
    expect<unknown>(await github.runs?.(gh, down, [openPr(1)], [])).toEqual(error);
    expect<unknown>(await github.runs?.(gh, down, [], [ref("org/repo", "main")])).toEqual(error);
  });

  test("never throws on any answer", async () => {
    await fc.assert(
      fc.asyncProperty(fc.jsonValue(), async (body) => {
        const { http } = server(() => json({ data: body }));
        const found = await github.runs?.(gh, http, [openPr(1)], [ref("org/repo", "main")]);
        expect(typeof found?.ok).toBe("boolean");
      }),
    );
  });
});
