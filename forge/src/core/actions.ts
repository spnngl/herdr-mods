import { branchKey, controlled, repoKey } from "./model";
import type {
  Account,
  ControlledJob,
  Job,
  Listing,
  MergeMethod,
  PullRequest,
  RetryScope,
  WriteError,
} from "./model";
import type { Result } from "./result";
import type { State } from "./state";
import { describeError } from "./view";
import type { AccountInput, Row } from "./view";

/** A write the mod can send to a forge. */
export type Action =
  | {
      readonly kind: "merge";
      readonly pr: PullRequest;
      readonly method: MergeMethod;
      readonly deleteBranch: boolean;
    }
  | { readonly kind: "approve"; readonly pr: PullRequest }
  | { readonly kind: "comment"; readonly pr: PullRequest; readonly body: string }
  /** Notification threads, by the forge's id. */
  | { readonly kind: "read"; readonly threads: readonly string[] }
  | { readonly kind: "retry"; readonly job: ControlledJob; readonly scope: RetryScope }
  | { readonly kind: "cancel"; readonly job: ControlledJob };

/** How long an armed action waits for the second press. */
export const CONFIRM_MS = 4000;

/**
 * One copy's write. Only one runs at a time; `target` is the key of the row
 * it is for, so it shows only while that row is selected.
 */
export type ActionState =
  | { readonly kind: "idle" }
  | {
      readonly kind: "armed";
      readonly target: string;
      readonly action: Action;
      readonly until: number;
    }
  | { readonly kind: "running"; readonly target: string; readonly action: Action }
  | { readonly kind: "done"; readonly target: string; readonly action: Action }
  | {
      readonly kind: "failed";
      readonly target: string;
      readonly action: Action;
      readonly message: string;
    };

export const IDLE: ActionState = { kind: "idle" };

/** Equal for the same press: arming one action and pressing another arms that one. */
export function actionId(action: Action): string {
  switch (action.kind) {
    case "merge":
      return `merge:${action.method}:${action.deleteBranch}`;
    case "retry":
      return `retry:${action.scope}:${action.job.id}`;
    case "cancel":
      return `cancel:${action.job.id}`;
    case "approve":
    case "comment":
    case "read":
      return action.kind;
    default:
      action satisfies never;
      throw new Error("unknown action");
  }
}

/** Writes that are hard to take back ask for a second press. */
const confirms = (action: Action): boolean => action.kind !== "comment" && action.kind !== "read";

const armed = (state: ActionState, target: string, now: number): Action | null =>
  state.kind === "armed" && state.target === target && now < state.until ? state.action : null;

/**
 * A press of `action`: arms it, or runs it when it was armed or asks for no
 * confirmation. A running write takes no other press.
 */
export function press(
  state: ActionState,
  target: string,
  action: Action,
  now: number,
): ActionState {
  if (state.kind === "running") return state;
  const before = armed(state, target, now);
  if (!confirms(action) || (before !== null && actionId(before) === actionId(action)))
    return { kind: "running", target, action };
  return { kind: "armed", target, action, until: now + CONFIRM_MS };
}

/** Esc: forgets an armed action. */
export const disarm = (state: ActionState): ActionState => (state.kind === "armed" ? IDLE : state);

export function describeWriteError(error: WriteError): string {
  if (error.kind === "changed") return "PR changed, refresh";
  if (error.kind === "branch_kept")
    return `Merged, but the branch stays: ${describeError(error.error)}`;
  return describeError(error);
}

/** The answer to the running write. */
export function settle(state: ActionState, result: Result<void, WriteError>): ActionState {
  if (state.kind !== "running") return state;
  const { target, action } = state;
  return result.ok
    ? { kind: "done", target, action }
    : { kind: "failed", target, action, message: describeWriteError(result.error) };
}

/** The action armed for `target`, if any, for its button to ask. */
export const armedFor = (state: ActionState, target: string, now: number): string | null => {
  const action = armed(state, target, now);
  return action === null ? null : actionId(action);
};

const METHOD_VERB: Readonly<Record<MergeMethod, string>> = {
  merge: "Merge",
  squash: "Squash",
  rebase: "Rebase",
};

/** What a button shows: its name, or its question once armed. */
export function actionLabel(action: Action, asking: boolean): string {
  switch (action.kind) {
    case "merge": {
      const verb = METHOD_VERB[action.method];
      if (!asking) return verb;
      const into = `${verb} into ${action.pr.base}`;
      return action.deleteBranch ? `${into} and delete ${action.pr.head.branch}?` : `${into}?`;
    }
    case "approve":
      return asking ? `Approve #${action.pr.number}?` : "Approve";
    case "retry":
      if (action.scope === "failed") return asking ? "Re-run failed jobs?" : "Re-run failed";
      return asking ? `Re-run ${action.job.name}?` : "Re-run";
    case "cancel":
      return asking ? "Cancel the run?" : "Cancel run";
    case "comment":
      return "Comment";
    case "read":
      return "Mark read";
    default:
      action satisfies never;
      throw new Error("unknown action");
  }
}

const RUNNING: Readonly<Record<Action["kind"], string>> = {
  merge: "Merging…",
  approve: "Approving…",
  comment: "Sending…",
  read: "Marking read…",
  retry: "Re-running…",
  cancel: "Canceling…",
};

const DONE: Readonly<Record<Action["kind"], string>> = {
  merge: "Merged ✓",
  approve: "Approved ✓",
  comment: "Commented ✓",
  read: "Marked read ✓",
  retry: "Re-run started ✓",
  cancel: "Cancel sent ✓",
};

export interface ActionStatus {
  readonly tone: "prompt" | "busy" | "done" | "error";
  readonly text: string;
}

/** The line under the buttons for `target`'s row, if its write has something to say. */
export function actionStatus(state: ActionState, target: string, now: number): ActionStatus | null {
  if (state.kind === "idle" || state.target !== target) return null;
  switch (state.kind) {
    case "armed":
      return now < state.until
        ? { tone: "prompt", text: `${actionLabel(state.action, true)} Press again, or Esc.` }
        : null;
    case "running":
      return { tone: "busy", text: RUNNING[state.action.kind] };
    case "done":
      return { tone: "done", text: DONE[state.action.kind] };
    case "failed":
      return { tone: "error", text: state.message };
    default:
      state satisfies never;
      throw new Error("unknown action state");
  }
}

/** Who a row's writes go to, and what they act on. */
export interface ActionTarget {
  /** The row's key: a `PrKey`, `host/path@branch`, or the inbox row's id. */
  readonly key: string;
  readonly account: Account;
  /** `null` for a branch or an inbox item. */
  readonly pr: PullRequest | null;
  /** The unread notification threads about it. */
  readonly unread: readonly string[];
}

const shownListing = ({ state }: AccountInput): Listing | null =>
  state.status === "ok" ? state.value : state.status === "error" ? state.last : null;

/** `row`'s target; `null` for a row its listing dropped. */
export function actionTarget(accounts: readonly AccountInput[], row: Row): ActionTarget | null {
  for (const input of accounts) {
    const listing = shownListing(input);
    if (listing === null) continue;
    const { account } = input;
    switch (row.kind) {
      case "inbox":
        if (account.id === row.account)
          return { key: row.id, account, pr: null, unread: [row.thread] };
        break;
      case "pr": {
        const pr = listing.prs.find((candidate) => candidate.key === row.key);
        if (pr !== undefined) {
          const unread = listing.inbox
            .filter((item) => item.subject.kind === "pr" && item.subject.key === row.key)
            .map((item) => item.id);
          return { key: row.key, account, pr, unread };
        }
        break;
      }
      case "branch":
        if (listing.branches.some((branch) => branchKey(branch.ref) === row.key))
          return { key: row.key, account, pr: null, unread: [] };
        break;
      default:
        row satisfies never;
        throw new Error("unknown row");
    }
  }
  return null;
}

/** The merge a PR offers: its repo's methods, the last one used there first. */
export interface MergeOffer {
  readonly methods: readonly MergeMethod[];
  readonly method: MergeMethod;
  /** Its branch lives in its repo, not a fork, so the mod may delete it. */
  readonly canDeleteBranch: boolean;
}

/** The writes a target offers; jobs offer theirs through `jobActions`. */
export interface Offers {
  readonly merge: MergeOffer | null;
  /** Not on your own PR, which the forge refuses. */
  readonly approve: boolean;
  readonly comment: boolean;
  readonly read: boolean;
}

/** No row, or one its listing dropped: only "Open". */
const NO_OFFERS: Offers = { merge: null, approve: false, comment: false, read: false };

export function offers(target: ActionTarget | null, state: State): Offers {
  if (target === null) return NO_OFFERS;
  const { pr } = target;
  const read = target.unread.length > 0;
  if (pr === null) return { ...NO_OFFERS, read };
  const remembered = state.mergeMethods[repoKey(pr.repo)];
  const [first] = pr.mergeMethods;
  const method =
    remembered !== undefined && pr.mergeMethods.includes(remembered) ? remembered : first;
  return {
    merge:
      pr.draft || method === undefined
        ? null
        : {
            methods: pr.mergeMethods,
            method,
            canDeleteBranch: repoKey(pr.head.repo) === repoKey(pr.repo),
          },
    approve: !pr.roles.includes("author"),
    comment: true,
    read,
  };
}

/** Re-run and cancel for a job: re-run once it finished, cancel while it waits or runs. */
export function jobActions(job: Job): {
  readonly retry: Action | null;
  readonly cancel: Action | null;
} {
  if (!controlled(job)) return { retry: null, cancel: null };
  switch (job.state) {
    case "queued":
    case "running":
    case "manual":
      return { retry: null, cancel: { kind: "cancel", job } };
    case "failure":
    case "canceled":
      return { retry: { kind: "retry", job, scope: "failed" }, cancel: null };
    case "success":
    case "skipped":
    case "neutral":
      return { retry: { kind: "retry", job, scope: "job" }, cancel: null };
    default:
      job.state satisfies never;
      throw new Error("unknown CI state");
  }
}
