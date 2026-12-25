import { repoKey } from "./model";
import type { Account, BranchRef, RepoRef } from "./model";
import type { Exec } from "./ports";
import { aliasHosts, parseRemote, sshHost } from "./remotes";
import { ok } from "./result";
import type { Result } from "./result";

/** A remote of a clone, from `git remote -v`. */
export interface GitRemote {
  readonly name: string;
  readonly url: string;
}

/** A branch of a remote, from a `refs/remotes/<remote>/<branch>` ref. */
export interface RemoteBranch {
  readonly remote: string;
  readonly branch: string;
}

/** What git says of a space's folder. */
export interface SpaceGit {
  /** The checkout's top folder, a worktree's own; `null` outside one. */
  readonly top: string | null;
  readonly remotes: readonly GitRemote[];
  /** The checked-out branch, or the one being rebased; `null` when HEAD is detached. */
  readonly head: { readonly branch: string; readonly upstream: RemoteBranch | null } | null;
  /** Each remote's default branch, from `refs/remotes/<remote>/HEAD`. */
  readonly defaults: readonly RemoteBranch[];
  /** ssh host → its `hostname`, from `ssh -G`, for hosts no account names. */
  readonly sshHosts: Readonly<Record<string, string>>;
}

/** A space's git, in forge terms. */
export interface SpaceRepos {
  /** Its remotes that point at a forge. */
  readonly remotes: readonly RepoRef[];
  /**
   * The checked-out branch: the branch it tracks on a forge remote, else its
   * local name with no `upstream`.
   */
  readonly branch: { readonly name: string; readonly upstream: RepoRef | null } | null;
  readonly defaults: readonly BranchRef[];
}

/** A folder that is no clone. */
export const NO_GIT: SpaceGit = {
  top: null,
  remotes: [],
  head: null,
  defaults: [],
  sshHosts: {},
};

/**
 * Arguments for `git -C <folder> …` that print its git folder, then its
 * checkout's top folder. A bare repo has only the first, and fails after it.
 */
export const DIRS_ARGS = ["rev-parse", "--absolute-git-dir", "--show-toplevel"] as const;

/** Arguments for `git -C <folder> …` that list what `parseRefs` reads. */
export const REFS_ARGS = [
  "for-each-ref",
  "--format=%(HEAD)%09%(refname)%09%(upstream)%09%(symref)",
  "refs/heads",
  "refs/remotes",
] as const;

/** The fetch URL of each remote, from `git remote -v`; a partial clone's ends in ` [<filter>]`. */
export function parseRemotes(text: string): GitRemote[] {
  const remotes = new Map<string, string>();
  for (const line of text.split("\n")) {
    const match = /^(\S+)\t(\S+) \(fetch\)(?: \[.*\])?$/.exec(line.trim());
    if (match === null) continue;
    const [, name = "", url = ""] = match;
    if (!remotes.has(name)) remotes.set(name, url);
  }
  return [...remotes].map(([name, url]) => ({ name, url }));
}

/** `refs/remotes/<remote>/<branch>`, split on the longest remote name that fits. */
function remoteBranch(ref: string, remotes: readonly string[]): RemoteBranch | null {
  const prefix = "refs/remotes/";
  if (!ref.startsWith(prefix)) return null;
  const rest = ref.slice(prefix.length);
  let best: RemoteBranch | null = null;
  for (const remote of remotes) {
    const branch = rest.slice(remote.length + 1);
    if (!rest.startsWith(`${remote}/`) || branch === "") continue;
    if (best === null || remote.length > best.remote.length) best = { remote, branch };
  }
  return best;
}

/**
 * The checked-out branch and each remote's default branch, from `REFS_ARGS`'
 * output. `rebasing` is the ref a rebase will put back: HEAD is detached
 * until then, so git marks no branch as current.
 */
export function parseRefs(
  text: string,
  remotes: readonly string[],
  rebasing: string | null = null,
): Pick<SpaceGit, "head" | "defaults"> {
  let head: SpaceGit["head"] = null;
  const defaults: RemoteBranch[] = [];
  for (const line of text.split("\n")) {
    const [current = "", ref = "", upstream = "", symref = ""] = line.split("\t");
    if ((current === "*" || ref === rebasing) && ref.startsWith("refs/heads/")) {
      head = {
        branch: ref.slice("refs/heads/".length),
        upstream: remoteBranch(upstream, remotes),
      };
    }
    const target = remoteBranch(symref, remotes);
    const self = remoteBranch(ref, remotes);
    if (target !== null && self?.branch === "HEAD" && self.remote === target.remote) {
      defaults.push(target);
    }
  }
  return { head, defaults };
}

/** The `hostname` line of `ssh -G <host>`. */
export function parseSshHostname(text: string): string | null {
  const match = /^hostname (\S+)$/m.exec(text);
  return match?.[1]?.toLowerCase() ?? null;
}

/** The ssh hosts of `remotes` that no account names: `ssh -G` may resolve them. */
export function unknownSshHosts(
  remotes: readonly GitRemote[],
  accounts: readonly Account[],
): string[] {
  const known = new Set([...accounts.map((a) => a.host), ...aliasHosts(accounts).keys()]);
  const hosts = remotes.flatMap((remote) => sshHost(remote.url) ?? []);
  return [...new Set(hosts)].filter((host) => !known.has(host));
}

/** `git` in forge terms. An account's `ssh_aliases` wins over `ssh -G`. */
export function spaceRepos(git: SpaceGit, accounts: readonly Account[]): SpaceRepos {
  const aliases = new Map([...Object.entries(git.sshHosts), ...aliasHosts(accounts)]);
  const repos = new Map<string, RepoRef>();
  for (const remote of git.remotes) {
    const repo = parseRemote(remote.url, aliases);
    if (repo !== null) repos.set(remote.name, repo);
  }
  const { head } = git;
  const tracked = head?.upstream ?? null;
  const upstream = tracked === null ? undefined : repos.get(tracked.remote);
  return {
    remotes: [...new Map([...repos.values()].map((repo) => [repoKey(repo), repo])).values()],
    branch:
      head === null
        ? null
        : upstream === undefined || tracked === null
          ? { name: head.branch, upstream: null }
          : { name: tracked.branch, upstream },
    defaults: git.defaults.flatMap(({ remote, branch }) => {
      const repo = repos.get(remote);
      return repo === undefined ? [] : [{ repo, branch }];
    }),
  };
}

/** Per git or ssh run: a space's folder can sit on a slow disk or a remote machine. */
const RUN_TIMEOUT = 5000;

/** Where a space's terminals are: a folder on a machine (`null`: this one). */
export interface SpaceFolder {
  readonly folder: string;
  readonly machine: string | null;
}

/**
 * Reads what git says of space folders. `ssh -G` answers are kept for the
 * reader's life: they change with `~/.ssh/config`, which seldom does.
 */
export function createGitReader(
  exec: Exec,
): (space: SpaceFolder, accounts: readonly Account[]) => Promise<Result<SpaceGit, string>> {
  const hostnames = new Map<string, Promise<string | null>>();

  const resolve = (on: string | null, host: string): Promise<string | null> => {
    const key = `${on ?? ""}\0${host}`;
    let found = hostnames.get(key);
    if (found === undefined) {
      found = exec("ssh", ["-G", host], { on, timeout: RUN_TIMEOUT }).then((run) => {
        const name = run.ok && run.value.code === 0 ? parseSshHostname(run.value.stdout) : null;
        // A failure (a machine unreachable for now, say) is asked again next time.
        if (name === null) hostnames.delete(key);
        return name;
      });
      hostnames.set(key, found);
    }
    return found;
  };

  /** The ref a rebase in `gitDir` will put back; git has no command that names it. */
  const rebasedRef = async (on: string | null, gitDir: string): Promise<string | null> => {
    const files = ["rebase-merge", "rebase-apply"].map((dir) => `${gitDir}/${dir}/head-name`);
    // At most one is there: `cat` prints it, and fails for the other.
    const run = await exec("cat", files, { on, timeout: RUN_TIMEOUT });
    return run.ok ? run.value.stdout.trim() : null;
  };

  return async ({ folder, machine: on }, accounts) => {
    const git = (args: readonly string[]) =>
      exec("git", ["-C", folder, ...args], { on, timeout: RUN_TIMEOUT });
    const [remotesRun, refsRun, dirsRun] = await Promise.all([
      git(["remote", "-v"]),
      git(REFS_ARGS),
      git(DIRS_ARGS),
    ]);
    if (!remotesRun.ok) return remotesRun;
    if (!refsRun.ok) return refsRun;
    if (!dirsRun.ok) return dirsRun;
    // Not a clone: git says so with a non-zero exit.
    if (remotesRun.value.code !== 0) return ok(NO_GIT);
    const remotes = parseRemotes(remotesRun.value.stdout);
    const names = remotes.map((remote) => remote.name);
    const refsText = refsRun.value.code === 0 ? refsRun.value.stdout : "";
    const [gitDir = "", top = ""] = dirsRun.value.stdout.split("\n");
    let refs = parseRefs(refsText, names);
    if (refs.head === null && gitDir !== "")
      refs = parseRefs(refsText, names, await rebasedRef(on, gitDir));
    const hosts = unknownSshHosts(remotes, accounts);
    const resolved = await Promise.all(hosts.map((host) => resolve(on, host)));
    const sshHosts: Record<string, string> = {};
    for (const [i, host] of hosts.entries()) {
      const name = resolved[i];
      if (name !== null && name !== undefined && name !== host) sshHosts[host] = name;
    }
    return ok({ top: top === "" ? null : top, remotes, ...refs, sshHosts });
  };
}
