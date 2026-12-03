import type { Config, Section } from "./config";
import type { Adapter } from "./forges/adapter";
import type { SpaceRepos } from "./git";
import { accountFor } from "./links";
import { ROLES, branchKey } from "./model";
import type {
  PrRef,
  Account,
  AccountId,
  BranchCi,
  BranchRef,
  ForgeError,
  Listing,
  PrKey,
  PrState,
  PullRequest,
  Role,
} from "./model";
import { orphans, pendingRestacks, restackOf } from "./stacks";
import type { Http } from "./ports";
import { ok } from "./result";
import type { Result } from "./result";

/** The role each PR section shows. */
export const SECTION_ROLES: Readonly<Partial<Record<Section, Role>>> = {
  review_requested: "reviewer",
  mine: "author",
  assigned: "assignee",
  mentioned: "mentioned",
};

/** What one account's poll fetches. Plain data: its JSON is the poll's signature. */
export interface AccountQuery {
  readonly roles: readonly Role[];
  readonly inbox: boolean;
  /** Branches checked out in spaces, on each forge remote: their open PRs. */
  readonly branchPrs: readonly BranchRef[];
  /** Branches whose head CI to show: spaces' upstreams, default branches, `watch`. */
  readonly branchCi: readonly BranchRef[];
}

/** The pipelines the Pipelines section shows: each space's default branches, then `watch`. */
export const pipelineRefs = (config: Config, spaces: readonly SpaceRepos[]): BranchRef[] =>
  uniqueRefs([...spaces.flatMap((space) => space.defaults), ...config.watch]);

function uniqueRefs(refs: readonly BranchRef[]): BranchRef[] {
  return [...new Map(refs.map((ref) => [branchKey(ref), ref])).values()];
}

/** Sorted, so that the same refs make the same signature. */
const sortedRefs = (refs: readonly BranchRef[]): BranchRef[] =>
  // oxlint-disable-next-line unicorn/no-array-sort -- uniqueRefs made a fresh array.
  uniqueRefs(refs).sort((a, b) => (branchKey(a) < branchKey(b) ? -1 : 1));

/** A space's branch on each forge remote, unless it is that remote's default branch. */
function spaceBranchRefs(space: SpaceRepos): BranchRef[] {
  const { branch } = space;
  if (branch === null) return [];
  const defaults = new Set(space.defaults.map(branchKey));
  return space.remotes
    .map((repo) => ({ repo, branch: branch.name }))
    .filter((ref) => !defaults.has(branchKey(ref)));
}

/** Each account's query: only what `config.sections` shows, for repos the account serves. */
export function accountQueries(
  config: Config,
  spaces: readonly SpaceRepos[],
): Map<AccountId, AccountQuery> {
  const { accounts, sections } = config;
  const roles = new Set(sections.flatMap((id) => SECTION_ROLES[id] ?? []));
  const thisSpace = sections.includes("this_space");
  const prRefs = thisSpace ? spaces.flatMap(spaceBranchRefs) : [];
  const ciRefs = [
    ...(thisSpace
      ? spaces.flatMap(({ branch }) =>
          branch === null || branch.upstream === null
            ? []
            : [{ repo: branch.upstream, branch: branch.name }],
        )
      : []),
    ...(sections.includes("pipelines") ? pipelineRefs(config, spaces) : []),
  ];
  const owned = (account: Account) => (ref: BranchRef) =>
    accountFor(ref.repo, accounts)?.id === account.id;
  return new Map(
    accounts.map((account) => [
      account.id,
      {
        roles: ROLES.filter((role) => roles.has(role)),
        inbox: sections.includes("inbox"),
        branchPrs: sortedRefs(prRefs.filter(owned(account))),
        branchCi: sortedRefs(ciRefs.filter(owned(account))),
      },
    ]),
  );
}

const none = <T>(): Promise<Result<readonly T[], ForgeError>> => Promise.resolve(ok([]));

/**
 * One account's listing: its PRs, then the PRs only a space's branch found,
 * each with its unread inbox items counted. The forge is asked once
 * whether PRs gone were merged: stack parents gone since `previous` (their
 * child needs a restack), and `mine`, your PRs last seen, kept across
 * restarts (reported in `merged`).
 */
export async function fetchListing(
  adapter: Adapter,
  account: Account,
  http: Http,
  query: AccountQuery,
  previous: Listing | null,
  mine: readonly PrRef[],
): Promise<Result<Listing, ForgeError>> {
  const [listed, onBranches, branches] = await Promise.all([
    adapter.list(account, http, query),
    query.branchPrs.length > 0
      ? adapter.branchPrs(account, http, query.branchPrs)
      : none<PullRequest>(),
    query.branchCi.length > 0 ? adapter.branchCi(account, http, query.branchCi) : none<BranchCi>(),
  ]);
  if (!listed.ok) return listed;
  if (!onBranches.ok) return onBranches;
  if (!branches.ok) return branches;
  const { prs, inbox } = listed.value;
  const unread = new Map<PrKey, number>();
  for (const item of inbox) {
    if (item.subject.kind === "pr")
      unread.set(item.subject.key, (unread.get(item.subject.key) ?? 0) + 1);
  }
  const byKey = new Map(prs.map((pr) => [pr.key, pr]));
  for (const pr of onBranches.value) if (!byKey.has(pr.key)) byKey.set(pr.key, pr);
  const now = [...byKey.values()].map((pr) => ({ ...pr, unread: unread.get(pr.key) ?? 0 }));

  const pending = pendingRestacks(previous?.restacks ?? [], now);
  const known = new Set(pending.map((restack) => restack.child));
  const orphaned = orphans(previous?.prs ?? [], now).filter(({ child }) => !known.has(child.key));
  const listedKeys = new Set(now.map((pr) => pr.key));
  const gone = mine.filter((pr) => !listedKeys.has(pr.key));
  const asked = new Map(
    [...orphaned.map(({ parent }) => parent), ...gone].map((pr) => [pr.key, pr]),
  );
  const states =
    asked.size > 0
      ? await adapter.states(account, http, [...asked.values()])
      : ok(new Map<PrKey, PrState>());
  if (!states.ok) return states;
  const found = orphaned.flatMap(
    (orphan) => restackOf(orphan, states.value.get(orphan.parent.key)) ?? [],
  );

  return ok({
    prs: now,
    inbox,
    branches: branches.value,
    restacks: [...pending, ...found],
    merged: gone.filter((pr) => states.value.get(pr.key) === "merged"),
  });
}
