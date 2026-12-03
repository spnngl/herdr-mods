import { div } from "gpui-kit";
import type { Element } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import type { Theme } from "gpui-base";
import { helpRows } from "../core/help";
import { keyHint } from "../core/keymap";
import type { Keys } from "../core/keymap";

/** The title, with the keys that close the list. */
const closing = (keys: Keys): string => {
  const close = [keyHint(keys, "back"), keyHint(keys, "help")].filter((one) => one !== null);
  return close.length === 0 ? "Keys" : `Keys  ·  ${close.join(" or ")} closes`;
};

/** The keys, in place of the list and the detail. */
export const help = (keys: Keys, t: Theme): Element =>
  v_flex()
    .id("forge-help")
    .flex_1()
    .min_h(0)
    .overflow_y_scroll()
    .p(16)
    .gap(6)
    .child(div().text_color(t.muted_foreground).child(closing(keys)))
    .children(
      helpRows(keys).map(({ keys: shown, does }) =>
        h_flex()
          .gap(12)
          .child(div().w(110).flex_none().font_family(t.typography.mono).child(shown))
          .child(div().flex_1().min_w(0).child(does)),
      ),
    );
