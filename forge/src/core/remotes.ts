import type { Account, RepoRef } from "./model";

/** ssh host alias → forge host, from every account's `sshAliases`. */
export function aliasHosts(accounts: readonly Account[]): ReadonlyMap<string, string> {
  return new Map(accounts.flatMap((a) => a.sshAliases.map((alias) => [alias, a.host] as const)));
}

// scheme://[user@]host[:port]/path. A host never starts with `-`: ssh would read an option.
const URL_FORM = /^(ssh|git\+ssh|https?):\/\/(?:[^@/]+@)?([^@/:-][^@/:]*)(?::([0-9]+))?\/(.+)$/i;
// [user@]host:path, the scp-like ssh form
const SCP_FORM = /^(?:[^@/:]+@)?([^@/:-][^@/:]*):(?!\/)(.+)$/;

/**
 * The repo a git remote URL points at, or `null` when it is not a forge
 * remote (a local path, or a path with fewer than two segments). An ssh port
 * is dropped; an https port stays in the host. `aliases` maps ssh host
 * aliases to their forge host.
 */
export function parseRemote(url: string, aliases: ReadonlyMap<string, string>): RepoRef | null {
  const found = hostAndPath(url.trim());
  if (found === null) return null;
  const path = found.path
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .toLowerCase();
  const segments = path.split("/");
  if (segments.length < 2 || segments.some((s) => s === "" || s === "." || s === "..")) return null;
  const host = found.host.toLowerCase();
  return { host: aliases.get(host) ?? host, path };
}

/** The host of an ssh remote, lowercase, where `~/.ssh/config` may name an alias. */
export function sshHost(url: string): string | null {
  const found = hostAndPath(url.trim());
  return found !== null && found.ssh ? found.host.toLowerCase() : null;
}

function hostAndPath(
  url: string,
): { readonly host: string; readonly path: string; readonly ssh: boolean } | null {
  const viaUrl = URL_FORM.exec(url);
  if (viaUrl !== null) {
    const [, scheme = "", host = "", port, path = ""] = viaUrl;
    const web = scheme.toLowerCase().startsWith("http");
    return { host: web && port !== undefined ? `${host}:${port}` : host, path, ssh: !web };
  }
  const viaScp = SCP_FORM.exec(url);
  if (viaScp !== null) {
    const [, host = "", path = ""] = viaScp;
    return { host, path, ssh: true };
  }
  return null;
}
