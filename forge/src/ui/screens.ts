import { div } from "gpui-kit";
import type { Color, Context, Element } from "gpui-kit";
import { Input, h_flex, v_flex } from "gpui-base";
import type { InputState, ScrollHandle, Theme } from "gpui-base";
import type { ConfigState } from "../core/config";
import type { AccountChip } from "../core/view";
import { chips } from "./list";
import type { PickAccount } from "./list";

const EXAMPLE = JSON.stringify(
  {
    accounts: [
      { id: "gh", forge: "github", host: "github.com", token_command: ["gh", "auth", "token"] },
    ],
  },
  null,
  2,
);

/** A muted line in place of the list. */
export const message = (text: string, t: Theme): Element =>
  div().p(16).text_color(t.muted_foreground).child(text);

/** What is wrong with forge.json: a line, then `mono` text. */
const configNote = (text: string, mono: string, color: Color, t: Theme): Element =>
  v_flex()
    .p(16)
    .gap(8)
    .child(text)
    .child(div().font_family(t.typography.mono).text_size(12).text_color(color).child(mono));

/** The screen for a forge.json that is not ready. */
export function configScreen(
  config: Exclude<ConfigState, { kind: "ok" }>,
  path: string,
  t: Theme,
): Element {
  switch (config.kind) {
    case "loading":
      return message("Reading forge.json…", t);
    case "missing":
      return configNote(
        `No forge.json yet. Create ${path}, for example:`,
        EXAMPLE,
        t.muted_foreground,
        t,
      );
    case "invalid":
      return configNote(`${path} is not valid:`, config.message, t.destructive, t);
    default:
      config satisfies never;
      throw new Error("unknown config state");
  }
}

/** What the list shows: the PRs and the rest of the listing, or the workflow runs. */
export type Tab = "prs" | "runs";

const TABS: readonly (readonly [tab: Tab, label: string])[] = [
  ["prs", "PRs"],
  ["runs", "Actions"],
];

const tabs = (shown: Tab, pick: (tab: Tab, cx: Context) => void, t: Theme): Element =>
  h_flex()
    .flex_none()
    .gap(2)
    .children(
      TABS.map(([tab, label]) =>
        div()
          .id(`tab:${tab}`)
          .px(8)
          .h(20)
          .flex()
          .items_center()
          .rounded(5)
          .text_size(12)
          .cursor_pointer()
          .text_color(tab === shown ? t.foreground : t.muted_foreground)
          .when(tab === shown, (el) => el.bg(t.secondary).font_semibold())
          .on_click((_event, cx) => pick(tab, cx))
          .child(label),
      ),
    );

/** The tabs, the account chips, and the dev window's fetch count when given. */
export const header = (
  tab: Tab,
  pickTab: (tab: Tab, cx: Context) => void,
  accounts: readonly AccountChip[],
  pick: PickAccount,
  fetches: number | null,
  t: Theme,
) =>
  h_flex()
    .p(10)
    .gap(10)
    .items_center()
    .border_b(1)
    .border_color(t.border)
    .child(tabs(tab, pickTab, t))
    // As wide as what is left, so a long error is cut instead of overflowing.
    .child(chips(accounts, pick, t).flex_1().min_w(0))
    .children(
      fetches === null
        ? []
        : [div().text_size(11).text_color(t.muted_foreground).child(`fetches ${fetches}`)],
    );

/** The filter field, with what is wrong in it, over the scrolling rows; `leave` runs when the pointer leaves those. */
export const listColumn = (
  filter: InputState,
  error: string | null,
  typing: boolean,
  scroll: ScrollHandle,
  rows: Element[],
  leave: (cx: Context) => void,
  t: Theme,
): Element =>
  v_flex()
    .flex_1()
    .min_w(0)
    .h_full()
    .child(
      h_flex()
        .mx(10)
        .my(8)
        .h(30)
        .px(8)
        .items_center()
        .rounded(6)
        .border_1()
        .border_color(typing ? t.ring : t.border)
        .child(Input.new(filter).flex_1().h_full().text_size(12.5))
        .children(
          error === null
            ? []
            : [div().flex_none().text_size(11).text_color(t.destructive).child(error)],
        ),
    )
    .child(
      v_flex()
        .id("forge-rows")
        .flex_1()
        .min_h(0)
        .overflow_y_scroll()
        .track_scroll(scroll)
        .on_hover((hovered, cx) => {
          if (!hovered) leave(cx);
        })
        .pb(8)
        .children(rows),
    );

/** The list with the detail pane beside it, ringed while it has the keys. */
export const besides = (list: Element, pane: Element, paneFocused: boolean, t: Theme): Element =>
  h_flex()
    .flex_1()
    .min_h(0)
    .child(list)
    .child(
      div()
        .w(380)
        .flex_none()
        .h_full()
        .border_l(1)
        .border_color(paneFocused ? t.ring : t.border)
        .child(pane),
    );
