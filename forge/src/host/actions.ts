import { setShared, shared } from "herdr";
import type { Action, ActionError } from "../core/actions";
import { adapterFor } from "../core/forges/adapter";
import type { Account, MergeMethod, PrKey, RepoRef } from "../core/model";
import type { Result } from "../core/result";
import { STATE_KEY, parseState, toggleFold, withMergeMethod } from "../core/state";
import type { State } from "../core/state";
import { sharedForge } from "./forge";
import { runHandoff } from "./handoff";

export const readState = (): State => parseState(shared(STATE_KEY));

/** Writes only on a change: `setShared` re-renders every mod. */
function rememberMergeMethod(repo: RepoRef, method: MergeMethod): void {
  const before = readState();
  const after = withMergeMethod(before, repo, method);
  if (after !== before) setShared(STATE_KEY, after);
}

/** Folds or unfolds the stack whose bottom PR is `root`. */
export function foldStack(root: PrKey): void {
  setShared(STATE_KEY, toggleFold(readState(), root));
}

/** Runs `action` as `account`. A merge that went through is remembered by its method. */
export async function runAction(
  account: Account,
  action: Action,
): Promise<Result<void, ActionError>> {
  const adapter = adapterFor(account.forge);
  const http = sharedForge().http(account);
  switch (action.kind) {
    case "merge": {
      const { pr, method, deleteBranch } = action;
      const merged = await adapter.merge(account, http, pr, method, deleteBranch);
      if (merged.ok || merged.error.kind === "branch_kept") rememberMergeMethod(pr.repo, method);
      return merged;
    }
    case "approve":
      return adapter.approve(account, http, action.pr);
    case "comment":
      return adapter.comment(account, http, action.pr, action.body);
    case "read":
      return adapter.markRead(account, http, action.threads);
    case "retry":
      return adapter.retry(account, http, action.job, action.scope);
    case "cancel":
      return adapter.cancel(account, http, action.job);
    case "play":
      return adapter.play(account, http, action.job);
    case "handoff":
      return runHandoff(account, action);
    default:
      action satisfies never;
      throw new Error("unknown action");
  }
}
