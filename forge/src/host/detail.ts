import type { DetailSource } from "../core/detail";
import { adapterFor } from "../core/forges/adapter";
import { keepTail } from "../core/log";
import type { Detail, ForgeError, Job, LogResult } from "../core/model";
import { ok } from "../core/result";
import { createStore } from "../core/store";
import type { Copy, Store } from "../core/store";
import { sharedForge } from "./forge";
import { herdrExec, herdrFetch } from "./herdr";

/** How many details a copy keeps, so going back to a PR shows it at once. */
const KEPT = 20;

/**
 * One copy's details and job log. Each copy selects its own row, so each
 * keeps its own: a store keeps only the keys it was last polled with.
 */
export interface DetailLoader {
  readonly details: Store<Detail, ForgeError>;
  readonly logs: Store<LogResult, never>;
  /**
   * Keeps `selected` loaded and fresher than `maxAgeMs`. The other details
   * kept are fetched again only once selected with a new signature.
   */
  pollDetail(copy: Copy, selected: DetailSource, now: number, maxAgeMs: number): void;
  /** Fetches `source`'s detail again on its next poll. */
  refreshDetail(source: DetailSource): void;
  /** A log is read once, unless `force`. */
  pollLog(copy: Copy, source: DetailSource, job: Job, now: number, force: boolean): void;
}

/** The key of a job's log in `logs`. */
export const logKey = (source: DetailSource, job: Job): string => `${source.key}\0${job.id}`;

export function createDetailLoader(): DetailLoader {
  const details = createStore<Detail, ForgeError>(Date.now);
  const logs = createStore<LogResult, never>(Date.now);
  /** Newest first. */
  let kept: DetailSource[] = [];
  /** Refreshes asked for, by key: part of the signature, so a refresh makes the job due. */
  const refreshes = new Map<string, number>();

  const job = (source: DetailSource, maxAgeMs: number) => {
    const { account, target } = source;
    const adapter = adapterFor(account.forge);
    const http = sharedForge().http(account);
    return {
      key: source.key,
      signature: `${source.signature}\0${refreshes.get(source.key) ?? 0}`,
      maxAgeMs,
      load: async () =>
        target.kind === "pr"
          ? adapter.detail(account, http, target.pr)
          : adapter.branchDetail(account, http, target.ref),
    };
  };

  return {
    details,
    logs,
    pollDetail(copy, selected, now, maxAgeMs) {
      kept = [selected, ...kept.filter((source) => source.key !== selected.key)].slice(0, KEPT);
      for (const key of refreshes.keys())
        if (!kept.some((source) => source.key === key)) refreshes.delete(key);
      details.poll(
        copy,
        kept.map((source) =>
          job(source, source === selected ? maxAgeMs : Number.POSITIVE_INFINITY),
        ),
        { now, maxAgeMs, force: false },
      );
    },
    refreshDetail(source) {
      refreshes.set(source.key, (refreshes.get(source.key) ?? 0) + 1);
    },
    pollLog(copy, source, picked, now, force) {
      const { account } = source;
      const ports = { http: sharedForge().http(account), fetch: herdrFetch, exec: herdrExec };
      logs.poll(
        copy,
        [
          {
            key: logKey(source, picked),
            signature: "",
            load: async () =>
              ok(keepTail(await adapterFor(account.forge).log(account, ports, picked))),
          },
        ],
        { now, maxAgeMs: Number.POSITIVE_INFINITY, force },
      );
    },
  };
}
