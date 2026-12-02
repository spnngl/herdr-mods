import type { Account, RepoRef } from "./model";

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
