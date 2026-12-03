import { repoKey, sameRepoHead } from "./model";
import type { Listing, PrKey, PrState, PullRequest, Restack } from "./model";
import { sorted } from "./sorted";

/** Where a PR sits in its stack. A PR on no other and with none on it is a stack of 1. */
export interface Place {
  /** The stack's bottom PR. */
  readonly root: PrKey;
  /** The PR it is stacked on; `null` for the root. */
  readonly parent: PrKey | null;
  /** 0 for the root, 1 for a PR on it, ... */
  readonly depth: number;
  /** Its rank in the stack, parents before children: 0 for the root. */
  readonly index: number;
  readonly size: number;
}

const byNumber = (a: PullRequest, b: PullRequest): number => a.number - b.number;

/** The places of one account's PRs into one repo. */
function forest(prs: readonly PullRequest[]): [PrKey, Place][] {
  const ordered = sorted([...prs], byNumber);
  // A fork's head branch is not in the repo: no PR of the repo can be based on it.
  const heads = new Map<string, PullRequest>();
  for (const pr of ordered) {
    if (sameRepoHead(pr) && !heads.has(pr.head.branch)) heads.set(pr.head.branch, pr);
  }
  const children = new Map<PrKey, PullRequest[]>();
  const roots: PullRequest[] = [];
  for (const pr of ordered) {
    const parent = heads.get(pr.base);
    if (parent === undefined) roots.push(pr);
    else {
      const siblings = children.get(parent.key);
      if (siblings === undefined) children.set(parent.key, [pr]);
      else siblings.push(pr);
    }
  }

  const visited = new Set<PrKey>();
  const places: [PrKey, Place][] = [];
  const walk = (root: PullRequest): void => {
    const order: { key: PrKey; parent: PrKey | null; depth: number }[] = [];
    const visit = (pr: PullRequest, parent: PrKey | null, depth: number): void => {
      if (visited.has(pr.key)) return;
      visited.add(pr.key);
      order.push({ key: pr.key, parent, depth });
      for (const child of children.get(pr.key) ?? []) visit(child, pr.key, depth + 1);
    };
    visit(root, null, 0);
    for (const [index, { key, parent, depth }] of order.entries()) {
      places.push([key, { root: root.key, parent, depth, index, size: order.length }]);
    }
  };
  // Roots first; what is left sits on a loop of bases, cut at its lowest number.
  for (const pr of [...roots, ...ordered]) walk(pr);
  return places;
}

/**
 * Each PR's place in its stack. A PR is stacked on another when both are
 * the same account's, into the same repo, and its base is the other's head
 * branch in that repo. A fork's PR can sit on a stack, but none sits on it:
 * its head branch is in the fork.
 */
export function stackPlaces(prs: readonly PullRequest[]): ReadonlyMap<PrKey, Place> {
  const known = placed.get(prs);
  if (known !== undefined) return known;
  const groups = new Map<string, PullRequest[]>();
  for (const pr of prs) {
    const group = `${pr.account}\0${repoKey(pr.repo)}`;
    const members = groups.get(group);
    if (members === undefined) groups.set(group, [pr]);
    else members.push(pr);
  }
  const places = new Map([...groups.values()].flatMap(forest));
  placed.set(prs, places);
  return places;
}

/** Listings are read many times per redraw and never change: place each once. */
const placed = new WeakMap<readonly PullRequest[], ReadonlyMap<PrKey, Place>>();

/** A child still listed whose parent left the listing since `before`. */
export interface Orphan {
  readonly child: PullRequest;
  /** As `before` listed it. */
  readonly parent: PullRequest;
  /**
   * Where the child goes now: the base of the lowest of its gone ancestors,
   * so a parent and grandparent merged together lead to the grandparent's base.
   */
  readonly base: string;
}

/** The PRs of `now` whose parent in `before` is no longer in `now`. */
export function orphans(before: readonly PullRequest[], now: readonly PullRequest[]): Orphan[] {
  const listed = new Map(now.map((pr) => [pr.key, pr]));
  const earlier = new Map(before.map((pr) => [pr.key, pr]));
  const places = stackPlaces(before);
  const above = (pr: PullRequest): PullRequest | undefined => {
    const key = places.get(pr.key)?.parent ?? null;
    return key === null ? undefined : earlier.get(key);
  };
  return [...places.keys()].flatMap((key) => {
    const child = listed.get(key);
    const was = earlier.get(key);
    const parent = was === undefined ? undefined : above(was);
    if (child === undefined || parent === undefined || listed.has(parent.key)) return [];
    let lowest = parent;
    for (let next = above(lowest); next !== undefined && !listed.has(next.key); next = above(next))
      lowest = next;
    return [{ child, parent, base: lowest.base }];
  });
}

/** `restacks` whose child is still listed at the head it had: not restacked yet. */
export function pendingRestacks(
  restacks: readonly Restack[],
  now: readonly PullRequest[],
): Restack[] {
  const heads = new Map(now.map((pr) => [pr.key, pr.head.sha]));
  return restacks.filter((restack) => heads.get(restack.child) === restack.childSha);
}

/** The restack an orphan needs, once the forge says its parent was merged or closed. */
export function restackOf(
  { child, parent, base }: Orphan,
  state: PrState | undefined,
): Restack | null {
  if (state === undefined || state === "open") return null;
  return {
    child: child.key,
    childSha: child.head.sha,
    parent: {
      key: parent.key,
      number: parent.number,
      forge: parent.forge,
      branch: parent.head.branch,
      sha: parent.head.sha,
      base,
      state,
    },
  };
}

/** What a PR's stack says about it. */
export interface StackFacts {
  /** The listed PR it sits on. */
  readonly parent: PullRequest | null;
  /** Its parent went since an earlier listing. */
  readonly restack: Restack | null;
  /** The PRs on it, in stack order: a rebase with `--update-refs` moves their branches too. */
  readonly above: readonly PullRequest[];
}

export const NO_STACK: StackFacts = { parent: null, restack: null, above: [] };

/** `pr`'s stack, from the listing it is in. */
export function stackFacts(listing: Listing, pr: PullRequest): StackFacts {
  const places = stackPlaces(listing.prs);
  const byKey = new Map(listing.prs.map((each) => [each.key, each]));
  const parentKey = places.get(pr.key)?.parent ?? null;
  const sitsOn = (key: PrKey): boolean => {
    for (let at = places.get(key)?.parent ?? null; at !== null; at = places.get(at)?.parent ?? null)
      if (at === pr.key) return true;
    return false;
  };
  const above = [...places].filter(([key]) => sitsOn(key)).flatMap(([key]) => byKey.get(key) ?? []);
  return {
    parent: parentKey === null ? null : (byKey.get(parentKey) ?? null),
    restack: listing.restacks.find((restack) => restack.child === pr.key) ?? null,
    above,
  };
}
