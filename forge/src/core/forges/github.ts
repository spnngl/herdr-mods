import { z } from "zod";
import { CHANGE_KINDS, MERGE_METHODS, ROLES, branchKey, openedAt, prKey } from "../model";
import type {
  ChangeKind,
  PrRef,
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
  JobTime,
  LogResult,
  Mergeable,
  MergeMethod,
  MergeRules,
  PrKey,
  PrState,
  PastRun,
  PrChange,
  PullRequest,
  RepoRef,
  Review,
  Role,
  Run,
  RunOrigin,
  Subject,
  Verdict,
  WriteError,
} from "../model";
import type { Http, LogPorts } from "../ports";
import { all, err, ok } from "../result";
import { byTime, sorted } from "../sorted";
import type { Result } from "../result";
import type { Adapter } from "./adapter";
import {
  PageInfoSchema,
  bodyOf,
  byAlias,
  call,
  chunked,
  KEPT_MS,
  forgetOld,
  graphqlCall,
  inChunks,
  numbered,
  pages,
  send,
  sendEach,
} from "./rest";

const SEARCH_PAGE = 50;
const INBOX_PAGE = 50;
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
// and returns ids and update times only; `nodes` then fetches each PR that
// may have changed, once.
const SEARCH_QUERY = `query($q: String!, $after: String) {
  search(type: ISSUE, query: $q, first: ${SEARCH_PAGE}, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest { id updatedAt } }
  }
}`;

const PR_FIELDS = `      id number title url isDraft updatedAt
      author { login }
      repository { nameWithOwner mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed }
      headRepository { nameWithOwner }
      headRefName headRefOid baseRefName
      reviewDecision mergeable mergeStateStatus autoMergeRequest { enabledAt }
      additions deletions changedFiles
      commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }`;

const STATES_QUERY = `query($ids: [ID!]!) {
  nodes(ids: $ids) { ... on PullRequest { id state } }
}`;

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
    status conclusion
    workflowRun { databaseId event runAttempt url createdAt workflow { id name } }
    checkRuns(first: 100) {
      nodes { databaseId name status conclusion startedAt completedAt detailsUrl url }
    }
  }
}
status { contexts { context state targetUrl } }`;

// Without its jobs, which the detail has: they would cost ten times the points.
const RUN_FIELDS = `checkSuites(first: 50) {
  nodes {
    status conclusion
    workflowRun { databaseId event runAttempt url createdAt updatedAt workflow { id name } }
  }
}`;

const RUNS_QUERY = `query($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on PullRequest { id commits(last: 1) { nodes { commit { ${RUN_FIELDS} } } } }
  }
}`;

/** Past runs read per workflow: many are skipped, canceled or failed, and tell nothing. */
const PAST_RUNS = 50;

const PAST_RUNS_QUERY = `query($id: ID!) {
  node(id: $id) {
    ... on Workflow {
      runs(first: ${PAST_RUNS}) {
        nodes { event runAttempt createdAt updatedAt checkSuite { conclusion } }
      }
    }
  }
}`;

const COMMENT_FIELDS = "author { login } body createdAt url";

// Classic protection fills `refUpdateRule`, rulesets fill `rules`: a branch can have both.
const RULE_FIELDS = `refUpdateRule { requiredStatusCheckContexts requiresConversationResolution }
        rules(first: 50) {
          nodes {
            parameters {
              ... on RequiredStatusChecksParameters { requiredStatusChecks { context } }
              ... on PullRequestParameters { requiredReviewThreadResolution }
            }
          }
        }`;

const DETAIL_QUERY = `query($id: ID!) {
  node(id: $id) {
    ... on PullRequest {
      body isDraft
      viewerCanEnableAutoMerge viewerCanDisableAutoMerge viewerCanUpdateBranch viewerCanUpdate
      baseRef {
        ${RULE_FIELDS}
      }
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

const SearchSchema = z.object({
  search: z.object({
    pageInfo: PageInfoSchema,
    nodes: z.array(z.object({ id: z.string(), updatedAt: z.string() })),
  }),
});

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
  autoMergeRequest: z.object({}).nullable(),
  additions: z.number(),
  deletions: z.number(),
  changedFiles: z.number(),
  commits: z.object({
    nodes: z.array(
      z.object({
        commit: z.object({ statusCheckRollup: z.object({ state: z.string() }).nullable() }),
      }),
    ),
  }),
});
type PrNode = z.infer<typeof PrNodeSchema>;

// A PR deleted or hidden since the search is `null`.
const NodesSchema = z.object({ nodes: z.array(PrNodeSchema.nullable()) });

const StatesSchema = z.object({
  nodes: z.array(
    z.object({ id: z.string(), state: z.enum(["OPEN", "MERGED", "CLOSED"]) }).nullable(),
  ),
});

// A repo that does not exist is `null`.
const BranchPrsSchema = z.record(
  z.string(),
  z.object({ pullRequests: z.object({ nodes: z.array(PrNodeSchema) }) }).nullable(),
);

// A repo or branch that does not exist is `null`; a ref to a tag has no `url`.
const BranchCiSchema = z.record(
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
);

const CheckRunSchema = z.object({
  databaseId: z.number().int(),
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  // Both filled before the job has a runner: read them with its state.
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  detailsUrl: z.string().nullable(),
  url: z.string(),
});

const RunOriginSchema = z.object({
  databaseId: z.number().int(),
  event: z.string(),
  runAttempt: z.number().int(),
  url: z.string(),
  createdAt: z.string(),
  workflow: z.object({ id: z.string(), name: z.string() }),
});

const ChecksSchema = z.object({
  checkSuites: z.object({
    nodes: z.array(
      z.object({
        // An app since uninstalled.
        app: z.object({ name: z.string() }).nullable(),
        repository: z.object({ nameWithOwner: z.string() }),
        status: z.string(),
        conclusion: z.string().nullable(),
        workflowRun: RunOriginSchema.nullable(),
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

const RunSuitesSchema = z.object({
  nodes: z.array(
    z.object({
      status: z.string(),
      conclusion: z.string().nullable(),
      // Checks of another app than Actions.
      workflowRun: RunOriginSchema.extend({ updatedAt: z.string() }).nullable(),
    }),
  ),
});

const PastRunsSchema = z.object({
  // A workflow deleted since is `null`.
  node: z
    .object({
      runs: z.object({
        nodes: z.array(
          z.object({
            event: z.string(),
            runAttempt: z.number().int(),
            createdAt: z.iso.datetime(),
            updatedAt: z.iso.datetime(),
            checkSuite: z.object({ conclusion: z.string().nullable() }),
          }),
        ),
      }),
    })
    .nullable(),
});

// A PR deleted since the listing is `null`.
const RunsSchema = z.object({
  nodes: z.array(
    z
      .object({
        id: z.string(),
        commits: z.object({
          nodes: z.array(z.object({ commit: z.object({ checkSuites: RunSuitesSchema }) })),
        }),
      })
      .nullable(),
  ),
});

// A repo or branch that does not exist is `null`; a ref to a tag has no `checkSuites`.
const BranchRunsSchema = z.record(
  z.string(),
  z
    .object({
      ref: z.object({ target: z.object({ checkSuites: RunSuitesSchema.optional() }) }).nullable(),
    })
    .nullable(),
);

const CommentSchema = z.object({
  author: z.object({ login: z.string() }).nullable(),
  body: z.string(),
  createdAt: z.string(),
  url: z.string(),
});

const BaseRefSchema = z.object({
  refUpdateRule: z
    .object({
      requiredStatusCheckContexts: z.array(z.string().nullable()).nullable(),
      requiresConversationResolution: z.boolean(),
    })
    .nullable(),
  rules: z
    .object({
      nodes: z.array(
        z.object({
          // Empty for a kind of rule the query does not read.
          parameters: z
            .object({
              requiredStatusChecks: z.array(z.object({ context: z.string() })).optional(),
              requiredReviewThreadResolution: z.boolean().optional(),
            })
            .nullable(),
        }),
      ),
    })
    .nullable(),
});

const DetailSchema = z.object({
  // A PR deleted since the listing is `null`.
  node: z
    .object({
      body: z.string(),
      isDraft: z.boolean(),
      viewerCanEnableAutoMerge: z.boolean(),
      viewerCanDisableAutoMerge: z.boolean(),
      viewerCanUpdateBranch: z.boolean(),
      viewerCanUpdate: z.boolean(),
      // A base branch deleted since.
      baseRef: BaseRefSchema.nullable(),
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
});

const BranchDetailSchema = z.object({
  // A repo or branch that does not exist is `null`; a ref to a tag has no `checkSuites`.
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

const graphql = <T>(
  account: Account,
  http: Http,
  query: string,
  variables: Readonly<Record<string, unknown>>,
  data: z.ZodType<T>,
): Promise<Result<T, ForgeError>> =>
  graphqlCall(http, graphqlUrl(account.api), HEADERS, query, variables, data);

/** What a search says of a PR: enough to know whether it changed. */
type Hit = z.infer<typeof SearchSchema>["search"]["nodes"][number];

/** The PRs one search finds, page after page. */
const search = (account: Account, http: Http, role: Role): Promise<Result<Hit[], ForgeError>> =>
  pages<string, Hit>(async (after) => {
    const answer = await graphql(
      account,
      http,
      SEARCH_QUERY,
      { q: `${OPEN_PRS} ${SEARCHES[role]}`, after },
      SearchSchema,
    );
    if (!answer.ok) return answer;
    const { nodes, pageInfo } = answer.value.search;
    return ok({ items: nodes, next: pageInfo });
  });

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
    forge: "github",
    title: node.title,
    url: node.url,
    author: node.author?.login ?? "ghost",
    draft: node.isDraft,
    repo,
    head: {
      repo:
        node.headRepository === null
          ? null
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
    autoMerge: node.autoMergeRequest !== null,
    size: { additions: node.additions, deletions: node.deletions, files: node.changedFiles },
    updatedAt: node.updatedAt,
    unread: 0,
  };
}

/** A PR as last read, and when. */
interface Kept {
  readonly at: number;
  readonly node: PrNode;
}

/**
 * Whether a PR read at `at` can be trusted while its `updatedAt` holds.
 * GitHub does not move it when CI runs, nor when it has computed
 * mergeability; and CI posts its first status a moment after a push.
 */
function settled(node: PrNode, at: number): boolean {
  if (node.mergeable === "UNKNOWN") return false;
  const rollup = node.commits.nodes[0]?.commit.statusCheckRollup;
  if (rollup === null || rollup === undefined) return at - Date.parse(node.updatedAt) >= KEPT_MS;
  return rollup.state !== "PENDING" && rollup.state !== "EXPECTED";
}

/**
 * Every open PR you are involved in, once, with each role that found it.
 * Reads again only the PRs `kept` has not, or that may have changed.
 */
async function pullRequests(
  account: Account,
  http: Http,
  roles: readonly Role[],
  kept: Map<string, Kept>,
  at: number,
): Promise<Result<PullRequest[], ForgeError>> {
  const found = await Promise.all(roles.map((role) => search(account, http, role)));
  const hits = new Map<string, { readonly updatedAt: string; readonly roles: Set<Role> }>();
  for (const [i, answer] of found.entries()) {
    if (!answer.ok) return answer;
    const role = roles[i];
    if (role === undefined) continue;
    for (const { id, updatedAt } of answer.value)
      hits.set(id, { updatedAt, roles: (hits.get(id)?.roles ?? new Set<Role>()).add(role) });
  }
  const keyOf = (id: string): string => `${account.id}\0${id}`;
  const stale = [...hits]
    .filter(([id, hit]) => {
      const known = kept.get(keyOf(id));
      return (
        known === undefined || known.node.updatedAt !== hit.updatedAt || !settled(known.node, at)
      );
    })
    .map(([id]) => id);
  // Keep every chunk that answered, even when another failed: the next poll asks less.
  const answers = await Promise.all(
    chunked(stale, NODES_CHUNK).map(async (ids) => {
      const answer = await graphql(account, http, NODES_QUERY, { ids }, NodesSchema);
      if (!answer.ok) return answer;
      // A PR gone since the search is `null`: forget it.
      for (const id of ids) kept.delete(keyOf(id));
      for (const node of answer.value.nodes)
        if (node !== null) kept.set(keyOf(node.id), { at, node });
      return ok(undefined);
    }),
  );
  const failed = all(answers);
  if (!failed.ok) return failed;
  return ok(
    [...hits].flatMap(([id, hit]) => {
      const known = kept.get(keyOf(id));
      return known === undefined ? [] : [toPullRequest(account, known.node, hit.roles)];
    }),
  );
}

const PR_STATE = { OPEN: "open", MERGED: "merged", CLOSED: "closed" } as const;

async function states(
  account: Account,
  http: Http,
  prs: readonly PrRef[],
): Promise<Result<ReadonlyMap<PrKey, PrState>, ForgeError>> {
  const keys = new Map(prs.map((pr) => [pr.id, pr.key]));
  const answers = await inChunks([...keys.keys()], NODES_CHUNK, (ids) =>
    graphql(account, http, STATES_QUERY, { ids }, StatesSchema),
  );
  if (!answers.ok) return answers;
  const found = new Map<PrKey, PrState>();
  for (const [, answer] of answers.value) {
    for (const node of answer.nodes.filter((one) => one !== null)) {
      const key = keys.get(node.id);
      if (key !== undefined) found.set(key, PR_STATE[node.state]);
    }
  }
  return ok(found);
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
  const read = await pages<number, Notification>(async (cursor) => {
    const page = cursor ?? 1;
    const answer = await call(
      http,
      {
        method: "GET",
        url: `${account.api}/notifications?per_page=${INBOX_PAGE}&page=${page}`,
        headers: HEADERS,
      },
      z.array(NotificationSchema),
    );
    return answer.ok ? ok(numbered(page, answer.value, INBOX_PAGE)) : answer;
  });
  if (!read.ok) return read;
  return ok(
    read.value.map((item) => {
      const repo: RepoRef = { host: account.host, path: item.repository.full_name.toLowerCase() };
      return {
        id: item.id,
        account: account.id,
        title: item.subject.title,
        reason: item.reason,
        repo,
        subject: toSubject(account, repo, item),
        updatedAt: item.updated_at,
      };
    }),
  );
}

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
  const answers = await inChunks(refs, BRANCH_CHUNK, (chunk) =>
    graphql(
      account,
      http,
      branchPrsQuery(chunk.length),
      perRepoVariables(chunk, (name) => name),
      BranchPrsSchema,
    ),
  );
  if (!answers.ok) return answers;
  return ok(
    byAlias(answers.value).flatMap(([, repo]) =>
      (repo?.pullRequests.nodes ?? []).map((node) => toPullRequest(account, node, new Set())),
    ),
  );
}

/** The head commit CI of each of `refs` the forge has. */
async function branchCi(
  account: Account,
  http: Http,
  refs: readonly BranchRef[],
): Promise<Result<BranchCi[], ForgeError>> {
  const answers = await inChunks(refs, BRANCH_CHUNK, (chunk) =>
    graphql(
      account,
      http,
      branchCiQuery(chunk.length),
      perRepoVariables(chunk, (name) => `refs/heads/${name}`),
      BranchCiSchema,
    ),
  );
  if (!answers.ok) return answers;
  return ok(
    byAlias(answers.value).flatMap(([ref, repo]) => {
      const target = repo?.ref?.target;
      return target?.url === undefined
        ? []
        : [{ ref, url: target.url, ci: toCi(target.statusCheckRollup, target.url) }];
    }),
  );
}

const branchRunsQuery = (count: number): string =>
  perRepoQuery(
    count,
    (i) => `    ref(qualifiedName: $b${i}) {
      target { ... on Commit { ${RUN_FIELDS} } }
    }`,
  );

const toOrigin = (run: z.infer<typeof RunOriginSchema>, suite: Ended): RunOrigin => ({
  id: run.databaseId,
  workflowId: run.workflow.id,
  event: run.event,
  createdAt: run.createdAt,
  firstAttempt: run.runAttempt === 1,
  state: runState(suite),
  url: run.url,
});

/** The runs behind the jobs of `toJobs`. */
const originsOf = (checks: Checks): RunOrigin[] =>
  checks.checkSuites.nodes.flatMap((suite) =>
    suite.workflowRun === null ? [] : [toOrigin(suite.workflowRun, suite)],
  );

const toRuns = (head: string, suites: z.infer<typeof RunSuitesSchema>): Run[] =>
  suites.nodes.flatMap(({ workflowRun: run, ...suite }) =>
    run === null
      ? []
      : [
          {
            ...toOrigin(run, suite),
            head,
            workflow: run.workflow.name,
            updatedAt: run.updatedAt,
          },
        ],
  );

async function runs(
  account: Account,
  http: Http,
  prs: readonly PullRequest[],
  refs: readonly BranchRef[],
): Promise<Result<Run[], ForgeError>> {
  const keys = new Map(prs.map((pr) => [pr.id, pr.key]));
  const [onPrs, onBranches] = await Promise.all([
    inChunks([...keys.keys()], NODES_CHUNK, (ids) =>
      graphql(account, http, RUNS_QUERY, { ids }, RunsSchema),
    ),
    inChunks(refs, BRANCH_CHUNK, (chunk) =>
      graphql(
        account,
        http,
        branchRunsQuery(chunk.length),
        perRepoVariables(chunk, (name) => `refs/heads/${name}`),
        BranchRunsSchema,
      ),
    ),
  ]);
  if (!onPrs.ok) return onPrs;
  if (!onBranches.ok) return onBranches;
  return ok([
    ...onPrs.value.flatMap(([, { nodes }]) =>
      nodes.flatMap((node) => {
        const head = node === null ? undefined : keys.get(node.id);
        const commit = node?.commits.nodes[0]?.commit;
        return head === undefined || commit === undefined ? [] : toRuns(head, commit.checkSuites);
      }),
    ),
    ...byAlias(onBranches.value).flatMap(([ref, repo]) => {
      const suites = repo?.ref?.target.checkSuites;
      return suites === undefined ? [] : toRuns(branchKey(ref), suites);
    }),
  ]);
}

/**
 * How long the latest runs of a workflow took. Successful first attempts
 * only: a failure ends early, and a re-run keeps its first creation time.
 */
async function pastRuns(
  account: Account,
  http: Http,
  workflowId: string,
): Promise<Result<PastRun[], ForgeError>> {
  const answer = await graphql(account, http, PAST_RUNS_QUERY, { id: workflowId }, PastRunsSchema);
  if (!answer.ok) return answer;
  return ok(
    (answer.value.node?.runs.nodes ?? []).flatMap((run) =>
      run.runAttempt === 1 && run.checkSuite.conclusion === "SUCCESS"
        ? [{ event: run.event, ms: Date.parse(run.updatedAt) - Date.parse(run.createdAt) }]
        : [],
    ),
  );
}

const RAN: ReadonlySet<CiState> = new Set(["success", "failure", "neutral"]);

/**
 * When a job had a runner. GitHub dates a queued job too, and one canceled
 * or skipped before it had a runner: neither says anything.
 */
function toTime({
  startedAt,
  completedAt,
  ...run
}: z.infer<typeof CheckRunSchema>): JobTime | null {
  const state = runState(run);
  if (startedAt === null) return null;
  if (state === "running") return { startedAt, endedAt: null };
  return RAN.has(state) && completedAt !== null ? { startedAt, endedAt: completedAt } : null;
}

/** How far a check run, or the suite of a workflow run, is. */
type Ended = Pick<z.infer<typeof CheckRunSchema>, "status" | "conclusion">;

function runState(run: Ended): CiState {
  if (run.status !== "COMPLETED") return RUN_STATUS[run.status] ?? "queued";
  return CONCLUSION[run.conclusion ?? ""] ?? "neutral";
}

/**
 * A commit's jobs: Actions jobs by workflow, other checks by app, then
 * commit statuses. A job run again keeps only its latest run; a push and a
 * pull request each run their own.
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
      const key = `${group}\0${workflow?.event ?? ""}\0${run.name}`;
      const seen = latest.get(key);
      if (seen !== undefined && seen.runId > run.databaseId) continue;
      latest.set(key, {
        runId: run.databaseId,
        job: {
          id: `check:${run.databaseId}`,
          name: run.name,
          group,
          stage: null,
          state: runState(run),
          url: run.detailsUrl ?? run.url,
          control:
            workflow === null
              ? { kind: "external" }
              : {
                  kind: "run",
                  repo,
                  runId: workflow.databaseId,
                  jobId: run.databaseId,
                  playable: false,
                },
          time: toTime(run),
        },
      });
    }
  }
  const statuses: Job[] = (checks.status?.contexts ?? []).map((context) => ({
    id: `status:${context.context}`,
    name: context.context,
    group: null,
    stage: null,
    state: ROLLUP[context.state] ?? "neutral",
    url: context.targetUrl ?? statusUrl,
    control: { kind: "external" },
    time: null,
  }));
  return [...[...latest.values()].map(({ job }) => job), ...statuses];
}

const toComment = (comment: z.infer<typeof CommentSchema>): Comment => ({
  author: comment.author?.login ?? "ghost",
  body: comment.body,
  createdAt: comment.createdAt,
  url: comment.url,
});

type DetailNode = NonNullable<z.infer<typeof DetailSchema>["node"]>;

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
  return sorted(items, (a, b) => byTime(openedAt(a), openedAt(b)));
}

/** What classic protection and every ruleset ask of the base branch, together. */
function toRules(base: z.infer<typeof BaseRefSchema> | null): MergeRules | null {
  if (base === null) return null;
  const classic = base.refUpdateRule;
  const rulesets = (base.rules?.nodes ?? []).flatMap(({ parameters }) => parameters ?? []);
  const names = [
    ...(classic?.requiredStatusCheckContexts ?? []).filter((name) => name !== null),
    ...rulesets.flatMap((rule) => rule.requiredStatusChecks ?? []).map((check) => check.context),
  ];
  return {
    checks: [...new Set(names)],
    threads:
      classic?.requiresConversationResolution === true ||
      rulesets.some((rule) => rule.requiredReviewThreadResolution === true),
  };
}

function toChanges(node: NonNullable<z.infer<typeof DetailSchema>["node"]>): ChangeKind[] {
  const allowed: Readonly<Record<ChangeKind, boolean>> = {
    auto_merge: node.viewerCanEnableAutoMerge,
    no_auto_merge: node.viewerCanDisableAutoMerge,
    update_branch: node.viewerCanUpdateBranch,
    ready: node.viewerCanUpdate && node.isDraft,
    draft: node.viewerCanUpdate && !node.isDraft,
  };
  return CHANGE_KINDS.filter((kind) => allowed[kind]);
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
    runs: commit === undefined ? [] : originsOf(commit),
    rules: toRules(node.baseRef),
    changes: toChanges(node),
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
  );
  if (!answer.ok) return answer;
  const target = answer.value.repository?.ref?.target ?? null;
  if (target === null) return err({ kind: "http", status: 404, message: "the branch is gone" });
  return ok({
    body: null,
    discussions: [],
    jobs: toJobs(account, target, target.url),
    runs: originsOf(target),
    rules: null,
    changes: [],
  });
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
  if (control.kind !== "run") return { kind: "browser", url: job.url, error: null };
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
  const merged = await send(
    http,
    HEADERS,
    "PUT",
    `${repoApi(account, pr.repo)}/pulls/${pr.number}/merge`,
    {
      merge_method: method,
      sha: pr.head.sha,
    },
  );
  if (!merged.ok)
    return merged.error.kind === "http" && merged.error.status === HEAD_MOVED
      ? err({ kind: "changed" })
      : merged;
  if (!deleteBranch || pr.head.repo === null) return merged;
  const ref = pr.head.branch.split("/").map(encodeURIComponent).join("/");
  const deleted = await send(
    http,
    HEADERS,
    "DELETE",
    `${repoApi(account, pr.head.repo)}/git/refs/heads/${ref}`,
  );
  if (deleted.ok || (deleted.error.kind === "http" && deleted.error.status === NO_SUCH_REF))
    return ok(undefined);
  return err({ kind: "branch_kept", error: deleted.error });
}

const GRAPHQL_METHOD: Readonly<Record<MergeMethod, string>> = {
  merge: "MERGE",
  squash: "SQUASH",
  rebase: "REBASE",
};

/** The mutation of `change`, at the head the mod saw where GitHub takes one. */
function mutationOf(
  { id, head }: PullRequest,
  change: PrChange,
): { readonly query: string; readonly variables: Readonly<Record<string, string>> } {
  switch (change.kind) {
    case "auto_merge":
      return {
        query: `mutation($id: ID!, $sha: GitObjectID!, $method: PullRequestMergeMethod!) {
  enablePullRequestAutoMerge(
    input: { pullRequestId: $id, expectedHeadOid: $sha, mergeMethod: $method }
  ) { clientMutationId }
}`,
        variables: { id, sha: head.sha, method: GRAPHQL_METHOD[change.method] },
      };
    case "no_auto_merge":
      return {
        query: `mutation($id: ID!) {
  disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId }
}`,
        variables: { id },
      };
    case "update_branch":
      // A merge, not a rebase: it rewrites no commit that a clone may have.
      return {
        query: `mutation($id: ID!, $sha: GitObjectID!) {
  updatePullRequestBranch(
    input: { pullRequestId: $id, expectedHeadOid: $sha, updateMethod: MERGE }
  ) { clientMutationId }
}`,
        variables: { id, sha: head.sha },
      };
    case "ready":
      return {
        query: `mutation($id: ID!) {
  markPullRequestReadyForReview(input: { pullRequestId: $id }) { clientMutationId }
}`,
        variables: { id },
      };
    case "draft":
      return {
        query: `mutation($id: ID!) {
  convertPullRequestToDraft(input: { pullRequestId: $id }) { clientMutationId }
}`,
        variables: { id },
      };
    default:
      change satisfies never;
      throw new Error("unknown change");
  }
}

// `null` when refused, or for a PR GitHub no longer finds, whose error
// `graphqlCall` leaves out.
const ChangedSchema = z.record(z.string(), z.object({}).nullable());

const runApi = (account: Account, job: ControlledJob): string =>
  `${repoApi(account, job.control.repo)}/actions`;

/**
 * The GitHub adapter. It keeps the PRs it read, and reads again only those
 * whose `updatedAt` moved, that may have changed without moving it (see
 * `settled`), or that it read more than `KEPT_MS` ago.
 */
export function createGithub(now: () => number): Adapter {
  const kept = new Map<string, Kept>();
  /** A re-run or cancel moves no `updatedAt`: read the repo's PRs again. */
  const forgetRepo = (account: Account, repo: RepoRef): void => {
    for (const [key, { node }] of kept)
      if (
        key.startsWith(`${account.id}\0`) &&
        node.repository.nameWithOwner.toLowerCase() === repo.path
      )
        kept.delete(key);
  };
  const controlled = async (
    account: Account,
    job: ControlledJob,
    sent: Promise<Result<void, ForgeError>>,
  ): Promise<Result<void, ForgeError>> => {
    const answer = await sent;
    if (answer.ok) forgetRepo(account, job.control.repo);
    return answer;
  };
  return {
    async list(account, http, query) {
      const at = now();
      forgetOld(kept, at);
      const [prs, items] = await Promise.all([
        pullRequests(account, http, query.roles, kept, at),
        query.inbox ? inbox(account, http) : Promise.resolve(ok([])),
      ]);
      if (!prs.ok) return prs;
      if (!items.ok) return items;
      return ok({ prs: prs.value, inbox: items.value });
    },
    branchPrs,
    states,
    branchCi,
    detail,
    branchDetail,
    runs,
    pastRuns,
    log,
    merge,
    async approve(account, http, pr) {
      return send(
        http,
        HEADERS,
        "POST",
        `${repoApi(account, pr.repo)}/pulls/${pr.number}/reviews`,
        {
          event: "APPROVE",
          commit_id: pr.head.sha,
        },
      );
    },
    async comment(account, http, pr, body) {
      return send(
        http,
        HEADERS,
        "POST",
        `${repoApi(account, pr.repo)}/issues/${pr.number}/comments`,
        {
          body,
        },
      );
    },
    async change(account, http, pr, change) {
      const { query, variables } = mutationOf(pr, change);
      const sent = await graphql(account, http, query, variables, ChangedSchema);
      if (!sent.ok) return sent;
      if (Object.values(sent.value).includes(null))
        return err({ kind: "http", status: 404, message: "the PR is gone" });
      forgetRepo(account, pr.repo);
      return ok(undefined);
    },
    markRead: async (account, http, threads) =>
      sendEach(
        http,
        HEADERS,
        "PATCH",
        threads.map((thread) => `${account.api}/notifications/threads/${thread}`),
      ),
    async retry(account, http, job, scope) {
      const path =
        scope === "failed"
          ? `runs/${job.control.runId}/rerun-failed-jobs`
          : `jobs/${job.control.jobId}/rerun`;
      return controlled(
        account,
        job,
        send(http, HEADERS, "POST", `${runApi(account, job)}/${path}`),
      );
    },
    async cancel(account, http, job) {
      const url = `${runApi(account, job)}/runs/${job.control.runId}/cancel`;
      return controlled(account, job, send(http, HEADERS, "POST", url));
    },
    // No GitHub job is playable: a waiting deployment is approved on its page.
    play: async () =>
      err({ kind: "http", status: 501, message: "GitHub has no manual jobs to start" }),
    pullRef: (number) => `refs/pull/${number}/head`,
  };
}

export const github = createGithub(Date.now);
