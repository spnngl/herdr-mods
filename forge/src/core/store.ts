import type { Result } from "./result";

/**
 * What a store knows of one key. `signature` describes what was asked: a
 * job whose signature changed is due at once.
 */
export type EntryState<V, E> =
  | { readonly status: "loading" }
  | {
      readonly status: "ok";
      readonly value: V;
      /** When it was loaded, in ms since the epoch. */
      readonly at: number;
      readonly signature: string;
    }
  | {
      readonly status: "error";
      readonly error: E;
      /** The last good value, kept on screen under an error chip. */
      readonly last: V | null;
      /** Failures in a row, for the backoff. */
      readonly failures: number;
      readonly retryAt: number;
      readonly signature: string;
    };

const MINUTE = 60_000;
const MAX_DELAY = 15 * MINUTE;

/** When to retry after `failures` failures in a row: 1, 2, 4, 8 min, then every 15 min. */
export const nextRetry = (failures: number, now: number): number =>
  now + Math.min(MINUTE * 2 ** Math.max(failures - 1, 0), MAX_DELAY);

/**
 * A copy that has not ticked for this long is gone: ten of its 1 s ticks, so
 * late timers do not make copies restart each other's loads. Herdr never settles a
 * gone copy's pending `fetch` or `exec` (crates/herdr-shell/src/host_modules.rs,
 * async_function), so its loads must be dropped, not awaited.
 */
export const COPY_TIMEOUT = 10_000;

/**
 * A load running longer than this is lost, and starts again. Herdr stops a
 * script call that overruns its time budget, and the promise it was
 * awaiting may then never settle (crates/herdr-shell/src/engine/quickjs/sandbox.rs,
 * deadline). No load is that slow: each fetch gives up after 30 s.
 */
export const FLIGHT_TIMEOUT = 120_000;

/**
 * A forced poll (`r`) restarts a load running longer than this: a fetch
 * gives up after 30 s, so such a load is likely lost.
 */
export const FORCED_TIMEOUT = 30_000;

/** A copy of the mod: any object, compared by identity. */
export type Copy = object;

/** The value to show: the loaded one, or the last good one under an error. */
export function shownValue<V, E>(state: EntryState<V, E>): V | null {
  if (state.status === "ok") return state.value;
  return state.status === "error" ? state.last : null;
}

/** One thing to keep loaded. */
export interface Job<V, E> {
  readonly key: string;
  /** What `load` asks for. A new signature makes the job due. */
  readonly signature: string;
  readonly load: () => Promise<Result<V, E>>;
  /** Runs once a loaded value is kept: not for a load another copy took over. */
  readonly commit?: (value: V) => void;
  /** Overrides `PollOptions.maxAgeMs` for this job. */
  readonly maxAgeMs?: number;
  /**
   * Fetched ahead, not asked for: starts only while fewer than
   * `PollOptions.background` such loads run. Kept while it waits.
   */
  readonly background?: boolean;
}

export interface PollOptions {
  readonly now: number;
  /** Reload a value older than this. */
  readonly maxAgeMs: number;
  /** A manual refresh: ignore the schedule and reset the backoff. */
  readonly force: boolean;
  /** How many background jobs may load at once; no limit when absent. */
  readonly background?: number;
}

/** Values loaded by key, shared by every copy of the mod. */
export interface Store<V, E> {
  /** Bumps on every change a copy should render. */
  readonly version: number;
  state(key: string): EntryState<V, E>;
  /** A load is in flight. */
  busy(key: string): boolean;
  /**
   * Shows `value`, loaded at `at` before a restart, until `key` loads: only
   * for a key that has nothing yet.
   */
  seed(key: string, value: V, at: number, signature: string): void;
  /** Marks `copy` alive. Call it on every tick, hidden or not. */
  tick(copy: Copy, now: number): void;
  /**
   * Keeps exactly `jobs`: forgets other keys, and starts each job that is
   * due. The loads belong to `copy`: if it stops ticking, they are dropped
   * and another copy retries.
   */
  poll(copy: Copy, jobs: readonly Job<V, E>[], options: PollOptions): void;
}

/** A load in flight, owned by the copy that started it. */
interface Flight {
  readonly copy: Copy;
  readonly at: number;
  readonly background: boolean;
}

function due<V, E>(
  state: EntryState<V, E>,
  { signature, maxAgeMs: own }: Job<V, E>,
  { now, maxAgeMs, force }: PollOptions,
): boolean {
  if (force) return true;
  switch (state.status) {
    case "loading":
      return true;
    case "ok":
      return state.signature !== signature || now - state.at >= (own ?? maxAgeMs);
    case "error":
      return state.signature !== signature || now >= state.retryAt;
    default:
      state satisfies never;
      throw new Error("unknown entry state");
  }
}

export function createStore<V, E>(now: () => number): Store<V, E> {
  const states = new Map<string, EntryState<V, E>>();
  const flights = new Map<string, Flight>();
  // Keys whose load threw, and when to try again.
  const crashed = new Map<string, number>();
  const seen = new WeakMap<Copy, number>();
  let version = 0;

  const flying = (flight: Flight, at: number, force: boolean): boolean =>
    at - (seen.get(flight.copy) ?? -Infinity) < COPY_TIMEOUT &&
    at - flight.at < (force ? FORCED_TIMEOUT : FLIGHT_TIMEOUT);
  const state = (key: string): EntryState<V, E> => states.get(key) ?? { status: "loading" };

  const start = async (job: Job<V, E>, flight: Flight, force: boolean): Promise<void> => {
    const result = await job.load();
    if (flights.get(job.key) !== flight) return;
    flights.delete(job.key);
    const at = now();
    const prev = state(job.key);
    const { signature } = job;
    if (result.ok) {
      states.set(job.key, { status: "ok", value: result.value, at, signature });
      version += 1;
      // The value is in: a throwing commit is the caller's bug, not a failed load.
      try {
        job.commit?.(result.value);
      } catch (error) {
        console.warn(`forge: after loading ${job.key}: ${String(error)}`);
      }
      return;
    }
    const failures = !force && prev.status === "error" ? prev.failures + 1 : 1;
    states.set(job.key, {
      status: "error",
      error: result.error,
      last: shownValue(prev),
      failures,
      retryAt: nextRetry(failures, at),
      signature,
    });
    version += 1;
  };

  return {
    get version() {
      return version;
    },
    state,
    busy: (key) => flights.has(key),
    seed(key, value, at, signature) {
      if (states.has(key)) return;
      states.set(key, { status: "ok", value, at, signature });
      version += 1;
    },
    tick(copy, at) {
      seen.set(copy, at);
    },
    poll(copy, jobs, options) {
      seen.set(copy, options.now);
      const keys = new Set(jobs.map((job) => job.key));
      for (const key of states.keys()) if (!keys.has(key)) states.delete(key);
      for (const key of flights.keys()) if (!keys.has(key)) flights.delete(key);
      for (const key of crashed.keys()) if (!keys.has(key)) crashed.delete(key);
      let room = options.background ?? Number.POSITIVE_INFINITY;
      for (const flight of flights.values())
        if (flight.background && flying(flight, options.now, false)) room -= 1;
      for (const job of jobs) {
        const current = flights.get(job.key);
        if (current !== undefined && flying(current, options.now, options.force)) continue;
        if (current === undefined && !due(state(job.key), job, options)) continue;
        const retryAt = crashed.get(job.key) ?? -Infinity;
        if (!options.force && options.now < retryAt) continue;
        const background = job.background === true;
        if (background && room <= 0) continue;
        if (background) room -= 1;
        const flight: Flight = { copy, at: options.now, background };
        flights.set(job.key, flight);
        crashed.delete(job.key);
        version += 1;
        // A load that throws is a bug: wait as after a failure, not for ever, nor every tick.
        start(job, flight, options.force).catch(() => {
          if (flights.get(job.key) !== flight) return;
          flights.delete(job.key);
          crashed.set(job.key, nextRetry(1, now()));
          version += 1;
        });
      }
    },
  };
}
