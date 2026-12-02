import { View, div } from "gpui-kit";
import type { AsyncContext, Context, Element, FocusHandle, KeyEvent } from "gpui-kit";
import { Input, InputState, ScrollHandle, TextareaState, h_flex, v_flex } from "gpui-base";
import type { Theme } from "gpui-base";
import {
  appHome,
  checking,
  focused,
  nextCommand,
  props,
  run,
  settings,
  watchFolder,
  window,
} from "herdr";
import {
  CONFIRM_MS,
  IDLE,
  NO_OFFERS,
  actionStatus,
  actionTarget,
  armedFor,
  disarm,
  jobActions,
  offers,
  press,
  settle,
} from "./core/actions";
import type { Action, ActionState, ActionTarget, Offers } from "./core/actions";
import type { Config } from "./core/config";
import { pipelineRefs } from "./core/listing";
import { parseProps } from "./core/props";
import { NO_SELECTION, current, move, select } from "./core/selection";
import type { Selection } from "./core/selection";
import { CHECKS_ID, detailSource, extraView, jobOrder } from "./core/detail";
import type { DetailSource, ExtraView, JobView } from "./core/detail";
import { logView } from "./core/log";
import type { Detail, Job } from "./core/model";
import type { PromptKind } from "./core/prompts";
import { detailView, listView } from "./core/view";
import type { ListInput, ListView, Row } from "./core/view";
import { readState, runAction } from "./host/actions";
import { createDetailLoader, logKey } from "./host/detail";
import { sharedForge } from "./host/forge";
import { fetchCount } from "./host/herdr";
import { actionBar, composer, jobButtons, statusLine } from "./ui/actions";
import type { ActionHandlers } from "./ui/actions";
import { detail } from "./ui/detail";
import { chips, sections } from "./ui/list";
import { log } from "./ui/log";

/** Under this width (logical px) the detail replaces the list instead of sitting beside it. */
const NARROW = 520;
/** Redraw at least this often, for ages and retry countdowns. */
const REDRAW_MS = 30_000;
/** Fetch a detail once its row stays selected this long: holding a key fetches nothing. */
const DETAIL_DELAY = 200;

const EXAMPLE = JSON.stringify(
  {
    accounts: [
      { id: "gh", forge: "github", host: "github.com", token_command: ["gh", "auth", "token"] },
    ],
  },
  null,
  2,
);

/** Retained UI state, which only `init` can create. */
interface Handles {
  readonly input: InputState;
  readonly focus: FocusHandle;
  readonly scroll: ScrollHandle;
  readonly logScroll: ScrollHandle;
  readonly comment: TextareaState;
}

/** What this copy shows once the config is read. A narrow copy drills down. */
type Screen = { readonly kind: "list" } | { readonly kind: "detail" };

/** Where the keys go. In the detail pane, up and down move through the jobs. */
type KeyFocus = "list" | "detail";

/** The job whose log replaces the list and detail. */
interface OpenLog {
  readonly source: DetailSource;
  readonly job: Job;
}

const findJob = (view: ExtraView, id: string | null): JobView | null =>
  jobOrder(view).find((job) => job.id === id) ?? null;

const zoom = (): number => {
  const value = settings()["zoom"];
  return typeof value === "number" && value > 0 ? value : 1;
};

/** Shows a space: a chip click or `s` on a row checked out in one. */
const selectSpace = (id: string): void => {
  run("space.select", { id });
};

const message = (text: string, t: Theme): Element =>
  div().p(16).text_color(t.muted_foreground).child(text);

export default class Forge extends View {
  private handles: Handles | null = null;
  private screen: Screen = { kind: "list" };
  private selection: Selection = NO_SELECTION;
  /** A PR to select once the store lists it, from the `select` prop. */
  private pending: string | null = null;
  private filter = "";
  private typing = false;
  private width = Number.POSITIVE_INFINITY;
  private seenVersion = -1;
  private seenConfig = -1;
  private seenSpace: string | null = null;
  private drawnAt = 0;
  /** The `just forge dev` window: shows the fetch counter. */
  private dev = false;
  private readonly loader = createDetailLoader();
  private keyFocus: KeyFocus = "list";
  /** The job up and down are on in the detail pane. */
  private cursor: string | null = null;
  /** Resolved threads unfolded. */
  private readonly expanded = new Set<string>();
  private openLog: OpenLog | null = null;
  /** The selected row's detail source, as last rendered, and since when it is selected. */
  private source: DetailSource | null = null;
  private sourceAt = 0;
  private seenDetail = -1;
  /** The log the log pane last scrolled to the end of. */
  private scrolledLog: string | null = null;
  private actions: ActionState = IDLE;
  /** Delete the branch with the merge; off again on another row. */
  private deleteBranch = false;
  /** The comment box has the keyboard. */
  private composing = false;
  /** The selected row's write target and offers, as last rendered. */
  private target: ActionTarget | null = null;
  private offered: Offers = NO_OFFERS;
  /** The highlighted prompt while the agent menu is open. */
  private menu: number | null = null;

  // A tab's copy gets no `given` props, only `props()`. Read them once, here:
  // a later `props()` can answer for another copy (docs/platform.md, Props).
  override init(given: unknown, cx: AsyncContext): void {
    const raw: unknown = given ?? props();
    this.pending = parseProps(raw).select ?? null;
    this.dev = appHome().endsWith("/.dev/home");
    this.handles = {
      input: this.filterInput(),
      focus: cx.focus_handle(),
      scroll: ScrollHandle.new(),
      logScroll: ScrollHandle.new(),
      comment: this.commentBox(),
    };
    if (checking()) return;

    cx.spawn(async (task) => this.watchConfig(task));
    cx.spawn(async (task) => this.listenCommands(task));
    cx.timer.every(1000, (timer) => this.tick(timer, false));
    this.handles.focus.focus();
  }

  /** Reads forge.json, then again on each change. Ends with the copy. */
  private async watchConfig(task: AsyncContext): Promise<never> {
    const forge = sharedForge();
    await forge.reloadConfig();
    this.tick(task, false);
    for (;;) {
      const changed = await watchFolder(appHome());
      // An empty batch is a cancelled or reclaimed watch: read again, gently.
      if (changed.length === 0) await task.sleep(1000);
      if (changed.length === 0 || changed.some((path) => path.endsWith("/forge.json"))) {
        await forge.reloadConfig();
        this.tick(task, false);
      }
    }
  }

  /** Handles `forge.refresh`. Ends with the copy. */
  private async listenCommands(task: AsyncContext): Promise<never> {
    for (;;) if ((await nextCommand()) === "refresh") this.tick(task, true);
  }

  private filterInput(): InputState {
    const input = InputState.new({ placeholder: "Filter: repo, title, author, #N" });
    input.on("change", (_event, cx) => {
      this.filter = input.value();
      cx.notify();
    });
    input.on("focus", (_event, cx) => {
      this.typing = true;
      cx.notify();
    });
    input.on("blur", (_event, cx) => {
      this.typing = false;
      cx.notify();
    });
    input.on("submit", (_event, cx) => {
      this.handles?.focus.focus();
      this.openDetail(cx);
    });
    return input;
  }

  private commentBox(): TextareaState {
    const box = TextareaState.new({ placeholder: "Comment…  ⌘/Ctrl-Enter sends", rows: 3 });
    box.set_auto_grow(3, 12);
    box.on("focus", (_event, cx) => {
      this.composing = true;
      cx.notify();
    });
    box.on("blur", (_event, cx) => {
      this.composing = false;
      cx.notify();
    });
    box.on("submit", (event, cx) => {
      if (event.secondary === true) this.sendComment(cx);
    });
    return box;
  }

  private sendComment(cx: Context): void {
    const { target, handles } = this;
    const body = handles?.comment.value().trim() ?? "";
    if (target === null || target.pr === null || body === "") return;
    this.pressAction(target, { kind: "comment", pr: target.pr, body }, cx);
  }

  /** Arms or runs a write; once it answers, refreshes the list and the detail. */
  private pressAction(target: ActionTarget, action: Action, cx: Context): void {
    const before = this.actions;
    const after = press(before, target.key, action, Date.now());
    this.actions = after;
    this.redrawWhenAskingEnds(cx);
    if (after.kind === "running" && before.kind !== "running")
      cx.spawn(async (task) => this.runAction(task, target, after.action));
    cx.notify();
  }

  /** Redraw once an arming runs out, so its question goes away. */
  private redrawWhenAskingEnds(cx: Context): void {
    if (this.actions.kind === "armed") cx.timer.after(CONFIRM_MS + 50, (timer) => timer.notify());
  }

  private async runAction(task: AsyncContext, target: ActionTarget, action: Action): Promise<void> {
    const result = await runAction(target.account, action);
    this.actions = settle(this.actions, result, Date.now());
    this.redrawWhenAskingEnds(task);
    if (result.ok && action.kind === "comment") this.handles?.comment.set_value("");
    if (result.ok && action.kind === "handoff") this.menu = null;
    this.tick(task, true);
    task.notify();
  }

  /** Checks the selected row out, and starts the agent on `prompt` when one is given. */
  private handoff(prompt: PromptKind | null, cx: Context): void {
    const { target } = this;
    const offer = this.offered.handoff;
    if (target === null || offer === null) return;
    const action: Action = {
      kind: "handoff",
      subject: offer.subject,
      prompt,
      detail: this.fetchedDetail(),
      clone: null,
    };
    this.pressAction(target, action, cx);
  }

  /** The selected row's detail, as last fetched. */
  private fetchedDetail(): Detail | null {
    const { source } = this;
    if (source === null) return null;
    const state = this.loader.details.state(source.key);
    return state.status === "ok" ? state.value : state.status === "error" ? state.last : null;
  }

  /** The selected row's job `id`, as last fetched. */
  private fetchedJob(id: string): Job | null {
    return this.fetchedDetail()?.jobs.find((job) => job.id === id) ?? null;
  }

  /** Keys while the agent menu is open: up, down, a digit, Enter. */
  private menuKey(key: string, at: number, cx: Context): boolean {
    const prompts = this.offered.handoff?.prompts ?? [];
    const digit = /^[1-9]$/.test(key) ? Number(key) - 1 : null;
    if (key === "up" || key === "k") this.menu = Math.max(at - 1, 0);
    else if (key === "down" || key === "j") this.menu = Math.min(at + 1, prompts.length - 1);
    else if (key === "enter" || (digit !== null && digit < prompts.length)) {
      const index = digit ?? at;
      this.menu = index;
      const prompt = prompts[index];
      if (prompt !== undefined) this.handoff(prompt, cx);
    } else return false;
    return true;
  }

  /** `R` and `C` on a job. */
  private jobKey(key: string, job: Job, cx: Context): boolean {
    const { target } = this;
    if (target === null || (key !== "R" && key !== "C")) return false;
    const { retry, cancel } = jobActions(job);
    const action = key === "R" ? retry : cancel;
    if (action !== null) this.pressAction(target, action, cx);
    return true;
  }

  /** The writes on the selected row: approve, merge, delete branch, mark read, comment. */
  private actionKey(key: string, cx: Context, handles: Handles): boolean {
    const { target, offered } = this;
    if (target === null) return false;
    const { pr } = target;
    const { merge } = offered;
    if (key === "a" && pr !== null && offered.approve)
      this.pressAction(target, { kind: "approve", pr }, cx);
    else if (key === "m" && pr !== null && merge !== null) {
      const { actions } = this;
      const armedMerge =
        actions.kind === "armed" && actions.target === target.key && actions.action.kind === "merge"
          ? actions.action
          : null;
      this.pressAction(
        target,
        armedMerge ?? { kind: "merge", pr, method: merge.method, deleteBranch: this.deleteBranch },
        cx,
      );
    } else if (key === "w" && offered.handoff !== null) this.handoff(null, cx);
    else if (key === "g" && (offered.handoff?.prompts.length ?? 0) > 0)
      this.menu = this.menu === null ? 0 : null;
    else if (key === "d" && merge?.canDeleteBranch === true) this.deleteBranch = !this.deleteBranch;
    else if (key === "x" && offered.read)
      this.pressAction(target, { kind: "read", threads: target.unread }, cx);
    else if (key === "c" && offered.comment) {
      if (this.narrow()) this.screen = { kind: "detail" };
      handles.comment.focus();
    } else return false;
    return true;
  }

  /** Marks this copy alive, polls what is due, and redraws when something changed. */
  private tick(cx: Context, force: boolean): void {
    const forge = sharedForge();
    const now = Date.now();
    const config = forge.config();
    const configChanged = forge.configVersion() !== this.seenConfig;
    this.seenConfig = forge.configVersion();
    if (config.kind === "ok") {
      const visible = window()?.visible ?? false;
      forge.poll(this, config.config, { now, visible, force: force || configChanged });
      this.pollDetail(now, config.config.pollSeconds * 1000, force);
    }
    const detailVersion = this.loader.details.version + this.loader.logs.version;
    const detailChanged = detailVersion !== this.seenDetail;
    this.seenDetail = detailVersion;
    const space = focused()?.space ?? null;
    const spaceChanged = space !== this.seenSpace;
    this.seenSpace = space;
    if (
      configChanged ||
      spaceChanged ||
      detailChanged ||
      forge.version() !== this.seenVersion ||
      now - this.drawnAt >= REDRAW_MS
    ) {
      cx.notify();
    }
  }

  /** Keeps the selected detail and the open log loaded, and marks this copy alive in both stores. */
  private pollDetail(now: number, maxAgeMs: number, force: boolean): void {
    const { loader, source, openLog } = this;
    if (source !== null && force) loader.refreshDetail(source);
    if (source !== null && now - this.sourceAt >= DETAIL_DELAY)
      loader.pollDetail(this, source, now, maxAgeMs);
    else loader.details.tick(this, now);
    if (openLog !== null) loader.pollLog(this, openLog.source, openLog.job, now, force);
    else loader.logs.tick(this, now);
  }

  /** Shows a job's log, or opens a job the forge serves no log for. */
  private pickJob(picked: JobView, cx: Context): void {
    const { source } = this;
    if (!picked.log || source === null) {
      cx.open_url(picked.url);
      return;
    }
    const job = this.fetchedJob(picked.id);
    if (job === null) return;
    this.cursor = picked.id;
    this.openLog = { source, job };
    this.loader.pollLog(this, source, job, Date.now(), false);
    cx.notify();
  }

  private toggleThread(id: string, cx: Context): void {
    if (!this.expanded.delete(id)) this.expanded.add(id);
    cx.notify();
  }

  private listInput(config: Config): ListInput {
    const forge = sharedForge();
    const spaces = forge.spaces();
    const repos = spaces.flatMap((space) => (space.repos === null ? [] : [space.repos]));
    return {
      accounts: config.accounts.map((account) => ({
        account,
        state: forge.accounts.state(account.id),
        busy: forge.accounts.busy(account.id),
      })),
      sections: config.sections,
      spaces,
      focusedSpace: focused()?.space ?? null,
      pipelines: pipelineRefs(config, repos),
      filter: this.filter,
      now: Date.now(),
    };
  }

  private narrow(): boolean {
    return this.width < NARROW;
  }

  private openDetail(cx: Context): void {
    if (this.narrow()) {
      this.screen = { kind: "detail" };
      this.keyFocus = "detail";
    }
    cx.notify();
  }

  /**
   * Esc: an armed write, the comment box, the log, then the detail pane, then
   * the filter, then the narrow detail screen.
   */
  private back(handles: Handles): void {
    if (this.actions.kind === "armed") this.actions = disarm(this.actions);
    else if (this.menu !== null) this.menu = null;
    else if (this.composing) {
      handles.comment.blur();
      handles.focus.focus();
    } else if (this.openLog !== null) this.openLog = null;
    else if (this.keyFocus === "detail") {
      this.keyFocus = "list";
      this.screen = { kind: "list" };
    } else if (this.typing || this.filter !== "") this.clearFilter(handles);
    else this.screen = { kind: "list" };
  }

  /** Keys while a log is open. */
  private logKey(key: string, cx: Context, open: OpenLog, view: ExtraView): boolean {
    const shown = logView(this.loader.logs.state(logKey(open.source, open.job)));
    if (key === "c" && shown.kind === "text") cx.write_to_clipboard(shown.copy);
    else if (key === "o") cx.open_url(findJob(view, open.job.id)?.url ?? open.job.url);
    else if (key === "r") this.loader.pollLog(this, open.source, open.job, Date.now(), true);
    else return this.jobKey(key, this.fetchedJob(open.job.id) ?? open.job, cx);
    return true;
  }

  /** Keys while the detail pane has focus: up and down go through the jobs. */
  private detailKey(key: string, cx: Context, view: ExtraView, selected: Row): boolean {
    const jobs = jobOrder(view);
    const at = jobs.findIndex((job) => job.id === this.cursor);
    const moveBy = (delta: number) => {
      const next = jobs[Math.min(Math.max(at + delta, 0), jobs.length - 1)];
      this.cursor = next?.id ?? null;
    };
    const cursor = jobs[at] ?? null;
    if (key === "up" || key === "k") moveBy(-1);
    else if (key === "down" || key === "j") moveBy(1);
    else if (key === "enter" && cursor !== null) this.pickJob(cursor, cx);
    else if (key === "o") cx.open_url(cursor?.url ?? selected.url);
    else {
      const job = cursor === null ? null : this.fetchedJob(cursor.id);
      return job !== null && this.jobKey(key, job, cx);
    }
    return true;
  }

  private clearFilter(handles: Handles): void {
    handles.input.set_value("");
    this.filter = "";
    handles.focus.focus();
  }

  private keyDown(
    event: KeyEvent,
    cx: Context,
    handles: Handles,
    view: ListView,
    selected: Row | null,
    fetched: ExtraView,
  ): void {
    // Shift+r arrives as "r" with shift on some keyboards, "R" on others.
    const key =
      event.modifiers.shift && event.key.length === 1 ? event.key.toUpperCase() : event.key;
    if (!this.handleKey(key, cx, handles, view, selected, fetched)) return;
    cx.stop_propagation();
    cx.notify();
  }

  /** Answers whether `key` was used: the log first, then the detail pane, then the list. */
  private handleKey(
    key: string,
    cx: Context,
    handles: Handles,
    view: ListView,
    selected: Row | null,
    fetched: ExtraView,
  ): boolean {
    if (key === "escape") {
      this.back(handles);
      return true;
    }
    // Letters belong to the filter and the comment box while they have focus.
    const typing = this.typing || this.composing;
    if (this.openLog !== null) return !typing && this.logKey(key, cx, this.openLog, fetched);
    if (typing) return this.listKey(key, cx, handles, view, selected);
    if (this.menu !== null && this.menuKey(key, this.menu, cx)) return true;
    if (
      this.keyFocus === "detail" &&
      selected !== null &&
      this.detailKey(key, cx, fetched, selected)
    )
      return true;
    if (this.actionKey(key, cx, handles)) return true;
    return this.listKey(key, cx, handles, view, selected);
  }

  private listKey(
    key: string,
    cx: Context,
    handles: Handles,
    view: ListView,
    selected: Row | null,
  ): boolean {
    const moveBy = (delta: number) => {
      this.selection = move(view.rows, this.selection, delta);
      this.cursor = null;
      this.keyFocus = "list";
      cx.timer.after(DETAIL_DELAY + 50, (timer) => this.tick(timer, false));
    };
    if (key === "up") moveBy(-1);
    else if (key === "down") moveBy(1);
    else if (this.typing || this.composing) return false;
    else if (key === "tab" && this.keyFocus === "detail") this.back(handles);
    else if (key === "tab" && selected !== null && selected.kind !== "inbox") {
      this.keyFocus = "detail";
      // The keyboard walks the checks: list them even when they all passed.
      this.expanded.add(CHECKS_ID);
      // The next render puts the cursor on the first job.
      this.cursor = null;
      if (this.narrow()) this.screen = { kind: "detail" };
    } else if (key === "k") moveBy(-1);
    else if (key === "j") moveBy(1);
    else if (key === "enter") this.openDetail(cx);
    else if (key === "o" && selected !== null) cx.open_url(selected.url);
    else if (key === "s" && selected !== null && selected.kind !== "inbox") {
      const [space] = selected.spaces;
      if (space !== undefined) selectSpace(space.id);
    } else if (key === "r") this.tick(cx, true);
    else if (key === "/") handles.input.focus();
    else return false;
    return true;
  }

  override render(cx: Context): Element {
    const t = cx.theme();
    const now = Date.now();
    this.drawnAt = now;
    const forge = sharedForge();
    this.seenVersion = forge.version();
    const config = forge.config();
    const root = v_flex()
      .id("forge")
      .size_full()
      .bg(t.background)
      .text_color(t.foreground)
      .text_size(13)
      .on_size_change((size, sizeCx) => {
        const width = size.width / zoom();
        if (width === this.width) return;
        this.width = width;
        sizeCx.notify();
      });
    if (this.handles === null) return root;
    switch (config.kind) {
      case "loading":
        return root.child(message("Reading forge.json…", t));
      case "missing":
        return root.child(
          v_flex()
            .p(16)
            .gap(8)
            .child(`No forge.json yet. Create ${forge.configPath}, for example:`)
            .child(
              div()
                .font_family(t.typography.mono)
                .text_size(12)
                .text_color(t.muted_foreground)
                .child(EXAMPLE),
            ),
        );
      case "invalid":
        return root.child(
          v_flex()
            .p(16)
            .gap(8)
            .child(`${forge.configPath} is not valid:`)
            .child(
              div()
                .font_family(t.typography.mono)
                .text_size(12)
                .text_color(t.destructive)
                .child(config.message),
            ),
        );
      case "ok":
        return root.child(this.main(config.config, this.handles, cx, t, now));
      default:
        config satisfies never;
        throw new Error("unknown config state");
    }
  }

  private main(config: Config, handles: Handles, cx: Context, t: Theme, now: number): Element {
    if (config.accounts.length === 0) return message("forge.json lists no accounts.", t);
    const input = this.listInput(config);
    const view = listView(input);
    if (this.pending !== null) {
      const wanted = view.rows.find((row) => row.kind === "pr" && row.key === this.pending);
      if (wanted !== undefined) {
        this.selection = select(view.rows, wanted);
        this.pending = null;
        if (this.narrow()) this.screen = { kind: "detail" };
      }
    }
    const selected = current(view.rows, this.selection);
    const source = selected === null ? null : detailSource(input.accounts, selected);
    if (source?.key !== this.source?.key) {
      this.sourceAt = now;
      this.openLog = null;
      this.expanded.clear();
    }
    this.source = source;
    const fetched = extraView(
      source === null ? null : this.loader.details.state(source.key),
      this.expanded,
      now,
    );
    if (this.keyFocus === "detail" && findJob(fetched, this.cursor) === null)
      this.cursor = jobOrder(fetched)[0]?.id ?? null;
    const target = selected === null ? null : actionTarget(input.accounts, selected);
    if (target?.key !== this.target?.key) {
      this.deleteBranch = false;
      this.menu = null;
    }
    this.target = target;
    this.offered = offers(target, {
      state: readState(),
      detail: this.fetchedDetail(),
      agent: config.agent !== null,
    });
    if (this.menu !== null && (this.offered.handoff?.prompts.length ?? 0) === 0) this.menu = null;
    const shown = selected === null ? null : detailView(input.accounts, selected, now);
    const cursorJob =
      this.keyFocus === "detail" && this.cursor !== null ? this.fetchedJob(this.cursor) : null;
    const pane = detail(
      shown,
      fetched,
      {
        pickJob: (job, clickCx) => this.pickJob(job, clickCx),
        toggleThread: (id, clickCx) => this.toggleThread(id, clickCx),
        cursor: this.keyFocus === "detail" ? this.cursor : null,
      },
      {
        actions: actionBar(
          target,
          this.offered,
          { deleteBranch: this.deleteBranch, armed: this.armed(), menu: this.menu },
          this.actionHandlers(
            shown?.url ?? null,
            selected === null || selected.kind === "inbox"
              ? null
              : (selected.spaces[0]?.id ?? null),
          ),
          t,
        ),
        status: this.status(t, now),
        jobs: cursorJob === null ? null : this.jobButtons(cursorJob, t),
        composer: this.offered.comment
          ? composer(handles.comment, this.composing, (clickCx) => this.sendComment(clickCx), t)
          : null,
      },
      t,
    );
    const layout = this.layout(view, selected, pane, fetched, handles, t);

    return v_flex()
      .flex_1()
      .min_h(0)
      .track_focus(handles.focus)
      .on_key_down((event, keyCx) => this.keyDown(event, keyCx, handles, view, selected, fetched))
      .child(
        h_flex()
          .p(10)
          .gap(10)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .child(chips(view.accounts, t))
          .child(div().flex_1())
          .when(this.dev, (el) =>
            el.child(
              div().text_size(11).text_color(t.muted_foreground).child(`fetches ${fetchCount()}`),
            ),
          ),
      )
      .child(layout);
  }

  /** The `actionId` waiting for its second press on the selected row. */
  private armed(): string | null {
    const { target } = this;
    return target === null ? null : armedFor(this.actions, target.key, Date.now());
  }

  private actionHandlers(url: string | null, space: string | null): ActionHandlers {
    return {
      press: (action, cx) => {
        if (this.target !== null) this.pressAction(this.target, action, cx);
      },
      open: (cx) => {
        if (url !== null) cx.open_url(url);
      },
      toggleDeleteBranch: (cx) => {
        this.deleteBranch = !this.deleteBranch;
        cx.notify();
      },
      handoff: (prompt, cx) => this.handoff(prompt, cx),
      toggleMenu: (cx) => {
        this.menu = this.menu === null ? 0 : null;
        cx.notify();
      },
      openSpace: space === null ? null : () => selectSpace(space),
    };
  }

  private status(t: Theme, now: number): Element | null {
    const { target } = this;
    return target === null ? null : statusLine(actionStatus(this.actions, target.key, now), t);
  }

  private jobButtons(job: Job, t: Theme): Element | null {
    const { retry, cancel } = jobActions(job);
    return jobButtons([retry, cancel], this.armed(), this.actionHandlers(null, null), t);
  }

  /** The log, or the list beside the detail pane, or a narrow copy's one screen. */
  private layout(
    view: ListView,
    selected: Row | null,
    pane: Element,
    fetched: ExtraView,
    handles: Handles,
    t: Theme,
  ): Element {
    const { openLog } = this;
    if (openLog !== null) {
      const key = logKey(openLog.source, openLog.job);
      const shown = logView(this.loader.logs.state(key));
      if (shown.kind === "text" && this.scrolledLog !== key) {
        this.scrolledLog = key;
        handles.logScroll.scroll_to_item(shown.lines.length - 1);
      }
      const job = findJob(fetched, openLog.job.id) ?? {
        id: openLog.job.id,
        name: openLog.job.name,
        state: openLog.job.state,
        url: openLog.job.url,
        log: true,
      };
      const fetchedJob = this.fetchedJob(openLog.job.id) ?? openLog.job;
      return log(
        job,
        shown,
        {
          scroll: handles.logScroll,
          back: (clickCx) => {
            this.openLog = null;
            clickCx.notify();
          },
          open: (url, clickCx) => clickCx.open_url(url),
        },
        this.jobButtons(fetchedJob, t),
        this.status(t, Date.now()),
        t,
      );
    }
    const body =
      this.narrow() && this.screen.kind === "detail"
        ? pane
        : this.listPane(view, selected, handles, t);
    if (this.narrow()) return body;
    return h_flex()
      .flex_1()
      .min_h(0)
      .child(body)
      .child(
        div()
          .w(380)
          .flex_none()
          .h_full()
          .border_l(1)
          .border_color(this.keyFocus === "detail" ? t.ring : t.border)
          .child(pane),
      );
  }

  private listPane(view: ListView, selected: Row | null, handles: Handles, t: Theme): Element {
    const click = (row: Row, cx: Context) => {
      this.selection = select(view.rows, row);
      this.openDetail(cx);
    };
    const { children, selectedChild } = sections(view, { selected, click, space: selectSpace }, t);
    if (selectedChild >= 0) handles.scroll.scroll_to_item(selectedChild);
    return v_flex()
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
          .border_color(this.typing ? t.ring : t.border)
          .child(Input.new(handles.input).flex_1().h_full().text_size(12.5)),
      )
      .child(
        v_flex()
          .id("forge-rows")
          .flex_1()
          .min_h(0)
          .overflow_y_scroll()
          .track_scroll(handles.scroll)
          .pb(8)
          .children(children),
      );
  }
}
