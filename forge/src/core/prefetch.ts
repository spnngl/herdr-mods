import { branchSource, detailSource, prSource } from "./detail";
import type { DetailSource } from "./detail";
import { branchKey, controlled } from "./model";
import type { Account, Detail, Job, Listing, PullRequest } from "./model";
import { byTime, sorted } from "./sorted";
import { targetOf } from "./target";
import { actionable } from "./view";
import type { AccountInput, Row } from "./view";

/** Details each account fetches before they are opened. */
export const PREFETCH_PER_ACCOUNT = 15;
/** Rows above and below the selection whose details are fetched ahead. */
export const NEARBY = 2;
/** Failing job logs read ahead per PR of yours. */
export const PREFETCH_LOGS = 3;

const wanted = (pr: PullRequest): boolean => actionable(pr) || pr.roles.includes("assignee");

/**
 * The details worth having before they are opened: PRs that wait on you, or
 * are assigned to you, the most recently updated first.
 */
export const prefetchSources = (account: Account, listing: Listing): DetailSource[] =>
  sorted(
    listing.prs.filter((pr) => wanted(pr)),
    (a, b) => byTime(b.updatedAt, a.updatedAt),
  )
    .slice(0, PREFETCH_PER_ACCOUNT)
    .map((pr) => prSource(account, pr));

/**
 * The details cached under `keys` of PRs and branches `listing` still lists:
 * kept after a restart.
 */
export const cachedSources = (
  account: Account,
  listing: Listing,
  keys: ReadonlySet<string>,
): DetailSource[] => [
  ...listing.prs.filter((pr) => keys.has(pr.key)).map((pr) => prSource(account, pr)),
  ...listing.branches
    .filter((branch) => keys.has(branchKey(branch.ref)))
    .map((branch) => branchSource(account, branch)),
];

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
