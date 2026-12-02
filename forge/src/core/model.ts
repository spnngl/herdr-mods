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

export type CiState =
  | "queued"
  | "running"
  | "success"
  | "failure"
  | "canceled"
  | "skipped"
  | "manual"
  | "neutral";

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

export type Review = "approved" | "changes_requested" | "required" | "none";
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
  readonly title: string;
  readonly url: string;
  readonly author: string;
  readonly draft: boolean;
  readonly repo: RepoRef;
  readonly head: { readonly repo: RepoRef; readonly branch: string; readonly sha: string };
  readonly base: string;
  readonly review: Review;
  readonly mergeable: Mergeable;
  readonly ci: Ci;
  /** How you are involved, in `ROLES` order. */
  readonly roles: readonly Role[];
  /** What the repo allows. */
  readonly mergeMethods: readonly MergeMethod[];
  /** ISO 8601. */
  readonly updatedAt: string;
  /** Unread inbox items about it. */
  readonly unread: number;
}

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

export interface Listing {
  readonly prs: readonly PullRequest[];
  readonly inbox: readonly InboxItem[];
  /** When it was fetched, in ms since the epoch. */
  readonly at: number;
}

/** The state CI shows for a set of jobs; `null` when there are none. */
export function rollupCi(states: Iterable<CiState>): CiState | null {
  let worst: CiState | null = null;
  for (const state of states) {
    if (worst === null || CI_RANK[state] < CI_RANK[worst]) worst = state;
  }
  return worst;
}
