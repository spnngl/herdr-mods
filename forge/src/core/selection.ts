/** Which row is selected, kept by id so it follows the row when the list changes. */
export interface Selection {
  readonly id: string | null;
  /** Where it was: the fallback when its row leaves the list. */
  readonly index: number;
}

export const NO_SELECTION: Selection = { id: null, index: 0 };

interface Identified {
  readonly id: string;
}

/** The selected row now: the same id, else the row at its old index, else the last; `null` on an empty list. */
export function current<Row extends Identified>(
  rows: readonly Row[],
  selection: Selection,
): Row | null {
  return (
    rows.find((row) => row.id === selection.id) ??
    rows[Math.min(selection.index, rows.length - 1)] ??
    null
  );
}

/** Selects `row` of `rows`. */
export function select(rows: readonly Identified[], row: Identified): Selection {
  return {
    id: row.id,
    index: Math.max(
      rows.findIndex((candidate) => candidate.id === row.id),
      0,
    ),
  };
}

/** Moves the selection by `delta` rows, stopping at either end. */
export function move(rows: readonly Identified[], selection: Selection, delta: number): Selection {
  const from = current(rows, selection);
  if (from === null) return NO_SELECTION;
  const index = Math.min(Math.max(rows.indexOf(from) + delta, 0), rows.length - 1);
  const to = rows[index];
  return to === undefined ? NO_SELECTION : { id: to.id, index };
}
