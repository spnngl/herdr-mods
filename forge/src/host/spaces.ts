import { focused, panes, spaces } from "herdr";
import { livePlace } from "../core/places";
import type { Place } from "../core/places";

/** A Herdr space, where its terminals are now. */
export interface LiveSpace extends Place {
  readonly id: string;
  readonly name: string;
  readonly machine: string | null;
}

/** Herdr's spaces, each in its live folder: `SpaceInfo.folder` is only where it was made. */
export function liveSpaces(): LiveSpace[] {
  const all = panes();
  return spaces().map((space) => ({
    id: space.id,
    name: space.name,
    machine: space.machine,
    ...livePlace(space, all),
  }));
}

/** Changes when a space moves, is renamed, comes or goes, or another is focused. */
export const spacesSignature = (): string =>
  JSON.stringify([focused()?.space ?? null, liveSpaces()]);
