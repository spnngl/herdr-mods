import { div } from "gpui-kit";
import type { Element } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import type { Theme } from "gpui-base";
import { KEYS } from "../core/help";

/** The keys, in place of the list and the detail. */
export const help = (t: Theme): Element =>
  v_flex()
    .id("forge-help")
    .flex_1()
    .min_h(0)
    .overflow_y_scroll()
    .p(16)
    .gap(6)
    .child(div().text_color(t.muted_foreground).child("Keys  ·  esc or ? closes"))
    .children(
      KEYS.map(([keys, does]) =>
        h_flex()
          .gap(12)
          .child(div().w(90).flex_none().font_family(t.typography.mono).child(keys))
          .child(div().flex_1().min_w(0).child(does)),
      ),
    );
