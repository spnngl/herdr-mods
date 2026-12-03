import { div } from "gpui-kit";
import type { Element } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import type { Theme } from "gpui-base";

/** The keys and what they do, as forge/README.md lists them. */
const KEYS: readonly (readonly [string, string])[] = [
  ["↑ ↓  k j", "Move in the list; in the detail, move between checks"],
  ["enter", "Open the detail; on a check, its log"],
  ["tab", "Switch between the list and the detail"],
  ["/", "Filter by repo, title, author, #N or !N"],
  ["o", "Open in the browser"],
  ["s", "Go to the space on this PR's branch"],
  ["r", "Refresh now (in a log: read it again)"],
  ["z", "Fold or unfold a stack"],
  ["m  a", "Merge, approve: press twice within 4 s"],
  ["d", "Delete the branch after the merge"],
  ["c", "Comment (⌘/ctrl-enter sends); in a log, copy it"],
  ["x", "Mark read"],
  ["w", "Check out into a worktree and open its space"],
  ["g", "Hand to your agent: review, fix CI, comments, conflicts, restack"],
  ["R  C  P", "On a check: re-run, cancel, start a manual job (press twice)"],
  ["esc", "Step back"],
  ["?", "Show or hide these keys"],
];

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
