import { z } from "zod";

export const FORGE_KINDS = ["github", "gitlab", "forgejo"] as const;
export type ForgeKind = (typeof FORGE_KINDS)[number];

export const AccountIdSchema = z
  .string()
  .regex(/^[a-z0-9-]+$/, "use lowercase letters, digits and -")
  .brand<"AccountId">();
export type AccountId = z.infer<typeof AccountIdSchema>;

/** `account:path!number`, made by `prKey` or parsed from shared state. */
export const PrKeySchema = z
  .string()
  .regex(/^[a-z0-9-]+:[^!]+![1-9][0-9]*$/)
  .brand<"PrKey">();
export type PrKey = z.infer<typeof PrKeySchema>;

/** In the order the mod offers them. */
export const MERGE_METHODS = ["merge", "squash", "rebase"] as const;
export type MergeMethod = (typeof MERGE_METHODS)[number];

/** A repo on a forge. Both parts are lowercase; `path` may hold subgroups. */
export interface RepoRef {
  /** `host`, or `host:port` for an https remote on a non-default port. */
  readonly host: string;
  readonly path: string;
}

/** The key of a repo in maps and in shared state: `host/path`. */
export const repoKey = (repo: RepoRef): string => `${repo.host}/${repo.path}`;

/** A PR whose head branch is in its own repo: not a fork's, live or deleted. */
export const sameRepoHead = (pr: Pick<PullRequest, "head" | "repo">): boolean =>
  pr.head.repo !== null && repoKey(pr.head.repo) === repoKey(pr.repo);

/** A branch of a repo. */
export interface BranchRef {
  readonly repo: RepoRef;
  /** Case-sensitive, like git's. */
  readonly branch: string;
}

/** The key of a branch in maps: `host/path@branch`. */
export const branchKey = (ref: BranchRef): string => `${repoKey(ref.repo)}@${ref.branch}`;

/** The only way to make a `PrKey`. */
export const prKey = (account: AccountId, repo: RepoRef, number: number): PrKey =>
  PrKeySchema.parse(`${account}:${repo.path}!${number}`);

export interface Account {
  readonly id: AccountId;
  readonly forge: ForgeKind;
  readonly host: string;
  /** The API base URL, without a trailing slash. */
  readonly api: string;
  readonly tokenCommand: readonly [string, ...string[]];
  /** ssh host aliases (`~/.ssh/config`) that stand for `host` in remotes. */
  readonly sshAliases: readonly string[];
  /** Globs on the repo path that pick this account; empty means no preference. */
  readonly repos: readonly string[];
}

export const CI_STATES = [
  "queued",
  "running",
  "success",
  "failure",
  "canceled",
  "skipped",
  "manual",
  "neutral",
] as const;
export type CiState = (typeof CI_STATES)[number];

/** Lower wins the rollup: one failed job makes the whole CI failed. */
const CI_RANK = {
  failure: 0,
  canceled: 1,
  running: 2,
  queued: 3,
  manual: 4,
  success: 5,
  neutral: 6,
  skipped: 7,
} as const satisfies Record<CiState, number>;

/** A head commit's CI, rolled up. Its jobs come with the PR's detail. */
export type Ci =
  | { readonly kind: "none" }
  | { readonly kind: "known"; readonly state: CiState; readonly url: string };

/** The state of `ci`, `null` when it has none. */
export const ciState = (ci: Ci): CiState | null => (ci.kind === "known" ? ci.state : null);

export const REVIEWS = ["approved", "changes_requested", "required", "none"] as const;
export type Review = (typeof REVIEWS)[number];
export type Mergeable = "clean" | "conflicts" | "blocked" | "behind" | "unknown";
/** How you are involved in a PR, in display order. */
export const ROLES = ["author", "reviewer", "assignee", "mentioned"] as const;
export type Role = (typeof ROLES)[number];

export interface PullRequest {
  readonly key: PrKey;
  readonly account: AccountId;
  /** The forge's own id (a GraphQL node id on GitHub). */
  readonly id: string;
  readonly number: number;
  /** The forge it lives on, which writes its number (`numberLabel`). */
  readonly forge: ForgeKind;
  readonly title: string;
  readonly url: string;
  readonly author: string;
  readonly draft: boolean;
  readonly repo: RepoRef;
  /** `repo` is null when the PR came from a fork that was deleted since. */
  readonly head: { readonly repo: RepoRef | null; readonly branch: string; readonly sha: string };
  readonly base: string;
  readonly review: Review;
  readonly mergeable: Mergeable;
  readonly ci: Ci;
  /** How you are involved, in `ROLES` order. */
  readonly roles: readonly Role[];
  /** What the repo allows. */
  readonly mergeMethods: readonly MergeMethod[];
  /** The forge merges it by itself once nothing blocks it. */
  readonly autoMerge: boolean;
  /** `null` where the forge does not say. */
  readonly size: DiffSize | null;
  /** ISO 8601. */
  readonly updatedAt: string;
  /** Unread inbox items about it. */
  readonly unread: number;
}

/** Enough of a PR to ask its forge about it, and to name it. */
export type PrRef = Pick<PullRequest, "key" | "id" | "number" | "forge" | "repo" | "title">;

/** `pr`'s `PrRef` alone, to keep without the rest. */
export const prRef = ({ key, id, number, forge, repo, title }: PrRef): PrRef => ({
  key,
  id,
  number,
  forge,
  repo,
  title,
});

/** The number as its forge writes it: `#12`, or `!12` on GitLab. */
export const numberLabel = (pr: Pick<PullRequest, "forge" | "number">): string =>
  `${pr.forge === "gitlab" ? "!" : "#"}${pr.number}`;

export type Subject =
  | { readonly kind: "pr"; readonly key: PrKey; readonly url: string }
  | { readonly kind: "other"; readonly url: string };

export interface InboxItem {
  readonly id: string;
  readonly account: AccountId;
  readonly title: string;
  /** The forge's word for why it is here: `review_requested`, `mention`, ... */
  readonly reason: string;
  readonly repo: RepoRef;
  readonly subject: Subject;
  /** ISO 8601. */
  readonly updatedAt: string;
}

/** `token_command` gave no token. `exit` is `null` when it did not run or timed out. */
export interface AuthCommandError {
  readonly kind: "auth_command";
  readonly exit: number | null;
  /** Redacted. */
  readonly stderr: string;
}

export type ForgeError =
  /** The forge rejected the token. */
  | { readonly kind: "auth" }
  | AuthCommandError
  | { readonly kind: "rate_limited" }
  | { readonly kind: "network"; readonly message: string }
  | { readonly kind: "http"; readonly status: number; readonly message: string }
  /** The forge answered something we cannot parse. */
  | { readonly kind: "schema"; readonly message: string };

/** Why a write failed. */
export type WriteError =
  | ForgeError
  /** The PR's head moved since it was shown: the merge was refused. */
  | { readonly kind: "changed" }
  /** The merge went through; deleting its branch did not. */
  | { readonly kind: "branch_kept"; readonly error: ForgeError };

/** A branch's head commit CI. */
export interface BranchCi {
  readonly ref: BranchRef;
  /** The head commit's page. */
  readonly url: string;
  readonly ci: Ci;
}

/** How a job can be driven from the mod. */
export type JobControl =
  /**
   * A job of a run the forge drives (a GitHub Actions workflow run, a GitLab
   * pipeline): its log is readable, the job and the run rerunnable.
   */
  | {
      readonly kind: "run";
      readonly repo: RepoRef;
      readonly runId: number;
      readonly jobId: number;
      /** A manual job you may start: GitLab's play. */
      readonly playable: boolean;
    }
  /**
   * A job of a run that ran nothing itself: it starts another run, or is a
   * status another tool set. It has no log, and is not driven alone.
   */
  | { readonly kind: "logless"; readonly runId: number }
  /** A status or check from another CI: the browser only. */
  | { readonly kind: "external" };

/** When a job had a runner, in ISO 8601. */
export interface JobTime {
  readonly startedAt: string;
  /** `null` while it runs. */
  readonly endedAt: string | null;
}

/** One CI job of a head commit. */
export interface Job {
  /** Unique among the commit's jobs. */
  readonly id: string;
  readonly name: string;
  /** The workflow (GitHub Actions), the app of other checks, or `null` for a commit status. */
  readonly group: string | null;
  /** The part of its run it belongs to: a GitLab stage. `null` where the forge has none. */
  readonly stage: string | null;
  readonly state: CiState;
  readonly url: string;
  readonly control: JobControl;
  /** `null` until it starts, when it never did, or where the forge does not say. */
  readonly time: JobTime | null;
}

/** A job the forge lets the mod re-run and cancel. */
export type ControlledJob = Job & { readonly control: Extract<JobControl, { kind: "run" }> };

export const controlled = (job: Job): job is ControlledJob => job.control.kind === "run";

/** The run a job belongs to; `null` for another CI's. */
export const runIdOf = ({ control }: Job): number | null =>
  control.kind === "external" ? null : control.runId;

/** A workflow run: where it comes from, what its duration is judged by, and its state. */
export interface RunOrigin {
  /** The forge's id, which its jobs name as `runId`. */
  readonly id: number;
  /** The forge's id of its workflow, whose past runs it is compared with. */
  readonly workflowId: string;
  /** What started it: `pull_request`, `push`, `schedule`, ... */
  readonly event: string;
  /** ISO 8601. A re-run keeps the date of the first attempt. */
  readonly createdAt: string;
  /** Nobody re-ran it, or started a manual job of it: its dates are its run time. */
  readonly firstAttempt: boolean;
  /** As the forge says: only it knows which of the jobs left to start by hand are optional. */
  readonly state: CiState;
  readonly url: string;
}

/** A successful run of a workflow, on any commit. */
export interface PastRun {
  readonly event: string;
  /** From its creation to its end, the wait for a runner included, but none for someone. */
  readonly ms: number;
}

/** A workflow run on a head commit: what the Actions tab lists. */
export interface Run extends RunOrigin {
  /** The PR or branch whose head it ran on: a `PrKey`, or `host/path@branch`. */
  readonly head: string;
  readonly workflow: string;
  /** ISO 8601: when it ended, once it has. */
  readonly updatedAt: string;
}

/** A workflow's name, with its event when `names`, its head's, has that name twice. */
export const workflowLabel = (name: string, event: string, names: readonly string[]): string =>
  names.filter((other) => other === name).length > 1
    ? `${name} (${event.replaceAll("_", " ")})`
    : name;

/** Re-run a run's failed jobs, or one job. */
export type RetryScope = "failed" | "job";

export interface Comment {
  readonly author: string;
  /** Markdown. */
  readonly body: string;
  /** ISO 8601. */
  readonly createdAt: string;
  readonly url: string;
}

export type Verdict = "approved" | "changes_requested" | "commented" | "dismissed";

/** A PR's conversation, item by item. */
export type Discussion =
  | { readonly kind: "comment"; readonly id: string; readonly comment: Comment }
  /** A review's summary, when it has text. */
  | {
      readonly kind: "review";
      readonly id: string;
      readonly verdict: Verdict;
      readonly comment: Comment;
    }
  /** Comments on a line of the diff, the first one opening it. */
  | {
      readonly kind: "thread";
      readonly id: string;
      readonly path: string;
      readonly line: number | null;
      readonly resolved: boolean;
      readonly comments: readonly [Comment, ...Comment[]];
    };

/** When a discussion started: its first comment. */
export const openedAt = (item: Discussion): string =>
  item.kind === "thread" ? item.comments[0].createdAt : item.comment.createdAt;

/** How much a PR changes. */
export interface DiffSize {
  readonly additions: number;
  readonly deletions: number;
  readonly files: number;
}

/** What a PR's base branch asks before a merge, beside reviews. */
export interface MergeRules {
  /** The checks that must pass, by name; or the id of the run that must, whole. */
  readonly checks: number | readonly string[];
  /** Every thread must be resolved. */
  readonly threads: boolean;
}

/** What a forge may let you change on a PR, beside merging it; in button order. */
export const CHANGE_KINDS = [
  "auto_merge",
  "no_auto_merge",
  "update_branch",
  "ready",
  "draft",
] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];

export type PrChange =
  /** Have the forge merge it, with `method`, once nothing blocks it. */
  | { readonly kind: "auto_merge"; readonly method: MergeMethod }
  | { readonly kind: Exclude<ChangeKind, "auto_merge"> };

/** What the list does not carry: fetched for the selected row. */
export interface Detail {
  /** Markdown; `null` for a branch, which has none. */
  readonly body: string | null;
  /** Oldest first. */
  readonly discussions: readonly Discussion[];
  readonly jobs: readonly Job[];
  /** The runs the jobs belong to; empty where forge does not read them. */
  readonly runs: readonly RunOrigin[];
  /** `null` for a branch, or a forge that does not say. */
  readonly rules: MergeRules | null;
  /** What the forge lets you change now; empty for a branch, or where forge has none yet. */
  readonly changes: readonly ChangeKind[];
}

/** A job's log, or why to read it in the browser. */
export type LogResult =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "browser"; readonly url: string; readonly error: ForgeError | null };

/** Where a PR is now. */
export type PrState = "open" | "merged" | "closed";

/**
 * A listed PR whose parent in a stack was merged or closed since an earlier
 * listing: its branch still holds the parent's commits.
 */
export interface Restack {
  readonly child: PrKey;
  /** The child's head when its parent went: a new head means it was restacked. */
  readonly childSha: string;
  readonly parent: {
    readonly key: PrKey;
    readonly number: number;
    readonly forge: ForgeKind;
    readonly branch: string;
    /** Its head as last listed: where the child's own commits start. */
    readonly sha: string;
    /** Where it was merging into: where the child goes now. */
    readonly base: string;
    readonly state: Exclude<PrState, "open">;
  };
}

/** One account's answer to a poll. */
export interface Listing {
  /** Yours, and others' PRs found on a space's branch (with no role). */
  readonly prs: readonly PullRequest[];
  readonly inbox: readonly InboxItem[];
  /** The pipelines asked for; a branch the forge does not have is left out. */
  readonly branches: readonly BranchCi[];
  readonly restacks: readonly Restack[];
  /** Your PRs gone since last seen that the forge says were merged. */
  readonly merged: readonly PrRef[];
}

/** Orders CI states worst first, as the rollup ranks them. */
export const byCiRank = (a: CiState, b: CiState): number => CI_RANK[a] - CI_RANK[b];

/** Between what passed and what never will run. */
const UNSTARTED_RANK = CI_RANK.success + 0.5;
const jobRank = (state: CiState): number => (state === "manual" ? UNSTARTED_RANK : CI_RANK[state]);

/** Worst first, but the jobs nobody started after those that ran: most are optional. */
export const byJobRank = (a: CiState, b: CiState): number => jobRank(a) - jobRank(b);

/** The state CI shows for a set of jobs; `null` when there are none. */
export function rollupCi(states: Iterable<CiState>): CiState | null {
  let worst: CiState | null = null;
  for (const state of states) {
    if (worst === null || CI_RANK[state] < CI_RANK[worst]) worst = state;
  }
  return worst;
}
