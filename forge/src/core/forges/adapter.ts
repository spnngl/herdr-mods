import type {
  Account,
  BranchCi,
  BranchRef,
  Detail,
  ForgeError,
  ForgeKind,
  InboxItem,
  Job,
  LogResult,
  PullRequest,
  Role,
} from "../model";
import type { Http, LogPorts } from "../ports";
import type { Result } from "../result";
import { github } from "./github";

/** What a listing fetches: the searches by role, and the inbox or not. */
export interface ListQuery {
  readonly roles: readonly Role[];
  readonly inbox: boolean;
}

/** What each forge implements. Each method is one or more requests run at once. */
export interface Adapter {
  /** PRs come with the roles that found them and `unread: 0`. */
  list(
    account: Account,
    http: Http,
    query: ListQuery,
  ): Promise<
    Result<
      { readonly prs: readonly PullRequest[]; readonly inbox: readonly InboxItem[] },
      ForgeError
    >
  >;
  /**
   * Open PRs into each ref's repo whose head branch has the ref's name, from
   * any fork, with no roles. A repo that does not exist finds none.
   */
  branchPrs(
    account: Account,
    http: Http,
    refs: readonly BranchRef[],
  ): Promise<Result<readonly PullRequest[], ForgeError>>;
  /** The head commit CI of each ref; a repo or branch that does not exist is left out. */
  branchCi(
    account: Account,
    http: Http,
    refs: readonly BranchRef[],
  ): Promise<Result<readonly BranchCi[], ForgeError>>;
  /** The PR's description, conversation and head commit jobs. */
  detail(account: Account, http: Http, pr: PullRequest): Promise<Result<Detail, ForgeError>>;
  /** A branch's head commit jobs, with no body or discussion. */
  branchDetail(account: Account, http: Http, ref: BranchRef): Promise<Result<Detail, ForgeError>>;
  /** A job's log, or the browser with why not. Only for a job the forge controls. */
  log(account: Account, ports: LogPorts, job: Job): Promise<LogResult>;
}

/** `null` until M2. parseConfig refuses those forges, so nothing asks for them. */
const ADAPTERS: Readonly<Record<ForgeKind, Adapter | null>> = {
  github,
  gitlab: null,
  forgejo: null,
};

export function adapterFor(forge: ForgeKind): Adapter {
  const adapter = ADAPTERS[forge];
  if (adapter === null) throw new Error(`no ${forge} adapter before M2`);
  return adapter;
}
