import { div } from "gpui-kit";
import type { Color, Context, Element } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import type { Theme } from "gpui-base";
import { GROWN_LINES, GROWN_WORKFLOWS } from "../core/grown";
import type { BarPart, GrownLine, GrownView, GrownWorkflow, Tone } from "../core/grown";
import { AMBER, GREEN, ciMark } from "./style";

const BAR_HEIGHT = 4;
const LINE_HEIGHT = 17;
const GAP = 4;

/** The height of `grownPart`, the same for every row of a list: one list has one kind. */
export const GROWN_PART: Readonly<Record<GrownView["kind"], number>> = {
  checks: BAR_HEIGHT + GAP + GROWN_LINES * LINE_HEIGHT,
  // The merge line comes under the workflows.
  workflows: (GROWN_WORKFLOWS + 1) * LINE_HEIGHT,
};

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

/** Jobs or workflows by state, each part as wide as its count; a plain track without any. */
export const stateBar = (bar: readonly BarPart[], t: Theme): Element =>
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

const textLine = (line: GrownLine, t: Theme): Element =>
  div()
    .flex_none()
    .h(LINE_HEIGHT)
    .line_height(`${LINE_HEIGHT}px`)
    .text_size(11.5)
    .truncate()
    .text_color(toneColor(line.tone, t))
    .child(line.text);

/** Shows a workflow's run in the detail. */
export type OpenWorkflow = (run: number, cx: Context) => void;

/** A workflow: its state, its failed jobs, how far it is and its time. A click opens it, not the row. */
function workflowLine(workflow: GrownWorkflow, open: OpenWorkflow, t: Theme): Element {
  const { run, name, state, failed, progress, time } = workflow;
  const mark = ciMark(state, t);
  return h_flex()
    .id(`workflow:${run}`)
    .flex_none()
    .h(LINE_HEIGHT)
    .line_height(`${LINE_HEIGHT}px`)
    .gap(6)
    .items_center()
    .rounded(4)
    .text_size(11.5)
    .cursor_pointer()
    .hover((style) => style.bg(t.selection))
    .on_click((_event, cx) => {
      cx.stop_propagation();
      open(run, cx);
    })
    .child(div().w(12).flex_none().text_color(mark.color).child(mark.glyph))
    .child(div().min_w(0).truncate().text_color(t.foreground).child(name))
    .child(
      div()
        .flex_1()
        .min_w(0)
        .truncate()
        .text_color(t.destructive)
        .child(failed ?? ""),
    )
    .children(progress === null ? [] : [div().w(48).flex_none().child(progressBar(progress, t))])
    .children(time === null ? [] : [div().flex_none().text_color(t.muted_foreground).child(time)]);
}

/** What a row shows under itself while it is grown. */
export function grownPart(view: GrownView, open: OpenWorkflow, t: Theme): Element {
  const part = v_flex().w_full().min_w(0);
  if (view.kind === "checks")
    return part
      .child(stateBar(view.bar, t))
      .child(div().flex_none().h(GAP))
      .children(view.lines.map((line) => textLine(line, t)));
  const { workflows, others, merge } = view;
  return part
    .children(workflows.map((workflow) => workflowLine(workflow, open, t)))
    .children(others === null ? [] : [textLine({ text: others, tone: "muted" }, t)])
    .children(merge === null ? [] : [textLine(merge, t)]);
}

/** How far a run is: a thin bar, filled to `share`, 0 to 1. */
const progressBar = (share: number, t: Theme): Element =>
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
