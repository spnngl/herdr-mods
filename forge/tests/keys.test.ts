import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { CONFIRM_MS, IDLE, NO_OFFERS } from "../src/core/actions";
import type { Action, Offers } from "../src/core/actions";
import type { Target } from "../src/core/target";
import { NO_STACK } from "../src/core/stacks";
import type { GroupView, JobView, Stop } from "../src/core/detail";
import { backStep, keyCommand } from "../src/core/keys";
import { DEFAULT_KEYS } from "../src/core/keymap";
import type { BackStep, KeyState, LogKeys } from "../src/core/keys";
import type { ControlledJob, Job, PrChange } from "../src/core/model";
import type { PrRow } from "../src/core/view";
import { NOW, REPO, branchRow, gh, inboxRow, pr, prRow } from "./rows";

const KEY = "gh:org/repo!1";

const run = (id: number, state: Job["state"]): ControlledJob => ({
  id: `check:${id}`,
  name: `job ${id}`,
  group: "CI",
  stage: null,
  state,
  url: `https://ci/${id}`,
  time: null,
  control: { kind: "run", repo: REPO, runId: 2, jobId: id, playable: false },
});
const FAILED = run(1, "failure");
const PASSED = run(2, "success");
const EXTERNAL: Job = { ...PASSED, id: "status:lint", control: { kind: "external" } };

const shown = (job: Job): JobView => ({
  id: job.id,
  name: job.name,
  stage: job.stage,
  state: job.state,
  url: job.url,
  log: true,
  time: job.time,
});
const JOBS = [FAILED, PASSED, EXTERNAL].map((job): Stop => ({
  kind: "job",
  id: job.id,
  job: shown(job),
}));

const GROUP: GroupView = {
  id: "run:2",
  name: "CI",
  state: "failure",
  jobs: [],
  members: [PASSED, FAILED],
  run: {
    id: 2,
    workflowId: "W2",
    event: "push",
    createdAt: "2026-12-02T11:00:00Z",
    firstAttempt: true,
    state: "failure",
    url: "https://run/2",
  },
  folded: false,
  toggle: "shut:run:2",
  counts: "",
  facts: null,
};
const onGroup = (group: GroupView): Partial<KeyState> => ({
  stops: [{ kind: "group", id: group.id, group }, ...JOBS],
  cursor: group.id,
});

const TARGET: Target = {
  key: KEY,
  account: gh,
  subject: { kind: "pr", pr: pr(1), stack: NO_STACK },
  unread: ["9"],
};

const OFFERED: Offers = {
  merge: { methods: ["merge", "squash"], method: "squash", canDeleteBranch: true, parent: null },
  approve: true,
  changes: [{ kind: "auto_merge", method: "squash" }, { kind: "update_branch" }, { kind: "draft" }],
  comment: true,
  read: true,
  handoff: {
    subject: { kind: "pr", pr: pr(1) },
    stack: NO_STACK,
    prompts: ["review", "fix_ci"],
  },
};

const changed = (change: PrChange) => ({
  kind: "press",
  action: { kind: "change", pr: pr(1), change },
});

const ROW: PrRow = { ...prRow(1), url: "https://row", spaces: [{ id: "s1", name: "one" }] };

const STATE: KeyState = {
  typing: false,
  composing: false,
  filtered: false,
  focus: "list",
  actions: IDLE,
  target: TARGET,
  offered: OFFERED,
  deleteBranch: false,
  menu: null,
  selected: ROW,
  folds: false,
  stops: JOBS,
  cursor: null,
  fetched: [FAILED, PASSED, EXTERNAL],
  log: null,
  help: false,
  accounts: 2,
  closes: false,
  keys: DEFAULT_KEYS,
  halfPage: 5,
};

const LOG: LogKeys = { job: FAILED, copy: "the log" };

const MERGE: Extract<Action, { kind: "merge" }> = {
  kind: "merge",
  pr: pr(1),
  method: "squash",
  deleteBranch: false,
  parent: null,
};

const armedOn = (action: Action, target = KEY): KeyState["actions"] => ({
  kind: "armed",
  target,
  action,
  until: NOW + CONFIRM_MS,
});

const keyOf = (key: string, fields: Partial<KeyState> = {}) =>
  keyCommand(key, { ...STATE, ...fields });

const inDetail = (key: string, fields: Partial<KeyState> = {}) =>
  keyOf(key, { focus: "detail", ...fields });

describe("backStep", () => {
  const STEPS: readonly (readonly [BackStep, Partial<KeyState>])[] = [
    ["close_help", { help: true }],
    ["disarm", { actions: armedOn(MERGE) }],
    ["close_menu", { menu: 0 }],
    ["blur_comment", { composing: true }],
    ["close_log", { log: LOG }],
    ["leave_detail", { focus: "detail" }],
    ["clear_filter", { typing: true }],
    ["clear_filter", { filtered: true }],
  ];

  test.each(STEPS)("%s alone", (step, fields) => {
    expect(backStep({ ...STATE, ...fields })).toBe(step);
  });

  test("nothing open shows the list", () => {
    expect(backStep(STATE)).toBe("show_list");
  });

  test("nothing open closes a window on its list, after all the rest", () => {
    expect(backStep({ ...STATE, closes: true })).toBe("close");
    expect(backStep({ ...STATE, closes: true, filtered: true })).toBe("clear_filter");
  });

  test("the first open thing in Esc's order closes first", () => {
    fc.assert(
      fc.property(
        fc.array(fc.boolean(), { minLength: STEPS.length, maxLength: STEPS.length }),
        (open) => {
          const fields = STEPS.filter((_, index) => open[index]).map(([, field]) => field);
          const state = fields.reduce<KeyState>((all, field) => ({ ...all, ...field }), STATE);
          const first = STEPS.findIndex((_, index) => open[index]);
          return backStep(state) === (STEPS[first]?.[0] ?? "show_list");
        },
      ),
    );
  });

  test("Esc goes back one step", () => {
    expect<unknown>(keyOf("escape", { menu: 1, log: LOG })).toEqual({
      kind: "back",
      step: "close_menu",
    });
  });
});

describe("the key list", () => {
  test.each([
    ["the list", {}],
    ["an open log", { log: LOG }],
    ["the detail pane", { focus: "detail" as const }],
    ["the agent menu", { menu: 0 }],
  ])("? shows it over %s", (_, fields) => {
    expect<unknown>(keyOf("?", fields)).toEqual({ kind: "help" });
  });

  test("? hides it, and other keys do nothing while it shows", () => {
    expect<unknown>(keyOf("?", { help: true })).toEqual({ kind: "help" });
    for (const key of ["m", "j", "enter", "r"]) expect(keyOf(key, { help: true })).toBe("used");
  });

  test("? goes to the filter and the comment box while they have the keyboard", () => {
    expect(keyOf("?", { typing: true })).toBeNull();
    expect(keyOf("?", { composing: true })).toBeNull();
  });
});

describe("an open log", () => {
  test.each([
    ["c", { kind: "copy", text: "the log" }],
    ["o", { kind: "open", url: "https://ci/1" }],
    ["r", { kind: "reload_log" }],
    ["R", { kind: "press", action: { kind: "retry", job: FAILED, scope: "failed" } }],
    ["h", { kind: "back", step: "close_log" }],
    ["x", null],
    ["down", null],
  ])("%s", (key, command) => {
    expect<unknown>(keyOf(key, { log: LOG })).toEqual(command);
  });

  test("c waits for the log", () => {
    expect<unknown>(keyOf("c", { log: { ...LOG, copy: null } })).toBeNull();
  });

  test("a job key with nothing to do is used anyway", () => {
    expect<unknown>(keyOf("P", { log: LOG })).toBe("used");
  });

  test("job keys need a target", () => {
    expect<unknown>(keyOf("R", { log: LOG, target: null })).toBeNull();
  });

  test.each([{ typing: true }, { composing: true }])("leaves keys to %p", (fields) => {
    expect<unknown>(keyOf("c", { log: LOG, ...fields })).toBeNull();
  });
});

describe("while typing", () => {
  test.each(["space", "backspace", "delete"])(
    "%s edits the text, whatever it is bound to",
    (key) => {
      const keys = { ...DEFAULT_KEYS, back: ["escape", key], down: ["j", key] };
      expect<unknown>(keyOf(key, { keys, typing: true })).toBeNull();
      expect<unknown>(keyOf(key, { keys, composing: true })).toBeNull();
    },
  );

  test.each([
    ["up", { kind: "move", delta: -1 }],
    ["down", { kind: "move", delta: 1 }],
    ["a", null],
    ["k", null],
    ["tab", null],
    ["home", null],
    ["ctrl-d", null],
    ["left", null],
  ])("the filter leaves %s to the list", (key, command) => {
    expect<unknown>(keyOf(key, { typing: true })).toEqual(command);
  });

  test.each(["up", "down", "a", "enter"])("the comment box keeps %s", (key) => {
    expect<unknown>(keyOf(key, { composing: true })).toBeNull();
  });
});

describe("the agent menu", () => {
  test.each([
    ["up", 1, { kind: "menu", at: 0 }],
    ["k", 0, { kind: "menu", at: 0 }],
    ["down", 0, { kind: "menu", at: 1 }],
    ["j", 1, { kind: "menu", at: 1 }],
    ["enter", 1, { kind: "handoff", prompt: "fix_ci", at: 1 }],
    ["1", 1, { kind: "handoff", prompt: "review", at: 0 }],
    ["2", 0, { kind: "handoff", prompt: "fix_ci", at: 1 }],
    ["3", 0, "used"],
    ["0", 0, "used"],
    ["q", 0, null],
    ["g", 0, { kind: "menu", at: null }],
    ["a", 0, { kind: "press", action: { kind: "approve", pr: pr(1) } }],
  ])("%s at %d", (key, at, command) => {
    expect<unknown>(keyOf(key, { menu: at })).toEqual(command);
  });

  test("with no prompts the menu takes no key", () => {
    expect<unknown>(keyOf("3", { menu: 0, offered: NO_OFFERS })).toBeNull();
    expect<unknown>(keyOf("up", { menu: 0, offered: NO_OFFERS })).toEqual({
      kind: "move",
      delta: -1,
    });
  });
});

describe("the detail pane", () => {
  test.each([
    ["down", null, "check:1"],
    ["up", null, "check:1"],
    ["down", "check:1", "check:2"],
    ["j", "check:2", "status:lint"],
    ["down", "status:lint", "status:lint"],
    ["up", "check:2", "check:1"],
    ["k", "check:1", "check:1"],
    ["G", "check:1", "status:lint"],
    ["home", "status:lint", "check:1"],
    ["ctrl-d", null, "status:lint"],
    ["ctrl-u", "status:lint", "check:1"],
  ])("%s from %p goes to %s", (key, cursor, next) => {
    expect<unknown>(inDetail(key, { cursor })).toEqual({ kind: "cursor", id: next });
  });

  test.each(["h", "left", "tab"])("%s goes back to the list", (key) => {
    expect<unknown>(inDetail(key)).toEqual({ kind: "back", step: "leave_detail" });
  });

  test("with no jobs there is nowhere to go", () => {
    expect<unknown>(inDetail("down", { stops: [] })).toEqual({ kind: "cursor", id: null });
  });

  test("Enter opens the job under the cursor", () => {
    expect<unknown>(inDetail("enter", { cursor: "check:2" })).toEqual({
      kind: "pick_job",
      job: shown(PASSED),
    });
  });

  test("Enter with no cursor opens the detail", () => {
    expect<unknown>(inDetail("enter")).toEqual({ kind: "open_detail" });
  });

  test.each([
    ["check:2", "https://ci/2"],
    [null, "https://row"],
  ])("o with the cursor on %p opens %s", (cursor, url) => {
    expect<unknown>(inDetail("o", { cursor })).toEqual({ kind: "open", url });
  });

  test.each([
    ["check:1", "R", { kind: "press", action: { kind: "retry", job: FAILED, scope: "failed" } }],
    ["check:2", "R", { kind: "press", action: { kind: "retry", job: PASSED, scope: "job" } }],
    ["status:lint", "R", "used"],
    ["check:1", "C", "used"],
  ])("on %s, %s", (cursor, key, command) => {
    expect<unknown>(inDetail(key, { cursor })).toEqual(command);
  });

  test("a group folds, opens its run, and re-runs what failed in it", () => {
    const on = (key: string, group = GROUP) => inDetail(key, onGroup(group));
    expect<unknown>(on("down")).toEqual({ kind: "cursor", id: "check:1" });
    expect<unknown>(on("enter")).toEqual({ kind: "toggle", id: "shut:run:2" });
    expect<unknown>(on("o")).toEqual({ kind: "open", url: "https://run/2" });
    expect<unknown>(on("o", { ...GROUP, run: null })).toEqual({ kind: "open", url: "https://row" });
    expect<unknown>(on("R")).toEqual({
      kind: "press",
      action: { kind: "retry", job: FAILED, scope: "failed" },
    });
    expect<unknown>(on("R", { ...GROUP, run: null })).toBe("used");
    expect<unknown>(on("C")).toBe("used");
  });

  test("job keys read the fetched job", () => {
    expect<unknown>(inDetail("R", { cursor: "check:1", fetched: [] })).toBeNull();
  });

  test("with no row selected the keys go to the list", () => {
    expect<unknown>(inDetail("down", { selected: null, target: null })).toEqual({
      kind: "move",
      delta: 1,
    });
  });
});

describe("writes", () => {
  test.each([
    ["a", { kind: "press", action: { kind: "approve", pr: pr(1) } }],
    ["m", { kind: "press", action: MERGE }],
    ["M", changed({ kind: "auto_merge", method: "squash" })],
    ["u", changed({ kind: "update_branch" })],
    ["D", changed({ kind: "draft" })],
    ["w", { kind: "handoff", prompt: null, at: null }],
    ["g", { kind: "menu", at: 0 }],
    ["d", { kind: "delete_branch" }],
    ["x", { kind: "press", action: { kind: "read", threads: ["9"] } }],
    ["c", { kind: "comment" }],
  ])("%s", (key, command) => {
    expect<unknown>(keyOf(key)).toEqual(command);
  });

  test("the same key takes a change back", () => {
    const offered: Offers = { ...OFFERED, changes: [{ kind: "no_auto_merge" }, { kind: "ready" }] };
    expect<unknown>(keyOf("M", { offered })).toEqual(changed({ kind: "no_auto_merge" }));
    expect<unknown>(keyOf("D", { offered })).toEqual(changed({ kind: "ready" }));
    expect<unknown>(keyOf("u", { offered })).toBeNull();
  });

  test.each(["a", "m", "M", "u", "D", "w", "g", "d", "x", "c"])("%s needs its offer", (key) => {
    expect<unknown>(keyOf(key, { offered: NO_OFFERS })).toBeNull();
  });

  test("g needs prompts", () => {
    const handoff = OFFERED.handoff === null ? null : { ...OFFERED.handoff, prompts: [] };
    expect<unknown>(keyOf("g", { offered: { ...OFFERED, handoff } })).toBeNull();
  });

  test("d needs a branch the mod may delete", () => {
    const merge = OFFERED.merge === null ? null : { ...OFFERED.merge, canDeleteBranch: false };
    expect<unknown>(keyOf("d", { offered: { ...OFFERED, merge } })).toBeNull();
  });

  test.each(["a", "m"])("%s needs a PR", (key) => {
    expect<unknown>(keyOf(key, { target: { ...TARGET, subject: { kind: "inbox" } } })).toBeNull();
  });

  test("m merges with the branch when asked", () => {
    expect<unknown>(keyOf("m", { deleteBranch: true })).toEqual({
      kind: "press",
      action: { ...MERGE, deleteBranch: true },
    });
  });

  test("a second m runs the merge it armed", () => {
    const rebase: Action = { ...MERGE, method: "rebase" as const };
    expect<unknown>(keyOf("m", { actions: armedOn(rebase) })).toEqual({
      kind: "press",
      action: rebase,
    });
  });

  test("a second m takes the box as it is now", () => {
    const armed = armedOn({ ...MERGE, method: "rebase", deleteBranch: true });
    expect<unknown>(keyOf("m", { actions: armed, deleteBranch: false })).toEqual({
      kind: "press",
      action: { ...MERGE, method: "rebase", deleteBranch: false },
    });
  });

  test.each([
    ["another row", armedOn({ ...MERGE, method: "rebase" }, "gh:org/repo!2")],
    ["another write", armedOn({ kind: "approve", pr: pr(1) })],
  ])("m after arming %s merges as offered", (_, actions) => {
    expect<unknown>(keyOf("m", { actions })).toEqual({ kind: "press", action: MERGE });
  });

  test("with no target the keys go to the list", () => {
    expect<unknown>(keyOf("c", { target: null })).toBeNull();
    expect<unknown>(keyOf("r", { target: null })).toEqual({ kind: "refresh" });
  });
});

describe("the list", () => {
  test.each([
    ["up", { kind: "move", delta: -1 }],
    ["k", { kind: "move", delta: -1 }],
    ["down", { kind: "move", delta: 1 }],
    ["j", { kind: "move", delta: 1 }],
    ["ctrl-d", { kind: "move", delta: 5 }],
    ["ctrl-u", { kind: "move", delta: -5 }],
    ["G", { kind: "move", delta: Number.POSITIVE_INFINITY }],
    ["end", { kind: "move", delta: Number.POSITIVE_INFINITY }],
    ["home", { kind: "move", delta: Number.NEGATIVE_INFINITY }],
    ["tab", { kind: "enter_detail" }],
    ["l", { kind: "enter_detail" }],
    ["right", { kind: "enter_detail" }],
    ["h", { kind: "back", step: "show_list" }],
    ["enter", { kind: "open_detail" }],
    ["o", { kind: "open", url: "https://row" }],
    ["s", { kind: "space", id: "s1" }],
    ["r", { kind: "refresh" }],
    ["/", { kind: "filter" }],
    ["p", { kind: "view" }],
    ["z", null],
    ["1", { kind: "accounts", index: 0 }],
    ["2", { kind: "accounts", index: 1 }],
    ["3", null],
    ["0", { kind: "accounts", index: null }],
    ["ctrl-1", null],
    ["f1", null],
  ])("%s", (key, command) => {
    expect<unknown>(keyOf(key, { offered: NO_OFFERS })).toEqual(command);
  });

  test("l on an inbox row opens nothing beside the list", () => {
    expect<unknown>(keyOf("l", { selected: inboxRow("1"), offered: NO_OFFERS })).toBeNull();
  });

  test("keys from forge.json take the place of the defaults", () => {
    const keys = { ...DEFAULT_KEYS, down: ["n"], merge: ["ctrl-m"], back: ["q"] };
    expect<unknown>(keyOf("n", { keys })).toEqual({ kind: "move", delta: 1 });
    expect<unknown>(keyOf("j", { keys, offered: NO_OFFERS })).toBeNull();
    expect<unknown>(keyOf("ctrl-m", { keys })).toMatchObject({ kind: "press" });
    expect<unknown>(keyOf("q", { keys })).toEqual({ kind: "back", step: "show_list" });
    expect<unknown>(keyOf("escape", { keys })).toBeNull();
  });

  test("while typing, a write bound to a modified key waits", () => {
    const keys = { ...DEFAULT_KEYS, merge: ["ctrl-m"] };
    expect<unknown>(keyOf("ctrl-m", { keys, typing: true })).toBeNull();
  });

  test("a back key that types a character goes to the filter while it has the keyboard", () => {
    const keys = { ...DEFAULT_KEYS, back: ["q"] };
    expect<unknown>(keyOf("q", { keys, typing: true })).toBeNull();
  });

  test("z folds the selected row's stack, from any row of it", () => {
    const stack = {
      depth: 1,
      position: "2/2",
      root: ROW.key,
      rootRow: `mine:${KEY}`,
      fold: null,
    };
    expect<unknown>(keyOf("z", { selected: { ...ROW, stack } })).toEqual({
      kind: "fold",
      root: KEY,
      row: `mine:${KEY}`,
    });
    expect<unknown>(keyOf("z", { selected: branchRow("b") })).toBeNull();
    expect<unknown>(keyOf("z", { selected: null })).toBeNull();
    expect<unknown>(keyOf("z", { selected: null, folds: true })).toEqual({ kind: "fold_section" });
  });

  test("digits pick a prompt while the agent menu is open, never an account", () => {
    const handoff = {
      subject: { kind: "pr", pr: pr(1) },
      prompts: ["review"],
      stack: NO_STACK,
    } as const;
    const offered = { ...NO_OFFERS, handoff };
    expect<unknown>(keyOf("1", { offered, menu: 0 })).toMatchObject({ kind: "handoff" });
    expect<unknown>(keyOf("2", { offered, menu: 0 })).toBe("used");
    expect<unknown>(keyOf("2", { offered })).toEqual({ kind: "accounts", index: 1 });
    expect<unknown>(keyOf("1", { typing: true })).toBeNull();
  });

  test("tab in the detail pane goes back to the list, even with the menu open", () => {
    expect<unknown>(keyOf("tab", { focus: "detail", stops: [], menu: 0 })).toEqual({
      kind: "back",
      step: "leave_detail",
    });
  });

  test.each([
    ["an inbox row", inboxRow("9")],
    ["no row", null],
  ])("tab, o and s need a PR or branch row: %s", (_, selected) => {
    for (const key of ["tab", "s"])
      expect<unknown>(keyOf(key, { selected, target: null })).toBeNull();
  });

  test("o opens an inbox row", () => {
    expect<unknown>(
      keyOf("o", { selected: { ...inboxRow("9"), url: "https://n" }, target: null }),
    ).toEqual({
      kind: "open",
      url: "https://n",
    });
  });

  test("o with no row does nothing", () => {
    expect<unknown>(keyOf("o", { selected: null, target: null })).toBeNull();
  });

  test("s needs a space", () => {
    expect<unknown>(keyOf("s", { selected: branchRow("github.com/org/repo@main") })).toBeNull();
  });
});
