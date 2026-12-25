import { div } from "gpui-kit";
import type { Color, Context, Element } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import type { Theme } from "gpui-base";
import type {
  AccountChip,
  BranchRow,
  CiRow,
  InboxRow,
  ListView,
  PrRow,
  Row,
  SectionView,
  SpaceChip,
  StackCell,
} from "../core/view";
import { barOf } from "../core/grown";
import type { GrownView } from "../core/grown";
import type { AccountId, CiState } from "../core/model";
import { GROWN_PART, grownPart, stateBar } from "./grown";
import { AMBER, GREEN, ciMark } from "./style";

/** Indent per stack level, after the fold toggle's room. */
const STACK_INDENT = { wide: 14, narrow: 8 } as const;
/** The least a title gets before its repo is cut. */
const TITLE_WIDTH = { wide: 140, narrow: 80 } as const;
const FOLD_WIDTH = 12;

/** A row's height at rest, logical px. */
export const ROW_HEIGHT = 30;
/** The same for a row of the Actions tab, which takes two lines. */
export const CI_HEIGHT = 46;
const LINE = 18;
/** The text of a row at rest, and of the grown one. */
const TEXT = { rest: 12, grown: 13 } as const;
/** How long a row takes to grow, and the one before it to shrink, ms. */
const GROW_MS = 110;
/** Between the cells of a row. */
const GAP = 8;
/** The disc of a CI row's state. */
const BADGE = 16;

export interface ListHandlers {
  readonly selected: Row | null;
  readonly click: (row: Row, cx: Context) => void;
  /** Opens `row`'s detail on its workflow run `run`. */
  readonly workflow: (row: Row, run: number, cx: Context) => void;
  /** Folds or opens the section that folds. */
  readonly foldSection: (cx: Context) => void;
  /** Shows a space. */
  readonly space: (id: string) => void;
  /** Folds or unfolds the stack under a bottom PR. */
  readonly fold: (stack: StackCell, cx: Context) => void;
  /** The row that is grown, and what it shows. */
  readonly grown: { readonly row: string; readonly view: GrownView } | null;
  /** The pointer came over a row, or left it. */
  readonly over: (row: Row, over: boolean, cx: Context) => void;
  /** A side panel: a row keeps its state, its title and one tag. */
  readonly narrow: boolean;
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
function stackCell(
  stack: StackCell | null,
  { fold, narrow }: Pick<ListHandlers, "fold" | "narrow">,
  t: Theme,
): Element[] {
  if (stack === null) return [];
  if (stack.fold === null)
    return [
      div()
        .flex_none()
        .w(FOLD_WIDTH + stack.depth * STACK_INDENT[narrow ? "narrow" : "wide"])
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

const ageCell = (age: string, t: Theme): Element =>
  div().w(28).flex_none().text_size(11).text_color(t.muted_foreground).child(age);

/** `text` on one line, or on two while its row is grown. */
function title(text: string, color: Color, grown: boolean): Element {
  const cell = div().flex_1().min_w(0).text_color(color).child(text);
  return grown
    ? cell
        .whitespace_normal()
        .max_h(LINE * 2)
        .overflow_hidden()
    : cell.truncate();
}

const repoCell = (path: string, narrow: boolean, t: Theme): Element =>
  div()
    .min_w(0)
    .truncate()
    .text_size(12)
    .text_color(t.muted_foreground)
    // A side panel has no room for the groups a repo is in.
    .child(narrow ? path.slice(path.lastIndexOf("/") + 1) : path);

/** What to know of a PR beside its title, what needs you first. */
const prTags = (row: PrRow, t: Theme): Element[] => [
  ...(row.conflicts ? [tag("conflicts", t.destructive)] : []),
  ...(row.review === "changes_requested" ? [tag("changes", t.destructive)] : []),
  ...(row.restack === null ? [] : [tag("restack", AMBER)]),
  ...(row.review === "approved" ? [tag("approved", GREEN)] : []),
  ...(row.autoMerge ? [tag("auto-merge", GREEN)] : []),
];

function prRow(row: PrRow, grown: boolean, handlers: ListHandlers, t: Theme): Element {
  const { space: show, narrow } = handlers;
  const { stack } = row;
  const hidden = stack?.fold?.hidden ?? 0;
  // Narrow, the root right above says the repo, and the indent the place.
  const under = narrow && stack !== null && stack.fold === null && stack.rootRow !== null;
  // Narrow, one tag; none once grown, where the merge line says it.
  const tags = prTags(row, t).slice(0, narrow ? (grown ? 0 : 1) : undefined);
  return h_flex()
    .items_start()
    .gap(GAP)
    .child(ciCell(row.ci, t))
    .children(stackCell(stack, handlers, t))
    .child(
      // The repo is cut, never the number, once the title is at its least width.
      h_flex()
        .min_w(0)
        .children(under ? [] : [repoCell(row.repo, narrow, t)])
        .child(
          div().flex_none().text_size(12).text_color(t.muted_foreground).child(row.numberLabel),
        ),
    )
    .children(stack === null || under ? [] : [tag(stack.position, t.muted_foreground)])
    .child(
      title(
        row.draft ? `[draft] ${row.title}` : row.title,
        row.draft ? t.muted_foreground : t.foreground,
        grown,
      )
        .min_w(TITLE_WIDTH[narrow ? "narrow" : "wide"])
        .when(row.actionable, (el) => el.font_semibold()),
    )
    .children(tags)
    .when(hidden > 0, (el) => el.child(tag(`+${hidden}`, t.muted_foreground)))
    .when(row.unread > 0, (el) => el.child(tag(`● ${row.unread}`, t.primary)))
    .children(spaceChips(row.spaces, show, t))
    .children(row.lines === null || narrow ? [] : [tag(row.lines, t.muted_foreground)])
    .children(narrow ? [] : [tag(row.author, t.muted_foreground)])
    .child(ageCell(row.age, t));
}

const branchRow = (row: BranchRow, grown: boolean, handlers: ListHandlers, t: Theme): Element =>
  h_flex()
    .items_start()
    .gap(GAP)
    .child(ciCell(row.ci, t))
    .child(repoCell(row.repo, handlers.narrow, t))
    .child(title(row.branch, t.foreground, grown))
    .children(spaceChips(row.spaces, handlers.space, t))
    .child(tag(row.ci ?? "no CI", t.muted_foreground));

const inboxRow = (row: InboxRow, grown: boolean, { narrow }: ListHandlers, t: Theme): Element =>
  h_flex()
    .items_start()
    .gap(GAP)
    .child(repoCell(row.repo, narrow, t))
    .child(title(row.title, t.foreground, grown).min_w(140))
    .children(narrow ? [] : [tag(row.reason.replaceAll("_", " "), t.muted_foreground)])
    .child(ageCell(row.age, t));

/** A CI state as a filled disc: seen before it is read. */
function badge(state: CiState, t: Theme): Element {
  const { glyph, color } = ciMark(state, t);
  return div()
    .flex_none()
    .w(BADGE)
    .h(BADGE)
    .mt(1)
    .flex()
    .items_center()
    .justify_center()
    .rounded_full()
    .bg(color)
    .text_size(10)
    .font_semibold()
    .text_color(t.background)
    .child(glyph);
}

/** The PR or branch, over its workflows by state: a bar and a count. */
const ciRow = (row: CiRow, grown: boolean, handlers: ListHandlers, t: Theme): Element =>
  h_flex()
    .items_start()
    .gap(GAP)
    .child(badge(row.ci, t))
    .child(
      v_flex()
        .flex_1()
        .min_w(0)
        .child(
          h_flex()
            .items_start()
            .gap(GAP)
            .child(repoCell(row.repo, handlers.narrow, t))
            .child(title(row.subject, t.foreground, grown).min_w(140))
            .children(spaceChips(row.spaces, handlers.space, t))
            .child(ageCell(row.age, t)),
        )
        .child(
          h_flex()
            .items_center()
            .gap(GAP)
            .child(
              div()
                .flex_1()
                .min_w(40)
                .child(stateBar(barOf(row.workflows), t)),
            )
            .child(
              div()
                .min_w(0)
                .truncate()
                .text_size(11)
                .text_color(t.muted_foreground)
                .child(row.summary),
            ),
        ),
    );

function content(item: Row, grown: boolean, handlers: ListHandlers, t: Theme): Element {
  switch (item.kind) {
    case "pr":
      return prRow(item, grown, handlers, t);
    case "branch":
      return branchRow(item, grown, handlers, t);
    case "inbox":
      return inboxRow(item, grown, handlers, t);
    case "ci":
      return ciRow(item, grown, handlers, t);
    default:
      item satisfies never;
      throw new Error("unknown row");
  }
}

/**
 * A row. All the rows of a list grow by the same height, at the same speed:
 * as one shrinks and the next grows, that one stays under the pointer.
 */
function rowElement(item: Row, handlers: ListHandlers, t: Theme): Element {
  const { selected, click, over, workflow } = handlers;
  const view = handlers.grown?.row === item.id ? handlers.grown.view : null;
  const rest = item.kind === "ci" ? CI_HEIGHT : ROW_HEIGHT;
  // A row at rest is centered; growing must not move its first line.
  const top = item.kind === "ci" ? 4 : (ROW_HEIGHT - LINE) / 2;
  return (
    v_flex()
      .id(item.id)
      .flex_none()
      // Room for the title's second line, then the part under it.
      .h(view === null ? rest : rest + LINE + GROWN_PART[view.kind])
      .transition("height", { duration: GROW_MS, easing: "ease-out" })
      .overflow_hidden()
      .pt(top)
      .px(10)
      .mx(4)
      .rounded(6)
      .text_size(view === null ? TEXT.rest : TEXT.grown)
      .line_height(`${LINE}px`)
      .cursor_pointer()
      .when(view !== null, (el) => el.bg(t.secondary))
      .when(item.id === selected?.id, (el) => el.bg(t.selection))
      .hover((style) => style.bg(t.secondary))
      .on_hover((hovered, cx) => over(item, hovered, cx))
      .on_click((_event, cx) => click(item, cx))
      .child(
        content(item, view !== null, handlers, t)
          .w_full()
          .flex_none(),
      )
      .children(
        view === null
          ? []
          : [
              div()
                .w_full()
                .pt(4)
                .pl(item.kind === "ci" ? BADGE + GAP : 0)
                .child(grownPart(view, (run, cx) => workflow(item, run, cx), t)),
            ],
      )
  );
}

/** The Actions tab's sections have the color of their rows. */
const sectionColor = (id: SectionView["id"], t: Theme): Color => {
  if (id === "failed") return t.destructive;
  if (id === "running" || id === "waiting") return AMBER;
  return id === "passed" ? GREEN : t.muted_foreground;
};

/** A section's title and count; a click folds or opens one that folds. */
function sectionHeader(section: SectionView, fold: ListHandlers["foldSection"], t: Theme): Element {
  const header = h_flex()
    .id(`section:${section.id}`)
    .px(14)
    .pt(10)
    .pb(4)
    .gap(6)
    .text_size(11)
    .font_semibold()
    .text_color(sectionColor(section.id, t))
    .child(section.title);
  if (section.fold === null) return header.child(String(section.rows.length));
  return header
    .cursor_pointer()
    .on_click((_event, cx) => fold(cx))
    .child(String(section.fold.count))
    .child(section.fold.folded ? "▸" : "▾");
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
    children.push(sectionHeader(section, handlers.foldSection, t));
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
  const folded = view.sections.some((section) => section.fold !== null);
  if (view.rows.length === 0 && view.notes.length === 0 && !folded) {
    children.push(v_flex().p(14).text_color(t.muted_foreground).child("Nothing here."));
  }
  return { children, selectedChild };
}
