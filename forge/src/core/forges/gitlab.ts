import { z } from "zod";
import { ROLES, prKey } from "../model";
import type {
  PrRef,
  Account,
  BranchCi,
  BranchRef,
  Ci,
  CiState,
  Comment,
  Detail,
  Discussion,
  ForgeError,
  InboxItem,
  Job,
  LogResult,
  Mergeable,
  MergeMethod,
  PrKey,
  PrState,
  PullRequest,
  RepoRef,
  Review,
  Role,
  Subject,
} from "../model";
import type { Http, LogPorts } from "../ports";
import { err, ok } from "../result";
import type { Result } from "../result";
import type { Adapter } from "./adapter";
import { bodyOf, call, chunked, send } from "./rest";

/** Items per page of a list. */
const PAGE = 50;
/** Pages read at most per list: 200 items. */
const MAX_PAGES = 4;
/**
 * Projects asked about per request. GitLab scores a query and refuses one
 * over 300 (250 on gitlab.com unauthenticated); five MR lookups score ~210.
 */
const CHUNK = 5;
/** Open MRs looked at per branch: one is the usual, more is a mess to show. */
const BRANCH_MRS = 3;
/** Discussions, and notes per discussion, read for a detail. */
const DISCUSSION_ITEMS = 50;
/** Jobs read of a pipeline. */
const PIPELINE_JOBS = 100;

const MR_FIELDS = `id iid state title webUrl draft updatedAt author { username }
      project { fullPath mergeRequestsFfOnlyEnabled } sourceProject { fullPath }
      sourceBranch targetBranch diffHeadSha squashReadOnly squashOnMerge
      detailedMergeStatus conflicts approvedBy { nodes { username } }
      reviewers { nodes { mergeRequestInteraction { reviewState } } }
      headPipeline { status path }`;

/** The `currentUser` list of each role GitLab keeps; mentions come from todos. */
const ROLE_LISTS: Readonly<Record<Role, string | null>> = {
  author: "authoredMergeRequests",
  reviewer: "reviewRequestedMergeRequests",
  assignee: "assignedMergeRequests",
  mentioned: null,
};

const roleQuery = (field: string): string => `query($after: String) {
  currentUser {
    list: ${field}(state: opened, first: ${PAGE}, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { ${MR_FIELDS} }
    }
  }
}`;

const TODOS_QUERY = `query($after: String) {
  currentUser {
    list: todos(state: pending, first: ${PAGE}, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { id action createdAt targetType targetUrl body project { fullPath } }
    }
  }
}`;

const PIPELINE_FIELDS = `id status path
          jobs(first: ${PIPELINE_JOBS}, retried: false) {
            nodes { id kind name status allowFailure playable webPath stage { name } }
          }`;

const DETAIL_QUERY = `query($p: ID!, $i: String!) {
  project(fullPath: $p) {
    mergeRequest(iid: $i) {
      description
      discussions(first: ${DISCUSSION_ITEMS}) {
        nodes {
          id resolvable resolved
          notes(first: ${DISCUSSION_ITEMS}) {
            nodes { id system body createdAt url author { username } position { filePath newLine oldLine } }
          }
        }
      }
      headPipeline { ${PIPELINE_FIELDS} }
    }
  }
}`;

const BRANCH_DETAIL_QUERY = `query($p: ID!, $b: String!) {
  project(fullPath: $p) {
    repository {
      commit(ref: $b) {
        webUrl
        latestPipeline(ref: $b) { ${PIPELINE_FIELDS} }
      }
    }
  }
}`;

const GraphqlErrorsSchema = z.array(z.object({ message: z.string() })).optional();

const PageInfoSchema = z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() });

const PipelineSchema = z.object({ status: z.string(), path: z.string().nullable() });

const MrSchema = z.object({
  id: z.string(),
  iid: z.string().regex(/^[1-9][0-9]*$/),
  state: z.string(),
  title: z.string(),
  webUrl: z.string(),
  draft: z.boolean(),
  updatedAt: z.string(),
  author: z.object({ username: z.string() }).nullable(),
  project: z.object({ fullPath: z.string(), mergeRequestsFfOnlyEnabled: z.boolean() }),
  sourceProject: z.object({ fullPath: z.string() }).nullable(),
  sourceBranch: z.string(),
  targetBranch: z.string(),
  diffHeadSha: z.string().nullable(),
  squashReadOnly: z.boolean(),
  squashOnMerge: z.boolean(),
  detailedMergeStatus: z.string().nullable(),
  conflicts: z.boolean(),
  approvedBy: z.object({ nodes: z.array(z.object({ username: z.string() })) }).nullable(),
  reviewers: z
    .object({
      nodes: z.array(
        z.object({
          mergeRequestInteraction: z.object({ reviewState: z.string().nullable() }).nullable(),
        }),
      ),
    })
    .nullable(),
  headPipeline: PipelineSchema.nullable(),
});
type Mr = z.infer<typeof MrSchema>;

const answerOf = <T extends z.ZodType>(data: T) =>
  z.object({ data: data.nullable().optional(), errors: GraphqlErrorsSchema });

const listOf = <T extends z.ZodType>(node: T) =>
  answerOf(
    z.object({
      currentUser: z
        .object({ list: z.object({ pageInfo: PageInfoSchema, nodes: z.array(node) }) })
        .nullable(),
    }),
  );

const TodoSchema = z.object({
  id: z.string(),
  action: z.string(),
  createdAt: z.string(),
  targetType: z.string(),
  targetUrl: z.string().nullable(),
  body: z.string(),
  project: z.object({ fullPath: z.string() }).nullable(),
});
type Todo = z.infer<typeof TodoSchema>;

/** Per-project aliases `r0`, `r1`, ...: each a project, or `null` when it does not exist. */
const perProject = <T extends z.ZodType>(project: T) =>
  answerOf(z.record(z.string(), project.nullable()));

const BranchMrsSchema = perProject(
  z.object({ mergeRequests: z.object({ nodes: z.array(MrSchema) }) }),
);

const StatesSchema = perProject(
  z.object({ mergeRequest: z.object({ state: z.string() }).nullable() }),
);

const MentionedSchema = perProject(z.object({ mergeRequest: MrSchema.nullable() }));

const BranchCiSchema = perProject(
  z.object({
    repository: z
      .object({
        commit: z
          .object({ webUrl: z.string(), latestPipeline: PipelineSchema.nullable() })
          .nullable(),
      })
      .nullable(),
  }),
);

const JobSchema = z.object({
  id: z.string().nullable(),
  kind: z.string(),
  name: z.string().nullable(),
  status: z.string().nullable(),
  allowFailure: z.boolean(),
  playable: z.boolean(),
  webPath: z.string().nullable(),
  stage: z.object({ name: z.string().nullable() }).nullable(),
});

const DetailPipelineSchema = z.object({
  id: z.string(),
  status: z.string(),
  path: z.string().nullable(),
  jobs: z.object({ nodes: z.array(JobSchema) }).nullable(),
});
type DetailPipeline = z.infer<typeof DetailPipelineSchema>;

const NoteSchema = z.object({
  id: z.string(),
  system: z.boolean(),
  body: z.string(),
  createdAt: z.string(),
  url: z.string().nullable(),
  author: z.object({ username: z.string() }).nullable(),
  position: z
    .object({
      filePath: z.string(),
      newLine: z.number().nullable(),
      oldLine: z.number().nullable(),
    })
    .nullable(),
});
type Note = z.infer<typeof NoteSchema>;

const DiscussionSchema = z.object({
  id: z.string(),
  resolvable: z.boolean(),
  resolved: z.boolean(),
  notes: z.object({ nodes: z.array(NoteSchema) }),
});
type GitlabDiscussion = z.infer<typeof DiscussionSchema>;

const DetailSchema = answerOf(
  z.object({
    project: z
      .object({
        mergeRequest: z
          .object({
            description: z.string().nullable(),
            discussions: z.object({ nodes: z.array(DiscussionSchema) }),
            headPipeline: DetailPipelineSchema.nullable(),
          })
          .nullable(),
      })
      .nullable(),
  }),
);

const BranchDetailSchema = answerOf(
  z.object({
    project: z
      .object({
        repository: z
          .object({
            commit: z
              .object({ webUrl: z.string(), latestPipeline: DetailPipelineSchema.nullable() })
              .nullable(),
          })
          .nullable(),
      })
      .nullable(),
  }),
);

/** Pipeline and job statuses. Waiting on anything is queued; failed with leave to fail is neutral. */
const STATUS: Readonly<Record<string, CiState>> = {
  CREATED: "queued",
  WAITING_FOR_RESOURCE: "queued",
  PREPARING: "queued",
  WAITING_FOR_CALLBACK: "queued",
  PENDING: "queued",
  SCHEDULED: "queued",
  RUNNING: "running",
  CANCELING: "running",
  SUCCESS: "success",
  FAILED: "failure",
  CANCELED: "canceled",
  SKIPPED: "skipped",
  MANUAL: "manual",
};

/** `detailedMergeStatus`; what is left out blocks the merge. */
const MERGE_STATUS: Readonly<Record<string, Mergeable>> = {
  MERGEABLE: "clean",
  CONFLICT: "conflicts",
  NEED_REBASE: "behind",
  UNCHECKED: "unknown",
  CHECKING: "unknown",
  PREPARING: "unknown",
  APPROVALS_SYNCING: "unknown",
};

const HEADERS = { Accept: "application/json" };

/** GitLab serves GraphQL at `/api/graphql`, beside `/api/v4`. */
export const graphqlUrl = (api: string): string => `${api.replace(/\/v4$/, "")}/graphql`;

/** The site's pages, for the paths GraphQL answers with. */
const webOrigin = (account: Account): string => account.api.replace(/\/api\/v4$/, "");

const projectApi = (account: Account, repo: RepoRef): string =>
  `${account.api}/projects/${encodeURIComponent(repo.path)}`;

/** The number at the end of a global id: `gid://gitlab/Ci::Build/42` is 42. */
const idOf = (gid: string): number => Number(gid.slice(gid.lastIndexOf("/") + 1));

/** A GraphQL query's `data`, or its `errors` as a `ForgeError`. */
async function graphql<T>(
  account: Account,
  http: Http,
  query: string,
  variables: Readonly<Record<string, unknown>>,
  schema: z.ZodType<{ data?: T | null | undefined; errors?: z.infer<typeof GraphqlErrorsSchema> }>,
): Promise<Result<T, ForgeError>> {
  const answer = await call(
    http,
    {
      method: "POST",
      url: graphqlUrl(account.api),
      headers: { ...HEADERS, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    },
    schema,
  );
  if (!answer.ok) return answer;
  const { data, errors = [] } = answer.value;
  if (errors.length > 0)
    return err({ kind: "http", status: 200, message: errors.map((e) => e.message).join("; ") });
  if (data === null || data === undefined)
    return err({ kind: "schema", message: "the answer has no data" });
  return ok(data);
}

interface UserList<T> {
  readonly currentUser: {
    readonly list: {
      readonly pageInfo: { readonly hasNextPage: boolean; readonly endCursor: string | null };
      readonly nodes: readonly T[];
    };
  } | null;
}

/** Every item of a `currentUser` list, page after page. */
async function everyPage<T>(
  account: Account,
  http: Http,
  query: string,
  node: z.ZodType<T>,
): Promise<Result<T[], ForgeError>> {
  const schema = listOf(node);
  const items: T[] = [];
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const answer: Result<UserList<T>, ForgeError> = await graphql(
      account,
      http,
      query,
      { after },
      schema,
    );
    if (!answer.ok) return answer;
    const user: UserList<T>["currentUser"] = answer.value.currentUser;
    // The token works but stands for no user, as a deploy token.
    if (user === null) return err({ kind: "auth" });
    items.push(...user.list.nodes);
    const next: string | null = user.list.pageInfo.hasNextPage
      ? user.list.pageInfo.endCursor
      : null;
    if (next === null) break;
    after = next;
  }
  return ok(items);
}

const toCi = (account: Account, pipeline: z.infer<typeof PipelineSchema> | null, url: string): Ci =>
  pipeline === null
    ? { kind: "none" }
    : {
        kind: "known",
        state: STATUS[pipeline.status] ?? "neutral",
        url: pipeline.path === null ? url : `${webOrigin(account)}${pipeline.path}`,
      };

function toReview(mr: Mr): Review {
  const reviewers = mr.reviewers?.nodes ?? [];
  if (reviewers.some((r) => r.mergeRequestInteraction?.reviewState === "REQUESTED_CHANGES"))
    return "changes_requested";
  if ((mr.approvedBy?.nodes.length ?? 0) > 0) return "approved";
  return reviewers.length > 0 ? "required" : "none";
}

/**
 * GitLab merges the way the project says: a fast-forward project rebases,
 * others make a merge commit. Squashing is the MR's choice unless the
 * project fixes it.
 */
function mergeMethods(mr: Mr): MergeMethod[] {
  const plain: MergeMethod = mr.project.mergeRequestsFfOnlyEnabled ? "rebase" : "merge";
  if (mr.squashReadOnly) return [mr.squashOnMerge ? "squash" : plain];
  return mr.squashOnMerge ? ["squash", plain] : [plain, "squash"];
}

function toPullRequest(account: Account, mr: Mr, roles: ReadonlySet<Role>): PullRequest {
  const repo: RepoRef = { host: account.host, path: mr.project.fullPath.toLowerCase() };
  const number = Number(mr.iid);
  return {
    key: prKey(account.id, repo, number),
    account: account.id,
    id: mr.id,
    number,
    forge: "gitlab",
    title: mr.title,
    url: mr.webUrl,
    author: mr.author?.username ?? "ghost",
    draft: mr.draft,
    repo,
    head: {
      // A deleted fork leaves no source project; the target still serves refs/merge-requests/N/head.
      repo:
        mr.sourceProject === null
          ? repo
          : { host: account.host, path: mr.sourceProject.fullPath.toLowerCase() },
      branch: mr.sourceBranch,
      sha: mr.diffHeadSha ?? "",
    },
    base: mr.targetBranch,
    review: toReview(mr),
    mergeable: mr.conflicts
      ? "conflicts"
      : (MERGE_STATUS[mr.detailedMergeStatus ?? ""] ?? "blocked"),
    ci: toCi(account, mr.headPipeline, `${mr.webUrl}/pipelines`),
    roles: ROLES.filter((role) => roles.has(role)),
    mergeMethods: mergeMethods(mr),
    updatedAt: mr.updatedAt,
    unread: 0,
  };
}

const MR_URL = /\/-\/merge_requests\/([1-9][0-9]*)(?:[/?#]|$)/;

function toItem(account: Account, todo: Todo): InboxItem | null {
  // A todo about a group or the instance has no project to list it under.
  if (todo.project === null) return null;
  const repo: RepoRef = { host: account.host, path: todo.project.fullPath.toLowerCase() };
  const url = todo.targetUrl ?? `${webOrigin(account)}/${todo.project.fullPath}`;
  const number = todo.targetType === "MERGEREQUEST" ? MR_URL.exec(url)?.[1] : undefined;
  const subject: Subject =
    number === undefined
      ? { kind: "other", url }
      : { kind: "pr", key: prKey(account.id, repo, Number(number)), url };
  return {
    id: String(idOf(todo.id)),
    account: account.id,
    title: todo.body,
    reason: todo.action,
    repo,
    subject,
    updatedAt: todo.createdAt,
  };
}

/** Todos that mean you were mentioned. */
const MENTIONS: ReadonlySet<string> = new Set(["mentioned", "directly_addressed"]);

/** `rN: project(fullPath: $pN) { ... }` for each project of a chunk. */
function perProjectQuery(count: number, field: (i: number) => string, extra: string): string {
  const params = Array.from(
    { length: count },
    (_, i) => `$p${i}: ID!, ${extra.replaceAll("#", String(i))}`,
  );
  const aliases = Array.from(
    { length: count },
    (_, i) => `  r${i}: project(fullPath: $p${i}) { ${field(i)} }`,
  );
  return `query(${params.join(", ")}) {\n${aliases.join("\n")}\n}`;
}

/** The open MRs your pending mentions point at, by key. */
async function mentioned(
  account: Account,
  http: Http,
  todos: readonly InboxItem[],
): Promise<Result<Mr[], ForgeError>> {
  const wanted = new Map<string, { readonly repo: RepoRef; readonly number: string }>();
  for (const item of todos) {
    if (MENTIONS.has(item.reason) && item.subject.kind === "pr") {
      const number = item.subject.key.slice(item.subject.key.lastIndexOf("!") + 1);
      wanted.set(item.subject.key, { repo: item.repo, number });
    }
  }
  const answers = await Promise.all(
    chunked([...wanted.values()], CHUNK).map((chunk) =>
      graphql(
        account,
        http,
        perProjectQuery(
          chunk.length,
          (i) => `mergeRequest(iid: $i${i}) { ${MR_FIELDS} }`,
          "$i#: String!",
        ),
        Object.fromEntries(
          chunk.flatMap((mr, i) => [
            [`p${i}`, mr.repo.path],
            [`i${i}`, mr.number],
          ]),
        ),
        MentionedSchema,
      ),
    ),
  );
  const mrs: Mr[] = [];
  for (const answer of answers) {
    if (!answer.ok) return answer;
    for (const project of Object.values(answer.value)) {
      const mr = project?.mergeRequest ?? null;
      if (mr !== null && mr.state === "opened") mrs.push(mr);
    }
  }
  return ok(mrs);
}

// `locked` is a merge in progress: still open until it ends.
const MR_STATE: Readonly<Record<string, PrState>> = { merged: "merged", closed: "closed" };

async function states(
  account: Account,
  http: Http,
  prs: readonly PrRef[],
): Promise<Result<ReadonlyMap<PrKey, PrState>, ForgeError>> {
  const chunks = chunked(prs, CHUNK);
  const answers = await Promise.all(
    chunks.map((chunk) =>
      graphql(
        account,
        http,
        perProjectQuery(chunk.length, (i) => `mergeRequest(iid: $i${i}) { state }`, "$i#: String!"),
        Object.fromEntries(
          chunk.flatMap((pr, i) => [
            [`p${i}`, pr.repo.path],
            [`i${i}`, String(pr.number)],
          ]),
        ),
        StatesSchema,
      ),
    ),
  );
  const found = new Map<PrKey, PrState>();
  for (const [c, answer] of answers.entries()) {
    if (!answer.ok) return answer;
    for (const [i, pr] of (chunks[c] ?? []).entries()) {
      const mr = answer.value[`r${i}`]?.mergeRequest ?? null;
      if (mr !== null) found.set(pr.key, MR_STATE[mr.state] ?? "open");
    }
  }
  return ok(found);
}

async function list(
  account: Account,
  http: Http,
  query: { readonly roles: readonly Role[]; readonly inbox: boolean },
): Promise<
  Result<{ readonly prs: readonly PullRequest[]; readonly inbox: readonly InboxItem[] }, ForgeError>
> {
  const searched = query.roles.flatMap((role) => {
    const listName = ROLE_LISTS[role];
    return listName === null ? [] : [{ role, listName }];
  });
  const wantsMentions = query.roles.includes("mentioned");
  const [found, todos] = await Promise.all([
    Promise.all(
      searched.map(({ listName }) => everyPage(account, http, roleQuery(listName), MrSchema)),
    ),
    query.inbox || wantsMentions
      ? everyPage(account, http, TODOS_QUERY, TodoSchema)
      : Promise.resolve(ok<Todo[]>([])),
  ]);
  if (!todos.ok) return todos;
  const items = todos.value.flatMap((todo) => {
    const item = toItem(account, todo);
    return item === null ? [] : [item];
  });
  const byId = new Map<string, { mr: Mr; roles: Set<Role> }>();
  const add = (mr: Mr, role: Role): void => {
    const known = byId.get(mr.id);
    if (known === undefined) byId.set(mr.id, { mr, roles: new Set([role]) });
    else known.roles.add(role);
  };
  for (const [i, answer] of found.entries()) {
    if (!answer.ok) return answer;
    const role = searched[i]?.role;
    if (role !== undefined) for (const mr of answer.value) add(mr, role);
  }
  if (wantsMentions) {
    const mrs = await mentioned(account, http, items);
    if (!mrs.ok) return mrs;
    for (const mr of mrs.value) add(mr, "mentioned");
  }
  return ok({
    prs: [...byId.values()].map(({ mr, roles }) => toPullRequest(account, mr, roles)),
    inbox: query.inbox ? items : [],
  });
}

const perBranchVariables = (refs: readonly BranchRef[]): Record<string, string> =>
  Object.fromEntries(
    refs.flatMap((ref, i) => [
      [`p${i}`, ref.repo.path],
      [`b${i}`, ref.branch],
    ]),
  );

async function branchPrs(
  account: Account,
  http: Http,
  refs: readonly BranchRef[],
): Promise<Result<readonly PullRequest[], ForgeError>> {
  const answers = await Promise.all(
    chunked(refs, CHUNK).map((chunk) =>
      graphql(
        account,
        http,
        perProjectQuery(
          chunk.length,
          (i) =>
            `mergeRequests(sourceBranches: [$b${i}], state: opened, first: ${BRANCH_MRS}) { nodes { ${MR_FIELDS} } }`,
          "$b#: String!",
        ),
        perBranchVariables(chunk),
        BranchMrsSchema,
      ),
    ),
  );
  const prs: PullRequest[] = [];
  for (const answer of answers) {
    if (!answer.ok) return answer;
    for (const project of Object.values(answer.value)) {
      for (const mr of project?.mergeRequests.nodes ?? [])
        prs.push(toPullRequest(account, mr, new Set()));
    }
  }
  return ok(prs);
}

async function branchCi(
  account: Account,
  http: Http,
  refs: readonly BranchRef[],
): Promise<Result<readonly BranchCi[], ForgeError>> {
  const chunks = chunked(refs, CHUNK);
  const answers = await Promise.all(
    chunks.map((chunk) =>
      graphql(
        account,
        http,
        perProjectQuery(
          chunk.length,
          (i) =>
            `repository { commit(ref: $b${i}) { webUrl latestPipeline(ref: $b${i}) { status path } } }`,
          "$b#: String!",
        ),
        perBranchVariables(chunk),
        BranchCiSchema,
      ),
    ),
  );
  const branches: BranchCi[] = [];
  for (const [c, answer] of answers.entries()) {
    if (!answer.ok) return answer;
    for (const [i, ref] of (chunks[c] ?? []).entries()) {
      const commit = answer.value[`r${i}`]?.repository?.commit ?? null;
      if (commit !== null)
        branches.push({
          ref,
          url: commit.webUrl,
          ci: toCi(account, commit.latestPipeline, commit.webUrl),
        });
    }
  }
  return ok(branches);
}

function toJobs(account: Account, repo: RepoRef, pipeline: DetailPipeline | null): Job[] {
  if (pipeline === null) return [];
  const origin = webOrigin(account);
  const pipelineUrl = pipeline.path === null ? origin : `${origin}${pipeline.path}`;
  return (pipeline.jobs?.nodes ?? []).flatMap((job): Job[] => {
    if (job.id === null) return [];
    const failedFreely = job.status === "FAILED" && job.allowFailure;
    return [
      {
        id: `job:${idOf(job.id)}`,
        name: job.name ?? "job",
        group: job.stage?.name ?? null,
        state: failedFreely ? "neutral" : (STATUS[job.status ?? ""] ?? "neutral"),
        url: job.webPath === null ? pipelineUrl : `${origin}${job.webPath}`,
        // A bridge triggers another pipeline: it has no trace of its own.
        control:
          job.kind === "BRIDGE"
            ? { kind: "external" }
            : {
                kind: "run",
                repo,
                runId: idOf(pipeline.id),
                jobId: idOf(job.id),
                playable: job.playable,
              },
      },
    ];
  });
}

const toComment = (note: Note, fallbackUrl: string): Comment => ({
  author: note.author?.username ?? "ghost",
  body: note.body,
  createdAt: note.createdAt,
  url: note.url ?? fallbackUrl,
});

/**
 * GitLab's discussions: a thread on a line or one that must be resolved is a
 * thread; the notes of any other discussion are comments. System notes
 * ("added 1 commit") are left out.
 */
function toDiscussions(discussions: readonly GitlabDiscussion[], url: string): Discussion[] {
  return discussions.flatMap((discussion): Discussion[] => {
    const notes = discussion.notes.nodes.filter((note) => !note.system);
    const [first, ...rest] = notes;
    if (first === undefined) return [];
    const { position } = first;
    if (position !== null || discussion.resolvable)
      return [
        {
          kind: "thread",
          id: discussion.id,
          path: position?.filePath ?? "",
          line: position?.newLine ?? position?.oldLine ?? null,
          resolved: discussion.resolved,
          comments: [toComment(first, url), ...rest.map((note) => toComment(note, url))],
        },
      ];
    return notes.map((note) => ({ kind: "comment", id: note.id, comment: toComment(note, url) }));
  });
}

async function detail(
  account: Account,
  http: Http,
  pr: PullRequest,
): Promise<Result<Detail, ForgeError>> {
  const answer = await graphql(
    account,
    http,
    DETAIL_QUERY,
    { p: pr.repo.path, i: String(pr.number) },
    DetailSchema,
  );
  if (!answer.ok) return answer;
  const mr = answer.value.project?.mergeRequest ?? null;
  if (mr === null) return err({ kind: "http", status: 404, message: "the PR is gone" });
  return ok({
    body: mr.description ?? "",
    discussions: toDiscussions(mr.discussions.nodes, pr.url),
    jobs: toJobs(account, pr.repo, mr.headPipeline),
  });
}

async function branchDetail(
  account: Account,
  http: Http,
  ref: BranchRef,
): Promise<Result<Detail, ForgeError>> {
  const answer = await graphql(
    account,
    http,
    BRANCH_DETAIL_QUERY,
    { p: ref.repo.path, b: ref.branch },
    BranchDetailSchema,
  );
  if (!answer.ok) return answer;
  const commit = answer.value.project?.repository?.commit ?? null;
  if (commit === null) return err({ kind: "http", status: 404, message: "the branch is gone" });
  return ok({
    body: null,
    discussions: [],
    jobs: toJobs(account, ref.repo, commit.latestPipeline),
  });
}

/** A job's trace: plain text, served by the API itself. */
async function log(account: Account, ports: LogPorts, job: Job): Promise<LogResult> {
  const { control } = job;
  if (control.kind !== "run") return { kind: "browser", url: job.url, error: null };
  const answer = await ports.http({
    method: "GET",
    url: `${projectApi(account, control.repo)}/jobs/${control.jobId}/trace`,
    headers: {},
  });
  const text = answer.ok ? bodyOf(answer.value) : answer;
  return text.ok
    ? { kind: "text", text: text.value }
    : { kind: "browser", url: job.url, error: text.error };
}

const mrApi = (account: Account, pr: PullRequest): string =>
  `${projectApi(account, pr.repo)}/merge_requests/${pr.number}`;

/** GitLab refuses a merge whose `sha` is no longer the head with 409. */
const HEAD_MOVED = 409;

export const gitlab: Adapter = {
  list,
  branchPrs,
  states,
  branchCi,
  detail,
  branchDetail,
  log,
  async merge(account, http, pr, method, deleteBranch) {
    // One request: GitLab deletes the source branch itself when asked.
    const merged = await send(http, HEADERS, "PUT", `${mrApi(account, pr)}/merge`, {
      sha: pr.head.sha,
      squash: method === "squash",
      should_remove_source_branch: deleteBranch,
    });
    if (!merged.ok && merged.error.kind === "http" && merged.error.status === HEAD_MOVED)
      return err({ kind: "changed" });
    return merged;
  },
  async approve(account, http, pr) {
    return send(http, HEADERS, "POST", `${mrApi(account, pr)}/approve`, { sha: pr.head.sha });
  },
  async comment(account, http, pr, body) {
    return send(http, HEADERS, "POST", `${mrApi(account, pr)}/notes`, { body });
  },
  async markRead(account, http, threads) {
    const answers = await Promise.all(
      threads.map(async (id) =>
        send(http, HEADERS, "POST", `${account.api}/todos/${id}/mark_as_done`),
      ),
    );
    return answers.find((answer) => !answer.ok) ?? ok(undefined);
  },
  async retry(account, http, job, scope) {
    const { repo, runId, jobId } = job.control;
    const path = scope === "failed" ? `pipelines/${runId}/retry` : `jobs/${jobId}/retry`;
    return send(http, HEADERS, "POST", `${projectApi(account, repo)}/${path}`);
  },
  async cancel(account, http, job) {
    const { repo, runId } = job.control;
    return send(http, HEADERS, "POST", `${projectApi(account, repo)}/pipelines/${runId}/cancel`);
  },
  async play(account, http, job) {
    const { repo, jobId } = job.control;
    return send(http, HEADERS, "POST", `${projectApi(account, repo)}/jobs/${jobId}/play`);
  },
  pullRef: (number) => `refs/merge-requests/${number}/head`,
};
