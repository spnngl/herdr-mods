import type { DetailSource } from "../core/detail";
import { adapterFor } from "../core/forges/adapter";
import { keepTail } from "../core/log";
import type { Detail, ForgeError, Job, LogResult } from "../core/model";
import { ok } from "../core/result";
import { COPY_TIMEOUT, createStore } from "../core/store";
import type { Copy, Job as StoreJob, Store } from "../core/store";
import { sharedForge } from "./forge";
import { herdrExec, herdrFetch } from "./herdr";

/** Details kept once seen, so going back to a PR shows it at once. */
const KEPT = 40;

/** A job whose log is shown. */
export interface OpenLog {
  readonly source: DetailSource;
  readonly job: Job;
}

/** What one copy shows. */
export interface Wanted {
  /** The selected row's detail, kept fresher than `maxAgeMs`. */
  readonly selected: DetailSource | null;
  readonly log: OpenLog | null;
}

/** Details and job logs, shared by every copy: a PR open in two of them is fetched once. */
export interface DetailLoader {
  readonly details: Store<Detail, ForgeError>;
  readonly logs: Store<LogResult, never>;
  /**
   * Keeps what every live copy wants loaded, `copy`'s `wanted` included, and
   * marks `copy` alive. A detail no copy shows is fetched again only once
   * shown with a new signature; a log, only when refreshed.
   */
  poll(copy: Copy, wanted: Wanted, now: number, maxAgeMs: number): void;
  /** Fetches the detail or log under `key` again on the next poll. */
  refresh(key: string): void;
}

/** The key of a job's log in `logs`. */
export const logKey = (source: DetailSource, job: Job): string => `${source.key}\0${job.id}`;

/** The first of each key, in order. */
function byKey<T extends { readonly key: string }>(items: readonly T[]): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    if (seen.has(item.key)) return false;
    seen.add(item.key);
    return true;
  });
}

function createDetailLoader(): DetailLoader {
  const details = createStore<Detail, ForgeError>(Date.now);
  const logs = createStore<LogResult, never>(Date.now);
  const copies = new Map<Copy, { readonly wanted: Wanted; readonly at: number }>();
  /** Newest first. */
  let kept: DetailSource[] = [];
  /** Refreshes asked for, by key: part of the signature, so a refresh makes the job due. */
  const refreshes = new Map<string, number>();
  const signed = (key: string, signature: string): string =>
    `${signature}\0${refreshes.get(key) ?? 0}`;

  const detailJob = (source: DetailSource, maxAgeMs: number): StoreJob<Detail, ForgeError> => {
    const { account, target } = source;
    const adapter = adapterFor(account.forge);
    const http = sharedForge().http(account);
    return {
      key: source.key,
      signature: signed(source.key, source.signature),
      maxAgeMs,
      load: async () =>
        target.kind === "pr"
          ? adapter.detail(account, http, target.pr)
          : adapter.branchDetail(account, http, target.ref),
    };
  };

  const logJob = ({ source, job }: OpenLog): StoreJob<LogResult, never> => {
    const { account } = source;
    const key = logKey(source, job);
    const ports = { http: sharedForge().http(account), fetch: herdrFetch, exec: herdrExec };
    return {
      key,
      signature: signed(key, ""),
      load: async () => ok(keepTail(await adapterFor(account.forge).log(account, ports, job))),
    };
  };

  return {
    details,
    logs,
    poll(copy, wanted, now, maxAgeMs) {
      copies.set(copy, { wanted, at: now });
      for (const [other, { at }] of copies) if (now - at >= COPY_TIMEOUT) copies.delete(other);
      const shown = [...copies.values()].map((live) => live.wanted);
      const selected = shown.flatMap((one) => one.selected ?? []);
      kept = byKey([...selected, ...kept]).slice(0, KEPT);
      const detailJobs = byKey([
        ...selected.map((source) => detailJob(source, maxAgeMs)),
        ...kept.map((source) => detailJob(source, Number.POSITIVE_INFINITY)),
      ]);
      const logJobs = byKey(shown.flatMap((one) => (one.log === null ? [] : [logJob(one.log)])));
      const keys = new Set([...detailJobs, ...logJobs].map((job) => job.key));
      for (const key of refreshes.keys()) if (!keys.has(key)) refreshes.delete(key);
      details.poll(copy, detailJobs, { now, maxAgeMs, force: false });
      logs.poll(copy, logJobs, { now, maxAgeMs: Number.POSITIVE_INFINITY, force: false });
    },
    refresh(key) {
      refreshes.set(key, (refreshes.get(key) ?? 0) + 1);
    },
  };
}

let loader: DetailLoader | undefined;

/** The one `DetailLoader` of this build, made on first use, like `sharedForge`. */
export function sharedDetails(): DetailLoader {
  loader ??= createDetailLoader();
  return loader;
}
