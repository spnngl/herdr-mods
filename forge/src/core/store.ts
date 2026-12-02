import type { Account, AccountId, ForgeError, Listing } from "./model";
import type { Result } from "./result";

export type AccountState =
  | { readonly status: "loading" }
  | { readonly status: "ok"; readonly listing: Listing }
  | {
      readonly status: "error";
      readonly error: ForgeError;
      /** The last good listing, kept on screen under an error chip. */
      readonly last: Listing | null;
      /** Failures in a row, for the backoff. */
      readonly failures: number;
      readonly retryAt: number;
    };

const MINUTE = 60_000;
const MAX_DELAY = 15 * MINUTE;

/** When to retry after `failures` failures in a row: 1, 2, 4, 8 min, then every 15 min. */
export const nextRetry = (failures: number, now: number): number =>
  now + Math.min(MINUTE * 2 ** Math.max(failures - 1, 0), MAX_DELAY);

/**
 * A copy that has not ticked for this long is gone. Herdr never settles a
 * gone copy's pending `fetch` or `exec` (crates/herdr-shell/src/host_modules.rs,
 * async_function), so its flights must be dropped, not awaited.
 */
export const COPY_TIMEOUT = 3000;

/** A copy of the mod: any object, compared by identity. */
export type Copy = object;

export interface StoreDeps {
  readonly list: (account: Account) => Promise<Result<Omit<Listing, "at">, ForgeError>>;
  readonly now: () => number;
}

export interface PollOptions {
  readonly now: number;
  readonly pollMs: number;
  /** A manual refresh: ignore the schedule and reset the backoff. */
  readonly force: boolean;
}

/** Every account's listing, shared by every copy of the mod. */
export interface Store {
  /** Bumps on every change a copy should render. */
  readonly version: number;
  state(id: AccountId): AccountState;
  /** A listing is in flight. */
  busy(id: AccountId): boolean;
  /** Marks `copy` alive. Call it on every tick, hidden or not. */
  tick(copy: Copy, now: number): void;
  /**
   * Starts a listing for each account that is due. The fetches belong to
   * `copy`: if it stops ticking, they are dropped and another copy retries.
   */
  poll(copy: Copy, accounts: readonly Account[], options: PollOptions): void;
}

/** A listing in flight, owned by the copy that started it. */
interface Flight {
  readonly copy: Copy;
}

function due(state: AccountState, { now, pollMs, force }: PollOptions): boolean {
  if (force) return true;
  switch (state.status) {
    case "loading":
      return true;
    case "ok":
      return now - state.listing.at >= pollMs;
    case "error":
      return now >= state.retryAt;
    default:
      state satisfies never;
      throw new Error("unknown account state");
  }
}

const lastListing = (state: AccountState): Listing | null => {
  if (state.status === "ok") return state.listing;
  if (state.status === "error") return state.last;
  return null;
};

export function createStore(deps: StoreDeps): Store {
  const states = new Map<AccountId, AccountState>();
  const flights = new Map<AccountId, Flight>();
  const seen = new WeakMap<Copy, number>();
  let version = 0;

  const alive = (copy: Copy, now: number): boolean =>
    now - (seen.get(copy) ?? -Infinity) < COPY_TIMEOUT;
  const state = (id: AccountId): AccountState => states.get(id) ?? { status: "loading" };

  const start = async (account: Account, flight: Flight, force: boolean): Promise<void> => {
    const result = await deps.list(account);
    if (flights.get(account.id) !== flight) return;
    flights.delete(account.id);
    const now = deps.now();
    const prev = state(account.id);
    if (result.ok) {
      states.set(account.id, { status: "ok", listing: { ...result.value, at: now } });
    } else {
      const failures = !force && prev.status === "error" ? prev.failures + 1 : 1;
      states.set(account.id, {
        status: "error",
        error: result.error,
        last: lastListing(prev),
        failures,
        retryAt: nextRetry(failures, now),
      });
    }
    version += 1;
  };

  return {
    get version() {
      return version;
    },
    state,
    busy: (id) => flights.has(id),
    tick(copy, now) {
      seen.set(copy, now);
    },
    poll(copy, accounts, options) {
      seen.set(copy, options.now);
      const ids = new Set(accounts.map((account) => account.id));
      for (const id of states.keys()) if (!ids.has(id)) states.delete(id);
      for (const id of flights.keys()) if (!ids.has(id)) flights.delete(id);
      for (const account of accounts) {
        const flying = flights.get(account.id);
        if (flying !== undefined && alive(flying.copy, options.now)) continue;
        if (flying === undefined && !due(state(account.id), options)) continue;
        const flight: Flight = { copy };
        flights.set(account.id, flight);
        version += 1;
        void start(account, flight, options.force);
      }
    },
  };
}
