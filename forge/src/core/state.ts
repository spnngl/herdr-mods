import { z } from "zod";
import { PrKeySchema } from "./model";
import type { MergeMethod, PrKey } from "./model";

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
  mergeMethods: z.record(z.string(), z.enum(["merge", "squash", "rebase"])).default({}),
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
