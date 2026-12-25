import type { Action, ActionError } from "../core/actions";
import { adapterFor } from "../core/forges/adapter";
import type { Account, MergeMethod, PrKey, RepoRef } from "../core/model";
import { err } from "../core/result";
import type { Result } from "../core/result";
import { toggleFold, withMergeMethod } from "../core/state";
import { sharedForge } from "./forge";
import { runHandoff } from "./handoff";
import { updateState } from "./state";

function rememberMergeMethod(repo: RepoRef, method: MergeMethod): void {
  updateState((state) => withMergeMethod(state, repo, method));
}

/** Folds or unfolds the stack whose bottom PR is `root`. */
export function foldStack(root: PrKey): void {
  updateState((state) => toggleFold(state, root));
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
    case "change":
      return adapter.change === null
        ? err({ kind: "local", message: `forge cannot do this on ${account.forge} yet` })
        : adapter.change(account, http, action.pr, action.change);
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
