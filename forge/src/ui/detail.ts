import { div } from "gpui-kit";
import type { Context, Element } from "gpui-kit";
import { TextView, h_flex, v_flex } from "gpui-base";
import type { Theme } from "gpui-base";
import type { CommentView, DiscussionView, ExtraView, GroupView, JobView } from "../core/detail";
import type { DetailView } from "../core/view";
import { jobMs, span } from "../core/stats";
import { AMBER, button, ciMark } from "./style";

/** The write that starts a job; `asking` once it waits for its second press. */
export interface Start {
  readonly asking: boolean;
  readonly press: (cx: Context) => void;
}

/** Parts the copy builds: they need its retained state. */
export interface DetailSlots {
  /** "Open" and the writes the row offers. */
  readonly actions: Element;
  /** What the last write did. */
  readonly status: Element | null;
  /** Re-run and cancel for the job under the cursor. */
  readonly jobs: Element | null;
  /** Re-run and cancel for a workflow run. */
  readonly run: (group: GroupView) => Element | null;
  /** Starts a job left to start by hand; `null` when the forge does not let you. */
  readonly start: (job: JobView) => Start | null;
  /** The comment box, on a PR. */
  readonly composer: Element | null;
}

export interface DetailHandlers {
  /** The time of this render, for the jobs still running. */
  readonly now: number;
  /** Shows a job's log, or opens a job the forge serves no log for. */
  readonly pickJob: (job: JobView, cx: Context) => void;
  /** Folds or unfolds a resolved thread, or a group of checks by its `toggle`. */
  readonly toggle: (id: string, cx: Context) => void;
  /** The `Stop.id` up and down move to while the pane has focus; `null` without focus. */
  readonly cursor: string | null;
}

const heading = (text: string, t: Theme): Element =>
  div().pt(6).text_size(11).font_semibold().text_color(t.muted_foreground).child(text);

const markdown = (id: string, text: string): Element =>
  TextView.markdown(id, text).selectable(true).text_size(12.5);

/** What a click on the end of a job's line does; elsewhere on the line, it shows its log or page. */
function jobEnd(job: JobView, start: Start | null, t: Theme): Element {
  const end = div().flex_none().text_size(11);
  if (start === null) return end.text_color(t.muted_foreground).child(job.log ? "log" : "↗");
  return end
    .id("start")
    .px(5)
    .rounded(4)
    .bg(t.background)
    .border_1()
    .border_color(start.asking ? AMBER : t.border)
    .text_color(start.asking ? AMBER : t.foreground)
    .on_click((_event, cx) => {
      cx.stop_propagation();
      start.press(cx);
    })
    .child(start.asking ? "start?" : "start");
}

function jobRow(
  job: JobView,
  handlers: DetailHandlers,
  slots: Pick<DetailSlots, "start">,
  t: Theme,
): Element {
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
      job.stage === null
        ? []
        : [div().flex_none().text_size(11).text_color(t.muted_foreground).child(job.stage)],
    )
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
    .child(jobEnd(job, slots.start(job), t));
}

/** A workflow run: its state, what started it, its times, its writes, and its jobs. A click on its name folds it. */
function jobGroup(
  group: GroupView,
  handlers: DetailHandlers,
  slots: DetailSlots,
  t: Theme,
): Element {
  const { id, name, run, folded, facts } = group;
  const mark = ciMark(group.state, t);
  const block = v_flex()
    .id(`group:${id}`)
    .gap(1)
    .child(
      h_flex()
        .id("name")
        .gap(8)
        .px(6)
        .h(24)
        .rounded(5)
        .text_size(12)
        .cursor_pointer()
        .when(id === handlers.cursor, (el) => el.bg(t.selection))
        .hover((style) => style.bg(t.secondary))
        .on_click((_event, cx) => handlers.toggle(group.toggle, cx))
        .child(div().w(12).flex_none().text_color(mark.color).child(mark.glyph))
        .child(
          div().flex_1().min_w(0).truncate().font_semibold().text_color(t.foreground).child(name),
        )
        .child(div().flex_none().text_size(11).text_color(t.muted_foreground).child(group.counts))
        .child(
          div()
            .flex_none()
            .text_color(t.muted_foreground)
            .child(folded ? "▸" : "▾"),
        ),
    );
  if (folded) return block;
  const writes = slots.run(group);
  return block
    .children(
      facts === null
        ? []
        : [div().pl(26).pr(6).text_size(11).text_color(t.muted_foreground).child(facts)],
    )
    .children(
      run === null
        ? []
        : [
            h_flex()
              .pl(26)
              .py(4)
              .gap(6)
              .children(writes === null ? [] : [writes])
              .child(button("open", "Open run", (cx) => cx.open_url(run.url), t)),
          ],
    )
    .child(
      v_flex()
        .pl(20)
        .children(group.jobs.map((job) => jobRow(job, handlers, slots, t))),
    );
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
      el.cursor_pointer().on_click((_event, cx) => handlers.toggle(item.id, cx)),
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

const note = (text: string, t: Theme): Element =>
  div().text_size(12).text_color(t.muted_foreground).child(text);

/** The checks, or why nothing is fetched yet. */
function checks(
  view: ExtraView,
  handlers: DetailHandlers,
  slots: DetailSlots,
  t: Theme,
): Element[] {
  switch (view.kind) {
    case "none":
      return [];
    case "loading":
      return [note("Loading…", t)];
    case "error":
      return [div().text_size(12).text_color(t.destructive).child(view.message)];
    case "ok":
      return [
        ...(view.stale === null
          ? []
          : [div().text_size(12).text_color(t.destructive).child(`Not refreshed: ${view.stale}`)]),
        heading("Checks", t),
        view.groups.length === 0
          ? note("No checks on the head commit.", t)
          : v_flex()
              .gap(4)
              .children(view.groups.map((group) => jobGroup(group, handlers, slots, t))),
        ...(slots.jobs === null ? [] : [slots.jobs]),
      ];
    default:
      view satisfies never;
      throw new Error("unknown detail view");
  }
}

/** A PR's description and comments; nothing for a branch, or until they are fetched. */
function conversation(
  view: ExtraView,
  handlers: DetailHandlers,
  slots: DetailSlots,
  t: Theme,
): Element[] {
  if (view.kind !== "ok" || view.body === null) return [];
  return [
    heading("Description", t),
    view.body.trim() === "" ? note("No description.", t) : markdown("forge-body", view.body),
    heading("Conversation", t),
    view.discussions.length === 0
      ? note("No comments.", t)
      : v_flex()
          .gap(8)
          .children(view.discussions.map((item) => discussion(item, handlers, t))),
    ...(slots.composer === null ? [] : [slots.composer]),
  ];
}

const facts = (shown: DetailView, t: Theme): Element =>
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
    );

/** The detail pane; `checksFirst` puts the facts under the checks, for a row of the Actions tab. */
export function detail(
  shown: DetailView | null,
  fetched: ExtraView,
  checksFirst: boolean,
  handlers: DetailHandlers,
  slots: DetailSlots,
  t: Theme,
): Element {
  if (shown === null) {
    return v_flex().p(16).text_color(t.muted_foreground).child("Select a pull request.");
  }
  const writes = [slots.actions, ...(slots.status === null ? [] : [slots.status])];
  const checked = checks(fetched, handlers, slots, t);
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
      .children(
        checksFirst
          ? [...writes, ...checked, heading("About", t), facts(shown, t)]
          : [facts(shown, t), ...writes, ...checked],
      )
      .children(conversation(fetched, handlers, slots, t))
  );
}
