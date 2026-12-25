/** A folder, and the branch Herdr saw there. */
export interface Place {
  readonly folder: string;
  readonly branch: string | null;
}

/** What `livePlace` reads of a Herdr space. */
export interface PlacedSpace extends Place {
  readonly tabs: readonly { readonly id: string; readonly active: boolean }[];
}

/** What `livePlace` reads of a Herdr pane. A mod's pane has no `cwd`. */
export interface PlacedPane {
  readonly tab: string;
  readonly cwd?: string | null;
  readonly branch?: string | null;
  readonly focused: boolean;
}

/**
 * Where a space is now. Its own `folder` is where it was made, and never
 * moves, so this follows its panes: in its shown tab the focused one, else
 * the one on the space's branch (Herdr reads that from the tab's focused pane,
 * and marks a pane focused in the shown space only), else the first; then any
 * other tab's. A space with no terminal is where it was made.
 */
export function livePlace(space: PlacedSpace, panes: readonly PlacedPane[]): Place {
  const active = new Map(space.tabs.map((tab) => [tab.id, tab.active]));
  const placed = panes.flatMap(({ tab, cwd, branch, focused }) => {
    const shown = active.get(tab);
    if (shown === undefined || cwd === undefined || cwd === null || cwd === "") return [];
    return [{ folder: cwd, branch: branch ?? null, focused, shown }];
  });
  const shown = placed.filter((pane) => pane.shown);
  const pane =
    shown.find((candidate) => candidate.focused) ??
    shown.find((candidate) => candidate.branch === space.branch) ??
    shown[0] ??
    placed[0] ??
    space;
  return { folder: pane.folder, branch: pane.branch };
}
