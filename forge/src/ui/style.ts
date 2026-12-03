import { div } from "gpui-kit";
import type { Color, Context, Element } from "gpui-kit";
import type { Theme } from "gpui-base";
import type { CiState } from "../core/model";
import { keyHint } from "../core/keymap";
import type { Command, Keys } from "../core/keymap";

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

/** A bordered button; `asking` marks one waiting for its second press. */
export const button = (
  id: string,
  label: string,
  click: (cx: Context) => void,
  t: Theme,
  asking = false,
): Element =>
  div()
    .id(id)
    .flex_none()
    .px(8)
    .py(4)
    .rounded(6)
    .border_1()
    .border_color(asking ? AMBER : t.border)
    .text_size(12)
    .text_color(asking ? AMBER : t.foreground)
    .cursor_pointer()
    .hover((style) => style.bg(t.secondary))
    .on_click((_event, cx) => click(cx))
    .child(label);

/** `label` and the first key of `command`, as a button shows them. */
export function withKey(label: string, keys: Keys, command: Command): string {
  const hint = keyHint(keys, command);
  return hint === null ? label : `${label}  ${hint}`;
}
