import { z } from "zod";
import { ROLES, openedAt, prKey } from "../model";
import type {
  Account,
  BranchCi,
  Ci,
  CiState,
  Comment,
  DiffSize,
  Discussion,
  ForgeError,
  InboxItem,
  Job,
  MergeMethod,
  PrKey,
  PrState,
  PullRequest,
  RepoRef,
  Review,
  Role,
  Subject,
  Verdict,
} from "../model";
import type { Http } from "../ports";
import { all, err, ok } from "../result";
import type { Result } from "../result";
import type { Adapter } from "./adapter";
import { byTime, sorted } from "../sorted";
import { KEPT_MS, call, chunked, forgetOld, numbered, pages, send, sendEach } from "./rest";

/** Items per page: Forgejo's default most. */
const PAGE = 50;
/** PRs whose details are read at once, so a first poll does not flood the forge. */
const BATCH = 10;
/** Open PRs of a repo looked through for a branch's PR. */
const BRANCH_PULLS = 50;

/** The search flag of each role. */
const ROLE_FLAGS: Readonly<Record<Role, string>> = {
  author: "created",
  reviewer: "review_requested",
  assignee: "assigned",
  mentioned: "mentioned",
};

const UserSchema = z.object({ login: z.string() });

const IssueSchema = z.object({
  number: z.number().int().positive(),
  updated_at: z.string(),
  repository: z.object({ full_name: z.string() }),
});
type Issue = z.infer<typeof IssueSchema>;

const MergeOptionsSchema = z.object({
  full_name: z.string(),
  allow_merge_commits: z.boolean().catch(true),
  allow_squash_merge: z.boolean().catch(true),
  allow_rebase: z.boolean().catch(true),
  default_merge_style: z.string().catch("merge"),
});

const PullSchema = z.object({
  id: z.number(),
  number: z.number().int().positive(),
  title: z.string(),
  body: z.string().nullable().catch(null),
  html_url: z.string(),
  draft: z.boolean().catch(false),
  updated_at: z.string(),
  mergeable: z.boolean(),
  user: UserSchema.nullable(),
  head: z.object({
    ref: z.string(),
    sha: z.string(),
    // A deleted fork leaves no repo; the base still serves refs/pull/N/head.
    repo: z.object({ full_name: z.string() }).nullable(),
  }),
  base: z.object({ ref: z.string(), repo: MergeOptionsSchema }),
  requested_reviewers: z.array(UserSchema).nullable().catch(null),
});
type Pull = z.infer<typeof PullSchema>;

/** One PR read alone; an older Forgejo does not count its lines. */
const OnePullSchema = PullSchema.extend({
  additions: z.number().nullish(),
  deletions: z.number().nullish(),
  changed_files: z.number().nullish(),
});

function toSize(pull: z.infer<typeof OnePullSchema>): DiffSize | null {
  const { additions, deletions, changed_files: files } = pull;
  if (typeof additions !== "number" || typeof deletions !== "number" || typeof files !== "number")
    return null;
  return { additions, deletions, files };
}

const PullStateSchema = z.object({ state: z.enum(["open", "closed"]), merged: z.boolean() });

const ReviewSchema = z.object({
  id: z.number(),
  state: z.string(),
  body: z.string(),
  user: UserSchema.nullable(),
  dismissed: z.boolean().catch(false),
  submitted_at: z.string(),
  html_url: z.string(),
  comments_count: z.number().catch(0),
});
type ReviewItem = z.infer<typeof ReviewSchema>;

const StatusSchema = z.object({
  status: z.string(),
  context: z.string(),
  target_url: z.string().nullable().catch(null),
});

const CombinedSchema = z.object({
  state: z.string(),
  sha: z.string(),
  statuses: z.array(StatusSchema).nullable(),
});
type Combined = z.infer<typeof CombinedSchema>;

const CommentSchema = z.object({
  id: z.number(),
  body: z.string(),
  user: UserSchema.nullable(),
  created_at: z.string(),
  html_url: z.string(),
});

const ReviewCommentSchema = CommentSchema.extend({
  path: z.string(),
  position: z.number().catch(0),
  original_position: z.number().catch(0),
  resolver: UserSchema.nullable().catch(null),
});
type ReviewComment = z.infer<typeof ReviewCommentSchema>;

const NotificationSchema = z.object({
  id: z.number(),
  updated_at: z.string(),
  subject: z.object({ title: z.string(), type: z.string(), html_url: z.string() }),
  repository: z.object({ full_name: z.string(), html_url: z.string() }),
});
type Notification = z.infer<typeof NotificationSchema>;

/** Commit status states. Forgejo Actions says pending while queued and running alike. */
const STATUS: Readonly<Record<string, CiState>> = {
  pending: "running",
  success: "success",
  failure: "failure",
  error: "failure",
  warning: "neutral",
};

const VERDICT: Readonly<Record<string, Verdict>> = {
  APPROVED: "approved",
  REQUEST_CHANGES: "changes_requested",
  COMMENT: "commented",
};

const HEADERS = { Accept: "application/json" };

/** The site's pages: the API lives at `/api/v1` under them. */
const webOrigin = (account: Account): string => account.api.replace(/\/api\/v1$/, "");

const repoApi = (account: Account, path: string): string => `${account.api}/repos/${path}`;

const repoOf = (account: Account, fullName: string): RepoRef => ({
  host: account.host,
  path: fullName.toLowerCase(),
});

const get = async <T>(http: Http, url: string, schema: z.ZodType<T>) =>
  call(http, { method: "GET", url, headers: HEADERS }, schema);

/** Every item of a paged list, until a page comes back short. */
async function everyPage<T>(
  http: Http,
  url: string,
  item: z.ZodType<T>,
): Promise<Result<T[], ForgeError>> {
  const schema = z.array(item);
  const paged = `${url}${url.includes("?") ? "&" : "?"}limit=${PAGE}&page=`;
  return pages<number, T>(async (cursor) => {
    const page = cursor ?? 1;
    const answer = await get(http, `${paged}${page}`, schema);
    return answer.ok ? ok(numbered(page, answer.value, PAGE)) : answer;
  });
}

/** A 404 as `none`: a repo, branch or PR that does not exist. */
const missingAs = <T>(answer: Result<T, ForgeError>, none: T): Result<T, ForgeError> =>
  !answer.ok && answer.error.kind === "http" && answer.error.status === 404 ? ok(none) : answer;

const toCi = (combined: Combined, url: string): Ci =>
  (combined.statuses ?? []).length === 0
    ? { kind: "none" }
    : { kind: "known", state: STATUS[combined.state] ?? "neutral", url };

/** Each reviewer's last say: a later review replaces an earlier one, comments aside. */
function toReview(pull: Pull, reviews: readonly ReviewItem[]): Review {
  const last = new Map<string, string>();
  for (const review of reviews) {
    const login = review.user?.login ?? "ghost";
    if (review.dismissed) last.delete(login);
    else if (review.state === "APPROVED" || review.state === "REQUEST_CHANGES")
      last.set(login, review.state);
  }
  const says = [...last.values()];
  if (says.includes("REQUEST_CHANGES")) return "changes_requested";
  if (says.includes("APPROVED")) return "approved";
  const asked =
    (pull.requested_reviewers ?? []).length > 0 ||
    reviews.some((review) => review.state === "REQUEST_REVIEW");
  return asked ? "required" : "none";
}

/** The styles the repo allows, its default first. */
function mergeMethods(pull: Pull): MergeMethod[] {
  const options = pull.base.repo;
  const allowed = (
    [
      ["merge", options.allow_merge_commits],
      ["squash", options.allow_squash_merge],
      ["rebase", options.allow_rebase],
    ] as const
  ).flatMap(([method, allow]) => (allow ? [method] : []));
  const preferred = allowed.find((method) => method === options.default_merge_style);
  return preferred === undefined
    ? allowed
    : [preferred, ...allowed.filter((method) => method !== preferred)];
}

function toPullRequest(
  account: Account,
  pull: Pull,
  extra: {
    readonly reviews: readonly ReviewItem[];
    readonly ci: Ci;
    readonly roles: ReadonlySet<Role>;
  },
): PullRequest {
  const repo = repoOf(account, pull.base.repo.full_name);
  return {
    key: prKey(account.id, repo, pull.number),
    account: account.id,
    id: String(pull.id),
    number: pull.number,
    forge: "forgejo",
    title: pull.title,
    url: pull.html_url,
    author: pull.user?.login ?? "ghost",
    draft: pull.draft,
    repo,
    head: {
      repo: pull.head.repo === null ? null : repoOf(account, pull.head.repo.full_name),
      branch: pull.head.ref,
      sha: pull.head.sha,
    },
    base: pull.base.ref,
    review: toReview(pull, extra.reviews),
    // Forgejo says only whether it would merge now: conflicts, mostly.
    // Forgejo says unmergeable for every draft, and while it checks a new head.
    mergeable: pull.mergeable ? "clean" : pull.draft ? "blocked" : "conflicts",
    ci: extra.ci,
    roles: ROLES.filter((role) => extra.roles.has(role)),
    mergeMethods: mergeMethods(pull),
    updatedAt: pull.updated_at,
    unread: 0,
  };
}

const PULL_URL = /\/pulls\/([1-9][0-9]*)(?:[/?#]|$)/;

function toItem(account: Account, item: Notification): InboxItem {
  const repo = repoOf(account, item.repository.full_name);
  const url = item.subject.html_url === "" ? item.repository.html_url : item.subject.html_url;
  const number = PULL_URL.exec(url)?.[1];
  const subject: Subject =
    number === undefined
      ? { kind: "other", url }
      : { kind: "pr", key: prKey(account.id, repo, Number(number)), url };
  return {
    id: String(item.id),
    account: account.id,
    title: item.subject.title,
    // Forgejo gives no reason: say what it is about.
    reason: item.subject.type.toLowerCase(),
    repo,
    subject,
    updatedAt: item.updated_at,
  };
}

/** A PR's details and reviews, as of its `updated_at`. */
interface PullEntry {
  readonly updatedAt: string;
  readonly at: number;
  readonly pull: Pull;
  readonly reviews: readonly ReviewItem[];
}

/** A commit's statuses. */
interface StatusEntry {
  readonly at: number;
  readonly combined: Combined;
}

/** Runs `work` on each item, `BATCH` at a time. */
async function inBatches<T, U>(
  items: readonly T[],
  work: (item: T) => Promise<Result<U, ForgeError>>,
): Promise<Result<U[], ForgeError>> {
  const done: U[] = [];
  for (const batch of chunked(items, BATCH)) {
    const answers = all(await Promise.all(batch.map(work)));
    if (!answers.ok) return answers;
    done.push(...answers.value);
  }
  return ok(done);
}

/** What `complete` starts from: a search hit, or a PR already read. */
type Found =
  | {
      readonly kind: "issue";
      readonly repo: string;
      readonly number: number;
      readonly updatedAt: string;
    }
  | { readonly kind: "pull"; readonly pull: Pull };

/**
 * The Forgejo adapter. The issue search says little about a PR, so each one
 * found costs its details, reviews and statuses. It keeps them, and asks
 * again only for what may have changed: a PR whose `updated_at` moved (a
 * push, review or comment does that), statuses still pending, a commit with
 * no status yet while its PR is young (CI posts a moment after the push),
 * and anything older than `KEPT_MS`.
 */
/**
 * A commit's combined status. Forgejo pages its contexts and sums the state
 * of the page only: ask for its largest.
 */
const statusApi = (account: Account, repo: string, ref: string): string =>
  `${repoApi(account, repo)}/commits/${encodeURIComponent(ref)}/status?limit=${PAGE}`;

export function createForgejo(now: () => number): Adapter {
  const pulls = new Map<string, PullEntry>();
  const statuses = new Map<string, StatusEntry>();

  /** The time of a poll, once what is too old is forgotten. */
  function pollAt(): number {
    const at = now();
    forgetOld(pulls, at);
    forgetOld(statuses, at);
    return at;
  }

  async function pullOf(
    account: Account,
    http: Http,
    key: string,
    found: Found,
    at: number,
  ): Promise<Result<PullEntry, ForgeError>> {
    const updatedAt = found.kind === "issue" ? found.updatedAt : found.pull.updated_at;
    const cached = pulls.get(key);
    // An unmergeable answer just after a push may only mean Forgejo was still checking.
    const trusted =
      cached !== undefined &&
      cached.updatedAt === updatedAt &&
      (cached.pull.mergeable || cached.pull.draft || at - Date.parse(updatedAt) >= KEPT_MS);
    if (trusted) return ok(found.kind === "pull" ? { ...cached, pull: found.pull } : cached);
    const api =
      found.kind === "issue"
        ? `${repoApi(account, found.repo)}/pulls/${found.number}`
        : `${repoApi(account, found.pull.base.repo.full_name)}/pulls/${found.pull.number}`;
    const [pull, reviews] = await Promise.all([
      found.kind === "issue" ? get(http, api, PullSchema) : Promise.resolve(ok(found.pull)),
      everyPage(http, `${api}/reviews`, ReviewSchema),
    ]);
    if (!pull.ok) return pull;
    if (!reviews.ok) return reviews;
    const entry = { updatedAt, at, pull: pull.value, reviews: reviews.value };
    pulls.set(key, entry);
    return ok(entry);
  }

  async function statusOf(
    account: Account,
    http: Http,
    pull: Pull,
    at: number,
  ): Promise<Result<Combined, ForgeError>> {
    const repo = pull.base.repo.full_name;
    const key = `${account.id}:${repo}@${pull.head.sha}`;
    const cached = statuses.get(key);
    if (cached !== undefined) {
      const { combined } = cached;
      const settled =
        (combined.statuses ?? []).length === 0
          ? at - Date.parse(pull.updated_at) >= KEPT_MS
          : combined.state !== "pending";
      if (settled) return ok(combined);
    }
    const combined = await get(http, statusApi(account, repo, pull.head.sha), CombinedSchema);
    if (combined.ok) statuses.set(key, { at, combined: combined.value });
    return combined;
  }

  /** A whole PR from a search hit or a PR read, with its reviews and CI. */
  async function complete(
    account: Account,
    http: Http,
    key: string,
    found: Found,
    roles: ReadonlySet<Role>,
    at: number,
  ): Promise<Result<PullRequest, ForgeError>> {
    const entry = await pullOf(account, http, key, found, at);
    if (!entry.ok) return entry;
    const { pull, reviews } = entry.value;
    const combined = await statusOf(account, http, pull, at);
    if (!combined.ok) return combined;
    return ok(
      toPullRequest(account, pull, { reviews, ci: toCi(combined.value, pull.html_url), roles }),
    );
  }

  const list: Adapter["list"] = async (account, http, query) => {
    const search = `${account.api}/repos/issues/search?type=pulls&state=open`;
    const [found, notifications] = await Promise.all([
      Promise.all(
        query.roles.map(async (role) => ({
          role,
          answer: await everyPage(http, `${search}&${ROLE_FLAGS[role]}=true`, IssueSchema),
        })),
      ),
      query.inbox
        ? everyPage(http, `${account.api}/notifications?status-types=unread`, NotificationSchema)
        : Promise.resolve(ok<Notification[]>([])),
    ]);
    if (!notifications.ok) return notifications;
    const issues = new Map<string, { issue: Issue; roles: Set<Role> }>();
    for (const { role, answer } of found) {
      if (!answer.ok) return answer;
      for (const issue of answer.value) {
        const key = prKey(account.id, repoOf(account, issue.repository.full_name), issue.number);
        const known = issues.get(key);
        if (known === undefined) issues.set(key, { issue, roles: new Set([role]) });
        else known.roles.add(role);
      }
    }
    const at = pollAt();
    const prs = await inBatches([...issues.entries()], async ([key, { issue, roles }]) =>
      complete(
        account,
        http,
        key,
        {
          kind: "issue",
          repo: issue.repository.full_name,
          number: issue.number,
          updatedAt: issue.updated_at,
        },
        roles,
        at,
      ),
    );
    if (!prs.ok) return prs;
    return ok({ prs: prs.value, inbox: notifications.value.map((item) => toItem(account, item)) });
  };

  return {
    list,
    async branchPrs(account, http, refs) {
      // Forgejo cannot ask for a head branch: read each repo's open PRs once.
      const byRepo = groupBy(refs, (ref) => ref.repo.path);
      const at = pollAt();
      const found = await inBatches([...byRepo.entries()], async ([path, wanted]) => {
        const answer = missingAs(
          await get(
            http,
            `${repoApi(account, path)}/pulls?state=open&limit=${BRANCH_PULLS}`,
            z.array(PullSchema),
          ),
          [],
        );
        if (!answer.ok) return answer;
        const branches = new Set(wanted.map((ref) => ref.branch));
        return ok(answer.value.filter((pull) => branches.has(pull.head.ref)));
      });
      if (!found.ok) return found;
      return inBatches(found.value.flat(), async (pull) =>
        complete(
          account,
          http,
          prKey(account.id, repoOf(account, pull.base.repo.full_name), pull.number),
          { kind: "pull", pull },
          new Set(),
          at,
        ),
      );
    },
    async states(account, http, prs) {
      const answers = await inBatches(
        prs,
        async (pr): Promise<Result<[PrKey, PrState][], ForgeError>> => {
          const answer = missingAs(
            await get(
              http,
              `${repoApi(account, pr.repo.path)}/pulls/${pr.number}`,
              PullStateSchema.nullable(),
            ),
            null,
          );
          if (!answer.ok || answer.value === null) return answer.ok ? ok([]) : answer;
          const { state, merged } = answer.value;
          return ok([[pr.key, merged ? "merged" : state]]);
        },
      );
      return answers.ok ? ok(new Map(answers.value.flat())) : answers;
    },
    async branchCi(account, http, refs) {
      const answers = await inBatches(
        refs,
        async (ref): Promise<Result<BranchCi[], ForgeError>> => {
          const answer = missingAs(
            await get(
              http,
              statusApi(account, ref.repo.path, ref.branch),
              CombinedSchema.nullable(),
            ),
            null,
          );
          if (!answer.ok) return answer;
          // A branch that does not exist answers with no commit.
          if (answer.value === null || answer.value.sha === "") return ok([]);
          const url = `${webOrigin(account)}/${ref.repo.path}/commit/${answer.value.sha}`;
          return ok([{ ref, url, ci: toCi(answer.value, url) }]);
        },
      );
      return answers.ok ? ok(answers.value.flat()) : answers;
    },
    async detail(account, http, pr) {
      const api = `${repoApi(account, pr.repo.path)}/pulls/${pr.number}`;
      const [pull, comments, reviews, combined] = await Promise.all([
        get(http, api, OnePullSchema),
        get(
          http,
          `${repoApi(account, pr.repo.path)}/issues/${pr.number}/comments`,
          z.array(CommentSchema),
        ),
        everyPage(http, `${api}/reviews`, ReviewSchema),
        get(http, statusApi(account, pr.repo.path, pr.head.sha), CombinedSchema),
      ]);
      if (!pull.ok) return pull;
      if (!comments.ok) return comments;
      if (!reviews.ok) return reviews;
      if (!combined.ok) return combined;
      const lines = await inBatches(
        reviews.value.filter((review) => review.comments_count > 0),
        async (review) =>
          get(http, `${api}/reviews/${review.id}/comments`, z.array(ReviewCommentSchema)),
      );
      if (!lines.ok) return lines;
      const onLines = lines.value.flat();
      const discussions: Discussion[] = [
        ...comments.value.map((comment): Discussion => ({
          kind: "comment",
          id: `comment:${comment.id}`,
          comment: toComment(comment),
        })),
        ...reviews.value.flatMap((review): Discussion[] => {
          const verdict = review.dismissed ? "dismissed" : VERDICT[review.state];
          if (verdict === undefined || (review.body === "" && verdict === "commented")) return [];
          return [
            {
              kind: "review",
              id: `review:${review.id}`,
              verdict,
              comment: {
                author: review.user?.login ?? "ghost",
                body: review.body,
                createdAt: review.submitted_at,
                url: review.html_url,
              },
            },
          ];
        }),
        ...toThreads(onLines),
      ];
      return ok({
        body: pull.value.body ?? "",
        discussions: sorted(discussions, (a, b) => byTime(openedAt(a), openedAt(b))),
        jobs: toJobs(combined.value, pr.url),
        runs: [],
        size: toSize(pull.value),
        // Only a repo's admins can read its branch protection.
        rules: null,
      });
    },
    runs: null,
    pastRuns: null,
    async branchDetail(account, http, ref) {
      const combined = await get(
        http,
        statusApi(account, ref.repo.path, ref.branch),
        CombinedSchema,
      );
      if (!combined.ok) return combined;
      if (combined.value.sha === "")
        return err({ kind: "http", status: 404, message: "the branch is gone" });
      const url = `${webOrigin(account)}/${ref.repo.path}/commit/${combined.value.sha}`;
      return ok({
        body: null,
        discussions: [],
        jobs: toJobs(combined.value, url),
        runs: [],
        size: null,
        rules: null,
      });
    },
    // Statuses are all forge knows of Forgejo CI: their pages show the logs.
    log: async (_account, _ports, job) => ({ kind: "browser", url: job.url, error: null }),
    async merge(account, http, pr, method, deleteBranch) {
      const merged = await send(
        http,
        HEADERS,
        "POST",
        `${repoApi(account, pr.repo.path)}/pulls/${pr.number}/merge`,
        {
          Do: method,
          head_commit_id: pr.head.sha,
          delete_branch_after_merge: deleteBranch,
        },
      );
      // Forgejo refuses a merge whose head moved with 409 "head out of date"; other
      // 409s (a conflict, a hook) are refusals to show.
      if (
        !merged.ok &&
        merged.error.kind === "http" &&
        merged.error.status === 409 &&
        merged.error.message.includes("head out of date")
      )
        return err({ kind: "changed" });
      return merged;
    },
    async approve(account, http, pr) {
      return send(
        http,
        HEADERS,
        "POST",
        `${repoApi(account, pr.repo.path)}/pulls/${pr.number}/reviews`,
        {
          event: "APPROVED",
          body: "",
          commit_id: pr.head.sha,
        },
      );
    },
    async comment(account, http, pr, body) {
      return send(
        http,
        HEADERS,
        "POST",
        `${repoApi(account, pr.repo.path)}/issues/${pr.number}/comments`,
        { body },
      );
    },
    markRead: async (account, http, threads) =>
      sendEach(
        http,
        HEADERS,
        "PATCH",
        threads.map((id) => `${account.api}/notifications/threads/${id}?to-status=read`),
      ),
    // Every job is external: the UI never offers these.
    retry: async () => err(UNCONTROLLED),
    cancel: async () => err(UNCONTROLLED),
    play: async () => err(UNCONTROLLED),
    pullRef: (number) => `refs/pull/${number}/head`,
  };
}

const UNCONTROLLED: ForgeError = {
  kind: "http",
  status: 501,
  message: "Forgejo CI is run from its web page",
};

const toComment = (comment: z.infer<typeof CommentSchema>): Comment => ({
  author: comment.user?.login ?? "ghost",
  body: comment.body,
  createdAt: comment.created_at,
  url: comment.html_url,
});

/** `Map.groupBy` is ES2024. */
function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, [T, ...T[]]> {
  const groups = new Map<string, [T, ...T[]]>();
  for (const item of items) {
    const at = key(item);
    const group = groups.get(at);
    if (group === undefined) groups.set(at, [item]);
    else group.push(item);
  }
  return groups;
}

/** The line a comment is on now, else the one it was made on; 0 when neither is known. */
const lineOf = (comment: ReviewComment): number =>
  comment.position === 0 ? comment.original_position : comment.position;

/** Line comments, one thread per line; resolving any comment resolves its line. */
function toThreads(comments: readonly ReviewComment[]): Discussion[] {
  const lines = groupBy(
    sorted([...comments], (a, b) => byTime(a.created_at, b.created_at)),
    (comment) => `${comment.path}\0${lineOf(comment)}`,
  );
  return [...lines.values()].map((thread): Discussion => {
    const [first, ...rest] = thread;
    const line = lineOf(first);
    return {
      kind: "thread",
      id: `thread:${first.id}`,
      path: first.path,
      line: line === 0 ? null : line,
      resolved: thread.some((comment) => comment.resolver !== null),
      comments: [toComment(first), ...rest.map(toComment)],
    };
  });
}

/** Statuses as jobs, grouped by workflow when the context reads `workflow / job`. */
function toJobs(combined: Combined, fallbackUrl: string): Job[] {
  return (combined.statuses ?? []).map((status) => {
    const cut = status.context.indexOf(" / ");
    return {
      id: `status:${status.context}`,
      name: cut === -1 ? status.context : status.context.slice(cut + 3),
      group: cut === -1 ? null : status.context.slice(0, cut),
      state: STATUS[status.status] ?? "neutral",
      url: status.target_url === null || status.target_url === "" ? fallbackUrl : status.target_url,
      control: { kind: "external" },
      time: null,
    };
  });
}

export const forgejo = createForgejo(Date.now);
