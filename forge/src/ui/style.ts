import type { Color } from "gpui-kit";
import type { Theme } from "gpui-base";
import type { CiState } from "../core/model";

/** The theme has no green or amber of its own. */
export const GREEN: Color = "#3fae6a";
export const AMBER: Color = "#d9a33f";

/** The glyph and color that stand for a CI state. */
export function ciMark(
  state: CiState,
  t: Theme,
): { readonly glyph: string; readonly color: Color } {
  switch (state) {
    case "success":
      return { glyph: "✓", color: GREEN };
    case "failure":
      return { glyph: "✗", color: t.destructive };
    case "running":
      return { glyph: "●", color: AMBER };
    case "queued":
      return { glyph: "○", color: AMBER };
    case "canceled":
      return { glyph: "⊘", color: t.muted_foreground };
    case "manual":
      return { glyph: "▷", color: t.muted_foreground };
    case "neutral":
    case "skipped":
      return { glyph: "–", color: t.muted_foreground };
    default:
      state satisfies never;
      throw new Error("unknown CI state");
  }
}
