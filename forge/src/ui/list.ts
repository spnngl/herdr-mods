import { div } from "gpui-kit";
import type { Color, Context, Element } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import type { Theme } from "gpui-base";
import type {
  AccountChip,
  BranchRow,
  InboxRow,
  ListView,
  PrRow,
  Row,
  RunRow,
  SpaceChip,
  StackCell,
} from "../core/view";
import type { CardView } from "../core/card";
import type { AccountId } from "../core/model";
import { withCard } from "./card";
import { AMBER, GREEN, ciMark } from "./style";

/** Indent per stack level, after the fold toggle's room. */
const STACK_INDENT = 14;
const FOLD_WIDTH = 12;

/** A list row's height, logical px. */
export const ROW_HEIGHT = 30;

export interface ListHandlers {
  readonly selected: Row | null;
  readonly click: (row: Row, cx: Context) => void;
  /** Shows a space. */
  readonly space: (id: string) => void;
  /** Folds or unfolds the stack under a bottom PR. */
  readonly fold: (stack: StackCell, cx: Context) => void;
  /** The row whose card is open, and what it shows. */
  readonly card: { readonly row: string; readonly view: CardView } | null;
  /** The pointer rests on a row, or left it. */
  readonly hover: (row: Row, open: boolean, cx: Context) => void;
}

/** Picks an account: alone, or with ⌘ or ctrl, hides or shows just it. */
export type PickAccount = (id: AccountId, one: boolean, cx: Context) => void;

function chip(account: AccountChip, pick: PickAccount, t: Theme): Element {
  const base = h_flex()
    .id(`account:${account.id}`)
    .cursor_pointer()
    .on_click((event, cx) =>
      pick(account.id, event.modifiers.platform || event.modifiers.control, cx),
    )
    .opacity(account.hidden ? 0.4 : 1)
    .gap(4)
    .px(6)
    .h(20)
    .items_center()
    .rounded(5)
    .border_1()
    .max_w_full()
    .overflow_hidden()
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
        .child(div().min_w(0).truncate().child(`${account.id} ⚠ ${account.message}${retry}`));
    }
    default:
      account satisfies never;
      throw new Error("unknown account chip");
  }
}

export function chips(accounts: readonly AccountChip[], pick: PickAccount, t: Theme): Element {
  return h_flex()
    .gap(6)
    .flex_wrap()
    .children(accounts.map((account) => chip(account, pick, t)));
}

const tag = (text: string, color: Color): Element =>
  div().flex_none().text_size(11).text_color(color).child(text);

function ciCell(state: PrRow["ci"], t: Theme): Element {
  const ci = state === null ? null : ciMark(state, t);
  return div()
    .w(12)
    .flex_none()
    .text_color(ci?.color ?? t.muted_foreground)
    .child(ci?.glyph ?? " ");
}

/** A chip per space; a click shows the space, not the row. */
const spaceChips = (
  spaces: readonly SpaceChip[],
  show: ListHandlers["space"],
  t: Theme,
): Element[] =>
  spaces.map((space) =>
    div()
      .id(`space:${space.id}`)
      .flex_none()
      .px(5)
      .rounded(4)
      .text_size(11)
      .bg(t.secondary)
      .text_color(t.secondary_foreground)
      .cursor_pointer()
      .on_click((_event, cx) => {
        cx.stop_propagation();
        show(space.id);
      })
      .child(space.name),
  );

/** The indent and, on a stack's bottom PR, its fold toggle; a click on it does not select the row. */
function stackCell(stack: StackCell | null, fold: ListHandlers["fold"], t: Theme): Element[] {
  if (stack === null) return [];
  if (stack.fold === null)
    return [
      div()
        .flex_none()
        .w(FOLD_WIDTH + stack.depth * STACK_INDENT)
        .text_right()
        .text_color(t.muted_foreground)
        .child("└"),
    ];
  return [
    div()
      .id(`fold:${stack.root}`)
      .flex_none()
      .w(FOLD_WIDTH)
      .text_color(t.muted_foreground)
      .cursor_pointer()
      .on_click((_event, cx) => {
        cx.stop_propagation();
        fold(stack, cx);
      })
      .child(stack.fold.folded ? "▸" : "▾"),
  ];
}

function prRow(row: PrRow, { space: show, fold }: ListHandlers, t: Theme): Element {
  const { stack } = row;
  const hidden = stack?.fold?.hidden ?? 0;
  return h_flex()
    .gap(8)
    .child(ciCell(row.ci, t))
    .children(stackCell(stack, fold, t))
    .child(
      // The repo is cut, never the number, once the title is at its least width.
      h_flex()
        .min_w(0)
        .text_size(12)
        .text_color(t.muted_foreground)
        .child(div().min_w(0).truncate().child(row.repo))
        .child(div().flex_none().child(row.numberLabel)),
    )
    .children(stack === null ? [] : [tag(stack.position, t.muted_foreground)])
    .child(
      div()
        .flex_1()
        .min_w(140)
        .truncate()
        .text_color(row.draft ? t.muted_foreground : t.foreground)
        .when(row.actionable, (el) => el.font_semibold())
        .child(row.draft ? `[draft] ${row.title}` : row.title),
    )
    .when(row.review === "approved", (el) => el.child(tag("approved", GREEN)))
    .when(row.review === "changes_requested", (el) => el.child(tag("changes", t.destructive)))
    .when(row.autoMerge, (el) => el.child(tag("auto-merge", GREEN)))
    .when(row.conflicts, (el) => el.child(tag("conflicts", t.destructive)))
    .when(row.restack !== null, (el) => el.child(tag("restack", AMBER)))
    .when(hidden > 0, (el) => el.child(tag(`+${hidden}`, t.muted_foreground)))
    .when(row.unread > 0, (el) => el.child(tag(`● ${row.unread}`, t.primary)))
    .children(spaceChips(row.spaces, show, t))
    .children(row.lines === null ? [] : [tag(row.lines, t.muted_foreground)])
    .child(tag(row.author, t.muted_foreground))
    .child(div().w(28).flex_none().text_size(11).text_color(t.muted_foreground).child(row.age));
}

function branchRow(row: BranchRow, show: ListHandlers["space"], t: Theme): Element {
  return h_flex()
    .gap(8)
    .child(ciCell(row.ci, t))
    .child(div().flex_none().text_size(12).text_color(t.muted_foreground).child(row.repo))
    .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(row.branch))
    .children(spaceChips(row.spaces, show, t))
    .child(tag(row.ci ?? "no CI", t.muted_foreground));
}

function inboxRow(row: InboxRow, t: Theme): Element {
  return h_flex()
    .gap(8)
    .child(div().flex_none().text_size(12).text_color(t.muted_foreground).child(row.repo))
    .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(row.title))
    .child(tag(row.reason.replaceAll("_", " "), t.muted_foreground))
    .child(div().w(28).flex_none().text_size(11).text_color(t.muted_foreground).child(row.age));
}

function runRow(row: RunRow, show: ListHandlers["space"], t: Theme): Element {
  return h_flex()
    .gap(8)
    .child(ciCell(row.ci, t))
    .child(div().flex_none().text_size(12).text_color(t.muted_foreground).child(row.repo))
    .child(div().flex_none().max_w(160).truncate().text_color(t.foreground).child(row.workflow))
    .child(div().flex_1().min_w(0).truncate().text_color(t.muted_foreground).child(row.subject))
    .children(spaceChips(row.spaces, show, t))
    .children(
      row.time === null
        ? []
        : [div().flex_none().text_size(11).text_color(t.muted_foreground).child(row.time)],
    )
    .child(div().w(28).flex_none().text_size(11).text_color(t.muted_foreground).child(row.age));
}

function content(item: Row, handlers: ListHandlers, t: Theme): Element {
  switch (item.kind) {
    case "pr":
      return prRow(item, handlers, t);
    case "branch":
      return branchRow(item, handlers.space, t);
    case "inbox":
      return inboxRow(item, t);
    case "run":
      return runRow(item, handlers.space, t);
    default:
      item satisfies never;
      throw new Error("unknown row");
  }
}

function rowElement(item: Row, handlers: ListHandlers, t: Theme): Element {
  const { selected, click, card, hover } = handlers;
  const row = div()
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
    .child(content(item, handlers, t).w_full());
  return withCard(
    item.id,
    row,
    card?.row === item.id ? card.view : null,
    (open, cx) => hover(item, open, cx),
    t,
  );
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
  const children: Element[] = view.notes.map((note) =>
    div().px(14).py(4).text_size(12).text_color(t.muted_foreground).child(note),
  );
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
    if (section.rows.length === 0 && section.note !== null) {
      children.push(
        div().px(14).py(4).text_size(12).text_color(t.muted_foreground).child(section.note),
      );
    }
    for (const item of section.rows) {
      if (item.id === handlers.selected?.id) selectedChild = children.length;
      children.push(rowElement(item, handlers, t));
    }
  }
  if (view.rows.length === 0 && view.notes.length === 0) {
    children.push(v_flex().p(14).text_color(t.muted_foreground).child("Nothing here."));
  }
  return { children, selectedChild };
}
