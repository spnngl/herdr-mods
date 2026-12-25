import { describe, expect, test } from "bun:test";
import { gitlab, graphqlUrl } from "../src/core/forges/gitlab";
import { prKey } from "../src/core/model";
import type {
  ControlledJob,
  ForgeError,
  Job,
  MergeRules,
  PullRequest,
  Role,
} from "../src/core/model";
import type { Exec, Fetch, Http, HttpRequest } from "../src/core/ports";
import { err, ok } from "../src/core/result";
import { account } from "./accounts";

const gl = account("gl", {
  forge: "gitlab",
  host: "gitlab.example.io",
  api: "https://gitlab.example.io/api/v4",
});
const REPO = { host: "gitlab.example.io", path: "group/sub/repo" };
const MR_URL = "https://gitlab.example.io/group/sub/repo/-/merge_requests/7";
const API = "https://gitlab.example.io/api/v4/projects/group%2Fsub%2Frepo";

interface Sent {
  readonly method: string;
  readonly url: string;
  readonly query: string;
  readonly variables: Readonly<Record<string, unknown>>;
  readonly body: unknown;
}

const GraphqlBody = (text: string | undefined) => {
  const body: unknown = text === undefined ? null : JSON.parse(text);
  if (typeof body !== "object" || body === null) return { query: "", variables: {}, body };
  const query = "query" in body && typeof body.query === "string" ? body.query : "";
  const variables =
    "variables" in body && typeof body.variables === "object" && body.variables !== null
      ? Object.fromEntries(Object.entries(body.variables))
      : {};
  return { query, variables, body };
};

const sent = (request: HttpRequest): Sent => ({
  method: request.method,
  url: request.url,
  ...GraphqlBody(request.body),
});

const json = (body: unknown, status = 200) => ({ status, text: JSON.stringify(body) });

function server(route: (request: Sent) => { status: number; text: string }) {
  const seen: Sent[] = [];
  const http: Http = async (request) => {
    const s = sent(request);
    seen.push(s);
    return ok(route(s));
  };
  return { http, seen };
}

function mr(iid: number, fields: Record<string, unknown> = {}) {
  return {
    id: `gid://gitlab/MergeRequest/${1000 + iid}`,
    iid: String(iid),
    state: "opened",
    title: `MR ${iid}`,
    webUrl: `https://gitlab.example.io/group/sub/repo/-/merge_requests/${iid}`,
    draft: false,
    updatedAt: "2026-12-01T10:00:00Z",
    author: { username: "me" },
    project: { fullPath: "Group/Sub/Repo", mergeRequestsFfOnlyEnabled: false },
    sourceProject: { fullPath: "Group/Sub/Repo" },
    sourceBranch: `feature-${iid}`,
    targetBranch: "main",
    diffHeadSha: "abc",
    squashReadOnly: false,
    squashOnMerge: false,
    detailedMergeStatus: "MERGEABLE",
    conflicts: false,
    approvedBy: { nodes: [] },
    reviewers: { nodes: [] },
    headPipeline: { status: "SUCCESS", path: "/group/sub/repo/-/pipelines/5" },
    diffStatsSummary: null,
    ...fields,
  };
}

const page = (nodes: unknown[], endCursor: string | null = null) =>
  json({
    data: {
      currentUser: { list: { pageInfo: { hasNextPage: endCursor !== null, endCursor }, nodes } },
    },
  });

const LISTS: Readonly<Record<string, Role>> = {
  authoredMergeRequests: "author",
  reviewRequestedMergeRequests: "reviewer",
  assignedMergeRequests: "assignee",
};

const listOf = (query: string): string | undefined => /list: (\w+)\(/.exec(query)?.[1];

function todo(id: number, action: string, fields: Record<string, unknown> = {}) {
  return {
    id: `gid://gitlab/Todo/${id}`,
    action,
    createdAt: `2026-12-0${(id % 9) + 1}T10:00:00Z`,
    targetType: "MERGEREQUEST",
    targetUrl: `https://gitlab.example.io/group/sub/repo/-/merge_requests/${id}`,
    body: `About ${id}`,
    project: { fullPath: "Group/Sub/Repo" },
    ...fields,
  };
}

/** A GitLab with the given MRs per role list, todos, and MRs found by project and iid. */
function fakeGitlab(
  lists: Partial<Record<Role, unknown[]>>,
  todos: unknown[] = [],
  byIid: Readonly<Record<string, unknown>> = {},
) {
  return server(({ query, variables }) => {
    const field = listOf(query);
    if (field === "todos") return page(todos);
    const role = field === undefined ? undefined : LISTS[field];
    if (role !== undefined) return page(lists[role] ?? []);
    const answer = Object.fromEntries(
      Object.keys(variables)
        .filter((name) => name.startsWith("p"))
        .map((name) => {
          const path = String(variables[name]);
          const iid = String(variables[`i${name.slice(1)}`]);
          const found = byIid[`${path}!${iid}`];
          return [`r${name.slice(1)}`, { mergeRequest: found ?? null }];
        }),
    );
    return json({ data: answer });
  });
}

const ALL = { roles: ["author", "reviewer", "assignee", "mentioned"] as const, inbox: true };

async function listed(lists: Partial<Record<Role, unknown[]>>, todos: unknown[] = [], byIid = {}) {
  const { http, seen } = fakeGitlab(lists, todos, byIid);
  const result = await gitlab.list(gl, http, ALL);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return { ...result.value, seen };
}

async function mapped(fields: Record<string, unknown>): Promise<PullRequest> {
  const { prs } = await listed({ author: [mr(7, fields)] });
  const [first] = prs;
  if (first === undefined) throw new Error("no MR");
  return first;
}

const reviewer = (reviewState: string | null) => ({
  mergeRequestInteraction: reviewState === null ? null : { reviewState },
});

describe("gitlab.list", () => {
  test("maps an MR", async () => {
    expect(await mapped({})).toEqual({
      key: prKey(gl.id, REPO, 7),
      account: gl.id,
      id: "gid://gitlab/MergeRequest/1007",
      number: 7,
      forge: "gitlab",
      title: "MR 7",
      url: MR_URL,
      author: "me",
      draft: false,
      repo: REPO,
      head: { repo: REPO, branch: "feature-7", sha: "abc" },
      base: "main",
      review: "none",
      mergeable: "clean",
      ci: {
        kind: "known",
        state: "success",
        url: "https://gitlab.example.io/group/sub/repo/-/pipelines/5",
      },
      roles: ["author"],
      mergeMethods: ["merge", "squash"],
      autoMerge: false,
      size: null,
      updatedAt: "2026-12-01T10:00:00Z",
      unread: 0,
    });
  });

  test("merges the roles of an MR found in several lists", async () => {
    const { prs } = await listed({ author: [mr(1)], assignee: [mr(1), mr(2)], reviewer: [mr(3)] });
    expect(prs.map((pr) => [pr.number, pr.roles])).toEqual([
      [1, ["author", "assignee"]],
      [3, ["reviewer"]],
      [2, ["assignee"]],
    ]);
  });

  test("asks only the lists of the roles it is given", async () => {
    const { http, seen } = fakeGitlab({});
    await gitlab.list(gl, http, { roles: ["reviewer"], inbox: false });
    expect(seen.map((s) => listOf(s.query))).toEqual(["reviewRequestedMergeRequests"]);
    expect(seen[0]?.url).toBe("https://gitlab.example.io/api/graphql");
    expect(seen[0]?.method).toBe("POST");
  });

  test("reads the next pages, at most four", async () => {
    let calls = 0;
    const { http, seen } = server(() => {
      calls += 1;
      return page([mr(calls)], `c${calls}`);
    });
    const result = await gitlab.list(gl, http, { roles: ["author"], inbox: false });
    expect(result.ok && result.value.prs.map((pr) => pr.number)).toEqual([1, 2, 3, 4]);
    expect(seen.map((s) => s.variables["after"])).toEqual([null, "c1", "c2", "c3"]);
  });

  test("finds the open MRs your pending mentions point at", async () => {
    const todos = [
      todo(7, "mentioned"),
      todo(8, "directly_addressed"),
      todo(9, "mentioned"),
      todo(7, "assigned"),
      todo(5, "build_failed"),
    ];
    const byIid = {
      "group/sub/repo!7": mr(7),
      "group/sub/repo!8": mr(8, { state: "merged" }),
    };
    const { prs, seen } = await listed({ author: [mr(1)] }, todos, byIid);
    expect(prs.map((pr) => [pr.number, pr.roles])).toEqual([
      [1, ["author"]],
      [7, ["mentioned"]],
    ]);
    const lookup = seen.find((s) => s.query.includes("mergeRequest(iid"));
    expect(lookup?.variables).toEqual({
      p0: "group/sub/repo",
      i0: "7",
      p1: "group/sub/repo",
      i1: "8",
      p2: "group/sub/repo",
      i2: "9",
    });
  });

  test("asks five projects per mention lookup", async () => {
    const todos = Array.from({ length: 12 }, (_, i) => todo(i + 1, "mentioned"));
    const { seen } = await listed({}, todos);
    const lookups = seen.filter((s) => s.query.includes("mergeRequest(iid"));
    expect(lookups.map((s) => Object.keys(s.variables).length / 2)).toEqual([5, 5, 2]);
  });

  test("reads no todos when neither inbox nor mentions are asked", async () => {
    const { http, seen } = fakeGitlab({});
    const result = await gitlab.list(gl, http, { roles: ["author"], inbox: false });
    expect(result.ok && result.value.inbox).toEqual([]);
    expect(seen.map((s) => listOf(s.query))).toEqual(["authoredMergeRequests"]);
  });

  test("keeps the todos out of the inbox when only mentions are asked", async () => {
    const { http } = fakeGitlab({}, [todo(7, "mentioned")], { "group/sub/repo!7": mr(7) });
    const result = await gitlab.list(gl, http, { roles: ["mentioned"], inbox: false });
    expect(result.ok && result.value.inbox).toEqual([]);
    expect(result.ok && result.value.prs.map((pr) => pr.number)).toEqual([7]);
  });

  test("maps the todos", async () => {
    const { inbox } = await listed({}, [
      todo(7, "review_requested"),
      todo(3, "assigned", {
        targetType: "ISSUE",
        targetUrl: "https://gitlab.example.io/group/sub/repo/-/issues/3",
      }),
      todo(4, "mentioned", { targetUrl: null }),
      todo(5, "mentioned", { project: null }),
    ]);
    expect(inbox).toEqual([
      {
        id: "7",
        account: gl.id,
        title: "About 7",
        reason: "review_requested",
        repo: REPO,
        subject: { kind: "pr", key: prKey(gl.id, REPO, 7), url: MR_URL },
        updatedAt: "2026-12-08T10:00:00Z",
      },
      {
        id: "3",
        account: gl.id,
        title: "About 3",
        reason: "assigned",
        repo: REPO,
        subject: { kind: "other", url: "https://gitlab.example.io/group/sub/repo/-/issues/3" },
        updatedAt: "2026-12-04T10:00:00Z",
      },
      {
        id: "4",
        account: gl.id,
        title: "About 4",
        reason: "mentioned",
        repo: REPO,
        subject: { kind: "other", url: "https://gitlab.example.io/Group/Sub/Repo" },
        updatedAt: "2026-12-05T10:00:00Z",
      },
    ]);
  });

  test("reads the MR number only at the end of its path", async () => {
    const { inbox } = await listed({}, [
      todo(7, "mentioned", { targetUrl: `${MR_URL}#note_12` }),
      todo(8, "mentioned", { targetUrl: `${MR_URL}0x` }),
      todo(9, "mentioned", { targetType: "ISSUE" }),
    ]);
    expect(inbox.map((item) => item.subject.kind)).toEqual(["pr", "other", "other"]);
  });

  test("names a deleted author ghost, and a deleted fork no project", async () => {
    const pr = await mapped({ author: null, sourceProject: null, diffHeadSha: null });
    expect([pr.author, pr.head.repo, pr.head.sha]).toEqual(["ghost", null, ""]);
  });

  test("keeps a fork's project as the head", async () => {
    const pr = await mapped({ sourceProject: { fullPath: "Someone/Repo" } });
    expect(pr.head.repo).toEqual({ host: "gitlab.example.io", path: "someone/repo" });
  });

  test.each([
    ["SUCCESS", "success"],
    ["FAILED", "failure"],
    ["CANCELED", "canceled"],
    ["CANCELING", "running"],
    ["RUNNING", "running"],
    ["PENDING", "queued"],
    ["CREATED", "queued"],
    ["WAITING_FOR_RESOURCE", "queued"],
    ["PREPARING", "queued"],
    ["WAITING_FOR_CALLBACK", "queued"],
    ["SCHEDULED", "queued"],
    ["MANUAL", "manual"],
    ["SKIPPED", "skipped"],
    ["SOMETHING_NEW", "neutral"],
  ])("maps pipeline %s to %s", async (status, state) => {
    const pr = await mapped({ headPipeline: { status, path: null } });
    expect<unknown>(pr.ci).toEqual({ kind: "known", state, url: `${MR_URL}/pipelines` });
  });

  test("has no CI without a pipeline", async () => {
    expect((await mapped({ headPipeline: null })).ci).toEqual({ kind: "none" });
  });

  test.each([
    ["MERGEABLE", false, "clean"],
    ["CONFLICT", false, "conflicts"],
    ["NEED_REBASE", false, "behind"],
    ["UNCHECKED", false, "unknown"],
    ["CHECKING", false, "unknown"],
    ["PREPARING", false, "unknown"],
    ["APPROVALS_SYNCING", false, "unknown"],
    ["NOT_APPROVED", false, "blocked"],
    ["CI_MUST_PASS", false, "blocked"],
    [null, false, "blocked"],
    ["MERGEABLE", true, "conflicts"],
  ])("maps merge status %s (conflicts %s) to %s", async (detailedMergeStatus, conflicts, want) => {
    expect<unknown>((await mapped({ detailedMergeStatus, conflicts })).mergeable).toBe(want);
  });

  test.each([
    ["nobody", { reviewers: { nodes: [] } }, "none"],
    ["no reviewer field", { reviewers: null, approvedBy: null }, "none"],
    ["a reviewer", { reviewers: { nodes: [reviewer("UNREVIEWED")] } }, "required"],
    ["a reviewer without interaction", { reviewers: { nodes: [reviewer(null)] } }, "required"],
    ["an approval", { approvedBy: { nodes: [{ username: "you" }] } }, "approved"],
    [
      "changes asked over an approval",
      {
        approvedBy: { nodes: [{ username: "you" }] },
        reviewers: { nodes: [reviewer("APPROVED"), reviewer("REQUESTED_CHANGES")] },
      },
      "changes_requested",
    ],
  ])("reviews with %s as %s", async (_, fields, review) => {
    expect<unknown>((await mapped(fields)).review).toBe(review);
  });

  test.each([
    ["a merge commit project", false, false, false, ["merge", "squash"]],
    ["squash suggested", false, false, true, ["squash", "merge"]],
    ["squash never", false, true, false, ["merge"]],
    ["squash always", false, true, true, ["squash"]],
    ["fast-forward", true, false, false, ["rebase", "squash"]],
    ["fast-forward, squash never", true, true, false, ["rebase"]],
  ])("offers %s", async (_, ffOnly, squashReadOnly, squashOnMerge, methods) => {
    const pr = await mapped({
      project: { fullPath: "Group/Sub/Repo", mergeRequestsFfOnlyEnabled: ffOnly },
      squashReadOnly,
      squashOnMerge,
    });
    expect<unknown>(pr.mergeMethods).toEqual(methods);
  });

  test.each<[string, { status: number; text: string }, ForgeError]>([
    ["401", json({ message: "401 Unauthorized" }, 401), { kind: "auth" }],
    ["a deploy token", json({ data: { currentUser: null } }), { kind: "auth" }],
    [
      "GraphQL errors",
      json({ errors: [{ message: "one" }, { message: "two" }] }),
      { kind: "http", status: 200, message: "one; two" },
    ],
    ["no data", json({ data: null }), { kind: "schema", message: "the answer has no data" }],
    ["no data key", json({}), { kind: "schema", message: "the answer has no data" }],
    [
      "a refusal with field messages",
      json({ message: { base: ["no"], sha: ["moved"] } }, 422),
      { kind: "http", status: 422, message: "no; sha moved" },
    ],
    [
      "a refusal with a list",
      json({ message: ["one", "two"] }, 400),
      { kind: "http", status: 400, message: "one; two" },
    ],
    [
      "an OAuth refusal",
      json({ error: "insufficient_scope", error_description: "needs api" }, 403),
      { kind: "http", status: 403, message: "needs api" },
    ],
    [
      "a bare OAuth refusal",
      json({ error: "insufficient_scope" }, 403),
      { kind: "http", status: 403, message: "insufficient_scope" },
    ],
  ])("fails on %s", async (_, answer, error) => {
    const { http } = server(() => answer);
    expect(await gitlab.list(gl, http, ALL)).toEqual(err(error));
  });

  test("fails when a role list fails", async () => {
    const { http } = server(({ query }) =>
      listOf(query) === "assignedMergeRequests"
        ? json({ errors: [{ message: "list" }] })
        : page([]),
    );
    const result = await gitlab.list(gl, http, ALL);
    expect(result).toEqual(err({ kind: "http", status: 200, message: "list" }));
  });

  test("refuses an MR whose iid is not a number", async () => {
    for (const iid of ["0", "07", "7a", "a7"]) {
      const { http } = fakeGitlab({ author: [{ ...mr(7), iid }] });
      const result = await gitlab.list(gl, http, ALL);
      expect(result.ok ? "ok" : result.error.kind).toBe("schema");
    }
  });

  test("fails when the todos fail", async () => {
    const { http } = server(({ query }) =>
      listOf(query) === "todos" ? json({ errors: [{ message: "todos" }] }) : page([]),
    );
    const result = await gitlab.list(gl, http, ALL);
    expect(result).toEqual(err({ kind: "http", status: 200, message: "todos" }));
  });

  test("fails when a mention lookup fails", async () => {
    const { http } = server(({ query }) => {
      if (query.includes("mergeRequest(iid")) return json({ errors: [{ message: "lookup" }] });
      return listOf(query) === "todos" ? page([todo(7, "mentioned")]) : page([]);
    });
    const result = await gitlab.list(gl, http, ALL);
    expect(result).toEqual(err({ kind: "http", status: 200, message: "lookup" }));
  });
});

const ref = (path: string, branch: string) => ({
  repo: { host: "gitlab.example.io", path },
  branch,
});

const commit = (status: string | null) => ({
  repository: {
    commit: {
      webUrl: "https://gitlab.example.io/group/sub/repo/-/commit/abc",
      latestPipeline: status === null ? null : { status, path: "/group/sub/repo/-/pipelines/9" },
    },
  },
});

describe("gitlab branches", () => {
  test("finds the open MRs of branches", async () => {
    const { http, seen } = server(() =>
      json({ data: { r0: { mergeRequests: { nodes: [mr(7)] } }, r1: null } }),
    );
    const result = await gitlab.branchPrs(gl, http, [
      ref("group/sub/repo", "feature-7"),
      ref("gone/repo", "x"),
    ]);
    expect(result.ok && result.value.map((pr) => [pr.key, pr.roles])).toEqual([
      [prKey(gl.id, REPO, 7), []],
    ]);
    expect(seen[0]?.variables).toEqual({
      p0: "group/sub/repo",
      b0: "feature-7",
      p1: "gone/repo",
      b1: "x",
    });
    expect(seen[0]?.query).toContain("r1: project(fullPath: $p1)");
    expect(seen[0]?.query).toContain("$p1: ID!, $b1: String!");
  });

  test("asks five branches per request", async () => {
    const { http, seen } = server(() => json({ data: {} }));
    const refs = Array.from({ length: 11 }, (_, i) => ref("group/sub/repo", `b${i}`));
    await gitlab.branchPrs(gl, http, refs);
    expect(seen.map((s) => Object.keys(s.variables).length / 2)).toEqual([5, 5, 1]);
  });

  test("reads the CI of branches, skipping the missing ones", async () => {
    const { http } = server(() =>
      json({
        data: {
          r0: commit("FAILED"),
          r1: commit(null),
          r2: { repository: { commit: null } },
          r3: { repository: null },
          r4: null,
        },
      }),
    );
    const refs = ["main", "quiet", "gone", "empty", "missing"].map((b) => ref("group/sub/repo", b));
    const result = await gitlab.branchCi(gl, http, refs);
    expect<unknown>(result).toEqual(
      ok([
        {
          ref: refs[0],
          url: "https://gitlab.example.io/group/sub/repo/-/commit/abc",
          ci: {
            kind: "known",
            state: "failure",
            url: "https://gitlab.example.io/group/sub/repo/-/pipelines/9",
          },
        },
        {
          ref: refs[1],
          url: "https://gitlab.example.io/group/sub/repo/-/commit/abc",
          ci: { kind: "none" },
        },
      ]),
    );
  });

  test.each(["branchPrs", "branchCi"] as const)("%s passes errors on", async (name) => {
    const { http } = server(() => json({ errors: [{ message: "no" }] }));
    expect(await gitlab[name](gl, http, [ref("a/b", "c")])).toEqual(
      err({ kind: "http", status: 200, message: "no" }),
    );
  });
});

const PR: PullRequest = {
  key: prKey(gl.id, REPO, 7),
  account: gl.id,
  id: "gid://gitlab/MergeRequest/1007",
  number: 7,
  forge: "gitlab",
  title: "Seven",
  url: MR_URL,
  author: "me",
  draft: false,
  repo: REPO,
  head: { repo: REPO, branch: "feature", sha: "abc" },
  base: "main",
  review: "none",
  mergeable: "clean",
  ci: { kind: "none" },
  roles: [],
  mergeMethods: [],
  autoMerge: false,
  size: null,
  updatedAt: "2026-12-01T10:00:00Z",
  unread: 0,
};

const note = (id: number, fields: Record<string, unknown> = {}) => ({
  id: `gid://gitlab/Note/${id}`,
  system: false,
  body: `note ${id}`,
  createdAt: `2026-12-01T1${id}:00:00Z`,
  url: `${MR_URL}#note_${id}`,
  author: { username: "you" },
  position: null,
  ...fields,
});

const discussion = (id: string, notes: unknown[], resolvable = false, resolved = false) => ({
  id,
  resolvable,
  resolved,
  notes: { nodes: notes },
});

const job = (id: number, fields: Record<string, unknown> = {}) => ({
  id: `gid://gitlab/Ci::Build/${id}`,
  kind: "BUILD",
  name: `job ${id}`,
  status: "SUCCESS",
  allowFailure: false,
  playable: false,
  webPath: `/group/sub/repo/-/jobs/${id}`,
  startedAt: null,
  finishedAt: null,
  stage: { name: "test" },
  ...fields,
});

/** A pipeline as listed: no jobs. */
const ran = (id: number, fields: Record<string, unknown> = {}) => ({
  id: `gid://gitlab/Ci::Pipeline/${id}`,
  status: "SUCCESS",
  source: "push",
  name: null,
  createdAt: "2026-12-01T10:00:00Z",
  updatedAt: "2026-12-01T10:09:00Z",
  finishedAt: "2026-12-01T10:05:00Z",
  path: `/group/sub/repo/-/pipelines/${id}`,
  project: { fullPath: "Group/Sub/Repo" },
  pipelineSchedule: null,
  sourceJob: null,
  retried: { nodes: [] },
  started: { nodes: [] },
  downstream: null,
  ...fields,
});

const pipeline = (jobs: unknown[], fields: Record<string, unknown> = {}) =>
  ran(42, { jobs: { nodes: jobs }, ...fields });

/** What GitLab says of a pipeline another one's job started. */
const child = (id: number, fields: Record<string, unknown> = {}) =>
  ran(id, { source: "parent_pipeline", sourceJob: { name: "deploy" }, ...fields });

const schedule = (id: number, description: string | null) => ({
  source: "schedule",
  pipelineSchedule: { id: `gid://gitlab/Ci::PipelineSchedule/${id}`, description },
});

async function detailOf(
  fields: Record<string, unknown>,
  on = gl,
  project: Record<string, unknown> = {},
) {
  const { http, seen } = server(() =>
    json({
      data: {
        project: {
          onlyAllowMergeIfPipelineSucceeds: null,
          onlyAllowMergeIfAllDiscussionsAreResolved: null,
          ...project,
          mergeRequest: {
            description: "Body",
            discussions: { nodes: [] },
            headPipeline: null,
            ...fields,
          },
        },
      },
    }),
  );
  const result = await gitlab.detail(on, http, PR);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return { ...result.value, seen };
}

const control = (jobId: number) => ({
  kind: "run" as const,
  repo: REPO,
  runId: 42,
  jobId,
  playable: false,
});
const jobUrl = (id: number) => `https://gitlab.example.io/group/sub/repo/-/jobs/${id}`;

describe("gitlab.detail", () => {
  test("asks for the MR by project and iid", async () => {
    const { body, seen } = await detailOf({});
    expect(body).toBe("Body");
    expect(seen[0]?.variables).toEqual({ p: "group/sub/repo", i: "7" });
  });

  test("reads the size of the diff", async () => {
    const diffStatsSummary = { additions: 37, deletions: 25, fileCount: 1 };
    expect((await mapped({ diffStatsSummary })).size).toEqual({
      additions: 37,
      deletions: 25,
      files: 1,
    });
    expect((await mapped({})).size).toBeNull();
  });

  test.each([
    [null, null, { checks: [], threads: false }],
    [true, false, { checks: 42, threads: false }],
    [false, true, { checks: [], threads: true }],
  ] satisfies [boolean | null, boolean | null, MergeRules][])(
    "a project with pipeline %p and threads %p asks for %j",
    async (passes, resolved, rules) => {
      const project = {
        onlyAllowMergeIfPipelineSucceeds: passes,
        onlyAllowMergeIfAllDiscussionsAreResolved: resolved,
      };
      const headPipeline = pipeline([]);
      expect((await detailOf({ headPipeline }, gl, project)).rules).toEqual(rules);
    },
  );

  test("names no pipeline to wait for before there is one", async () => {
    const project = { onlyAllowMergeIfPipelineSucceeds: true };
    expect((await detailOf({}, gl, project)).rules).toEqual({ checks: [], threads: false });
  });

  test("reads the pipelines the head one started, each with its jobs", async () => {
    const trigger = job(1, { kind: "BRIDGE", name: "deploy" });
    const downstream = {
      nodes: [
        child(43, { jobs: { nodes: [job(2)] } }),
        child(44, { project: { fullPath: "Other/Repo" }, jobs: { nodes: [job(3)] } }),
      ],
    };
    const { jobs, runs } = await detailOf({ headPipeline: pipeline([trigger], { downstream }) });
    expect(jobs.map(({ group, control: driven }) => [group, driven])).toEqual([
      ["Pipeline", { kind: "logless", runId: 42 }],
      ["deploy", { ...control(2), runId: 43 }],
      ["deploy", { ...control(3), runId: 44, repo: { ...REPO, path: "other/repo" } }],
    ]);
    expect(runs.map(({ id, event, workflowId }) => [id, event, workflowId])).toEqual([
      [42, "push", "group/sub/repo\0push\0"],
      [43, "parent_pipeline", "group/sub/repo\0parent_pipeline\0deploy"],
      [44, "parent_pipeline", "other/repo\0parent_pipeline\0deploy"],
    ]);
  });

  test.each([
    ["never started", "PENDING", null, null, null],
    ["was canceled before it started", "CANCELED", null, "10:05", null],
    ["runs", "RUNNING", "10:00", null, { startedAt: "10:00", endedAt: null }],
    ["ended", "FAILED", "10:00", "10:05", { startedAt: "10:00", endedAt: "10:05" }],
    // Else it would seem to run for ever.
    ["ended without an end", "CANCELED", "10:00", null, null],
  ])("a job that %s", async (_, status, startedAt, finishedAt, time) => {
    const headPipeline = pipeline([job(1, { status, startedAt, finishedAt })]);
    expect((await detailOf({ headPipeline })).jobs[0]?.time).toEqual(time);
  });

  test("reads an empty description as empty", async () => {
    expect((await detailOf({ description: null })).body).toBe("");
  });

  test("maps discussions", async () => {
    const { discussions } = await detailOf({
      discussions: {
        nodes: [
          discussion("d1", [note(1), note(2, { author: null, url: null })]),
          discussion("d2", [note(3, { system: true })]),
          discussion(
            "d3",
            [note(4, { position: { filePath: "a.ts", newLine: null, oldLine: 3 } }), note(5)],
            true,
            true,
          ),
          discussion("d4", [note(6)], true),
          discussion("d5", [note(7, { position: { filePath: "b.ts", newLine: 9, oldLine: 8 } })]),
        ],
      },
    });
    const said = (id: number, author = "you", url = `${MR_URL}#note_${id}`) => ({
      author,
      body: `note ${id}`,
      createdAt: `2026-12-01T1${id}:00:00Z`,
      url,
    });
    expect(discussions).toEqual([
      { kind: "comment", id: "gid://gitlab/Note/1", comment: said(1) },
      { kind: "comment", id: "gid://gitlab/Note/2", comment: said(2, "ghost", MR_URL) },
      {
        kind: "thread",
        id: "d3",
        path: "a.ts",
        line: 3,
        resolved: true,
        comments: [said(4), said(5)],
      },
      { kind: "thread", id: "d4", path: "", line: null, resolved: false, comments: [said(6)] },
      { kind: "thread", id: "d5", path: "b.ts", line: 9, resolved: false, comments: [said(7)] },
    ]);
  });

  test("marks a manual job you may start as playable", async () => {
    const { jobs } = await detailOf({
      headPipeline: pipeline([job(8, { status: "MANUAL", playable: true })]),
    });
    expect(jobs.map((j) => [j.state, j.control])).toEqual([
      ["manual", { ...control(8), playable: true }],
    ]);
  });

  test("maps jobs", async () => {
    const { jobs } = await detailOf({
      headPipeline: pipeline([
        job(1),
        job(2, { status: "FAILED", allowFailure: true, stage: null, name: null }),
        job(3, { status: "FAILED", webPath: null }),
        job(4, { kind: "BRIDGE", status: "MANUAL" }),
        job(5, { id: null }),
        job(6, { status: null }),
        job(7, { allowFailure: true }),
      ]),
    });
    expect(jobs).toEqual([
      {
        id: "job:1",
        name: "job 1",
        group: "Pipeline",
        stage: "test",
        state: "success",
        url: jobUrl(1),
        time: null,
        control: control(1),
      },
      {
        id: "job:2",
        name: "job",
        group: "Pipeline",
        stage: null,
        state: "neutral",
        url: jobUrl(2),
        time: null,
        control: control(2),
      },
      {
        id: "job:3",
        name: "job 3",
        group: "Pipeline",
        stage: "test",
        state: "failure",
        url: "https://gitlab.example.io/group/sub/repo/-/pipelines/42",
        time: null,
        control: control(3),
      },
      {
        id: "job:4",
        name: "job 4",
        group: "Pipeline",
        stage: "test",
        state: "manual",
        url: jobUrl(4),
        time: null,
        control: { kind: "logless", runId: 42 },
      },
      {
        id: "job:6",
        name: "job 6",
        group: "Pipeline",
        stage: "test",
        state: "neutral",
        url: jobUrl(6),
        time: null,
        control: control(6),
      },
      {
        id: "job:7",
        name: "job 7",
        group: "Pipeline",
        stage: "test",
        state: "success",
        url: jobUrl(7),
        time: null,
        control: control(7),
      },
    ]);
  });

  test("a status another tool set has no log, and only the pipeline's page", async () => {
    const status = job(1, { id: "gid://gitlab/GenericCommitStatus/1", status: "PENDING" });
    const { jobs } = await detailOf({ headPipeline: pipeline([status]) });
    expect(jobs).toMatchObject([
      {
        id: "job:1",
        state: "queued",
        url: "https://gitlab.example.io/group/sub/repo/-/pipelines/42",
        control: { kind: "logless", runId: 42 },
      },
    ]);
  });

  test("uses the site for a pipeline without a path", async () => {
    const { jobs } = await detailOf({
      headPipeline: {
        ...pipeline([job(1, { webPath: null })]),
        path: null,
        jobs: { nodes: [job(1, { webPath: null })] },
      },
    });
    expect(jobs[0]?.url).toBe("https://gitlab.example.io");
  });

  test("takes GraphQL's paths as they are on a site under a sub-path", async () => {
    const sub = account("gl", {
      forge: "gitlab",
      host: "example.io",
      api: "https://example.io/gl/api/v4",
    });
    const path = "/gl/group/sub/repo/-/jobs/1";
    const { jobs } = await detailOf({ headPipeline: pipeline([job(1, { webPath: path })]) }, sub);
    expect(jobs[0]?.url).toBe("https://example.io/gl/group/sub/repo/-/jobs/1");
  });

  test("has no jobs when the pipeline lists none", async () => {
    expect((await detailOf({ headPipeline: { ...pipeline([]), jobs: null } })).jobs).toEqual([]);
  });

  test.each([
    [
      "the MR",
      {
        project: {
          onlyAllowMergeIfPipelineSucceeds: true,
          onlyAllowMergeIfAllDiscussionsAreResolved: true,
          mergeRequest: null,
        },
      },
    ],
    ["the project", { project: null }],
  ])("says when %s is gone", async (_, data) => {
    const { http } = server(() => json({ data }));
    expect(await gitlab.detail(gl, http, PR)).toEqual(
      err({ kind: "http", status: 404, message: "the PR is gone" }),
    );
  });

  test("passes errors on", async () => {
    const { http } = server(() => json({ errors: [{ message: "no" }] }));
    expect(await gitlab.detail(gl, http, PR)).toEqual(
      err({ kind: "http", status: 200, message: "no" }),
    );
  });
});

const servingCommit = (pipelines: unknown) =>
  server(() => json({ data: { project: { repository: { commit: { pipelines } } } } }));

describe("gitlab.branchDetail", () => {
  const MAIN = { repo: REPO, branch: "main" };

  test("reads the jobs of the latest pipeline of each kind on the head", async () => {
    const { http, seen } = servingCommit({
      nodes: [
        pipeline([job(1)], { id: "gid://gitlab/Ci::Pipeline/9", ...schedule(3, "Nightly") }),
        pipeline([job(2)], { id: "gid://gitlab/Ci::Pipeline/8" }),
        pipeline([job(3)], { id: "gid://gitlab/Ci::Pipeline/7", ...schedule(3, "Nightly") }),
        pipeline([job(4)], { id: "gid://gitlab/Ci::Pipeline/6", ...schedule(4, null) }),
      ],
    });
    const result = await gitlab.branchDetail(gl, http, MAIN);
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    const { body, discussions, jobs, runs } = result.value;
    expect([body, discussions]).toEqual([null, []]);
    expect(jobs.map(({ id, group }) => [id, group])).toEqual([
      ["job:1", "Nightly"],
      ["job:2", "Pipeline"],
      ["job:4", "Pipeline"],
    ]);
    expect(runs.map(({ id }) => id)).toEqual([9, 8, 6]);
    expect(seen[0]?.variables).toEqual({ p: "group/sub/repo", b: "main" });
  });

  test.each([
    ["no project", { project: null }],
    ["no repository", { project: { repository: null } }],
    ["no commit", { project: { repository: { commit: null } } }],
  ])("says the branch is gone with %s", async (_, data) => {
    const { http } = server(() => json({ data }));
    expect(await gitlab.branchDetail(gl, http, MAIN)).toEqual(
      err({ kind: "http", status: 404, message: "the branch is gone" }),
    );
  });

  test.each([[null], [{ nodes: [] }]])("has no jobs with the pipelines %j", async (pipelines) => {
    const { http } = servingCommit(pipelines);
    expect(await gitlab.branchDetail(gl, http, MAIN)).toEqual(
      ok({ body: null, discussions: [], jobs: [], runs: [], rules: null, changes: [] }),
    );
  });

  test("passes errors on", async () => {
    const { http } = server(() => json({ errors: [{ message: "no" }] }));
    expect(await gitlab.branchDetail(gl, http, MAIN)).toEqual(
      err({ kind: "http", status: 200, message: "no" }),
    );
  });
});

const onMr = (headPipeline: unknown) => ({ mergeRequest: { headPipeline } });
const onBranch = (...nodes: unknown[]) => ({ repository: { commit: { pipelines: { nodes } } } });
/** A GitLab that answers each alias of a query with `mr` or `branch`. */
const servingHeads = (mrAnswer: unknown, branchAnswer: unknown) =>
  server(({ query, variables }) => {
    const answered = query.includes("mergeRequest(") ? mrAnswer : branchAnswer;
    const asked = Object.keys(variables).filter((name) => name.startsWith("p"));
    return json({
      data: Object.fromEntries(asked.map((name) => [`r${name.slice(1)}`, answered])),
    });
  });
const starting = (id: number) => ({ downstream: { nodes: [child(id)] } });

describe("gitlab.runs", () => {
  const { runs } = gitlab;
  if (runs === null) throw new Error("GitLab lists runs");
  const MAIN = { repo: REPO, branch: "main" };
  const read = async (mrAnswer: unknown, branchAnswer: unknown) => {
    const result = await runs(gl, servingHeads(mrAnswer, branchAnswer).http, [PR], [MAIN]);
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    return result.value;
  };

  test("lists the head pipeline of an MR and those of a branch", async () => {
    const nightly = ran(2, { ...schedule(3, "Nightly"), status: "RUNNING", finishedAt: null });
    expect(await read(onMr(ran(1)), onBranch(nightly))).toEqual([
      {
        id: 1,
        workflowId: "group/sub/repo\0push\0",
        event: "push",
        createdAt: "2026-12-01T10:00:00Z",
        firstAttempt: true,
        url: "https://gitlab.example.io/group/sub/repo/-/pipelines/1",
        head: PR.key,
        workflow: "Pipeline",
        state: "success",
        updatedAt: "2026-12-01T10:05:00Z",
      },
      {
        id: 2,
        workflowId: "group/sub/repo\0schedule\0gid://gitlab/Ci::PipelineSchedule/3",
        event: "schedule",
        createdAt: "2026-12-01T10:00:00Z",
        firstAttempt: true,
        url: "https://gitlab.example.io/group/sub/repo/-/pipelines/2",
        head: "gitlab.example.io/group/sub/repo@main",
        workflow: "Nightly",
        state: "running",
        updatedAt: "2026-12-01T10:09:00Z",
      },
    ]);
  });

  test("keeps the latest pipeline of each kind, and only what it started", async () => {
    const pipelines = [ran(5, starting(50)), ran(4, starting(40)), ran(3, schedule(1, "Nightly"))];
    expect((await read(onMr(null), onBranch(...pipelines))).map(({ id }) => id)).toEqual([
      5, 50, 3,
    ]);
  });

  test.each([
    ["a name", { name: "Release" }, "Release"],
    ["no name", {}, "Pipeline"],
    ["a schedule", { name: "Release", ...schedule(1, "Nightly") }, "Nightly"],
    ["a job that started it", { name: "Release", sourceJob: { name: "deploy" } }, "deploy"],
  ])("names a pipeline with %s", async (_, fields, workflow) => {
    expect((await read(onMr(ran(1, fields)), onBranch())).map((run) => run.workflow)).toEqual([
      workflow,
    ]);
  });

  test.each([
    ["a retried job", { retried: { nodes: [{ id: "x" }] } }, false],
    ["a manual job started", { started: { nodes: [{ id: "x" }] } }, false],
    ["neither", { retried: null, started: null }, true],
  ])("with %s, its dates are its run time: %p", async (_, fields, firstAttempt) => {
    expect((await read(onMr(ran(1, fields)), onBranch())).map((run) => run.firstAttempt)).toEqual([
      firstAttempt,
    ]);
  });

  test("makes do with what GitLab leaves out", async () => {
    const bare = ran(1, { project: null, path: null, source: null, status: "NEW" });
    expect(await read(onMr(bare), onBranch())).toMatchObject([
      {
        workflowId: "group/sub/repo\0\0",
        event: "unknown",
        state: "neutral",
        url: "https://gitlab.example.io",
      },
    ]);
  });

  test.each([
    ["project", null, null],
    ["MR nor repository", { mergeRequest: null }, { repository: null }],
    ["pipeline nor commit", onMr(null), { repository: { commit: null } }],
    ["pipelines", onMr(null), { repository: { commit: { pipelines: null } } }],
  ])("has none without a %s", async (_, mrAnswer, branchAnswer) => {
    expect(await read(mrAnswer, branchAnswer)).toEqual([]);
  });

  test("asks for four heads a query, under GitLab's complexity limit", async () => {
    const { http, seen } = servingHeads(onMr(null), onBranch());
    await runs(
      gl,
      http,
      Array.from({ length: 5 }, () => PR),
      [MAIN],
    );
    expect(seen.map(({ variables }) => variables)).toEqual([
      Object.fromEntries(
        [0, 1, 2, 3].flatMap((i) => [
          [`p${i}`, REPO.path],
          [`i${i}`, "7"],
        ]),
      ),
      { p0: REPO.path, i0: "7" },
      { p0: REPO.path, b0: "main" },
    ]);
    expect(seen.at(1)?.query).toContain("query($p0: ID!, $i0: String!)");
    expect(seen.at(2)?.query).toContain("query($p0: ID!, $b0: String!)");
  });

  test.each(["mergeRequest(", "repository {"])("passes on an error of %s", async (failing) => {
    const { http } = server(({ query }) =>
      json(query.includes(failing) ? { errors: [{ message: "no" }] } : { data: { r0: null } }),
    );
    expect(await runs(gl, http, [PR], [MAIN])).toEqual(
      err({ kind: "http", status: 200, message: "no" }),
    );
  });
});

const past = (fields: Record<string, unknown> = {}) => ({
  source: "schedule",
  duration: 60,
  queuedDuration: 1.5,
  pipelineSchedule: { id: "S1" },
  sourceJob: null,
  ...fields,
});
const servingProject = (project: unknown) => server(() => json({ data: { project } }));
const pastFrom = (name: string) =>
  past({ source: "parent_pipeline", pipelineSchedule: null, sourceJob: { name } });

describe("gitlab.pastRuns", () => {
  const { pastRuns } = gitlab;
  if (pastRuns === null) throw new Error("GitLab lists past runs");
  const ID = "group/sub/repo\0schedule\0S1";

  test("times the pipelines of the same kind, their wait for a runner included", async () => {
    const nodes = [
      past(),
      past({ queuedDuration: null }),
      past({ duration: null }),
      past({ pipelineSchedule: { id: "S2" } }),
    ];
    const { http, seen } = servingProject({ pipelines: { nodes } });
    expect(await pastRuns(gl, http, ID)).toEqual(
      ok([
        { event: "schedule", ms: 61_500 },
        { event: "schedule", ms: 60_000 },
      ]),
    );
    expect(seen[0]?.variables).toEqual({ p: "group/sub/repo", s: "schedule" });
  });

  test("tells apart the jobs that start pipelines", async () => {
    const { http } = servingProject({
      pipelines: { nodes: [pastFrom("deploy"), pastFrom("docs")] },
    });
    const found = await pastRuns(gl, http, "group/sub/repo\0parent_pipeline\0docs");
    expect(found).toEqual(ok([{ event: "parent_pipeline", ms: 61_500 }]));
  });

  test.each([[null], [{ pipelines: null }]])("finds none in the project %j", async (project) => {
    expect(await pastRuns(gl, servingProject(project).http, ID)).toEqual(ok([]));
  });

  test("passes errors on", async () => {
    const { http } = server(() => json({ errors: [{ message: "no" }] }));
    expect(await pastRuns(gl, http, ID)).toEqual(err({ kind: "http", status: 200, message: "no" }));
  });
});

const JOB: ControlledJob = {
  id: "job:9",
  name: "test",
  group: "Pipeline",
  stage: "test",
  state: "failure",
  url: "https://gitlab.example.io/group/sub/repo/-/jobs/9",
  time: null,
  control: { kind: "run", repo: REPO, runId: 42, jobId: 9, playable: false },
};

const noFetch: Fetch = async () => err("unused");
const noExec: Exec = async () => err("unused");
const offline: Http = async () => err({ kind: "network", message: "down" });

describe("gitlab.log", () => {
  test("reads the trace", async () => {
    const { http, seen } = server(() => ({ status: 200, text: "line 1\nline 2" }));
    expect(await gitlab.log(gl, { http, fetch: noFetch, exec: noExec }, JOB)).toEqual({
      kind: "text",
      text: "line 1\nline 2",
    });
    expect(seen.map((s) => [s.method, s.url])).toEqual([["GET", `${API}/jobs/9/trace`]]);
  });

  test("sends to the browser when the trace is refused", async () => {
    const { http } = server(() => json({ message: "403 Forbidden" }, 403));
    expect(await gitlab.log(gl, { http, fetch: noFetch, exec: noExec }, JOB)).toEqual({
      kind: "browser",
      url: JOB.url,
      error: { kind: "http", status: 403, message: "403 Forbidden" },
    });
  });

  test("sends to the browser when the network fails", async () => {
    expect(await gitlab.log(gl, { http: offline, fetch: noFetch, exec: noExec }, JOB)).toEqual({
      kind: "browser",
      url: JOB.url,
      error: { kind: "network", message: "down" },
    });
  });

  test("sends an external job to the browser", async () => {
    const external: Job = { ...JOB, control: { kind: "external" } };
    const { http, seen } = server(() => json({}));
    expect(await gitlab.log(gl, { http, fetch: noFetch, exec: noExec }, external)).toEqual({
      kind: "browser",
      url: JOB.url,
      error: null,
    });
    expect(seen).toEqual([]);
  });
});

const done = () => server(() => json({}));

const refusal = (what: string) =>
  err<ForgeError>({
    kind: "http",
    status: 401,
    message: `GitLab will not let you ${what} this MR, or it is done already`,
  });

describe("gitlab writes", () => {
  test("merges with the head sha, squash and branch deletion", async () => {
    const { http, seen } = done();
    expect(await gitlab.merge(gl, http, PR, "squash", true)).toEqual(ok(undefined));
    expect(seen.map((s) => [s.method, s.url, s.body])).toEqual([
      [
        "PUT",
        `${API}/merge_requests/7/merge`,
        { sha: "abc", squash: true, should_remove_source_branch: true },
      ],
    ]);
  });

  test("merges without squash for the other methods", async () => {
    const { http, seen } = done();
    await gitlab.merge(gl, http, PR, "rebase", false);
    expect(seen[0]?.body).toEqual({
      sha: "abc",
      squash: false,
      should_remove_source_branch: false,
    });
  });

  test("says the MR changed when the head moved", async () => {
    const { http } = server(() =>
      json({ message: "SHA does not match HEAD of source branch" }, 409),
    );
    expect(await gitlab.merge(gl, http, PR, "merge", false)).toEqual(err({ kind: "changed" }));
  });

  test("passes other merge refusals on", async () => {
    const { http } = server(() => json({ message: "405 Method Not Allowed" }, 405));
    expect(await gitlab.merge(gl, http, PR, "merge", false)).toEqual(
      err({ kind: "http", status: 405, message: "405 Method Not Allowed" }),
    );
  });

  test("refuses to merge or approve an MR with no head commit yet, without a request", async () => {
    const { http, seen } = done();
    const fresh = { ...PR, head: { ...PR.head, sha: "" } };
    const refused = err<ForgeError>({
      kind: "http",
      status: 409,
      message: "GitLab has not read this MR's head commit yet: refresh in a moment",
    });
    expect(await gitlab.merge(gl, http, fresh, "merge", false)).toEqual(refused);
    expect(await gitlab.approve(gl, http, fresh)).toEqual(refused);
    expect(seen).toEqual([]);
  });

  test("tells a 401 on a merge or approval as a refusal, not a bad token", async () => {
    const { http } = server(() => json({ message: "401 Unauthorized" }, 401));
    expect(await gitlab.merge(gl, http, PR, "merge", false)).toEqual(refusal("merge"));
    expect(await gitlab.approve(gl, http, PR)).toEqual(refusal("approve"));
  });

  test("approves the head sha", async () => {
    const { http, seen } = done();
    expect(await gitlab.approve(gl, http, PR)).toEqual(ok(undefined));
    expect(seen.map((s) => [s.method, s.url, s.body])).toEqual([
      ["POST", `${API}/merge_requests/7/approve`, { sha: "abc" }],
    ]);
  });

  test("comments", async () => {
    const { http, seen } = done();
    expect(await gitlab.comment(gl, http, PR, "hi")).toEqual(ok(undefined));
    expect(seen.map((s) => [s.method, s.url, s.body])).toEqual([
      ["POST", `${API}/merge_requests/7/notes`, { body: "hi" }],
    ]);
  });

  test("marks todos done", async () => {
    const { http, seen } = done();
    expect(await gitlab.markRead(gl, http, ["1", "2"])).toEqual(ok(undefined));
    expect(seen.map((s) => [s.method, s.url])).toEqual([
      ["POST", "https://gitlab.example.io/api/v4/todos/1/mark_as_done"],
      ["POST", "https://gitlab.example.io/api/v4/todos/2/mark_as_done"],
    ]);
  });

  test("says the first todo it could not mark", async () => {
    const { http } = server(({ url }) =>
      url.includes("/2/") ? json({ message: "404 Not found" }, 404) : json({}),
    );
    expect(await gitlab.markRead(gl, http, ["1", "2"])).toEqual(
      err({ kind: "http", status: 404, message: "404 Not found" }),
    );
  });

  test.each([
    ["failed", `${API}/pipelines/42/retry`],
    ["job", `${API}/jobs/9/retry`],
  ] as const)("retries the %s scope", async (scope, url) => {
    const { http, seen } = done();
    expect(await gitlab.retry(gl, http, JOB, scope)).toEqual(ok(undefined));
    expect(seen.map((s) => [s.method, s.url])).toEqual([["POST", url]]);
  });

  test("cancels the pipeline", async () => {
    const { http, seen } = done();
    expect(await gitlab.cancel(gl, http, JOB)).toEqual(ok(undefined));
    expect(seen.map((s) => [s.method, s.url])).toEqual([["POST", `${API}/pipelines/42/cancel`]]);
  });

  test("plays the job", async () => {
    const { http, seen } = done();
    expect(await gitlab.play(gl, http, JOB)).toEqual(ok(undefined));
    expect(seen.map((s) => [s.method, s.url])).toEqual([["POST", `${API}/jobs/9/play`]]);
  });
});

test.each([
  ["https://gitlab.com/api/v4", "https://gitlab.com/api/graphql"],
  ["https://git.example.io/gitlab/api/v4", "https://git.example.io/gitlab/api/graphql"],
  ["https://v4.example.io/api/v4", "https://v4.example.io/api/graphql"],
])("graphqlUrl(%s)", (api, url) => {
  expect(graphqlUrl(api)).toBe(url);
});

test("checks out an MR from its merge request ref", () => {
  expect(gitlab.pullRef(12)).toBe("refs/merge-requests/12/head");
});

describe("states", () => {
  const STATES: Readonly<Record<string, string | null>> = {
    "1": "opened",
    "2": "merged",
    "3": "closed",
    "4": "locked",
    "5": null,
    "6": "merged",
  };
  const mrs = Object.keys(STATES).map((iid) => ({
    ...PR,
    key: prKey(gl.id, REPO, Number(iid)),
    number: Number(iid),
  }));

  test("maps each MR it finds, 5 at a time, and leaves the gone ones out", async () => {
    const { http, seen } = server(({ variables }) => {
      const answer: Record<string, unknown> = {};
      for (const [name, iid] of Object.entries(variables)) {
        if (!name.startsWith("i") || typeof iid !== "string") continue;
        const state = STATES[iid] ?? null;
        answer[`r${name.slice(1)}`] = { mergeRequest: state === null ? null : { state } };
      }
      return json({ data: answer });
    });
    const found = await gitlab.states(gl, http, [
      ...mrs,
      {
        ...PR,
        key: prKey(gl.id, { ...REPO, path: "gone/repo" }, 9),
        repo: { ...REPO, path: "gone/repo" },
        number: 9,
      },
    ]);
    if (!found.ok) throw new Error("failed");
    expect([...found.value].map(([key, state]) => [key.split("!")[1], state])).toEqual([
      ["1", "open"],
      ["2", "merged"],
      ["3", "closed"],
      ["4", "open"],
      ["6", "merged"],
    ]);
    expect(seen.map((one) => one.variables)).toEqual([
      {
        p0: REPO.path,
        i0: "1",
        p1: REPO.path,
        i1: "2",
        p2: REPO.path,
        i2: "3",
        p3: REPO.path,
        i3: "4",
        p4: REPO.path,
        i4: "5",
      },
      { p0: REPO.path, i0: "6", p1: "gone/repo", i1: "9" },
    ]);
    expect(seen[1]?.query).toContain(
      "r1: project(fullPath: $p1) { mergeRequest(iid: $i1) { state } }",
    );
  });

  test("fails when a chunk fails", async () => {
    expect(await gitlab.states(gl, offline, [PR])).toEqual(
      err({ kind: "network", message: "down" }),
    );
  });
});
