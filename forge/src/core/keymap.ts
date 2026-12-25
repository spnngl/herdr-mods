import { err, ok } from "./result";
import type { ChangeKind } from "./model";
import type { Result } from "./result";

/** Every command a key runs, as `forge.json`'s `"keys"` names it. */
export const COMMANDS = [
  "up",
  "down",
  "left",
  "right",
  "top",
  "bottom",
  "half_down",
  "half_up",
  "open",
  "switch",
  "filter",
  "view",
  "browser",
  "space",
  "refresh",
  "fold",
  "merge",
  "approve",
  "auto_merge",
  "update_branch",
  "draft",
  "delete_branch",
  "comment",
  "read",
  "checkout",
  "agent",
  "play",
  "retry",
  "cancel",
  "copy",
  "back",
  "help",
] as const;
export type Command = (typeof COMMANDS)[number];

/** The keys of each command, in the form `keyName` gives. */
export type Keys = Readonly<Record<Command, readonly string[]>>;

/**
 * Where a command answers: `log` while a log is open, `main` everywhere
 * else. Two commands that answer in the same place may not share a key.
 */
type Place = "log" | "main";

const BOTH: readonly Place[] = ["log", "main"];
const MAIN: readonly Place[] = ["main"];

const PLACES: Readonly<Record<Command, readonly Place[]>> = {
  up: MAIN,
  down: MAIN,
  left: BOTH,
  right: MAIN,
  top: MAIN,
  bottom: MAIN,
  half_down: MAIN,
  half_up: MAIN,
  open: MAIN,
  switch: MAIN,
  filter: MAIN,
  view: MAIN,
  browser: BOTH,
  space: MAIN,
  refresh: BOTH,
  fold: MAIN,
  merge: MAIN,
  approve: MAIN,
  auto_merge: MAIN,
  update_branch: MAIN,
  draft: MAIN,
  delete_branch: MAIN,
  comment: MAIN,
  read: MAIN,
  checkout: MAIN,
  agent: MAIN,
  play: BOTH,
  retry: BOTH,
  cancel: BOTH,
  copy: ["log"],
  back: BOTH,
  help: BOTH,
};

/** vim's moves, the arrows, and a letter per write. */
export const DEFAULT_KEYS: Keys = {
  up: ["k", "up"],
  down: ["j", "down"],
  left: ["h", "left"],
  right: ["l", "right"],
  top: ["home"],
  bottom: ["G", "end"],
  half_down: ["ctrl-d"],
  half_up: ["ctrl-u"],
  open: ["enter"],
  switch: ["tab"],
  filter: ["/"],
  view: ["p"],
  browser: ["o"],
  space: ["s"],
  refresh: ["r"],
  fold: ["z"],
  merge: ["m"],
  approve: ["a"],
  auto_merge: ["M"],
  update_branch: ["u"],
  draft: ["D"],
  delete_branch: ["d"],
  comment: ["c"],
  read: ["x"],
  checkout: ["w"],
  agent: ["g"],
  play: ["P"],
  retry: ["R"],
  cancel: ["C"],
  copy: ["c"],
  back: ["escape"],
  help: ["?"],
};

/** The command that sends each change: one key does a change and takes it back. */
export const CHANGE_COMMAND: Readonly<Record<ChangeKind, Command>> = {
  auto_merge: "auto_merge",
  no_auto_merge: "auto_merge",
  update_branch: "update_branch",
  ready: "draft",
  draft: "draft",
};

/** The modifiers a key name carries, in the order it writes them. */
const MODIFIERS = ["ctrl", "alt", "shift", "cmd"] as const;
type Modifier = (typeof MODIFIERS)[number];

/** The keys that are not a character, as Herdr names them. */
const NAMED = new Set([
  "enter",
  "escape",
  "tab",
  "space",
  "backspace",
  "delete",
  "insert",
  "up",
  "down",
  "left",
  "right",
  "home",
  "end",
  "pageup",
  "pagedown",
  ...Array.from({ length: 12 }, (_, index) => `f${index + 1}`),
]);

const PRINTABLE = /^\P{C}$/u;

/** What a key event holds of its modifiers. */
export interface KeyModifiers {
  readonly shift: boolean;
  readonly control: boolean;
  readonly alt: boolean;
  readonly platform: boolean;
}

/** `ctrl-`, `alt-`, `shift-` and `cmd-`, in that order, for those held. */
const prefix = (held: ReadonlySet<Modifier>): string =>
  MODIFIERS.filter((modifier) => held.has(modifier))
    .map((modifier) => `${modifier}-`)
    .join("");

/**
 * The key as forge names it: the modifiers held, then the key. With shift, a
 * character key names the character it types (`?` for shift-/, `R` for
 * shift-r) and shift is left out; a named key keeps `shift-` (`shift-tab`).
 */
export function keyName(key: string, modifiers: KeyModifiers, char = ""): string {
  const held = new Set<Modifier>();
  if (modifiers.control) held.add("ctrl");
  if (modifiers.alt) held.add("alt");
  if (modifiers.platform) held.add("cmd");
  if (key.length !== 1) {
    if (modifiers.shift) held.add("shift");
    return prefix(held) + key;
  }
  if (!modifiers.shift) return prefix(held) + key;
  return prefix(held) + (PRINTABLE.test(char) ? char : key.toUpperCase());
}

const KEY_FORM = /^((?:(?:ctrl|alt|shift|cmd)-)*)(.*)$/;

/**
 * Reads a key as `forge.json` writes it (`j`, `G`, `?`, `ctrl-d`,
 * `shift-tab`) into the name `keyName` gives the same press.
 */
export function parseKey(text: string): Result<string, string> {
  // The form matches any text: the modifiers in front, then the rest.
  const [, mods = "", key = ""] = KEY_FORM.exec(text) ?? [];
  const lower = key === " " ? "space" : key.length === 1 ? key : key.toLowerCase();
  const named = lower === "esc" ? "escape" : lower;
  if (named.length !== 1 && !NAMED.has(named))
    return err(`"${text}" is not a key: use a character, or a name like enter, escape, up`);
  const written = mods.split("-").slice(0, -1);
  const held = new Set(MODIFIERS.filter((modifier) => written.includes(modifier)));
  if (held.size !== written.length) return err(`"${text}" names a modifier twice`);
  if (/^[0-9]$/.test(named) && held.size === 0)
    return err(`"${text}": digits pick accounts and prompts`);
  if (named.length !== 1 || !held.has("shift")) return ok(prefix(held) + named);
  if (!/[a-z]/i.test(named))
    return err(`"${text}": write the character shift types, like "?" for shift-/`);
  held.delete("shift");
  return ok(prefix(held) + named.toUpperCase());
}

/** A key as the key list shows it. */
export function keyLabel(key: string): string {
  switch (key) {
    case "up":
      return "↑";
    case "down":
      return "↓";
    case "left":
      return "←";
    case "right":
      return "→";
    case "escape":
      return "esc";
    default:
      return key;
  }
}

/** The first key of `command`, as a button shows it, or null when it has none. */
export function keyHint(keys: Keys, command: Command): string | null {
  const [first] = keys[command];
  return first === undefined ? null : keyLabel(first);
}

/** `forge.json`'s keys, each a key name or a list of them; `[]` turns a command off. */
export type KeyOverrides = Readonly<Partial<Record<Command, readonly string[]>>>;

/**
 * The default keys with `overrides` in their place, each read by `parseKey`.
 * The error names each bad key and each key two commands share, once.
 */
export function resolveKeys(overrides: KeyOverrides): Result<Keys, readonly string[]> {
  const problems: string[] = [];
  const keys = Object.fromEntries(
    COMMANDS.map((command) => {
      const parsed = (overrides[command] ?? DEFAULT_KEYS[command]).map(parseKey);
      const read = parsed.flatMap((one) => {
        if (one.ok) return [one.value];
        problems.push(one.error);
        return [];
      });
      return [command, [...new Set(read)]];
    }),
  );
  const resolved: Keys = { ...DEFAULT_KEYS, ...keys };
  for (const place of BOTH) {
    const owner = new Map<string, Command>();
    for (const command of COMMANDS) {
      if (!PLACES[command].includes(place)) continue;
      for (const key of resolved[command]) {
        const other = owner.get(key);
        if (other === undefined) owner.set(key, command);
        else problems.push(`"${key}" is both ${other} and ${command}`);
      }
    }
  }
  if (resolved.back.length === 0) problems.push("back needs a key: it leaves the filter");
  const unique = [...new Set(problems)];
  return unique.length === 0 ? ok(resolved) : err(unique);
}
