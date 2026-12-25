import { branchKey } from "./model";
import type { Account, BranchCi, PullRequest } from "./model";
import { stackFacts } from "./stacks";
import type { StackFacts } from "./stacks";
import { shownValue } from "./store";
import type { AccountInput, Row } from "./view";

/** What a row stands for, as its account's listing has it. */
export type Subject =
  | { readonly kind: "pr"; readonly pr: PullRequest; readonly stack: StackFacts }
  /** A pipeline, or a space branch with no PR. */
  | { readonly kind: "branch"; readonly branch: BranchCi }
  | { readonly kind: "inbox" };

/** The selected row, found in its listing: what its detail fetches and its writes act on. */
export interface Target {
  /** The row's key: a `PrKey`, `host/path@branch`, or the inbox row's id. */
  readonly key: string;
  readonly account: Account;
  readonly subject: Subject;
  /** The unread notification threads about it. */
  readonly unread: readonly string[];
}

/** `row`'s target; `null` for a row its listing dropped. */
export function targetOf(accounts: readonly AccountInput[], row: Row): Target | null {
  for (const { account, state } of accounts) {
    const listing = shownValue(state);
    if (listing === null) continue;
    switch (row.kind) {
      case "inbox":
        if (account.id === row.account)
          return { key: row.id, account, subject: { kind: "inbox" }, unread: [row.thread] };
        break;
      case "pr":
      case "branch":
      case "ci": {
        // A PR's key and a branch's never look alike, and a CI row has one or the other.
        const pr = listing.prs.find((candidate) => candidate.key === row.key);
        if (pr !== undefined) {
          const unread = listing.inbox
            .filter((item) => item.subject.kind === "pr" && item.subject.key === row.key)
            .map((item) => item.id);
          const stack = stackFacts(listing, pr);
          return { key: row.key, account, subject: { kind: "pr", pr, stack }, unread };
        }
        const branch = listing.branches.find((candidate) => branchKey(candidate.ref) === row.key);
        if (branch !== undefined)
          return { key: row.key, account, subject: { kind: "branch", branch }, unread: [] };
        break;
      }
      default:
        row satisfies never;
        throw new Error("unknown row");
    }
  }
  return null;
}

/** The target's PR, if it is one. */
export const prOf = (target: Target | null): PullRequest | null =>
  target?.subject.kind === "pr" ? target.subject.pr : null;
