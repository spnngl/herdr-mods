import { adapterFor } from "../core/forges/adapter";
import type { Account, ForgeError, PastRun } from "../core/model";
import type { HistoryOf } from "../core/stats";
import { createStore, shownValue } from "../core/store";
import type { Copy } from "../core/store";
import { sharedForge } from "./forge";

/** How long a workflow takes changes slowly: its past runs are read again this often. */
const MAX_AGE = 6 * 60 * 60_000;
/** Workflows kept, the last asked for first. */
const KEPT = 100;
/** Loads at once: an estimate never holds up what you open. */
const AT_ONCE = 2;

/** A workflow whose past runs tell when a pending run will be done. */
export interface WantedWorkflow {
  readonly account: Account;
  readonly workflowId: string;
}

/** The past runs of workflows, shared by every copy. */
export interface History {
  /** Bumps when past runs came in. */
  version(): number;
  /** The past runs of `account`'s workflows, as read so far. */
  of(account: Account): HistoryOf;
  /** Marks `copy` alive, and reads what `wanted` lacks. Nothing loads while hidden. */
  poll(
    copy: Copy,
    wanted: readonly WantedWorkflow[],
    options: { readonly now: number; readonly visible: boolean },
  ): void;
}

const keyOf = ({ account, workflowId }: WantedWorkflow): string => `${account.id}\0${workflowId}`;

function createHistory(): History {
  const store = createStore<readonly PastRun[], ForgeError>(Date.now);
  /** By key, the last asked for first. */
  let kept = new Map<string, WantedWorkflow>();
  return {
    version: () => store.version,
    of: (account) => (workflowId) => shownValue(store.state(keyOf({ account, workflowId }))),
    poll(copy, wanted, { now, visible }) {
      const asked = wanted.map((one): [string, WantedWorkflow] => [keyOf(one), one]);
      kept = new Map([...new Map([...asked, ...kept])].slice(0, KEPT));
      const jobs = [...kept].flatMap(([key, { account, workflowId }]) => {
        const load = adapterFor(account.forge).pastRuns;
        if (load === null) return [];
        return [
          {
            key,
            signature: "",
            background: true,
            load: async () => load(account, sharedForge().http(account), workflowId),
          },
        ];
      });
      const background = visible ? AT_ONCE : 0;
      store.poll(copy, jobs, { now, maxAgeMs: MAX_AGE, force: false, background });
    },
  };
}

let history: History | undefined;

/** The one `History` of this build, made on first use, like `sharedForge`. */
export function sharedHistory(): History {
  history ??= createHistory();
  return history;
}
