import { branchSource, detailSource, prSource } from "./detail";
import type { DetailSource } from "./detail";
import { ciState, controlled } from "./model";
import type { Account, Detail, Job, Listing, PullRequest } from "./model";
import { byTime, sorted } from "./sorted";
import { pending } from "./stats";
import { targetOf } from "./target";
import { actionable } from "./view";
import type { AccountInput, Row } from "./view";

/** Details each account fetches before they are opened. */
export const PREFETCH_PER_ACCOUNT = 60;
/** Rows above and below the selection whose details are fetched ahead. */
export const NEARBY = 2;
/** Failing job logs read ahead per PR of yours. */
export const PREFETCH_LOGS = 3;

const wanted = (pr: PullRequest): boolean => actionable(pr) || pr.roles.includes("assignee");

/**
 * The details to have before they are opened, in the order to fetch them: PRs
 * that wait on you or are assigned to you, the other PRs, then the branches.
 * The most recently updated PRs come first.
 */
export const prefetchSources = (account: Account, listing: Listing): DetailSource[] =>
  [
    ...sorted(
      [...listing.prs],
      (a, b) => Number(wanted(b)) - Number(wanted(a)) || byTime(b.updatedAt, a.updatedAt),
    ).map((pr) => prSource(account, pr)),
    ...listing.branches.map((branch) => branchSource(account, branch)),
  ].slice(0, PREFETCH_PER_ACCOUNT);

/** Whether `source`'s CI has yet to end: its jobs move without its signature changing. */
export function moving({ target }: DetailSource): boolean {
  const state = target.kind === "pr" ? ciState(target.pr.ci) : null;
  return state !== null && pending({ state });
}

/** The details of the rows up to `NEARBY` places from `selected`, nearest first. */
export function nearbySources(
  accounts: readonly AccountInput[],
  rows: readonly Row[],
  selected: Row | null,
): DetailSource[] {
  if (selected === null) return [];
  const index = rows.indexOf(selected);
  const found: DetailSource[] = [];
  for (let step = 1; step <= NEARBY; step += 1)
    for (const row of [rows[index + step], rows[index - step]]) {
      const target = row === undefined ? null : targetOf(accounts, row);
      const source = target === null ? null : detailSource(target);
      if (source !== null) found.push(source);
    }
  return found;
}

/**
 * The logs worth reading before they are opened: the failing jobs of your
 * PR, those the forge serves a log for.
 */
export function logsAhead(source: DetailSource, detail: Detail): Job[] {
  const { target } = source;
  if (target.kind !== "pr" || !target.pr.roles.includes("author")) return [];
  return detail.jobs
    .filter((job) => job.state === "failure" && controlled(job))
    .slice(0, PREFETCH_LOGS);
}
