import type { SpaceRepos } from "./git";
import { repoKey } from "./model";
import type { Account, BranchRef, PullRequest, RepoRef } from "./model";

/** `*` matches within one path segment, `**` across segments. */
function globToRegExp(glob: string): RegExp {
  const source = glob
    .toLowerCase()
    .split("**")
    .map((part) =>
      part
        .split("*")
        .map((literal) => literal.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join("[^/]*"),
    )
    .join(".*");
  return new RegExp(`^${source}$`);
}

/**
 * The account that owns a repo no PR names: the first account on its host
 * whose `repos` globs match its path, else the first account on its host.
 */
export function accountFor(repo: RepoRef, accounts: readonly Account[]): Account | null {
  const onHost = accounts.filter((a) => a.host === repo.host);
  const byGlob = onHost.find((a) => a.repos.some((glob) => globToRegExp(glob).test(repo.path)));
  return byGlob ?? onHost[0] ?? null;
}

const sameRepo = (a: RepoRef, b: RepoRef): boolean => repoKey(a) === repoKey(b);

/** A PR is checked out in a space: its head branch, from one of the space's remotes. */
export function onSpaceBranch(pr: Pick<PullRequest, "head">, space: SpaceRepos): boolean {
  const { repo, branch } = pr.head;
  return (
    repo !== null &&
    branch === space.branch?.name &&
    space.remotes.some((remote) => sameRepo(remote, repo))
  );
}

/** A space has `ref` checked out, tracking it. */
export const spaceTracks = (space: SpaceRepos, ref: BranchRef): boolean =>
  space.branch !== null &&
  space.branch.upstream !== null &&
  space.branch.name === ref.branch &&
  sameRepo(space.branch.upstream, ref.repo);
