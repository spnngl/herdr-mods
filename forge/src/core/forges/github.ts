import { z } from "zod";
import { MERGE_METHODS, ROLES, prKey } from "../model";
import type {
  Account,
  Ci,
  CiState,
  ForgeError,
  InboxItem,
  Mergeable,
  MergeMethod,
  PrKey,
  PullRequest,
  RepoRef,
  Review,
  Role,
  Subject,
} from "../model";
import type { Http, HttpRequest } from "../ports";
import { err, ok } from "../result";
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

const NODES_QUERY = `query($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on PullRequest {
      id number title url isDraft updatedAt
      author { login }
      repository { nameWithOwner mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed }
      headRepository { nameWithOwner }
      headRefName headRefOid baseRefName
      reviewDecision mergeable mergeStateStatus
      commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
    }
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

const HEADERS = {
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
};

/** github.com serves GraphQL beside REST; Enterprise serves it at `/api/graphql`. */
export const graphqlUrl = (api: string): string =>
  api.endsWith("/api/v3") ? `${api.slice(0, -"/v3".length)}/graphql` : `${api}/graphql`;

function errorMessage(text: string): string {
  try {
    const parsed = z.object({ message: z.string() }).safeParse(JSON.parse(text));
    if (parsed.success) return parsed.data.message;
  } catch {
    // Not JSON: fall through to the raw text.
  }
  return text.slice(0, 200);
}

async function call<T>(
  http: Http,
  request: HttpRequest,
  schema: z.ZodType<T>,
): Promise<Result<T, ForgeError>> {
  const answer = await http(request);
  if (!answer.ok) return answer;
  const { status, text } = answer.value;
  if (status === 401) return err({ kind: "auth" });
  if ((status === 403 || status === 429) && /rate limit/i.test(text))
    return err({ kind: "rate_limited" });
  if (status < 200 || status > 299)
    return err({ kind: "http", status, message: errorMessage(text) });
  let body: unknown;
  try {
    body = JSON.parse(text);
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
  const { data, errors } = answer.value;
  if (errors !== undefined && errors.length > 0) {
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

function toCi(node: PrNode): Ci {
  const rollup = node.commits.nodes[0]?.commit.statusCheckRollup ?? null;
  if (rollup === null) return { kind: "none" };
  return { kind: "known", state: ROLLUP[rollup.state] ?? "neutral", url: `${node.url}/checks` };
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
    ci: toCi(node),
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
  const chunks = Array.from({ length: Math.ceil(ids.length / NODES_CHUNK) }, (_, i) =>
    ids.slice(i * NODES_CHUNK, (i + 1) * NODES_CHUNK),
  );
  const answers = await Promise.all(
    chunks.map((chunk) => graphql(account, http, NODES_QUERY, { ids: chunk }, NodesSchema)),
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

export const github: Adapter = {
  async list(account, http, query) {
    const [prs, items] = await Promise.all([
      pullRequests(account, http, query.roles),
      query.inbox ? inbox(account, http) : Promise.resolve(ok([])),
    ]);
    if (!prs.ok) return prs;
    if (!items.ok) return items;
    const unread = new Map<PrKey, number>();
    for (const item of items.value) {
      if (item.subject.kind === "pr")
        unread.set(item.subject.key, (unread.get(item.subject.key) ?? 0) + 1);
    }
    return ok({
      prs: prs.value.map((pr) => ({ ...pr, unread: unread.get(pr.key) ?? 0 })),
      inbox: items.value,
    });
  },
};
