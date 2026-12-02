import { z } from "zod";
import { MERGE_METHODS, ROLES, prKey } from "../model";
import type {
  Account,
  BranchCi,
  BranchRef,
  Ci,
  CiState,
  Comment,
  ControlledJob,
  Detail,
  Discussion,
  ForgeError,
  InboxItem,
  Job,
  LogResult,
  Mergeable,
  MergeMethod,
  PullRequest,
  RepoRef,
  Review,
  Role,
  Subject,
  Verdict,
  WriteError,
} from "../model";
import type { Http, HttpRequest, LogPorts } from "../ports";
import { err, ok } from "../result";
import { sorted } from "../sorted";
import type { Result } from "../result";
import type { Adapter } from "./adapter";

const SEARCH_PAGE = 50;
const INBOX_PAGE = 50;
/** Pages per search and of the inbox: at most 200 items each. */
const MAX_PAGES = 4;
/**
 * PRs per `nodes` query. GitHub cuts a query off after 10 s with a 502, and
 * each PR costs about 0.3 s, mostly mergeability and review state.
 */
const NODES_CHUNK = 10;

/** Refs per branch query, and open PRs asked per branch: at most 15 PRs a query. */
const BRANCH_CHUNK = 5;
const BRANCH_PRS = 3;

const OPEN_PRS = "is:pr is:open archived:false";
const SEARCHES: Readonly<Record<Role, string>> = {
  author: "author:@me",
  reviewer: "review-requested:@me",
  assignee: "assignee:@me",
  mentioned: "mentions:@me",
};

// A search answers in about 3 s, so each runs as its own request, in parallel,
// and returns ids only; `nodes` then fetches every PR once.
const SEARCH_QUERY = `query($q: String!, $after: String) {
  search(type: ISSUE, query: $q, first: ${SEARCH_PAGE}, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest { id } }
  }
}`;

const PR_FIELDS = `      id number title url isDraft updatedAt
      author { login }
      repository { nameWithOwner mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed }
      headRepository { nameWithOwner }
      headRefName headRefOid baseRefName
      reviewDecision mergeable mergeStateStatus
      commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }`;

const NODES_QUERY = `query($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on PullRequest {
${PR_FIELDS}
    }
  }
}`;

/** `gh api` for a log: a long one takes a while. */
const LOG_TIMEOUT = 30_000;

/** Items of each kind of conversation a detail shows: the latest ones. */
const DISCUSSION_ITEMS = 50;

// One page each: a commit with more suites or jobs is rare, and its checks page has them all.
const CHECK_FIELDS = `checkSuites(first: 50) {
  nodes {
    app { name }
    repository { nameWithOwner }
    workflowRun { databaseId workflow { name } }
    checkRuns(first: 100) { nodes { databaseId name status conclusion detailsUrl url } }
  }
}
status { contexts { context state targetUrl } }`;

const COMMENT_FIELDS = "author { login } body createdAt url";

const DETAIL_QUERY = `query($id: ID!) {
  node(id: $id) {
    ... on PullRequest {
      body
      comments(last: ${DISCUSSION_ITEMS}) { nodes { id ${COMMENT_FIELDS} } }
      reviews(last: ${DISCUSSION_ITEMS}) { nodes { id state ${COMMENT_FIELDS} } }
      reviewThreads(last: ${DISCUSSION_ITEMS}) {
        nodes {
          id isResolved path line
          comments(first: ${DISCUSSION_ITEMS}) { nodes { ${COMMENT_FIELDS} } }
        }
      }
      commits(last: 1) { nodes { commit { ${CHECK_FIELDS} } } }
    }
  }
}`;

const BRANCH_DETAIL_QUERY = `query($o: String!, $n: String!, $b: String!) {
  repository(owner: $o, name: $n) {
    ref(qualifiedName: $b) { target { ... on Commit { url ${CHECK_FIELDS} } } }
  }
}`;

const GraphqlErrorsSchema = z
  .array(z.object({ message: z.string(), type: z.string().optional() }))
  .optional();

const SearchSchema = z.object({
  data: z
    .object({
      search: z.object({
        pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
        nodes: z.array(z.object({ id: z.string() })),
      }),
    })
    .nullish(),
  errors: GraphqlErrorsSchema,
});

type SearchData = NonNullable<z.infer<typeof SearchSchema>["data"]>;

const PrNodeSchema = z.object({
  id: z.string(),
  number: z.number().int().positive(),
  title: z.string(),
  url: z.string(),
  isDraft: z.boolean(),
  updatedAt: z.string(),
  // A deleted user.
  author: z.object({ login: z.string() }).nullable(),
  repository: z.object({
    nameWithOwner: z.string(),
    mergeCommitAllowed: z.boolean(),
    squashMergeAllowed: z.boolean(),
    rebaseMergeAllowed: z.boolean(),
  }),
  // A deleted fork.
  headRepository: z.object({ nameWithOwner: z.string() }).nullable(),
  headRefName: z.string(),
  headRefOid: z.string(),
  baseRefName: z.string(),
  reviewDecision: z.string().nullable(),
  mergeable: z.string(),
  mergeStateStatus: z.string(),
  commits: z.object({
    nodes: z.array(
      z.object({
        commit: z.object({ statusCheckRollup: z.object({ state: z.string() }).nullable() }),
      }),
    ),
  }),
});
type PrNode = z.infer<typeof PrNodeSchema>;

const NodesSchema = z.object({
  // A PR deleted or hidden since the search is `null`.
  data: z.object({ nodes: z.array(PrNodeSchema.nullable()) }).nullish(),
  errors: GraphqlErrorsSchema,
});

const BranchPrsSchema = z.object({
  // A repo that does not exist is `null`.
  data: z
    .record(
      z.string(),
      z.object({ pullRequests: z.object({ nodes: z.array(PrNodeSchema) }) }).nullable(),
    )
    .nullish(),
  errors: GraphqlErrorsSchema,
});

const BranchCiSchema = z.object({
  // A repo or branch that does not exist is `null`; a ref to a tag has no `url`.
  data: z
    .record(
      z.string(),
      z
        .object({
          ref: z
            .object({
              target: z.object({
                url: z.string().optional(),
                statusCheckRollup: z.object({ state: z.string() }).nullish(),
              }),
            })
            .nullable(),
        })
        .nullable(),
    )
    .nullish(),
  errors: GraphqlErrorsSchema,
});

const CheckRunSchema = z.object({
  databaseId: z.number().int(),
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  detailsUrl: z.string().nullable(),
  url: z.string(),
});

const ChecksSchema = z.object({
  checkSuites: z.object({
    nodes: z.array(
      z.object({
        // An app since uninstalled.
        app: z.object({ name: z.string() }).nullable(),
        repository: z.object({ nameWithOwner: z.string() }),
        workflowRun: z
          .object({ databaseId: z.number().int(), workflow: z.object({ name: z.string() }) })
          .nullable(),
        checkRuns: z.object({ nodes: z.array(CheckRunSchema) }),
      }),
    ),
  }),
  // A commit with no status.
  status: z
    .object({
      contexts: z.array(
        z.object({ context: z.string(), state: z.string(), targetUrl: z.string().nullable() }),
      ),
    })
    .nullable(),
});
type Checks = z.infer<typeof ChecksSchema>;

const CommentSchema = z.object({
  author: z.object({ login: z.string() }).nullable(),
  body: z.string(),
  createdAt: z.string(),
  url: z.string(),
});

const DetailSchema = z.object({
  // A PR deleted since the listing is `null`.
  data: z
    .object({
      node: z
        .object({
          body: z.string(),
          comments: z.object({ nodes: z.array(CommentSchema.extend({ id: z.string() })) }),
          reviews: z.object({
            nodes: z.array(CommentSchema.extend({ id: z.string(), state: z.string() })),
          }),
          reviewThreads: z.object({
            nodes: z.array(
              z.object({
                id: z.string(),
                isResolved: z.boolean(),
                path: z.string(),
                line: z.number().int().nullable(),
                comments: z.object({ nodes: z.array(CommentSchema) }),
              }),
            ),
          }),
          commits: z.object({ nodes: z.array(z.object({ commit: ChecksSchema })) }),
        })
        .nullable(),
    })
    .nullish(),
  errors: GraphqlErrorsSchema,
});

const BranchDetailSchema = z.object({
  // A repo or branch that does not exist is `null`; a ref to a tag has no `checkSuites`.
  data: z
    .object({
      repository: z
        .object({
          ref: z
            .object({
              target: z.union([
                ChecksSchema.extend({ url: z.string() }),
                z.strictObject({}).transform(() => null),
              ]),
            })
            .nullable(),
        })
        .nullable(),
    })
    .nullish(),
  errors: GraphqlErrorsSchema,
});

const NotificationSchema = z.object({
  id: z.string(),
  reason: z.string(),
  updated_at: z.string(),
  subject: z.object({ title: z.string(), type: z.string(), url: z.string().nullable() }),
  repository: z.object({ full_name: z.string(), html_url: z.string() }),
});
type Notification = z.infer<typeof NotificationSchema>;

// GitHub's enums are open: a value added later maps to a fallback.
const ROLLUP: Readonly<Record<string, CiState>> = {
  EXPECTED: "queued",
  PENDING: "running",
  SUCCESS: "success",
  FAILURE: "failure",
  ERROR: "failure",
};
const REVIEW: Readonly<Record<string, Review>> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes_requested",
  REVIEW_REQUIRED: "required",
};
const MERGE_STATE: Readonly<Record<string, Mergeable>> = {
  CLEAN: "clean",
  HAS_HOOKS: "clean",
  UNSTABLE: "clean",
  DIRTY: "conflicts",
  BEHIND: "behind",
  BLOCKED: "blocked",
  DRAFT: "blocked",
};

const RUN_STATUS: Readonly<Record<string, CiState>> = {
  IN_PROGRESS: "running",
  WAITING: "manual",
};
const CONCLUSION: Readonly<Record<string, CiState>> = {
  SUCCESS: "success",
  FAILURE: "failure",
  TIMED_OUT: "failure",
  STARTUP_FAILURE: "failure",
  CANCELLED: "canceled",
  SKIPPED: "skipped",
  ACTION_REQUIRED: "manual",
};
const VERDICT: Readonly<Record<string, Verdict>> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes_requested",
  DISMISSED: "dismissed",
};

const HEADERS = {
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
};

/** github.com serves GraphQL beside REST; Enterprise serves it at `/api/graphql`. */
export const graphqlUrl = (api: string): string =>
  api.endsWith("/api/v3") ? `${api.slice(0, -"/v3".length)}/graphql` : `${api}/graphql`;

/** REST refusals: `errors` says why when `message` is only the status text. */
const RestErrorSchema = z.object({
  message: z.string(),
  errors: z
    .array(
      z.union([
        z.string(),
        z
          .object({ message: z.string().optional(), code: z.string().optional() })
          .transform((item) => item.message ?? item.code ?? ""),
      ]),
    )
    .catch([])
    .optional(),
});

function errorMessage(text: string): string {
  try {
    const parsed = RestErrorSchema.safeParse(JSON.parse(text));
    if (parsed.success) {
      const { message, errors = [] } = parsed.data;
      const details = errors.filter((why) => why !== "");
      return details.length === 0 ? message : `${message}: ${details.join("; ")}`;
    }
  } catch {
    // Not JSON: fall through to the text.
  }
  // A proxy's HTML page, such as nginx's 502: its title, else its text on one line.
  const title = /<title>([^<]*)<\/title>/i.exec(text)?.[1]?.trim() ?? "";
  if (title !== "") return title;
  return text
    .replaceAll(/<[^>]*>/g, " ")
    .replaceAll(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

/** The body of a 2xx answer, or why there is none. */
function bodyOf(answer: {
  readonly status: number;
  readonly text: string;
}): Result<string, ForgeError> {
  const { status, text } = answer;
  if (status === 401) return err({ kind: "auth" });
  if ((status === 403 || status === 429) && /rate limit/i.test(text))
    return err({ kind: "rate_limited" });
  if (status < 200 || status > 299)
    return err({ kind: "http", status, message: errorMessage(text) });
  return ok(text);
}

async function call<T>(
  http: Http,
  request: HttpRequest,
  schema: z.ZodType<T>,
): Promise<Result<T, ForgeError>> {
  const answer = await http(request);
  if (!answer.ok) return answer;
  const text = bodyOf(answer.value);
  if (!text.ok) return text;
  let body: unknown;
  try {
    body = JSON.parse(text.value);
  } catch {
    return err({
      kind: "schema",
      message: `${request.url} answered with something that is not JSON`,
    });
  }
  const parsed = schema.safeParse(body);
  return parsed.success
    ? ok(parsed.data)
    : err({ kind: "schema", message: z.prettifyError(parsed.error) });
}

/**
 * A GraphQL query's `data`, or its `errors` as a `ForgeError`. With
 * `missing: "null"`, a repo or ref that does not exist is a `null` in `data`,
 * not an error.
 */
async function graphql<T>(
  account: Account,
  http: Http,
  query: string,
  variables: Readonly<Record<string, unknown>>,
  schema: z.ZodType<{ data?: T | null | undefined; errors?: z.infer<typeof GraphqlErrorsSchema> }>,
  missing: "error" | "null" = "error",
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
  const { data } = answer.value;
  const errors = (answer.value.errors ?? []).filter(
    (e) => missing === "error" || e.type !== "NOT_FOUND",
  );
  if (errors.length > 0) {
    if (errors.some((e) => e.type === "RATE_LIMITED")) return err({ kind: "rate_limited" });
    return err({ kind: "http", status: 200, message: errors.map((e) => e.message).join("; ") });
  }
  if (data === null || data === undefined)
    return err({ kind: "schema", message: "the answer has no data" });
  return ok(data);
}

/** The ids one search finds, page after page. */
async function search(
  account: Account,
  http: Http,
  role: Role,
): Promise<Result<string[], ForgeError>> {
  const ids: string[] = [];
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const answer: Result<SearchData, ForgeError> = await graphql(
      account,
      http,
      SEARCH_QUERY,
      { q: `${OPEN_PRS} ${SEARCHES[role]}`, after },
      SearchSchema,
    );
    if (!answer.ok) return answer;
    const { nodes, pageInfo }: SearchData["search"] = answer.value.search;
    ids.push(...nodes.map((node) => node.id));
    const cursor: string | null = pageInfo.hasNextPage ? pageInfo.endCursor : null;
    if (cursor === null) break;
    after = cursor;
  }
  return ok(ids);
}

function toCi(rollup: { readonly state: string } | null | undefined, url: string): Ci {
  if (rollup === null || rollup === undefined) return { kind: "none" };
  return { kind: "known", state: ROLLUP[rollup.state] ?? "neutral", url };
}

function toMergeable(node: PrNode): Mergeable {
  if (node.mergeable === "CONFLICTING") return "conflicts";
  return MERGE_STATE[node.mergeStateStatus] ?? "unknown";
}

function toPullRequest(account: Account, node: PrNode, roles: ReadonlySet<Role>): PullRequest {
  const repo: RepoRef = { host: account.host, path: node.repository.nameWithOwner.toLowerCase() };
  const { mergeCommitAllowed, squashMergeAllowed, rebaseMergeAllowed } = node.repository;
  const allowed: Record<MergeMethod, boolean> = {
    merge: mergeCommitAllowed,
    squash: squashMergeAllowed,
    rebase: rebaseMergeAllowed,
  };
  return {
    key: prKey(account.id, repo, node.number),
    account: account.id,
    id: node.id,
    number: node.number,
    title: node.title,
    url: node.url,
    author: node.author?.login ?? "ghost",
    draft: node.isDraft,
    repo,
    head: {
      // A deleted fork leaves no head repo; the base repo still serves refs/pull/N/head.
      repo:
        node.headRepository === null
          ? repo
          : { host: account.host, path: node.headRepository.nameWithOwner.toLowerCase() },
      branch: node.headRefName,
      sha: node.headRefOid,
    },
    base: node.baseRefName,
    review: REVIEW[node.reviewDecision ?? ""] ?? "none",
    mergeable: toMergeable(node),
    ci: toCi(node.commits.nodes[0]?.commit.statusCheckRollup, `${node.url}/checks`),
    roles: ROLES.filter((role) => roles.has(role)),
    mergeMethods: MERGE_METHODS.filter((method) => allowed[method]),
    updatedAt: node.updatedAt,
    unread: 0,
  };
}

/** Every open PR you are involved in, once, with each role that found it. */
async function pullRequests(
  account: Account,
  http: Http,
  roles: readonly Role[],
): Promise<Result<PullRequest[], ForgeError>> {
  const found = await Promise.all(roles.map((role) => search(account, http, role)));
  const rolesById = new Map<string, Set<Role>>();
  for (const [i, ids] of found.entries()) {
    if (!ids.ok) return ids;
    const role = roles[i];
    if (role === undefined) continue;
    for (const id of ids.value) rolesById.set(id, (rolesById.get(id) ?? new Set<Role>()).add(role));
  }
  const ids = [...rolesById.keys()];
  const answers = await Promise.all(
    chunked(ids, NODES_CHUNK).map((chunk) =>
      graphql(account, http, NODES_QUERY, { ids: chunk }, NodesSchema),
    ),
  );
  const prs: PullRequest[] = [];
  for (const answer of answers) {
    if (!answer.ok) return answer;
    for (const node of answer.value.nodes) {
      if (node !== null)
        prs.push(toPullRequest(account, node, rolesById.get(node.id) ?? new Set()));
    }
  }
  return ok(prs);
}

const NUMBER_AT_END = /\/(pulls|issues)\/([1-9][0-9]*)$/;

function toSubject(account: Account, repo: RepoRef, item: Notification): Subject {
  const htmlRepo = item.repository.html_url;
  const match = NUMBER_AT_END.exec(item.subject.url ?? "");
  if (match === null) return { kind: "other", url: htmlRepo };
  const [, kind, number] = match;
  if (kind === "pulls") {
    return {
      kind: "pr",
      key: prKey(account.id, repo, Number(number)),
      url: `${htmlRepo}/pull/${number}`,
    };
  }
  return { kind: "other", url: `${htmlRepo}/issues/${number}` };
}

/** Your unread notifications, newest first. */
async function inbox(account: Account, http: Http): Promise<Result<InboxItem[], ForgeError>> {
  const items: InboxItem[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const answer = await call(
      http,
      {
        method: "GET",
        url: `${account.api}/notifications?per_page=${INBOX_PAGE}&page=${page}`,
        headers: HEADERS,
      },
      z.array(NotificationSchema),
    );
    if (!answer.ok) return answer;
    for (const item of answer.value) {
      const repo: RepoRef = { host: account.host, path: item.repository.full_name.toLowerCase() };
      items.push({
        id: item.id,
        account: account.id,
        title: item.subject.title,
        reason: item.reason,
        repo,
        subject: toSubject(account, repo, item),
        updatedAt: item.updated_at,
      });
    }
    if (answer.value.length < INBOX_PAGE) break;
  }
  return ok(items);
}

const chunked = <T>(items: readonly T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) =>
    items.slice(i * size, (i + 1) * size),
  );

/** A GitHub repo path is always `owner/name`. */
function ownerAndName(repo: RepoRef): { owner: string; name: string } {
  const slash = repo.path.indexOf("/");
  return { owner: repo.path.slice(0, slash), name: repo.path.slice(slash + 1) };
}

/**
 * One query that asks `field` of each ref's repo, aliased `r0`, `r1`, ...
 * `field` reads the branch from `$b<i>`.
 */
function perRepoQuery(count: number, field: (i: number) => string): string {
  const indexes = Array.from({ length: count }, (_, i) => i);
  const params = indexes.map((i) => `$o${i}: String!, $n${i}: String!, $b${i}: String!`);
  const repos = indexes.map(
    (i) => `  r${i}: repository(owner: $o${i}, name: $n${i}) {\n${field(i)}\n  }`,
  );
  return `query(${params.join(", ")}) {\n${repos.join("\n")}\n}`;
}

/** `$o<i>`, `$n<i>`, `$b<i>` for each ref; `branch` turns a branch into `$b<i>`. */
function perRepoVariables(
  refs: readonly BranchRef[],
  branch: (name: string) => string,
): Record<string, string> {
  const variables: Record<string, string> = {};
  for (const [i, ref] of refs.entries()) {
    const { owner, name } = ownerAndName(ref.repo);
    variables[`o${i}`] = owner;
    variables[`n${i}`] = name;
    variables[`b${i}`] = branch(ref.branch);
  }
  return variables;
}

const branchPrsQuery = (count: number): string =>
  perRepoQuery(
    count,
    (i) => `    pullRequests(headRefName: $b${i}, states: OPEN, first: ${BRANCH_PRS}) {
      nodes {
${PR_FIELDS}
      }
    }`,
  );

const branchCiQuery = (count: number): string =>
  perRepoQuery(
    count,
    (i) => `    ref(qualifiedName: $b${i}) {
      target { ... on Commit { url statusCheckRollup { state } } }
    }`,
  );

/** Open PRs whose head branch is one of `refs`' branches, into one of their repos. */
async function branchPrs(
  account: Account,
  http: Http,
  refs: readonly BranchRef[],
): Promise<Result<PullRequest[], ForgeError>> {
  const answers = await Promise.all(
    chunked(refs, BRANCH_CHUNK).map((chunk) =>
      graphql(
        account,
        http,
        branchPrsQuery(chunk.length),
        perRepoVariables(chunk, (name) => name),
        BranchPrsSchema,
        "null",
      ),
    ),
  );
  const prs: PullRequest[] = [];
  for (const answer of answers) {
    if (!answer.ok) return answer;
    for (const repo of Object.values(answer.value)) {
      for (const node of repo?.pullRequests.nodes ?? [])
        prs.push(toPullRequest(account, node, new Set()));
    }
  }
  return ok(prs);
}

/** The head commit CI of each of `refs` the forge has. */
async function branchCi(
  account: Account,
  http: Http,
  refs: readonly BranchRef[],
): Promise<Result<BranchCi[], ForgeError>> {
  const chunks = chunked(refs, BRANCH_CHUNK);
  const answers = await Promise.all(
    chunks.map((chunk) =>
      graphql(
        account,
        http,
        branchCiQuery(chunk.length),
        perRepoVariables(chunk, (name) => `refs/heads/${name}`),
        BranchCiSchema,
        "null",
      ),
    ),
  );
  const found: BranchCi[] = [];
  for (const [c, answer] of answers.entries()) {
    if (!answer.ok) return answer;
    for (const [i, ref] of (chunks[c] ?? []).entries()) {
      const target = answer.value[`r${i}`]?.ref?.target;
      if (target?.url === undefined) continue;
      found.push({ ref, url: target.url, ci: toCi(target.statusCheckRollup, target.url) });
    }
  }
  return ok(found);
}

function runState(run: z.infer<typeof CheckRunSchema>): CiState {
  if (run.status !== "COMPLETED") return RUN_STATUS[run.status] ?? "queued";
  return CONCLUSION[run.conclusion ?? ""] ?? "neutral";
}

/**
 * A commit's jobs: Actions jobs by workflow, other checks by app, then
 * commit statuses. A job run again keeps only its latest run.
 */
function toJobs(account: Account, checks: Checks, statusUrl: string): Job[] {
  const latest = new Map<string, { readonly runId: number; readonly job: Job }>();
  for (const suite of checks.checkSuites.nodes) {
    const repo: RepoRef = {
      host: account.host,
      path: suite.repository.nameWithOwner.toLowerCase(),
    };
    const workflow = suite.workflowRun;
    const group = workflow?.workflow.name ?? suite.app?.name ?? "Checks";
    for (const run of suite.checkRuns.nodes) {
      const key = `${group}\0${run.name}`;
      const seen = latest.get(key);
      if (seen !== undefined && seen.runId > run.databaseId) continue;
      latest.set(key, {
        runId: run.databaseId,
        job: {
          id: `check:${run.databaseId}`,
          name: run.name,
          group,
          state: runState(run),
          url: run.detailsUrl ?? run.url,
          control:
            workflow === null
              ? { kind: "external" }
              : { kind: "github-actions", repo, runId: workflow.databaseId, jobId: run.databaseId },
        },
      });
    }
  }
  const statuses: Job[] = (checks.status?.contexts ?? []).map((context) => ({
    id: `status:${context.context}`,
    name: context.context,
    group: null,
    state: ROLLUP[context.state] ?? "neutral",
    url: context.targetUrl ?? statusUrl,
    control: { kind: "external" },
  }));
  return [...[...latest.values()].map(({ job }) => job), ...statuses];
}

const toComment = (comment: z.infer<typeof CommentSchema>): Comment => ({
  author: comment.author?.login ?? "ghost",
  body: comment.body,
  createdAt: comment.createdAt,
  url: comment.url,
});

const opened = (item: Discussion): string =>
  item.kind === "thread" ? item.comments[0].createdAt : item.comment.createdAt;

type DetailNode = NonNullable<NonNullable<z.infer<typeof DetailSchema>["data"]>["node"]>;

/** Comments, reviews with text, and threads, oldest first. A pending review is not out yet. */
function toDiscussions(node: DetailNode): Discussion[] {
  const items: Discussion[] = node.comments.nodes.map((comment) => ({
    kind: "comment",
    id: comment.id,
    comment: toComment(comment),
  }));
  for (const review of node.reviews.nodes) {
    if (review.state === "PENDING" || review.body.trim() === "") continue;
    items.push({
      kind: "review",
      id: review.id,
      verdict: VERDICT[review.state] ?? "commented",
      comment: toComment(review),
    });
  }
  for (const thread of node.reviewThreads.nodes) {
    const [first, ...rest] = thread.comments.nodes.map(toComment);
    if (first === undefined) continue;
    items.push({
      kind: "thread",
      id: thread.id,
      path: thread.path,
      line: thread.line,
      resolved: thread.isResolved,
      comments: [first, ...rest],
    });
  }
  return sorted(items, (a, b) => opened(a).localeCompare(opened(b)));
}

async function detail(
  account: Account,
  http: Http,
  pr: PullRequest,
): Promise<Result<Detail, ForgeError>> {
  const answer = await graphql(account, http, DETAIL_QUERY, { id: pr.id }, DetailSchema);
  if (!answer.ok) return answer;
  const { node } = answer.value;
  if (node === null) return err({ kind: "http", status: 404, message: "the PR is gone" });
  const commit = node.commits.nodes[0]?.commit;
  return ok({
    body: node.body,
    discussions: toDiscussions(node),
    jobs: commit === undefined ? [] : toJobs(account, commit, `${pr.url}/checks`),
  });
}

async function branchDetail(
  account: Account,
  http: Http,
  ref: BranchRef,
): Promise<Result<Detail, ForgeError>> {
  const { owner, name } = ownerAndName(ref.repo);
  const answer = await graphql(
    account,
    http,
    BRANCH_DETAIL_QUERY,
    { o: owner, n: name, b: `refs/heads/${ref.branch}` },
    BranchDetailSchema,
    "null",
  );
  if (!answer.ok) return answer;
  const target = answer.value.repository?.ref?.target ?? null;
  if (target === null) return err({ kind: "http", status: 404, message: "the branch is gone" });
  return ok({ body: null, discussions: [], jobs: toJobs(account, target, target.url) });
}

/** Herdr's fetch will not take a token to another origin; it names where it was sent. */
const REDIRECT_REFUSED = /^cross-origin redirect from \S+ to (\S+) refused because/;

/**
 * GitHub redirects a job log to signed blob storage. Herdr refuses to follow
 * that with the token, so fetch the target plainly, else ask `gh`, which holds
 * its own token, else send the browser.
 */
async function log(account: Account, ports: LogPorts, job: Job): Promise<LogResult> {
  const { control } = job;
  if (control.kind !== "github-actions") return { kind: "browser", url: job.url, error: null };
  const path = `repos/${control.repo.path}/actions/jobs/${control.jobId}/logs`;
  const direct = await ports.http({
    method: "GET",
    url: `${account.api}/${path}`,
    headers: HEADERS,
  });
  let error: ForgeError;
  if (direct.ok) {
    const text = bodyOf(direct.value);
    if (text.ok) return { kind: "text", text: text.value };
    error = text.error;
  } else {
    error = direct.error;
    const target =
      direct.error.kind === "network"
        ? REDIRECT_REFUSED.exec(direct.error.message)?.[1]
        : undefined;
    if (target !== undefined) {
      const plain = await ports.fetch({ method: "GET", url: target, headers: {} });
      const text = plain.ok
        ? bodyOf(plain.value)
        : err<ForgeError>({ kind: "network", message: plain.error });
      if (text.ok) return { kind: "text", text: text.value };
      error = text.error;
    }
  }
  if (account.tokenCommand[0] === "gh") {
    const cli = await ports.exec("gh", ["api", "--hostname", account.host, path], {
      on: null,
      timeout: LOG_TIMEOUT,
    });
    if (cli.ok && cli.value.code === 0) return { kind: "text", text: cli.value.stdout };
  }
  return { kind: "browser", url: job.url, error };
}

/** Sends a write; GitHub answers with nothing worth reading. */
async function send(
  http: Http,
  method: HttpRequest["method"],
  url: string,
  body?: Readonly<Record<string, string>>,
): Promise<Result<void, ForgeError>> {
  const answer = await http(
    body === undefined
      ? { method, url, headers: HEADERS }
      : {
          method,
          url,
          headers: { ...HEADERS, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
  );
  if (!answer.ok) return answer;
  const text = bodyOf(answer.value);
  return text.ok ? ok(undefined) : text;
}

const repoApi = (account: Account, repo: RepoRef): string => `${account.api}/repos/${repo.path}`;

/** GitHub refuses a merge whose `sha` is no longer the head with 409. */
const HEAD_MOVED = 409;
/** Deleting a branch already gone, say by the repo's auto-delete, answers 422. */
const NO_SUCH_REF = 422;

async function merge(
  account: Account,
  http: Http,
  pr: PullRequest,
  method: MergeMethod,
  deleteBranch: boolean,
): Promise<Result<void, WriteError>> {
  const merged = await send(http, "PUT", `${repoApi(account, pr.repo)}/pulls/${pr.number}/merge`, {
    merge_method: method,
    sha: pr.head.sha,
  });
  if (!merged.ok)
    return merged.error.kind === "http" && merged.error.status === HEAD_MOVED
      ? err({ kind: "changed" })
      : merged;
  if (!deleteBranch) return merged;
  const ref = pr.head.branch.split("/").map(encodeURIComponent).join("/");
  const deleted = await send(
    http,
    "DELETE",
    `${repoApi(account, pr.head.repo)}/git/refs/heads/${ref}`,
  );
  if (deleted.ok || (deleted.error.kind === "http" && deleted.error.status === NO_SUCH_REF))
    return ok(undefined);
  return err({ kind: "branch_kept", error: deleted.error });
}

async function markRead(
  account: Account,
  http: Http,
  threads: readonly string[],
): Promise<Result<void, ForgeError>> {
  const answers = await Promise.all(
    threads.map(async (thread) =>
      send(http, "PATCH", `${account.api}/notifications/threads/${thread}`),
    ),
  );
  return answers.find((answer) => !answer.ok) ?? ok(undefined);
}

const runApi = (account: Account, job: ControlledJob): string =>
  `${repoApi(account, job.control.repo)}/actions`;

export const github: Adapter = {
  async list(account, http, query) {
    const [prs, items] = await Promise.all([
      pullRequests(account, http, query.roles),
      query.inbox ? inbox(account, http) : Promise.resolve(ok([])),
    ]);
    if (!prs.ok) return prs;
    if (!items.ok) return items;
    return ok({ prs: prs.value, inbox: items.value });
  },
  branchPrs,
  branchCi,
  detail,
  branchDetail,
  log,
  merge,
  async approve(account, http, pr) {
    return send(http, "POST", `${repoApi(account, pr.repo)}/pulls/${pr.number}/reviews`, {
      event: "APPROVE",
      commit_id: pr.head.sha,
    });
  },
  async comment(account, http, pr, body) {
    return send(http, "POST", `${repoApi(account, pr.repo)}/issues/${pr.number}/comments`, {
      body,
    });
  },
  markRead,
  async retry(account, http, job, scope) {
    const path =
      scope === "failed"
        ? `runs/${job.control.runId}/rerun-failed-jobs`
        : `jobs/${job.control.jobId}/rerun`;
    return send(http, "POST", `${runApi(account, job)}/${path}`);
  },
  async cancel(account, http, job) {
    return send(http, "POST", `${runApi(account, job)}/runs/${job.control.runId}/cancel`);
  },
  pullRef: (number) => `refs/pull/${number}/head`,
};
