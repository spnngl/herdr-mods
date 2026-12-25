import { div } from "gpui-kit";
import type { Color, Context, Element } from "gpui-kit";
import { HoverCard, v_flex } from "gpui-base";
import type { Theme } from "gpui-base";
import type { CardView, Tone } from "../core/card";
import { AMBER, GREEN } from "./style";

/** Rest this long on a row before its card opens, ms: a sweep opens none. */
const OPEN_DELAY = 300;
/** Leave the row this long before its card closes, ms. */
const CLOSE_DELAY = 100;
const WIDTH = 380;

function toneColor(tone: Tone, t: Theme): Color {
  switch (tone) {
    case "plain":
      return t.foreground;
    case "muted":
      return t.muted_foreground;
    case "good":
      return GREEN;
    case "wait":
      return AMBER;
    case "bad":
      return t.destructive;
    default:
      tone satisfies never;
      throw new Error("unknown tone");
  }
}

const card = (view: CardView, t: Theme): Element =>
  v_flex()
    .w(WIDTH)
    .p(12)
    .gap(5)
    .rounded(8)
    .border_1()
    .border_color(t.border)
    .bg(t.surface)
    .shadow_lg()
    .text_size(12)
    .text_color(t.surface_foreground)
    .child(div().text_size(11).text_color(t.muted_foreground).child(view.ref))
    .child(div().text_size(13).font_semibold().child(view.title))
    .children(view.lines.map((line) => div().text_color(toneColor(line.tone, t)).child(line.text)));

/** `row`, with a card beside it while the pointer rests there. `view` is `null` while closed. */
export const withCard = (
  id: string,
  row: Element,
  view: CardView | null,
  change: (open: boolean, cx: Context) => void,
  t: Theme,
): Element =>
  HoverCard.new(`card:${id}`)
    // Right of the row: below it, the card would cover the next rows and hold
    // the pointer moving down to them.
    .anchor("left_center")
    .open_delay(OPEN_DELAY)
    .close_delay(CLOSE_DELAY)
    .on_open_change(change)
    .trigger(row)
    .content(view === null ? div() : card(view, t));
