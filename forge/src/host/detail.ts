import type { DetailSource } from "../core/detail";
import { adapterFor } from "../core/forges/adapter";
import { LIVE_LOG_MS, keepTail, writing } from "../core/log";
import type { Detail, ForgeError, Job, LogResult } from "../core/model";
import { ok } from "../core/result";
import { logsAhead, prefetchSources } from "../core/prefetch";
import { COPY_TIMEOUT, createStore, shownValue } from "../core/store";
import type { Copy, Job as StoreJob, Store } from "../core/store";
import { sharedForge } from "./forge";
import { herdrExec, herdrFetch } from "./herdr";

/** Details kept once seen, so going back to a PR shows it at once. */
const KEPT = 40;
/** Loads fetched ahead at once: they never crowd out what you open. */
const AHEAD_AT_ONCE = 2;

/** A job whose log is shown. */
export interface OpenLog {
  readonly source: DetailSource;
  readonly job: Job;
}

/** What one copy shows. */
export interface Wanted {
  /** The details on screen, the selected row's and the hovered one's: kept fresher than `maxAgeMs`. */
  readonly shown: readonly DetailSource[];
  /** The rows around the selection, fetched ahead. */
  readonly nearby: readonly DetailSource[];
  readonly log: OpenLog | null;
}

export interface LoaderPoll {
  readonly now: number;
  /** The details on screen are kept fresher than this. */
  readonly maxAgeMs: number;
  /** Nothing is fetched ahead while Herdr's window is hidden. */
  readonly visible: boolean;
}

/** Details and job logs, shared by every copy: a PR open in two of them is fetched once. */
export interface DetailLoader {
  readonly details: Store<Detail, ForgeError>;
  readonly logs: Store<LogResult, never>;
  /**
   * Keeps what every live copy wants loaded, `copy`'s `wanted` included, and
   * marks `copy` alive. Fetches ahead, a few at a time, the rows around each
   * selection, the PRs each account's listing says wait on you, and the
   * failing logs of your PRs. A detail not on screen is fetched again only
   * once its signature changes; a log, only when refreshed.
   */
  poll(copy: Copy, wanted: Wanted, options: LoaderPoll): void;
  /** Fetches the detail or log under `key` again on the next poll. */
  refresh(key: string): void;
  /** Keeps `sources` among the details seen, as if opened: the ones restored from the cache. */
  keep(sources: readonly DetailSource[]): void;
  /** The details and logs the last poll kept. */
  held(): Held;
}

export interface Held {
  readonly details: readonly DetailSource[];
  readonly logs: readonly OpenLog[];
}

/** The key of a job's log in `logs`, under the key of the detail that lists the job. */
export const logKey = (key: string, job: Pick<Job, "id">): string => `${key}\0${job.id}`;

/** The first of each key, in order. */
function byKey<T extends { readonly key: string }>(items: readonly T[]): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    if (seen.has(item.key)) return false;
    seen.add(item.key);
    return true;
  });
}

/** The details each account's listing says to fetch ahead. */
function prefetched(): DetailSource[] {
  const forge = sharedForge();
  const config = forge.config();
  if (config.kind !== "ok") return [];
  return config.config.accounts.flatMap((account) => {
    const listing = shownValue(forge.accounts.state(account.id));
    return listing === null ? [] : prefetchSources(account, listing);
  });
}

function createDetailLoader(): DetailLoader {
  const details = createStore<Detail, ForgeError>(Date.now);
  const logs = createStore<LogResult, never>(Date.now);
  const copies = new Map<Copy, { readonly wanted: Wanted; readonly at: number }>();
  /** Newest first. */
  let kept: DetailSource[] = [];
  let held: Held = { details: [], logs: [] };
  /** Refreshes asked for, by key: part of the signature, so a refresh makes the job due. */
  const refreshes = new Map<string, number>();
  const signed = (key: string, signature: string): string =>
    `${signature}\0${refreshes.get(key) ?? 0}`;

  const detailJob = (
    source: DetailSource,
    maxAgeMs: number,
    background: boolean,
  ): StoreJob<Detail, ForgeError> => {
    const { account, target } = source;
    const adapter = adapterFor(account.forge);
    const http = sharedForge().http(account);
    return {
      key: source.key,
      signature: signed(source.key, source.signature),
      maxAgeMs,
      background,
      load: async () =>
        target.kind === "pr"
          ? adapter.detail(account, http, target.pr)
          : adapter.branchDetail(account, http, target.ref),
    };
  };

  const logJob = ({ source, job }: OpenLog, background: boolean): StoreJob<LogResult, never> => {
    const { account } = source;
    const key = logKey(source.key, job);
    const ports = { http: sharedForge().http(account), fetch: herdrFetch, exec: herdrExec };
    // The job as last fetched: a log read while it ran is read again, and
    // once more when it ends.
    const now = shownValue(details.state(source.key))?.jobs.find((one) => one.id === job.id) ?? job;
    const live = writing(now);
    return {
      key,
      signature: signed(key, live ? "writing" : ""),
      ...(live ? { maxAgeMs: LIVE_LOG_MS } : {}),
      background,
      load: async () => ok(keepTail(await adapterFor(account.forge).log(account, ports, job))),
    };
  };

  return {
    details,
    logs,
    poll(copy, wanted, { now, maxAgeMs, visible }) {
      copies.set(copy, { wanted, at: now });
      for (const [other, { at }] of copies) if (now - at >= COPY_TIMEOUT) copies.delete(other);
      const wants = [...copies.values()].map((live) => live.wanted);
      const shown = wants.flatMap((one) => one.shown);
      kept = byKey([...shown, ...kept]).slice(0, KEPT);
      const ahead = [...wants.flatMap((one) => one.nearby), ...prefetched(), ...kept];
      const detailJobs = byKey([
        ...shown.map((source) => detailJob(source, maxAgeMs, false)),
        ...ahead.map((source) => detailJob(source, Number.POSITIVE_INFINITY, true)),
      ]);
      const logsRead = [...shown, ...ahead].flatMap((source) => {
        const detail = shownValue(details.state(source.key));
        return detail === null ? [] : logsAhead(source, detail).map((job) => ({ source, job }));
      });
      const opened = wants.flatMap((one) => (one.log === null ? [] : [one.log]));
      const logJobs = byKey([
        ...opened.map((log) => logJob(log, false)),
        ...logsRead.map((log) => logJob(log, true)),
      ]);
      held = {
        details: byKey([...shown, ...ahead]),
        logs: [
          ...new Map(
            [...opened, ...logsRead].map((log) => [logKey(log.source.key, log.job), log]),
          ).values(),
        ],
      };
      const keys = new Set([...detailJobs, ...logJobs].map((job) => job.key));
      for (const key of refreshes.keys()) if (!keys.has(key)) refreshes.delete(key);
      const background = visible ? AHEAD_AT_ONCE : 0;
      details.poll(copy, detailJobs, { now, maxAgeMs, force: false, background });
      const never = Number.POSITIVE_INFINITY;
      logs.poll(copy, logJobs, { now, maxAgeMs: never, force: false, background });
    },
    refresh(key) {
      refreshes.set(key, (refreshes.get(key) ?? 0) + 1);
    },
    keep(sources) {
      kept = byKey([...kept, ...sources]).slice(0, KEPT);
    },
    held: () => held,
  };
}

let loader: DetailLoader | undefined;

/** The one `DetailLoader` of this build, made on first use, like `sharedForge`. */
export function sharedDetails(): DetailLoader {
  loader ??= createDetailLoader();
  return loader;
}
