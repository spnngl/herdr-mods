import type { CheckoutError, HandoffSubject } from "./checkout";
import { controlled, numberLabel, repoKey, sameRepoHead } from "./model";
import type {
  ChangeKind,
  ControlledJob,
  Detail,
  Job,
  MergeMethod,
  PrChange,
  PullRequest,
  RetryScope,
  WriteError,
} from "./model";
import { PROMPT_LABEL, promptKinds } from "./prompts";
import type { PromptKind } from "./prompts";
import type { Result } from "./result";
import type { State } from "./state";
import type { Target } from "./target";
import type { JobGroup } from "./detail";
import { pending } from "./stats";
import { NO_STACK } from "./stacks";
import type { StackFacts } from "./stacks";
import { describeError } from "./view";

/** A write the mod can send to a forge. */
export type Action =
  | {
      readonly kind: "merge";
      readonly pr: PullRequest;
      readonly method: MergeMethod;
      readonly deleteBranch: boolean;
      /** The open PR it is stacked on, as `#11`: its question names it. */
      readonly parent: string | null;
    }
  | { readonly kind: "approve"; readonly pr: PullRequest }
  | { readonly kind: "change"; readonly pr: PullRequest; readonly change: PrChange }
  | { readonly kind: "comment"; readonly pr: PullRequest; readonly body: string }
  /** Notification threads, by the forge's id. */
  | { readonly kind: "read"; readonly threads: readonly string[] }
  | { readonly kind: "retry"; readonly job: ControlledJob; readonly scope: RetryScope }
  | { readonly kind: "cancel"; readonly job: ControlledJob }
  | { readonly kind: "play"; readonly job: ControlledJob }
  /**
   * Checks the subject out in a worktree, and starts the agent on `prompt`
   * there. `detail` and `stack` are what the prompt quotes; `clone` is set
   * once asked to make a clone where none was found.
   */
  | {
      readonly kind: "handoff";
      readonly subject: HandoffSubject;
      readonly prompt: PromptKind | null;
      readonly detail: Detail | null;
      readonly stack: StackFacts;
      readonly clone: { readonly url: string; readonly dir: string } | null;
    };

/** Why an action failed: the forge refused, or the local checkout did. */
export type ActionError = WriteError | CheckoutError;

/** How long an armed action waits for the second press. */
export const CONFIRM_MS = 4000;

/**
 * How long a write may run before another press may start: past it, its
 * answer is taken as lost (a host call that never settles, or a step Herdr
 * stopped). A handoff may clone, for up to ten minutes.
 */
export const runsFor = (action: Action): number =>
  action.kind === "handoff" ? 11 * 60_000 : 2 * 60_000;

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
  | {
      readonly kind: "running";
      readonly target: string;
      readonly action: Action;
      readonly until: number;
    }
  | { readonly kind: "done"; readonly target: string; readonly action: Action }
  | {
      readonly kind: "failed";
      readonly target: string;
      readonly action: Action;
      readonly message: string;
    };

export const IDLE: ActionState = { kind: "idle" };

/** The `actionId` of a handoff: a checkout, or an agent on a prompt. */
export const handoffId = (prompt: PromptKind | null): string => `handoff:${prompt ?? "checkout"}`;

/** Equal for the same press: arming one action and pressing another arms that one. */
export function actionId(action: Action): string {
  switch (action.kind) {
    case "merge":
      return `merge:${action.method}:${action.deleteBranch}`;
    case "retry":
      return `retry:${action.scope}:${action.job.id}`;
    case "change":
      return `change:${action.change.kind}`;
    case "cancel":
    case "play":
      return `${action.kind}:${action.job.id}`;
    case "handoff":
      return handoffId(action.prompt);
    case "approve":
    case "comment":
    case "read":
      return action.kind;
    default:
      action satisfies never;
      throw new Error("unknown action");
  }
}

/** Writes that are hard to take back ask for a second press, and so does a clone. */
function confirms(action: Action): boolean {
  if (action.kind === "handoff") return action.clone !== null;
  return action.kind !== "comment" && action.kind !== "read";
}

const armed = (state: ActionState, target: string, now: number): Action | null =>
  state.kind === "armed" && state.target === target && now < state.until ? state.action : null;

/**
 * A press of `action`: runs the armed one when it is the same press, else
 * runs it when it asks for no confirmation, else arms it. A running write
 * takes no other press.
 */
export function press(
  state: ActionState,
  target: string,
  action: Action,
  now: number,
): ActionState {
  if (state.kind === "running" && now < state.until) return state;
  const before = armed(state, target, now);
  // The armed action may carry more than the press, such as a clone to make.
  if (before !== null && actionId(before) === actionId(action))
    return { kind: "running", target, action: before, until: now + runsFor(before) };
  if (!confirms(action)) return { kind: "running", target, action, until: now + runsFor(action) };
  return { kind: "armed", target, action, until: now + CONFIRM_MS };
}

/** Esc: forgets an armed action. */
export const disarm = (state: ActionState): ActionState => (state.kind === "armed" ? IDLE : state);

/** `state` without an arming that ran out: Esc and a second press must not reach it. */
export const unexpired = (state: ActionState, now: number): ActionState =>
  state.kind === "armed" && now >= state.until ? IDLE : state;

export function describeActionError(error: ActionError): string {
  switch (error.kind) {
    case "changed":
      return "PR changed, refresh";
    case "branch_kept":
      return `Merged, but the branch stays: ${describeError(error.error)}`;
    case "no_clone":
      return `No clone found in a space or at ${error.dir}`;
    case "local":
      return error.message;
    case "auth":
    case "auth_command":
    case "rate_limited":
    case "network":
    case "http":
    case "schema":
      return describeError(error);
    default:
      error satisfies never;
      throw new Error("unknown action error");
  }
}

/**
 * The answer to `ran`. A handoff that found no clone arms itself again, now
 * asking to make one. An answer to a write no longer running changes nothing.
 */
export function settle(
  state: ActionState,
  ran: Action,
  result: Result<void, ActionError>,
  now: number,
): ActionState {
  if (state.kind !== "running" || state.action !== ran) return state;
  const { target, action } = state;
  if (result.ok) return { kind: "done", target, action };
  const { error } = result;
  if (error.kind === "no_clone" && action.kind === "handoff" && action.clone === null) {
    const clone = { url: error.url, dir: error.dir };
    return { kind: "armed", target, action: { ...action, clone }, until: now + CONFIRM_MS };
  }
  return { kind: "failed", target, action, message: describeActionError(error) };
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

function changeLabel(pr: PullRequest, change: PrChange, asking: boolean): string {
  switch (change.kind) {
    case "auto_merge":
      return asking
        ? `${METHOD_VERB[change.method]} into ${pr.base} once nothing blocks it?`
        : "Merge when ready";
    case "no_auto_merge":
      return asking ? "Stop the auto-merge?" : "Stop auto-merge";
    case "update_branch":
      return asking ? `Merge ${pr.base} into ${pr.head.branch}?` : "Update branch";
    case "ready":
      return asking ? `Mark ${numberLabel(pr)} ready for review?` : "Mark ready";
    case "draft":
      return asking ? `Turn ${numberLabel(pr)} back into a draft?` : "Back to draft";
    default:
      change satisfies never;
      throw new Error("unknown change");
  }
}

/** What a button shows: its name, or its question once armed. */
export function actionLabel(action: Action, asking: boolean): string {
  switch (action.kind) {
    case "merge": {
      const verb = METHOD_VERB[action.method];
      if (!asking) return verb;
      const into = `${verb} into ${action.pr.base}`;
      const what = action.deleteBranch ? `${into} and delete ${action.pr.head.branch}` : into;
      return action.parent === null ? `${what}?` : `${what} while ${action.parent} is still open?`;
    }
    case "approve":
      return asking ? `Approve ${numberLabel(action.pr)}?` : "Approve";
    case "change":
      return changeLabel(action.pr, action.change, asking);
    case "retry":
      if (action.scope === "failed") return asking ? "Re-run failed jobs?" : "Re-run failed";
      return asking ? `Re-run ${action.job.name}?` : "Re-run";
    case "cancel":
      return asking ? "Cancel the run?" : "Cancel run";
    case "play":
      return asking ? `Start ${action.job.name}?` : "Start";
    case "comment":
      return "Comment";
    case "read":
      return "Mark read";
    case "handoff":
      if (asking && action.clone !== null)
        return `No clone found. Clone ${action.clone.url} into ${action.clone.dir}?`;
      return action.prompt === null ? "Check out" : PROMPT_LABEL[action.prompt];
    default:
      action satisfies never;
      throw new Error("unknown action");
  }
}

const RUNNING: Readonly<Record<Action["kind"], string>> = {
  merge: "Merging…",
  approve: "Approving…",
  change: "Changing…",
  comment: "Sending…",
  read: "Marking read…",
  retry: "Re-running…",
  cancel: "Canceling…",
  play: "Starting…",
  handoff: "Preparing…",
};

const CHANGED: Readonly<Record<ChangeKind, string>> = {
  auto_merge: "Merges when ready ✓",
  no_auto_merge: "Auto-merge stopped ✓",
  update_branch: "Update sent ✓",
  ready: "Ready for review ✓",
  draft: "Back to draft ✓",
};

const DONE: Readonly<Record<Exclude<Action["kind"], "change">, string>> = {
  merge: "Merged ✓",
  approve: "Approved ✓",
  comment: "Commented ✓",
  read: "Marked read ✓",
  retry: "Re-run started ✓",
  cancel: "Cancel sent ✓",
  play: "Started ✓",
  handoff: "Agent started ✓",
};

function doneText(action: Action): string {
  if (action.kind === "change") return CHANGED[action.change.kind];
  return action.kind === "handoff" && action.prompt === null ? "Checked out ✓" : DONE[action.kind];
}

export interface ActionStatus {
  readonly tone: "prompt" | "busy" | "done" | "error";
  readonly text: string;
}

/** The line under the buttons for `target`'s row, if its write has something to say. */
export function actionStatus(state: ActionState, target: string, now: number): ActionStatus | null {
  // A press on another row waits for the running write: say so there too.
  if (state.kind === "running" && state.target !== target && now < state.until)
    return { tone: "busy", text: "Another write is running…" };
  if (state.kind === "idle" || state.target !== target) return null;
  switch (state.kind) {
    case "armed":
      return now < state.until
        ? { tone: "prompt", text: `${actionLabel(state.action, true)} Press again, or Esc.` }
        : null;
    case "running":
      return { tone: "busy", text: RUNNING[state.action.kind] };
    case "done":
      return { tone: "done", text: doneText(state.action) };
    case "failed":
      return { tone: "error", text: state.message };
    default:
      state satisfies never;
      throw new Error("unknown action state");
  }
}

/** The merge a PR offers: its repo's methods, the last one used there first. */
export interface MergeOffer {
  readonly methods: readonly MergeMethod[];
  readonly method: MergeMethod;
  /** Its branch lives in its repo, not a fork, so the mod may delete it. */
  readonly canDeleteBranch: boolean;
  /** The open PR it is stacked on, as `#11`. */
  readonly parent: string | null;
}

/** The merge `offer` makes with `method`. */
export const mergeAction = (
  pr: PullRequest,
  offer: MergeOffer,
  method: MergeMethod,
  deleteBranch: boolean,
): Action => ({ kind: "merge", pr, method, deleteBranch, parent: offer.parent });

/** A checkout, and the prompts an agent can start on. */
export interface HandoffOffer {
  readonly subject: HandoffSubject;
  readonly stack: StackFacts;
  /** Empty when forge.json names no agent. */
  readonly prompts: readonly PromptKind[];
}

/** The writes a target offers; jobs offer theirs through `jobActions`. */
export interface Offers {
  readonly merge: MergeOffer | null;
  /** Not on your own PR, which the forge refuses. */
  readonly approve: boolean;
  /** What the detail says the forge lets you change, in button order. */
  readonly changes: readonly PrChange[];
  readonly comment: boolean;
  readonly read: boolean;
  readonly handoff: HandoffOffer | null;
}

/** No row, or one its listing dropped: only "Open". */
export const NO_OFFERS: Offers = {
  merge: null,
  approve: false,
  changes: [],
  comment: false,
  read: false,
  handoff: null,
};

/** What else `offers` reads: the shared state, the row's detail, and whether an agent is set. */
export interface OfferInput {
  readonly state: State;
  readonly detail: Detail | null;
  readonly agent: boolean;
}

const handoffOffer = (
  subject: HandoffSubject,
  stack: StackFacts,
  { detail, agent }: OfferInput,
): HandoffOffer => ({
  subject,
  stack,
  prompts: agent ? promptKinds(subject, detail, stack) : [],
});

export function offers(target: Target | null, input: OfferInput): Offers {
  if (target === null) return NO_OFFERS;
  const { subject } = target;
  const read = target.unread.length > 0;
  if (subject.kind === "branch")
    return {
      ...NO_OFFERS,
      handoff: handoffOffer({ kind: "branch", branch: subject.branch }, NO_STACK, input),
    };
  if (subject.kind === "inbox") return { ...NO_OFFERS, read };
  const { pr, stack } = subject;
  const remembered = input.state.mergeMethods[repoKey(pr.repo)];
  const [first] = pr.mergeMethods;
  const method =
    remembered !== undefined && pr.mergeMethods.includes(remembered) ? remembered : first;
  return {
    merge:
      // The forge would refuse it, two presses later.
      pr.draft || pr.mergeable === "conflicts" || method === undefined
        ? null
        : {
            methods: pr.mergeMethods,
            method,
            canDeleteBranch: sameRepoHead(pr),
            parent: stack.parent === null ? null : numberLabel(stack.parent),
          },
    approve: !pr.roles.includes("author"),
    changes: (input.detail?.changes ?? []).flatMap((kind): PrChange[] => {
      if (kind === "auto_merge") return method === undefined ? [] : [{ kind, method }];
      // The base does not merge into a branch it conflicts with.
      return kind === "update_branch" && pr.mergeable === "conflicts" ? [] : [{ kind }];
    }),
    comment: true,
    read,
    handoff: handoffOffer({ kind: "pr", pr }, stack, input),
  };
}

/** What a job's run allows. */
export interface JobActions {
  readonly retry: Action | null;
  readonly cancel: Action | null;
  readonly play: Action | null;
}

const NO_JOB_ACTIONS: JobActions = { retry: null, cancel: null, play: null };

/**
 * What a group of checks offers when it is a workflow run: cancel it while a
 * job is pending, for the forge re-runs nothing before the end; then re-run
 * what failed.
 */
export function runActions({ run, members }: Pick<JobGroup, "run" | "members">): JobActions {
  const own = run === null ? [] : members.filter(controlled);
  const unfinished = own.find(pending);
  if (unfinished !== undefined)
    return { ...NO_JOB_ACTIONS, cancel: { kind: "cancel", job: unfinished } };
  const failed = own.find(({ state }) => state === "failure" || state === "canceled");
  return failed === undefined
    ? NO_JOB_ACTIONS
    : { ...NO_JOB_ACTIONS, retry: { kind: "retry", job: failed, scope: "failed" } };
}

/** The job actions, in button order; each is also the command of its key. */
export const JOB_ORDER = [
  "play",
  "retry",
  "cancel",
] as const satisfies readonly (keyof JobActions)[];

/**
 * Re-run once it finished, cancel while it waits or runs, and start a manual
 * job the forge lets you play.
 */
export function jobActions(job: Job): JobActions {
  if (!controlled(job)) return NO_JOB_ACTIONS;
  switch (job.state) {
    case "queued":
    case "running":
      return { ...NO_JOB_ACTIONS, cancel: { kind: "cancel", job } };
    case "manual":
      return {
        ...NO_JOB_ACTIONS,
        cancel: { kind: "cancel", job },
        play: job.control.playable ? { kind: "play", job } : null,
      };
    case "failure":
    case "canceled":
      return { ...NO_JOB_ACTIONS, retry: { kind: "retry", job, scope: "failed" } };
    case "success":
    case "skipped":
    case "neutral":
      return { ...NO_JOB_ACTIONS, retry: { kind: "retry", job, scope: "job" } };
    default:
      job.state satisfies never;
      throw new Error("unknown CI state");
  }
}
