import { z } from "zod";
import { MERGE_METHODS, PrKeySchema, repoKey } from "./model";
import type { MergeMethod, PrKey, RepoRef } from "./model";

/** The `shared()` key; Herdr and other mods use unprefixed keys. */
export const STATE_KEY = "forge.state";

/** What the mod remembers across restarts, in `shared("forge.state")`. */
export interface State {
  readonly version: 1;
  /** The last merge method used, by `repoKey`. */
  readonly mergeMethods: Readonly<Record<string, MergeMethod>>;
  /** The roots of folded stacks. */
  readonly folds: readonly PrKey[];
}

export const EMPTY_STATE: State = { version: 1, mergeMethods: {}, folds: [] };

// Each field has a default, so a value written before a field existed still
// parses. Unknown keys are dropped.
const StateSchema = z.object({
  version: z.literal(1),
  mergeMethods: z.record(z.string(), z.enum(MERGE_METHODS)).default({}),
  folds: z.array(PrKeySchema).default([]),
});

/**
 * Parses the stored value. A missing or invalid one gives the empty state:
 * a broken value never stops the mod.
 */
export function parseState(value: unknown): State {
  const parsed = StateSchema.safeParse(value);
  return parsed.success ? parsed.data : EMPTY_STATE;
}

/** Remembers the method last used to merge into `repo`. Returns `state` itself when nothing changes. */
export function withMergeMethod(state: State, repo: RepoRef, method: MergeMethod): State {
  const key = repoKey(repo);
  if (state.mergeMethods[key] === method) return state;
  return { ...state, mergeMethods: { ...state.mergeMethods, [key]: method } };
}

/** Folds kept; the oldest go first, so stacks long merged do not pile up. */
export const MAX_FOLDS = 100;

/** Folds the stack whose bottom PR is `root`, or unfolds it. */
export function toggleFold(state: State, root: PrKey): State {
  const folds = state.folds.includes(root)
    ? state.folds.filter((key) => key !== root)
    : [...state.folds, root].slice(-MAX_FOLDS);
  return { ...state, folds };
}
