import type { SpaceFolder, SpaceGit } from "./git";
import { repoKey, sameRepoHead } from "./model";
import type { Account, BranchCi, PullRequest, RepoRef } from "./model";
import type { Exec } from "./ports";
import { aliasHosts, parseRemote } from "./remotes";
import { err, ok } from "./result";
import type { Result } from "./result";

/** What a handoff checks out: a PR's head, or a pipeline's branch. */
export type HandoffSubject =
  | { readonly kind: "pr"; readonly pr: PullRequest }
  | { readonly kind: "branch"; readonly branch: BranchCi };

/** How the local branch is made. */
export type BranchSource =
  /** A branch of the repo: tracked from its remote, under its own name. */
  | { readonly kind: "branch"; readonly branch: string }
  /** A fork's PR: the forge's pull ref, fetched into `pr/<N>`, never pushed. */
  | { readonly kind: "pull"; readonly ref: string; readonly branch: string };

/** Where the subject's code lives, and the local branch it lands on. */
export interface CheckoutPlan {
  readonly repo: RepoRef;
  readonly source: BranchSource;
}

export function checkoutPlan(
  subject: HandoffSubject,
  pullRef: (number: number) => string,
): CheckoutPlan {
  if (subject.kind === "branch") {
    const { ref } = subject.branch;
    return { repo: ref.repo, source: { kind: "branch", branch: ref.branch } };
  }
  const { pr } = subject;
  if (sameRepoHead(pr))
    return { repo: pr.repo, source: { kind: "branch", branch: pr.head.branch } };
  return {
    repo: pr.repo,
    source: { kind: "pull", ref: pullRef(pr.number), branch: `pr/${pr.number}` },
  };
}

/** The `clones` setting for `repo`: `{host}` (without a port) and `{path}` filled, `~` expanded. */
export function cloneDir(pattern: string, repo: RepoRef, home: string): string {
  const host = repo.host.replace(/:\d+$/, "");
  const dir = pattern.replaceAll("{host}", host).replaceAll("{path}", repo.path);
  return dir === "~" || dir.startsWith("~/") ? `${home}${dir.slice(1)}` : dir;
}

/** The ssh URL `git clone` gets. */
export const cloneUrl = (repo: RepoRef): string =>
  `git@${repo.host.replace(/:\d+$/, "")}:${repo.path}.git`;

/** The remote of `git` that points at `repo`; account aliases win over `ssh -G`. */
export function remoteFor(
  { remotes, sshHosts }: SpaceGit,
  accounts: readonly Account[],
  repo: RepoRef,
): string | null {
  const aliases = new Map([...Object.entries(sshHosts), ...aliasHosts(accounts)]);
  const want = repoKey(repo);
  const found = remotes.find((remote) => {
    const parsed = parseRemote(remote.url, aliases);
    return parsed !== null && repoKey(parsed) === want;
  });
  return found?.name ?? null;
}

/** The checked-out branch of each worktree, from `git worktree list --porcelain`. */
export function parseWorktrees(text: string): { readonly path: string; readonly branch: string }[] {
  const found: { path: string; branch: string }[] = [];
  let path: string | null = null;
  for (const line of text.split("\n")) {
    if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
    else if (line.startsWith("branch refs/heads/") && path !== null)
      found.push({ path, branch: line.slice("branch refs/heads/".length) });
    else if (line === "") path = null;
  }
  return found;
}

/** The main checkout of the repo whose git common dir is `common`. */
export const mainCheckout = (common: string): string =>
  common.endsWith("/.git") ? common.slice(0, -"/.git".length) : common;

/** Where a handoff lands. */
export type Landing =
  /** A worktree has the branch already: its folder is used as it is. */
  | { readonly kind: "existing"; readonly folder: string; readonly machine: string | null }
  /** The branch is ready in `main`, for Herdr's worktree dialog to check out. */
  | {
      readonly kind: "new";
      readonly main: string;
      readonly machine: string | null;
      readonly branch: string;
      /** The local branch has commits of its own: it was left as it is, not updated. */
      readonly kept: boolean;
    };

export type CheckoutError =
  /** No clone found: `git clone url dir` would make one, once asked. */
  | { readonly kind: "no_clone"; readonly url: string; readonly dir: string }
  | { readonly kind: "local"; readonly message: string };

export interface CheckoutRequest {
  readonly plan: CheckoutPlan;
  /** Space folders whose remotes include the repo, best first. */
  readonly candidates: readonly SpaceFolder[];
  /** `cloneDir` of the config: a clone on this machine, or where to make one. */
  readonly dir: string;
  /** Run `git clone` when no clone is found. */
  readonly clone: boolean;
}

export interface CheckoutPorts {
  readonly exec: Exec;
  readonly readGit: (
    space: SpaceFolder,
    accounts: readonly Account[],
  ) => Promise<Result<SpaceGit, string>>;
  readonly accounts: readonly Account[];
}

const GIT_TIMEOUT = 10_000;
const FETCH_TIMEOUT = 120_000;
const CLONE_TIMEOUT = 600_000;

/** A clone of the repo found by its remotes. */
interface Clone {
  readonly main: string;
  readonly machine: string | null;
  readonly remote: string;
}

/** `git <command> failed`, with the last line git wrote to stderr. */
function failed(command: string, stderr: string): string {
  const why = stderr.trim().split("\n").at(-1) ?? "";
  return `git ${command} failed${why === "" ? "" : `: ${why}`}`;
}

/** One git run: its stdout, or why it failed. */
async function git(
  exec: Exec,
  space: SpaceFolder,
  args: readonly string[],
  timeout = GIT_TIMEOUT,
): Promise<Result<string, string>> {
  const run = await exec("git", ["-C", space.folder, ...args], { on: space.machine, timeout });
  if (!run.ok) return run;
  if (run.value.code !== 0) {
    return err(failed(args[0] ?? "", run.value.stderr));
  }
  return ok(run.value.stdout.trim());
}

/** `folder`'s main checkout and its remote for `repo`, if it is a clone of it. */
async function cloneAt(
  ports: CheckoutPorts,
  space: SpaceFolder,
  repo: RepoRef,
): Promise<Clone | null> {
  const common = await git(ports.exec, space, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  if (!common.ok) return null;
  const main = mainCheckout(common.value);
  const read = await ports.readGit({ folder: main, machine: space.machine }, ports.accounts);
  if (!read.ok) return null;
  const remote = remoteFor(read.value, ports.accounts, repo);
  return remote === null ? null : { main, machine: space.machine, remote };
}

async function findClone(
  ports: CheckoutPorts,
  request: CheckoutRequest,
): Promise<Result<Clone, CheckoutError>> {
  const { repo } = request.plan;
  for (const space of [...request.candidates, { folder: request.dir, machine: null }]) {
    const found = await cloneAt(ports, space, repo);
    if (found !== null) return ok(found);
  }
  const url = cloneUrl(repo);
  if (!request.clone) return err({ kind: "no_clone", url, dir: request.dir });
  const cloned = await ports.exec("git", ["clone", "--", url, request.dir], {
    on: null,
    timeout: CLONE_TIMEOUT,
  });
  if (!cloned.ok) return err({ kind: "local", message: cloned.error });
  if (cloned.value.code !== 0) {
    return err({ kind: "local", message: failed("clone", cloned.value.stderr) });
  }
  return ok({ main: request.dir, machine: null, remote: "origin" });
}

/** Makes or updates the local branch; a branch with local commits is left as it is. */
async function fetchBranch(
  exec: Exec,
  clone: Clone,
  source: BranchSource,
): Promise<Result<{ readonly branch: string; readonly kept: boolean }, string>> {
  const space = { folder: clone.main, machine: clone.machine };
  const { remote } = clone;
  const { branch } = source;
  // A fork's PR lands outside refs/remotes: nothing may push it back.
  const [from, tracking] =
    source.kind === "pull"
      ? [source.ref, `refs/forge/${branch}`]
      : [`refs/heads/${branch}`, `refs/remotes/${remote}/${branch}`];
  const fetched = await git(exec, space, ["fetch", remote, `+${from}:${tracking}`], FETCH_TIMEOUT);
  if (!fetched.ok) return fetched;
  const local = await git(exec, space, [
    "rev-parse",
    "--verify",
    "--quiet",
    `refs/heads/${branch}`,
  ]);
  if (local.ok) {
    // Fast-forward only: a refusal means local commits, which stay.
    const forwarded = await git(exec, space, ["fetch", ".", `${tracking}:refs/heads/${branch}`]);
    return ok({ branch, kept: !forwarded.ok });
  }
  const made = await git(
    exec,
    space,
    source.kind === "pull"
      ? ["branch", "--", branch, tracking]
      : ["branch", "--track", "--", branch, tracking],
  );
  return made.ok ? ok({ branch, kept: false }) : made;
}

/**
 * Finds a clone (or makes one, when asked), then the worktree with the
 * branch. When none has it, fetches the branch for a new worktree. A branch
 * checked out already is not fetched into: it may hold your work.
 */
export async function checkout(
  ports: CheckoutPorts,
  request: CheckoutRequest,
): Promise<Result<Landing, CheckoutError>> {
  const found = await findClone(ports, request);
  if (!found.ok) return found;
  const clone = found.value;
  const space = { folder: clone.main, machine: clone.machine };
  const { branch } = request.plan.source;
  const listed = await git(ports.exec, space, ["worktree", "list", "--porcelain"]);
  if (!listed.ok) return err({ kind: "local", message: listed.error });
  const existing = parseWorktrees(listed.value).find((tree) => tree.branch === branch);
  if (existing !== undefined)
    return ok({ kind: "existing", folder: existing.path, machine: clone.machine });
  const fetched = await fetchBranch(ports.exec, clone, request.plan.source);
  if (!fetched.ok) return err({ kind: "local", message: fetched.error });
  return ok({ kind: "new", main: clone.main, machine: clone.machine, ...fetched.value });
}
