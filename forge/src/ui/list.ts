import { div } from "gpui-kit";
import type { Color, Context, Element } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import type { Theme } from "gpui-base";
import type { AccountChip, InboxRow, ListView, PrRow, Row } from "../core/view";
import { GREEN, ciMark } from "./style";

const ROW_HEIGHT = 30;

export interface ListHandlers {
  readonly selected: Row | null;
  readonly click: (row: Row, cx: Context) => void;
}

function chip(account: AccountChip, t: Theme): Element {
  const base = h_flex()
    .gap(4)
    .px(6)
    .h(20)
    .items_center()
    .rounded(5)
    .border_1()
    .border_color(t.border)
    .text_size(11);
  switch (account.status) {
    case "loading":
      return base.text_color(t.muted_foreground).child(`${account.id} …`);
    case "ok":
      return base.text_color(t.foreground).child(account.busy ? `${account.id} ↻` : account.id);
    case "error": {
      const retry = account.retryInMin > 0 ? ` · retry in ${account.retryInMin} min` : "";
      return base
        .text_color(t.destructive)
        .border_color(t.destructive)
        .child(`${account.id} ⚠ ${account.message}${retry}`);
    }
    default:
      account satisfies never;
      throw new Error("unknown account chip");
  }
}

export function chips(accounts: readonly AccountChip[], t: Theme): Element {
  return h_flex()
    .gap(6)
    .flex_wrap()
    .children(accounts.map((account) => chip(account, t)));
}

const tag = (text: string, color: Color): Element =>
  div().flex_none().text_size(11).text_color(color).child(text);

function prRow(row: PrRow, t: Theme): Element {
  const ci = row.ci === null ? null : ciMark(row.ci, t);
  return h_flex()
    .gap(8)
    .child(
      div()
        .w(12)
        .flex_none()
        .text_color(ci?.color ?? t.muted_foreground)
        .child(ci?.glyph ?? " "),
    )
    .child(
      div()
        .flex_none()
        .text_size(12)
        .text_color(t.muted_foreground)
        .child(`${row.repo}#${row.number}`),
    )
    .child(
      div()
        .flex_1()
        .min_w(0)
        .truncate()
        .text_color(row.draft ? t.muted_foreground : t.foreground)
        .when(row.actionable, (el) => el.font_semibold())
        .child(row.draft ? `[draft] ${row.title}` : row.title),
    )
    .when(row.review === "approved", (el) => el.child(tag("approved", GREEN)))
    .when(row.review === "changes_requested", (el) => el.child(tag("changes", t.destructive)))
    .when(row.conflicts, (el) => el.child(tag("conflicts", t.destructive)))
    .when(row.unread > 0, (el) => el.child(tag(`● ${row.unread}`, t.primary)))
    .child(tag(row.author, t.muted_foreground))
    .child(div().w(28).flex_none().text_size(11).text_color(t.muted_foreground).child(row.age));
}

function inboxRow(row: InboxRow, t: Theme): Element {
  return h_flex()
    .gap(8)
    .child(div().flex_none().text_size(12).text_color(t.muted_foreground).child(row.repo))
    .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(row.title))
    .child(tag(row.reason.replaceAll("_", " "), t.muted_foreground))
    .child(div().w(28).flex_none().text_size(11).text_color(t.muted_foreground).child(row.age));
}

function rowElement(item: Row, { selected, click }: ListHandlers, t: Theme): Element {
  const content = item.kind === "pr" ? prRow(item, t) : inboxRow(item, t);
  return div()
    .id(item.id)
    .h(ROW_HEIGHT)
    .flex()
    .items_center()
    .px(10)
    .mx(4)
    .rounded(6)
    .text_size(13)
    .cursor_pointer()
    .when(item.id === selected?.id, (el) => el.bg(t.selection))
    .hover((style) => style.bg(t.secondary))
    .on_click((_event, cx) => click(item, cx))
    .child(content.w_full());
}

/**
 * The sections and their rows, all direct children of one scroll area, and
 * the child index of the selected row, for `scroll_to_item`.
 */
export function sections(
  view: ListView,
  handlers: ListHandlers,
  t: Theme,
): { children: Element[]; selectedChild: number } {
  const children: Element[] = [];
  let selectedChild = -1;
  for (const section of view.sections) {
    children.push(
      h_flex()
        .px(14)
        .pt(10)
        .pb(4)
        .gap(6)
        .text_size(11)
        .font_semibold()
        .text_color(t.muted_foreground)
        .child(section.title)
        .child(String(section.rows.length)),
    );
    for (const item of section.rows) {
      if (item.id === handlers.selected?.id) selectedChild = children.length;
      children.push(rowElement(item, handlers, t));
    }
  }
  if (view.rows.length === 0) {
    children.push(v_flex().p(14).text_color(t.muted_foreground).child("Nothing here."));
  }
  return { children, selectedChild };
}
