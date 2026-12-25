import { div } from "gpui-kit";
import type { Context, Element } from "gpui-kit";
import { TextView, h_flex, v_flex } from "gpui-base";
import type { Theme } from "gpui-base";
import type { CommentView, DiscussionView, ExtraView, JobGroup, JobView } from "../core/detail";
import type { DetailView } from "../core/view";
import { CHECKS_ID } from "../core/detail";
import { jobMs, span } from "../core/stats";
import { GREEN, ciMark } from "./style";

/** Parts the copy builds: they need its retained state. */
export interface DetailSlots {
  /** "Open" and the writes the row offers. */
  readonly actions: Element;
  /** What the last write did. */
  readonly status: Element | null;
  /** Re-run and cancel for the job under the cursor. */
  readonly jobs: Element | null;
  /** The comment box, on a PR. */
  readonly composer: Element | null;
}

export interface DetailHandlers {
  /** The time of this render, for the jobs still running. */
  readonly now: number;
  /** Shows a job's log, or opens a job the forge serves no log for. */
  readonly pickJob: (job: JobView, cx: Context) => void;
  /** Folds or unfolds a resolved thread, or the checks (`CHECKS_ID`). */
  readonly toggleThread: (id: string, cx: Context) => void;
  /** The job up and down move to while the pane has focus; `null` without focus. */
  readonly cursor: string | null;
}

const heading = (text: string, t: Theme): Element =>
  div().pt(6).text_size(11).font_semibold().text_color(t.muted_foreground).child(text);

const markdown = (id: string, text: string): Element =>
  TextView.markdown(id, text).selectable(true).text_size(12.5);

function jobRow(job: JobView, handlers: DetailHandlers, t: Theme): Element {
  const mark = ciMark(job.state, t);
  return h_flex()
    .id(`job:${job.id}`)
    .gap(8)
    .px(6)
    .h(24)
    .rounded(5)
    .text_size(12)
    .cursor_pointer()
    .when(job.id === handlers.cursor, (el) => el.bg(t.selection))
    .hover((style) => style.bg(t.secondary))
    .on_click((_event, cx) => handlers.pickJob(job, cx))
    .child(div().w(12).flex_none().text_color(mark.color).child(mark.glyph))
    .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(job.name))
    .children(
      job.time === null
        ? []
        : [
            div()
              .flex_none()
              .text_size(11)
              .text_color(t.muted_foreground)
              .child(span(jobMs(job.time, handlers.now))),
          ],
    )
    .child(
      div()
        .flex_none()
        .text_size(11)
        .text_color(t.muted_foreground)
        .child(job.log ? "log" : "↗"),
    );
}

function jobGroup(group: JobGroup, handlers: DetailHandlers, t: Theme): Element {
  const mark = ciMark(group.state, t);
  return v_flex()
    .gap(1)
    .child(
      h_flex()
        .gap(8)
        .px(6)
        .text_size(12)
        .font_semibold()
        .child(div().w(12).flex_none().text_color(mark.color).child(mark.glyph))
        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(group.name)),
    )
    .children(group.jobs.map((job) => jobRow(job, handlers, t)));
}

function comment(id: string, item: CommentView, action: string, t: Theme): Element {
  return v_flex()
    .gap(4)
    .child(
      h_flex()
        .gap(6)
        .text_size(11.5)
        .child(div().font_semibold().text_color(t.foreground).child(item.author))
        .child(div().text_color(t.muted_foreground).child(`${action} · ${item.age}`)),
    )
    .child(markdown(id, item.body));
}

function discussion(item: DiscussionView, handlers: DetailHandlers, t: Theme): Element {
  const card = v_flex().gap(8).p(10).rounded(6).border_1().border_color(t.border).min_w(0);
  if (item.kind === "comment")
    return card.child(comment(`c:${item.id}`, item.comment, item.action, t));
  const count = item.comments.length === 1 ? "1 comment" : `${item.comments.length} comments`;
  const header = h_flex()
    .id(`thread:${item.id}`)
    .gap(6)
    .text_size(11.5)
    .text_color(t.muted_foreground)
    .when(item.resolved, (el) =>
      el.cursor_pointer().on_click((_event, cx) => handlers.toggleThread(item.id, cx)),
    )
    .child(item.resolved ? (item.folded ? "▸" : "▾") : "•")
    .child(div().flex_1().min_w(0).truncate().font_family(t.typography.mono).child(item.where))
    .child(item.resolved ? `resolved · ${count}` : count);
  if (item.folded) return card.child(header);
  return card
    .child(header)
    .children(
      item.comments.map((reply, i) =>
        comment(`t:${item.id}:${i}`, reply, i === 0 ? "commented" : "replied", t),
      ),
    );
}

function extra(view: ExtraView, handlers: DetailHandlers, slots: DetailSlots, t: Theme): Element[] {
  const note = (text: string) => div().text_size(12).text_color(t.muted_foreground).child(text);
  switch (view.kind) {
    case "none":
      return [];
    case "loading":
      return [note("Loading…")];
    case "error":
      return [div().text_size(12).text_color(t.destructive).child(view.message)];
    case "ok": {
      const parts: Element[] = [];
      if (view.stale !== null)
        parts.push(
          div().text_size(12).text_color(t.destructive).child(`Not refreshed: ${view.stale}`),
        );
      parts.push(heading("Checks", t));
      parts.push(
        view.groups.length === 0
          ? note("No checks on the head commit.")
          : view.checks === null
            ? v_flex()
                .gap(8)
                .children(view.groups.map((group) => jobGroup(group, handlers, t)))
            : h_flex()
                .id("forge-checks")
                .gap(8)
                .px(6)
                .h(24)
                .rounded(5)
                .text_size(12)
                .cursor_pointer()
                .hover((style) => style.bg(t.secondary))
                .on_click((_event, cx) => handlers.toggleThread(CHECKS_ID, cx))
                .child(div().w(12).flex_none().text_color(GREEN).child("✓"))
                .child(div().flex_1().text_color(t.foreground).child(view.checks))
                .child(div().text_color(t.muted_foreground).child("show")),
      );
      if (slots.jobs !== null) parts.push(slots.jobs);
      if (view.body !== null) {
        parts.push(heading("Description", t));
        parts.push(
          view.body.trim() === "" ? note("No description.") : markdown("forge-body", view.body),
        );
        parts.push(heading("Conversation", t));
        parts.push(
          view.discussions.length === 0
            ? note("No comments.")
            : v_flex()
                .gap(8)
                .children(view.discussions.map((item) => discussion(item, handlers, t))),
        );
        if (slots.composer !== null) parts.push(slots.composer);
      }
      return parts;
    }
    default:
      view satisfies never;
      throw new Error("unknown detail view");
  }
}

export function detail(
  shown: DetailView | null,
  fetched: ExtraView,
  handlers: DetailHandlers,
  slots: DetailSlots,
  t: Theme,
): Element {
  if (shown === null) {
    return v_flex().p(16).text_color(t.muted_foreground).child("Select a pull request.");
  }
  return (
    v_flex()
      // One id per row: each starts at its top, not where the last one was scrolled.
      .id(`forge-detail:${shown.url}`)
      .size_full()
      .overflow_y_scroll()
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
                .items_start()
                .gap(8)
                .child(div().w(72).flex_none().text_color(t.muted_foreground).child(fact.label))
                .child(div().flex_1().min_w(0).text_color(t.foreground).child(fact.value)),
            ),
          ),
      )
      .child(slots.actions)
      .children(slots.status === null ? [] : [slots.status])
      .children(extra(fetched, handlers, slots, t))
  );
}
