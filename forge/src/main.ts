import { View } from "gpui-kit";
import type { AsyncContext, Context, Element, FocusHandle, KeyEvent } from "gpui-kit";
import { InputState, ScrollHandle, TextareaState, v_flex } from "gpui-base";
import type { Theme } from "gpui-base";
import {
  appHome,
  checking,
  closeOverlay,
  focused,
  nextCommand,
  props,
  settings,
  watchFolder,
  window,
} from "herdr";
import { actionId, disarm, jobActions, runActions, unexpired } from "./core/actions";
import { grownView } from "./core/grown";
import { NO_HISTORY, pending, pendingRuns } from "./core/stats";
import type { HistoryOf } from "./core/stats";
import { shownValue } from "./core/store";
import { prOf, targetOf } from "./core/target";
import type { Config } from "./core/config";
import { ALL, parseFilter } from "./core/filter";
import type { Filter } from "./core/filter";
import { pipelineRefs } from "./core/listing";
import { nearbySources } from "./core/prefetch";
import { parseProps } from "./core/props";
import { runsView } from "./core/runs";
import { NO_SELECTION, current, move, select } from "./core/selection";
import type { Selection } from "./core/selection";
import { detailSource, extraView, openId, runGroupId, stopsOf } from "./core/detail";
import type { DetailSource, ExtraView, JobView } from "./core/detail";
import { keyCommand } from "./core/keys";
import { DEFAULT_KEYS, keyName } from "./core/keymap";
import type { Keys } from "./core/keymap";
import type { BackStep, KeyCommand, KeyFocus, KeyState, LogKeys } from "./core/keys";
import { logView } from "./core/log";
import { showOnly, toggleHidden } from "./core/hidden";
import type { AccountId, Detail, Job, PrKey } from "./core/model";
import { detailView, listView, readRepos } from "./core/view";
import type { ListInput, ListView, Row } from "./core/view";
import { foldStack } from "./host/actions";
import { readState } from "./host/state";
import { tendCache } from "./host/cache";
import { logKey, sharedDetails } from "./host/detail";
import type { OpenLog } from "./host/detail";
import { sharedForge } from "./host/forge";
import { fetchCount } from "./host/herdr";
import { sharedHistory } from "./host/history";
import type { WantedWorkflow } from "./host/history";
import { spacesSignature } from "./host/spaces";
import { composer } from "./ui/actions";
import { detail } from "./ui/detail";
import type { Start } from "./ui/detail";
import { help } from "./ui/help";
import { CI_HEIGHT, ROW_HEIGHT, sections } from "./ui/list";
import type { ListHandlers } from "./ui/list";
import { log } from "./ui/log";
import { besides, configScreen, header, listColumn, message } from "./ui/screens";
import type { Tab } from "./ui/screens";
import { Writes, selectSpace } from "./writes";

/** Under this width (logical px) the detail replaces the list instead of sitting beside it. */
const NARROW = 520;
/** Redraw at least this often, for ages and retry countdowns. */
const REDRAW_MS = 30_000;
/** Fetch a detail once its row stays selected this long: holding a key fetches nothing. */
const DETAIL_DELAY = 200;
/** Rest the pointer this long on a row before it grows, ms: a sweep grows none. */
const REST_MS = 80;
/** What a held key may repeat: moves, never a write. */
const REPEATS: ReadonlySet<KeyCommand["kind"]> = new Set(["move", "cursor", "menu"]);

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

const zoom = (): number => {
  const value = settings()["zoom"];
  return typeof value === "number" && value > 0 ? value : 1;
};

export default class Forge extends View {
  private handles: Handles | null = null;
  private screen: Screen = { kind: "list" };
  private tab: Tab = "prs";
  private selection: Selection = NO_SELECTION;
  /** The other tab's selection, for when it shows again. */
  private parked: Selection = NO_SELECTION;
  /** A PR to select once the store lists it, from the `select` prop. */
  private pending: string | null = null;
  /** The overlay this copy is shown in, when it is a window. */
  private overlay: string | null = null;
  /** What the filter field holds. */
  private filterText = "";
  /** The last filter that could be read: a half-typed one changes no row. */
  private filter: Filter = ALL;
  /** What `filterText` lacks to be read. */
  private filterError: string | null = null;
  /** Accounts this copy hides, until it closes. */
  private hidden: ReadonlySet<AccountId> = new Set();
  private typing = false;
  private width = Number.POSITIVE_INFINITY;
  /** Logical px, for half a page of rows. */
  private height = 0;
  /** forge.json's keys, as last read. */
  private keys: Keys = DEFAULT_KEYS;
  /** What the last render drew from, and when. */
  private drawn = "";
  private drawnAt = 0;
  /** The `just forge dev` window: shows the fetch counter. */
  private dev = false;
  /** A copy without props: it restores and writes the cache across restarts. */
  private keepsCache = false;
  private readonly loader = sharedDetails();
  private keyFocus: KeyFocus = "list";
  /** The check up and down are on in the detail pane: a `Stop.id`. */
  private cursor: string | null = null;
  /** What was folded or unfolded by hand in the detail: resolved threads, groups of checks. */
  private readonly expanded = new Set<string>();
  /** The workflow run to show in the detail, once it is fetched. */
  private opening: number | null = null;
  /** The Actions tab lists what passed too. */
  private passedShown = false;
  private openLog: OpenLog | null = null;
  /** The selected row's detail source, as last rendered, and since when it is selected. */
  private source: DetailSource | null = null;
  private sourceAt = 0;
  /** The details of the rows around the selection, as last rendered. */
  private nearby: readonly DetailSource[] = [];
  /** The row the pointer is on. */
  private over: string | null = null;
  /** The row that is grown, and its detail source. */
  private grown: { readonly row: string; readonly source: DetailSource | null } | null = null;
  /** The list as last built, and what from: a key press or a move does not build it again. */
  private listed: {
    readonly from: string;
    readonly input: ListInput;
    readonly view: ListView;
  } | null = null;
  /** The log the log pane last scrolled to the end of. */
  private scrolledLog: string | null = null;
  /** The row the list last scrolled to. */
  private scrolledTo: string | null = null;
  /** The comment box has the keyboard. */
  private composing = false;
  /** The selected row's writes, as last rendered. */
  private readonly writes = new Writes((task, target, action, ok) => {
    if (ok && action.kind === "comment" && action.pr.key === this.draftFor) {
      this.handles?.comment.set_value("");
      this.draftFor = null;
    }
    this.loader.refresh(target.key);
    this.tick(task, false);
    sharedForge().refresh(target.account.id);
  });
  /** The row the comment box's text was written on. */
  private draftFor: string | null = null;
  /** The key list is shown. */
  private help = false;
  /** A tick waits for the selection to settle. */
  private tickQueued = false;

  // A tab's copy gets no `given` props, only `props()`. Read them once, here:
  // a later `props()` can answer for another copy (docs/platform.md, Props).
  override init(given: unknown, cx: AsyncContext): void {
    const raw: unknown = given ?? props();
    const parsed = parseProps(raw);
    this.pending = parsed.select ?? null;
    this.overlay = parsed.overlay ?? null;
    // Herdr keeps one storage file per props; the next start reads the one without.
    this.keepsCache = raw === null || raw === undefined;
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
    const home = appHome();
    await forge.reloadConfig();
    this.tick(task, false);
    for (;;) {
      const changed = await watchFolder(home);
      // An empty batch is a cancelled or reclaimed watch: read again, gently.
      if (changed.length === 0) await task.sleep(1000);
      if (
        changed.length === 0 ||
        changed.some((path) => path === home || path.endsWith("/forge.json"))
      ) {
        await forge.reloadConfig();
        this.tick(task, false);
      }
    }
  }

  /** Handles `forge.refresh`. Ends with the copy. */
  private async listenCommands(task: AsyncContext): Promise<never> {
    for (;;) if ((await nextCommand()) === "refresh") this.tick(task, true);
  }

  private setFilter(text: string): void {
    this.filterText = text;
    const filter = parseFilter(text);
    this.filterError = filter.ok ? null : filter.error;
    if (filter.ok) this.filter = filter.value;
  }

  private filterInput(): InputState {
    const input = InputState.new({
      placeholder: "Filter: words, /regex/, repo:!(a || b) and author:me",
    });
    input.on("change", (_event, cx) => {
      this.setFilter(input.value());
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
      // A draft belongs to the row it was started on.
      if (box.value().trim() === "" || this.draftFor === null)
        this.draftFor = this.writes.target?.key ?? null;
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

  /** Sends the draft, only to the row it was written on. */
  private sendComment(cx: Context): void {
    const body = this.handles?.comment.value().trim() ?? "";
    const pr = prOf(this.writes.target);
    if (pr === null || body === "") return;
    if (this.draftFor !== null && this.draftFor !== pr.key) return;
    this.writes.press({ kind: "comment", pr, body }, cx);
  }

  /** The selected row's detail, as last fetched. */
  private fetchedDetail(): Detail | null {
    return this.detailOf(this.source);
  }

  private detailOf(source: DetailSource | null): Detail | null {
    return source === null ? null : shownValue(this.loader.details.state(source.key));
  }

  /** The selected row's job `id`, as last fetched. */
  private fetchedJob(id: string): Job | null {
    return this.fetchedDetail()?.jobs.find((job) => job.id === id) ?? null;
  }

  /** The write that starts `job`, one left to start by hand. */
  private startOf({ id, state }: JobView): Start | null {
    const job = state === "manual" ? this.fetchedJob(id) : null;
    const play = job === null ? null : jobActions(job).play;
    if (play === null) return null;
    const { writes } = this;
    return {
      asking: writes.armed() === actionId(play),
      press: (cx) => writes.press(play, cx),
    };
  }

  /** Ticks once the selection settled; a held key queues one tick, not one per repeat. */
  private tickSoon(cx: Context): void {
    if (this.tickQueued) return;
    this.tickQueued = true;
    cx.timer.after(DETAIL_DELAY + 50, (timer) => {
      this.tickQueued = false;
      this.tick(timer, false);
    });
  }

  /** Marks this copy alive, polls what is due, and redraws when something changed. */
  private tick(cx: Context, force: boolean): void {
    const forge = sharedForge();
    const now = Date.now();
    const config = forge.config();
    if (config.kind === "ok") {
      const visible = window()?.visible ?? false;
      if (this.keepsCache) tendCache(config.config.accounts, now);
      const runs = this.tab === "runs";
      forge.poll(this, config.config, { now, visible, force, runs });
      this.pollDetail(now, config.config.pollSeconds * 1000, visible, force);
      sharedHistory().poll(this, this.wantedWorkflows(config.config), { now, visible });
    }
    if (this.drawnFrom() !== this.drawn || now - this.drawnAt >= REDRAW_MS) cx.notify();
  }

  /** Everything a render shows that can change without this copy knowing. */
  private drawnFrom(): string {
    const { details, logs } = this.loader;
    return [
      sharedForge().version(),
      sharedHistory().version(),
      details.version,
      logs.version,
      spacesSignature(),
    ].join("\0");
  }

  /** The workflows of the pending runs, on screen first: their past runs say when those will be done. */
  private wantedWorkflows({ accounts }: Config): WantedWorkflow[] {
    const listed = accounts.flatMap((account) => {
      const state = sharedForge().runs(account);
      const runs = state === null ? null : shownValue(state);
      return (runs ?? []).filter(pending).map(({ workflowId }) => ({ account, workflowId }));
    });
    const opened = [this.source, this.grown?.source ?? null].flatMap((source) => {
      const fetched = this.detailOf(source);
      if (source === null || fetched === null) return [];
      return pendingRuns(fetched).map(({ workflowId }) => ({
        account: source.account,
        workflowId,
      }));
    });
    return [...opened, ...listed];
  }

  /** The past runs `source`'s pending ones are judged by. */
  private pastOf(source: DetailSource | null): HistoryOf {
    return source === null ? NO_HISTORY : sharedHistory().of(source.account);
  }

  /** Keeps the selected detail and the open log loaded, and marks this copy alive in both stores. */
  private pollDetail(now: number, maxAgeMs: number, visible: boolean, force: boolean): void {
    const { loader, source, openLog } = this;
    if (source !== null && force) loader.refresh(source.key);
    const settled = source !== null && now - this.sourceAt >= DETAIL_DELAY;
    const grown = this.grown?.source ?? null;
    loader.poll(
      this,
      {
        shown: [...(settled ? [source] : []), ...(grown === null ? [] : [grown])],
        nearby: settled ? this.nearby : [],
        log: openLog,
      },
      { now, maxAgeMs, visible },
    );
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
    this.tick(cx, false);
    cx.notify();
  }

  /** Folds or unfolds a stack, keeping the selection on its bottom row. */
  private fold(root: PrKey, row: string | null, view: ListView, cx: Context): void {
    foldStack(root);
    if (row !== null) this.selection = select(view.rows, { id: row });
    cx.notify();
  }

  private toggle(id: string, cx: Context): void {
    if (!this.expanded.delete(id)) this.expanded.add(id);
    cx.notify();
  }

  /** The list, built again when what it shows changed, and every `REDRAW_MS` for its ages. */
  private list(config: Config, now: number): { input: ListInput; view: ListView } {
    const from = [
      this.tab,
      sharedForge().version(),
      sharedHistory().version(),
      // The Actions tab counts the jobs of the details.
      this.tab === "runs" ? this.loader.details.version : "",
      spacesSignature(),
      this.filterText,
      this.passedShown,
      [...this.hidden].join(" "),
      readState().folds.join(" "),
      Math.floor(now / REDRAW_MS),
    ].join("\0");
    if (this.listed?.from !== from) {
      const input = this.listInput(config);
      const view =
        this.tab === "prs"
          ? listView(input)
          : runsView(
              input,
              (account) => sharedForge().runs(account),
              (account) => sharedHistory().of(account),
              (key) => shownValue(this.loader.details.state(key)),
              this.passedShown,
            );
      this.listed = { from, input, view };
    }
    return this.listed;
  }

  private listInput(config: Config): ListInput {
    const forge = sharedForge();
    const spaces = forge.spaces();
    return {
      accounts: config.accounts.map((account) => ({
        account,
        state: forge.accounts.state(account.id),
        busy: forge.accounts.busy(account.id),
      })),
      sections: config.sections,
      hidden: this.hidden,
      spaces,
      focusedSpace: focused()?.space ?? null,
      pipelines: pipelineRefs(config, readRepos(spaces)),
      filter: this.filter,
      folds: readState().folds,
      now: Date.now(),
    };
  }

  private show(tab: Tab, cx: Context): void {
    if (tab === this.tab) return;
    this.tab = tab;
    [this.selection, this.parked] = [this.parked, this.selection];
    this.pending = null;
    this.grown = null;
    this.cursor = null;
    this.keyFocus = "list";
    this.screen = { kind: "list" };
    this.tick(cx, false);
    cx.notify();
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

  /** Esc's `step`, done. */
  private back(step: BackStep, handles: Handles): void {
    switch (step) {
      case "close_help":
        this.help = false;
        return;
      case "disarm":
        this.writes.actions = disarm(this.writes.actions);
        return;
      case "close_menu":
        this.writes.menu = null;
        return;
      case "blur_comment":
        handles.comment.blur();
        handles.focus.focus();
        return;
      case "close_log":
        this.openLog = null;
        return;
      case "leave_detail":
        this.keyFocus = "list";
        this.screen = { kind: "list" };
        return;
      case "clear_filter":
        this.clearFilter(handles);
        return;
      case "show_list":
        this.screen = { kind: "list" };
        return;
      case "close":
        if (this.overlay !== null) closeOverlay(this.overlay);
        return;
      default:
        step satisfies never;
    }
  }

  private clearFilter(handles: Handles): void {
    handles.input.set_value("");
    this.setFilter("");
    handles.focus.focus();
  }

  /** What the keys see of this copy. */
  private keyState(selected: Row | null, fetched: ExtraView): KeyState {
    const { openLog, writes } = this;
    let logKeys: LogKeys | null = null;
    if (openLog !== null) {
      const shown = logView(this.loader.logs.state(logKey(openLog.source.key, openLog.job)));
      logKeys = {
        job: this.fetchedJob(openLog.job.id) ?? openLog.job,
        copy: shown.kind === "text" ? shown.copy : null,
      };
    }
    return {
      typing: this.typing,
      composing: this.composing,
      filtered: this.filterText !== "",
      focus: this.keyFocus,
      actions: unexpired(writes.actions, Date.now()),
      target: writes.target,
      offered: writes.offered,
      deleteBranch: writes.deleteBranch,
      menu: writes.menu,
      selected,
      folds: this.listed?.view.sections.some((section) => section.fold !== null) ?? false,
      stops: stopsOf(fetched),
      cursor: this.cursor,
      fetched: this.fetchedDetail()?.jobs ?? [],
      log: logKeys,
      help: this.help,
      accounts: this.listed?.view.accounts.length ?? 0,
      closes: this.overlay !== null && this.screen.kind === "list",
      keys: this.keys,
      halfPage: Math.max(
        1,
        Math.floor(this.height / (this.tab === "runs" ? CI_HEIGHT : ROW_HEIGHT) / 2),
      ),
    };
  }

  /** Shows only `id`, or with `one` hides or shows just it. */
  private pickAccount(view: ListView, id: AccountId, one: boolean): void {
    const all = view.accounts.map((account) => account.id);
    this.hidden = one ? toggleHidden(this.hidden, id) : showOnly(all, this.hidden, id);
  }

  private keyDown(
    event: KeyEvent,
    cx: Context,
    handles: Handles,
    view: ListView,
    selected: Row | null,
    fetched: ExtraView,
  ): void {
    const key = keyName(event.key, event.modifiers, event.key_char);
    const command = keyCommand(key, this.keyState(selected, fetched));
    if (command === null) return;
    // A held key repeats moves only: a repeat must not be a write's second press.
    if (command !== "used" && (event.is_held !== true || REPEATS.has(command.kind)))
      this.perform(command, cx, handles, view);
    cx.stop_propagation();
    cx.notify();
  }

  private perform(command: KeyCommand, cx: Context, handles: Handles, view: ListView): void {
    const { openLog, writes } = this;
    switch (command.kind) {
      case "back":
        this.back(command.step, handles);
        return;
      case "move":
        this.selection = move(view.rows, this.selection, command.delta);
        this.pending = null;
        this.cursor = null;
        this.keyFocus = "list";
        this.tickSoon(cx);
        return;
      case "cursor":
        this.cursor = command.id;
        return;
      case "menu":
        writes.menu = command.at;
        return;
      case "press":
        writes.press(command.action, cx);
        return;
      case "handoff":
        if (command.at !== null) writes.menu = command.at;
        writes.handoff(command.prompt, this.fetchedDetail(), cx);
        return;
      case "delete_branch":
        writes.deleteBranch = !writes.deleteBranch;
        return;
      case "comment":
        if (this.narrow()) this.screen = { kind: "detail" };
        handles.comment.focus();
        return;
      case "open":
        cx.open_url(command.url);
        return;
      case "pick_job":
        this.pickJob(command.job, cx);
        return;
      case "toggle":
        this.toggle(command.id, cx);
        return;
      case "copy":
        cx.write_to_clipboard(command.text);
        return;
      case "reload_log":
        if (openLog !== null) this.loader.refresh(logKey(openLog.source.key, openLog.job));
        this.tick(cx, false);
        return;
      case "enter_detail":
        this.keyFocus = "detail";
        // The next render puts the cursor on the first check.
        this.cursor = null;
        if (this.narrow()) this.screen = { kind: "detail" };
        return;
      case "open_detail":
        this.openDetail(cx);
        return;
      case "space":
        selectSpace(command.id);
        return;
      case "refresh":
        this.tick(cx, true);
        return;
      case "fold":
        this.fold(command.root, command.row, view, cx);
        return;
      case "fold_section":
        this.passedShown = !this.passedShown;
        return;
      case "filter":
        handles.input.focus();
        return;
      case "view":
        this.show(this.tab === "prs" ? "runs" : "prs", cx);
        return;
      case "help":
        this.help = !this.help;
        return;
      case "accounts": {
        const id = command.index === null ? undefined : view.accounts[command.index]?.id;
        if (id === undefined) this.hidden = new Set();
        else this.pickAccount(view, id, false);
        return;
      }
      default:
        command satisfies never;
    }
  }

  override render(cx: Context): Element {
    const t = cx.theme();
    const now = Date.now();
    this.drawnAt = now;
    this.drawn = this.drawnFrom();
    const forge = sharedForge();
    const config = forge.config();
    const root = v_flex()
      .id("forge")
      .size_full()
      .bg(t.background)
      .text_color(t.foreground)
      .text_size(13)
      .on_size_change((size, sizeCx) => {
        const width = size.width / zoom();
        this.height = size.height / zoom();
        if (width === this.width) return;
        this.width = width;
        sizeCx.notify();
      });
    if (this.handles === null) return root;
    if (config.kind !== "ok") return root.child(configScreen(config, forge.configPath, t));
    return root.child(this.main(config.config, this.handles, cx, t, now));
  }

  private main(config: Config, handles: Handles, cx: Context, t: Theme, now: number): Element {
    this.keys = config.keys;
    this.writes.keys = config.keys;
    if (config.accounts.length === 0) return message("forge.json lists no accounts.", t);
    const { input, view } = this.list(config, now);
    if (this.pending !== null) {
      const wanted = view.rows.find((row) => row.kind === "pr" && row.key === this.pending);
      if (wanted !== undefined) {
        this.selection = select(view.rows, wanted);
        this.pending = null;
        if (this.narrow()) this.screen = { kind: "detail" };
      }
    }
    const selected = current(view.rows, this.selection);
    // Keep what is shown: a row that left and comes back must not take the selection back.
    if (selected !== null && selected.id !== this.selection.id)
      this.selection = select(view.rows, selected);
    const target = selected === null ? null : targetOf(input.accounts, selected);
    const source = target === null ? null : detailSource(target);
    this.nearby = nearbySources(input.accounts, view.rows, selected);
    if (source?.key !== this.source?.key) {
      this.sourceAt = now;
      this.openLog = null;
      this.expanded.clear();
    }
    this.source = source;
    if (this.opening !== null) this.expanded.add(openId(runGroupId(this.opening)));
    const fetched = extraView(
      source === null ? null : this.loader.details.state(source.key),
      this.expanded,
      this.pastOf(source),
      now,
    );
    if (this.opening !== null && fetched.kind === "ok") {
      this.cursor = runGroupId(this.opening);
      this.opening = null;
    }
    if (this.keyFocus === "detail") {
      const stops = stopsOf(fetched);
      if (!stops.some((stop) => stop.id === this.cursor)) this.cursor = stops[0]?.id ?? null;
    }
    const { writes } = this;
    writes.show(target, {
      state: readState(),
      detail: this.fetchedDetail(),
      agent: config.agent !== null,
    });
    const shown =
      selected === null
        ? null
        : detailView(selected, prOf(target), this.fetchedDetail(), this.pastOf(source), now);
    const cursorJob =
      this.keyFocus === "detail" && this.cursor !== null ? this.fetchedJob(this.cursor) : null;
    const pane = (): Element =>
      detail(
        shown,
        fetched,
        this.tab === "runs",
        {
          now,
          pickJob: (job, clickCx) => this.pickJob(job, clickCx),
          toggle: (id, clickCx) => this.toggle(id, clickCx),
          cursor: this.keyFocus === "detail" ? this.cursor : null,
        },
        {
          actions: writes.bar(
            shown?.url ?? null,
            selected === null || selected.kind === "inbox"
              ? null
              : (selected.spaces[0]?.id ?? null),
            () => this.fetchedDetail(),
            t,
          ),
          status: writes.status(t),
          jobs: cursorJob === null ? null : writes.jobButtons(jobActions(cursorJob), true, t),
          run: (group) =>
            writes.jobButtons(
              runActions(group),
              this.keyFocus === "detail" && this.cursor === group.id,
              t,
            ),
          start: (job) => this.startOf(job),
          composer: writes.offered.comment
            ? composer(handles.comment, this.composing, (clickCx) => this.sendComment(clickCx), t)
            : null,
        },
        t,
      );
    const layout = this.layout(input, view, selected, pane, handles, t);

    return v_flex()
      .flex_1()
      .min_h(0)
      .track_focus(handles.focus)
      .on_key_down((event, keyCx) => this.keyDown(event, keyCx, handles, view, selected, fetched))
      .child(
        header(
          this.tab,
          (tab, clickCx) => this.show(tab, clickCx),
          view.accounts,
          (id, one, clickCx) => {
            this.pickAccount(view, id, one);
            clickCx.notify();
          },
          this.dev ? fetchCount() : null,
          t,
        ),
      )
      .child(layout);
  }

  /** The log, or the list beside the detail pane, or a narrow copy's one screen. */
  private layout(
    input: ListInput,
    view: ListView,
    selected: Row | null,
    pane: () => Element,
    handles: Handles,
    t: Theme,
  ): Element {
    const { openLog } = this;
    if (this.help) return help(this.keys, t);
    if (openLog !== null) {
      const key = logKey(openLog.source.key, openLog.job);
      const shown = logView(this.loader.logs.state(key));
      if (shown.kind === "text" && shown.lines.length > 0 && this.scrolledLog !== key) {
        this.scrolledLog = key;
        handles.logScroll.scroll_to_item(shown.lines.length - 1);
      }
      const job = this.fetchedJob(openLog.job.id) ?? openLog.job;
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
        this.writes.jobButtons(jobActions(job), true, t),
        this.writes.status(t),
        this.keys,
        t,
      );
    }
    const body =
      this.narrow() && this.screen.kind === "detail"
        ? pane()
        : this.listPane(input, view, selected, handles, t);
    return this.narrow() ? body : besides(body, pane(), this.keyFocus === "detail", t);
  }

  /**
   * Grows a row once the pointer rests on it, and fetches what it shows. It
   * stays grown until another one is, or the pointer leaves the list: a row
   * shrinking alone would pull the next ones away from the pointer.
   */
  private hover(input: ListInput, row: Row, over: boolean, cx: Context): void {
    if (!over) {
      if (this.over === row.id) this.over = null;
      return;
    }
    this.over = row.id;
    cx.timer.after(REST_MS, (timer) => {
      if (this.over !== row.id || this.grown?.row === row.id) return;
      const target = targetOf(input.accounts, row);
      this.grown = { row: row.id, source: target === null ? null : detailSource(target) };
      this.tick(timer, false);
      timer.notify();
    });
  }

  /** The grown row, as listed now. */
  private grownRow(input: ListInput, view: ListView): ListHandlers["grown"] {
    const { grown } = this;
    const row = view.rows.find((one) => one.id === grown?.row);
    if (grown === null || row === undefined) return null;
    const { source } = grown;
    const shown = grownView(
      row,
      prOf(targetOf(input.accounts, row)),
      this.detailOf(source),
      this.pastOf(source),
      Date.now(),
    );
    return shown === null ? null : { row: row.id, view: shown };
  }

  private listPane(
    input: ListInput,
    view: ListView,
    selected: Row | null,
    handles: Handles,
    t: Theme,
  ): Element {
    const click = (row: Row, cx: Context) => {
      this.selection = select(view.rows, row);
      this.pending = null;
      this.opening = null;
      this.openDetail(cx);
    };
    const { children, selectedChild } = sections(
      view,
      {
        selected,
        click,
        workflow: (row, run, cx) => {
          click(row, cx);
          this.opening = run;
        },
        foldSection: (cx) => {
          this.passedShown = !this.passedShown;
          cx.notify();
        },
        space: selectSpace,
        fold: (stack, cx) => this.fold(stack.root, stack.rootRow, view, cx),
        grown: this.grownRow(input, view),
        over: (row, over, cx) => this.hover(input, row, over, cx),
        narrow: this.narrow(),
      },
      t,
    );
    // Only on a new selection: a redraw must not undo the user's own scrolling.
    const scrollTo = selectedChild >= 0 ? (selected?.id ?? null) : null;
    if (scrollTo !== null && scrollTo !== this.scrolledTo)
      handles.scroll.scroll_to_item(selectedChild);
    this.scrolledTo = scrollTo;
    const leave = (cx: Context) => {
      this.over = null;
      this.grown = null;
      cx.notify();
    };
    const { input: field, scroll } = handles;
    return listColumn(field, this.filterError, this.typing, scroll, children, leave, t);
  }
}
