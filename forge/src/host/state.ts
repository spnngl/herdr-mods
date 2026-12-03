import { setShared, shared } from "herdr";
import { STATE_KEY, parseState } from "../core/state";
import type { State } from "../core/state";

/**
 * The state as last read or written. Parsed once: forge is its only writer,
 * and every copy runs this one module.
 */
let known: State | null = null;

export const readState = (): State => (known ??= parseState(shared(STATE_KEY)));

/** Writes what `change` makes of the state, only on a change: `setShared` re-renders every mod. */
export function updateState(change: (state: State) => State): void {
  const before = readState();
  const after = change(before);
  if (after === before) return;
  setShared(STATE_KEY, after);
  known = after;
}
