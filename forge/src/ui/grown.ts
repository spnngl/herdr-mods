import { div } from "gpui-kit";
import type { Color, Element } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import type { Theme } from "gpui-base";
import { GROWN_LINES } from "../core/grown";
import type { BarPart, GrownView, Tone } from "../core/grown";
import { AMBER, GREEN, ciMark } from "./style";

const BAR_HEIGHT = 4;
const LINE_HEIGHT = 17;
const GAP = 4;

/** The height of `grownPart`, the same for every row. */
export const GROWN_PART = BAR_HEIGHT + GAP + GROWN_LINES * LINE_HEIGHT;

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

/** The empty part of a bar: faint in every theme, where a border can be bright. */
const track = (t: Theme): Element => div().h_full().bg(t.muted_foreground).opacity(0.25);

/** The jobs by state, each part as wide as its count; a plain track without jobs. */
const jobsBar = (bar: readonly BarPart[], t: Theme): Element =>
  h_flex()
    .flex_none()
    .w_full()
    .h(BAR_HEIGHT)
    .gap(1)
    .rounded_full()
    .overflow_hidden()
    .when(bar.length === 0, (el) => el.child(track(t).w_full()))
    .children(
      bar.map(({ state, count }) =>
        div().h_full().flex_basis(0).flex_grow(count).min_w(3).bg(ciMark(state, t).color),
      ),
    );

/** What a row shows under itself while it is grown. */
export const grownPart = (view: GrownView, t: Theme): Element =>
  v_flex()
    .w_full()
    .min_w(0)
    .child(jobsBar(view.bar, t))
    .child(div().flex_none().h(GAP))
    .children(
      view.lines.map((line) =>
        div()
          .flex_none()
          .h(LINE_HEIGHT)
          .line_height(`${LINE_HEIGHT}px`)
          .text_size(11.5)
          .truncate()
          .text_color(toneColor(line.tone, t))
          .child(line.text),
      ),
    );

/** How far a run is: a thin bar, filled to `share`, 0 to 1. */
export const progressBar = (share: number, t: Theme): Element =>
  h_flex()
    .w_full()
    .h(3)
    .rounded_full()
    .overflow_hidden()
    .child(
      div()
        .flex_none()
        .h_full()
        .w(`${Math.round(share * 100)}%`)
        .bg(AMBER),
    )
    .child(track(t).flex_1());
