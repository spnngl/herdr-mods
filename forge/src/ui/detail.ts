import { div } from "gpui-kit";
import type { Context, Element } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import type { Theme } from "gpui-base";
import type { Detail } from "../core/view";

export function detail(
  shown: Detail | null,
  open: (url: string, cx: Context) => void,
  t: Theme,
): Element {
  if (shown === null) {
    return v_flex().p(16).text_color(t.muted_foreground).child("Select a pull request.");
  }
  return v_flex()
    .p(16)
    .gap(10)
    .min_w(0)
    .child(div().text_size(12).text_color(t.muted_foreground).child(shown.ref))
    .child(div().text_size(15).font_semibold().text_color(t.foreground).child(shown.title))
    .child(
      v_flex()
        .gap(4)
        .text_size(12)
        .children(
          shown.facts.map((fact) =>
            h_flex()
              .gap(8)
              .child(div().w(72).flex_none().text_color(t.muted_foreground).child(fact.label))
              .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(fact.value)),
          ),
        ),
    )
    .child(
      div()
        .id("forge-open")
        .px(8)
        .py(4)
        .rounded(6)
        .border_1()
        .border_color(t.border)
        .text_size(12)
        .text_color(t.foreground)
        .cursor_pointer()
        .hover((style) => style.bg(t.secondary))
        .on_click((_event, cx) => open(shown.url, cx))
        .child("Open in browser  o"),
    );
}
