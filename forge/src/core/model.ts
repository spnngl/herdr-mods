import { z } from "zod";

export const FORGE_KINDS = ["github", "gitlab", "forgejo"] as const;
export type ForgeKind = (typeof FORGE_KINDS)[number];

export const AccountIdSchema = z
  .string()
  .regex(/^[a-z0-9-]+$/, "use lowercase letters, digits and -")
  .brand<"AccountId">();
export type AccountId = z.infer<typeof AccountIdSchema>;

/** `account:path!number`, made by `prKey` (step 2) or parsed from shared state. */
export const PrKeySchema = z
  .string()
  .regex(/^[a-z0-9-]+:[^!]+![1-9][0-9]*$/)
  .brand<"PrKey">();
export type PrKey = z.infer<typeof PrKeySchema>;

export type MergeMethod = "merge" | "squash" | "rebase";

/** A repo on a forge. Both parts are lowercase; `path` may hold subgroups. */
export interface RepoRef {
  /** `host`, or `host:port` for an https remote on a non-default port. */
  readonly host: string;
  readonly path: string;
}

/** The key of a repo in maps and in shared state: `host/path`. */
export const repoKey = (repo: RepoRef): string => `${repo.host}/${repo.path}`;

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

/** The state CI shows for a set of jobs; `null` when there are none. */
export function rollupCi(states: Iterable<CiState>): CiState | null {
  let worst: CiState | null = null;
  for (const state of states) {
    if (worst === null || CI_RANK[state] < CI_RANK[worst]) worst = state;
  }
  return worst;
}
