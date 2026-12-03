import { CACHE_PREFIX, cacheKey, cacheText, parseCache } from "../core/cache";
import { cachedSources } from "../core/prefetch";
import type { AccountCache, Entry } from "../core/cache";
import type { Account, AccountId } from "../core/model";
import type { EntryState } from "../core/store";
import { logKey, sharedDetails } from "./detail";
import { sharedForge } from "./forge";

/** An account's cache is written at most this often, and only when it changed. */
const WRITE_EVERY = 60_000;

const restored = new Set<AccountId>();
/** When each account's cache was last written, and what it held. */
const written = new Map<AccountId, { readonly at: number; readonly stamp: string }>();

const entryOf = <V, E>(key: string, state: EntryState<V, E>): Entry<V>[] =>
  state.status === "ok"
    ? [{ key, signature: state.signature, at: state.at, value: state.value }]
    : [];

/** What `account` shows now: its listing, and the details and logs the loader keeps. */
function cacheOf(account: Account): AccountCache {
  const loader = sharedDetails();
  const held = loader.held();
  const mine = (one: { readonly account: Account }): boolean => one.account.id === account.id;
  return {
    listing: entryOf(account.id, sharedForge().accounts.state(account.id))[0] ?? null,
    details: held.details
      .filter((source) => mine(source))
      .flatMap((source) => entryOf(source.key, loader.details.state(source.key))),
    logs: held.logs
      .filter(({ source }) => mine(source))
      .flatMap(({ source, job }) => {
        const key = logKey(source.key, job);
        const state = loader.logs.state(key);
        return state.status === "ok" && state.value.kind === "text"
          ? [{ key, signature: state.signature, at: state.at, value: state.value.text }]
          : [];
      }),
  };
}

/** Changes when anything in `cache` was loaded again. */
const stamp = ({ listing, details, logs }: AccountCache): string =>
  [listing, ...details, ...logs].map((one) => `${one?.key}@${one?.at}`).join("\n");

function restore(account: Account, now: number): void {
  const cache = parseCache(localStorage.getItem(cacheKey(account.id)));
  const loader = sharedDetails();
  const { details, logs } = loader;
  const { listing } = cache;
  // Signed by no query: shown at once, and loaded again at once.
  if (listing !== null) sharedForge().accounts.seed(account.id, listing.value, listing.at, "");
  for (const one of cache.details) details.seed(one.key, one.value, one.at, one.signature);
  // Else the loader's first poll forgets what it was not asked for.
  if (listing !== null) {
    const keys = new Set(cache.details.map((one) => one.key));
    loader.keep(cachedSources(account, listing.value, keys));
  }
  for (const one of cache.logs)
    logs.seed(one.key, { kind: "text", text: one.value }, one.at, one.signature);
  written.set(account.id, { at: now, stamp: stamp(cache) });
}

/** Removes the caches of accounts forge.json no longer lists. */
function forgetOthers(accounts: readonly Account[]): void {
  const keep = new Set(accounts.map((account) => cacheKey(account.id)));
  for (let index = localStorage.length - 1; index >= 0; index -= 1) {
    const key = localStorage.key(index);
    if (key !== null && key.startsWith(CACHE_PREFIX) && !keep.has(key))
      localStorage.removeItem(key);
  }
}

/**
 * Restores each account's cache, then writes it when it changed, at most
 * once a minute. One account per call, so no call runs long (docs/platform.md,
 * Timers and visibility). Call it from a copy without props: a copy's
 * `localStorage` depends on its props, and the next start reads the copies
 * without.
 */
export function tendCache(accounts: readonly Account[], now: number): void {
  const next = accounts.find((account) => !restored.has(account.id));
  if (next !== undefined) {
    restore(next, now);
    restored.add(next.id);
    if (accounts.every((account) => restored.has(account.id))) forgetOthers(accounts);
    return;
  }
  for (const account of accounts) {
    const last = written.get(account.id);
    if (last !== undefined && now - last.at < WRITE_EVERY) continue;
    const cache = cacheOf(account);
    const mark = stamp(cache);
    // Checked again a minute later, not on every tick.
    written.set(account.id, { at: now, stamp: last?.stamp ?? "" });
    if (cache.listing === null || last?.stamp === mark) continue;
    const text = cacheText(cache);
    try {
      if (text === null) localStorage.removeItem(cacheKey(account.id));
      else localStorage.setItem(cacheKey(account.id), text);
      written.set(account.id, { at: now, stamp: mark });
    } catch (error) {
      // A full store: try again in a minute, and keep polling now.
      console.warn(`forge: cannot keep ${account.id}'s cache: ${String(error)}`);
    }
    return;
  }
}
