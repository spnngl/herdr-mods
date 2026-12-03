import { setShared, shared } from "herdr";
import { STATE_KEY, parseState } from "../core/state";
import type { State } from "../core/state";

export const readState = (): State => parseState(shared(STATE_KEY));

/** Writes what `change` makes of the state, only on a change: `setShared` re-renders every mod. */
export function updateState(change: (state: State) => State): void {
  const before = readState();
  const after = change(before);
  if (after !== before) setShared(STATE_KEY, after);
}
