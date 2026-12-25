import type {
  PrRef,
  Account,
  BranchCi,
  BranchRef,
  ControlledJob,
  Detail,
  ForgeError,
  ForgeKind,
  InboxItem,
  Job,
  LogResult,
  MergeMethod,
  PrKey,
  PrState,
  PastRun,
  PrChange,
  PullRequest,
  RetryScope,
  Role,
  Run,
  WriteError,
} from "../model";
import type { Http, LogPorts } from "../ports";
import type { Result } from "../result";
import { forgejo } from "./forgejo";
import { github } from "./github";
import { gitlab } from "./gitlab";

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
  /** Where each PR is now; one the forge no longer has is left out. */
  states(
    account: Account,
    http: Http,
    prs: readonly PrRef[],
  ): Promise<Result<ReadonlyMap<PrKey, PrState>, ForgeError>>;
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
  /**
   * The workflow runs on the head of each PR, then of each branch; one the
   * forge no longer has is left out. `null` where forge does not read them yet.
   */
  readonly runs:
    | ((
        account: Account,
        http: Http,
        prs: readonly PullRequest[],
        refs: readonly BranchRef[],
      ) => Promise<Result<readonly Run[], ForgeError>>)
    | null;
  /**
   * How long the latest successful runs of a workflow took, first attempts
   * only. `null` where forge does not read them yet.
   */
  readonly pastRuns:
    | ((
        account: Account,
        http: Http,
        workflowId: string,
      ) => Promise<Result<readonly PastRun[], ForgeError>>)
    | null;
  /** A job's log, or the browser with why not. Only for a job the forge controls. */
  log(account: Account, ports: LogPorts, job: Job): Promise<LogResult>;
  /**
   * Merges at the head the mod saw: a moved head fails with `changed`. Then
   * deletes the head branch when asked; one already gone counts as deleted.
   */
  merge(
    account: Account,
    http: Http,
    pr: PullRequest,
    method: MergeMethod,
    deleteBranch: boolean,
  ): Promise<Result<void, WriteError>>;
  /** Approves the head the mod saw. */
  approve(account: Account, http: Http, pr: PullRequest): Promise<Result<void, ForgeError>>;
  comment(
    account: Account,
    http: Http,
    pr: PullRequest,
    body: string,
  ): Promise<Result<void, ForgeError>>;
  /** Sends a change the PR's detail offers. `null` where forge has none yet. */
  readonly change:
    | ((
        account: Account,
        http: Http,
        pr: PullRequest,
        change: PrChange,
      ) => Promise<Result<void, ForgeError>>)
    | null;
  /** Marks notification threads read, all at once; fails with the first error. */
  markRead(
    account: Account,
    http: Http,
    threads: readonly string[],
  ): Promise<Result<void, ForgeError>>;
  retry(
    account: Account,
    http: Http,
    job: ControlledJob,
    scope: RetryScope,
  ): Promise<Result<void, ForgeError>>;
  /** Cancels the job's whole run. */
  cancel(account: Account, http: Http, job: ControlledJob): Promise<Result<void, ForgeError>>;
  /** Starts a manual job; only asked of a job marked `playable`. */
  play(account: Account, http: Http, job: ControlledJob): Promise<Result<void, ForgeError>>;
  /** The ref a clone of the PR's repo fetches its head from, for a PR from a fork. */
  pullRef(number: number): string;
}

const ADAPTERS: Readonly<Record<ForgeKind, Adapter>> = { github, gitlab, forgejo };

export const adapterFor = (forge: ForgeKind): Adapter => ADAPTERS[forge];
