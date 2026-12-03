import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import {
  COMMANDS,
  DEFAULT_KEYS,
  keyHint,
  keyLabel,
  keyName,
  parseKey,
  resolveKeys,
} from "../src/core/keymap";
import type { KeyModifiers } from "../src/core/keymap";

const NONE: KeyModifiers = { shift: false, control: false, alt: false, platform: false };
const SHIFT: KeyModifiers = { ...NONE, shift: true };
const CTRL: KeyModifiers = { ...NONE, control: true };
const ALL: KeyModifiers = { shift: true, control: true, alt: true, platform: true };

describe("keyName", () => {
  test.each<[string, KeyModifiers, string, string]>([
    ["r", NONE, "", "r"],
    ["r", SHIFT, "R", "R"],
    ["r", SHIFT, "", "R"],
    ["R", SHIFT, "", "R"],
    ["/", SHIFT, "?", "?"],
    ["/", NONE, "/", "/"],
    ["r", SHIFT, "rr", "R"],
    ["d", CTRL, "\u0004", "ctrl-d"],
    ["r", { ...CTRL, shift: true }, "\u0012", "ctrl-R"],
    ["up", SHIFT, "", "shift-up"],
    ["tab", SHIFT, "", "shift-tab"],
    ["k", { ...NONE, platform: true }, "k", "cmd-k"],
    ["x", { ...NONE, alt: true }, "≈", "alt-x"],
    ["enter", ALL, "", "ctrl-alt-shift-cmd-enter"],
    ["a", ALL, "A", "ctrl-alt-cmd-A"],
  ])("%s %o typing %p reads %s", (key, modifiers, char, name) => {
    expect(keyName(key, modifiers, char)).toBe(name);
  });

  test("with no modifier a key reads as it came", () => {
    fc.assert(fc.property(fc.string(), (key) => keyName(key, NONE) === key));
  });
});

describe("parseKey", () => {
  test.each([
    ["j", "j"],
    ["G", "G"],
    ["?", "?"],
    ["-", "-"],
    ["enter", "enter"],
    ["Enter", "enter"],
    ["esc", "escape"],
    ["ESC", "escape"],
    ["f12", "f12"],
    ["ctrl-d", "ctrl-d"],
    ["ctrl--", "ctrl--"],
    ["shift-r", "R"],
    ["shift-R", "R"],
    ["cmd-shift-ctrl-k", "ctrl-cmd-K"],
    ["shift-tab", "shift-tab"],
    ["alt-cmd-ctrl-shift-up", "ctrl-alt-shift-cmd-up"],
    ["ctrl-1", "ctrl-1"],
    [" ", "space"],
  ])("%s reads %s", (text, name) => {
    expect(parseKey(text)).toEqual({ ok: true, value: name });
  });

  test.each([
    ["", "is not a key"],
    ["jj", "is not a key"],
    ["ctrl", "is not a key"],
    ["shift-", "is not a key"],
    ["hyper-j", "is not a key"],
    ["ctrl-ctrl-d", "names a modifier twice"],
    ["1", "digits pick accounts and prompts"],
    ["0", "digits pick accounts and prompts"],
    ["shift-/", 'like "?" for shift-/'],
    ["shift-1", 'like "?" for shift-/'],
  ])("refuses %p", (text, message) => {
    const parsed = parseKey(text);
    expect(parsed.ok ? "" : parsed.error).toContain(message);
  });

  test("reads every key name it gives back the same", () => {
    const modifiers = fc.record({
      shift: fc.boolean(),
      control: fc.boolean(),
      alt: fc.boolean(),
      platform: fc.boolean(),
    });
    const key = fc.oneof(
      fc.constantFrom("enter", "tab", "up", "pagedown", "f3"),
      fc.stringMatching(/^[a-z]$/),
    );
    fc.assert(
      fc.property(key, modifiers, (one, held) => {
        const name = keyName(one, held);
        if (/^[0-9]$/.test(name)) return;
        expect(parseKey(name)).toEqual({ ok: true, value: name });
      }),
    );
  });
});

test.each([
  ["up", "↑"],
  ["down", "↓"],
  ["left", "←"],
  ["right", "→"],
  ["escape", "esc"],
  ["ctrl-d", "ctrl-d"],
])("keyLabel(%s) is %s", (key, label) => {
  expect(keyLabel(key)).toBe(label);
});

test("keyHint names a command's first key, or nothing", () => {
  expect(keyHint(DEFAULT_KEYS, "up")).toBe("k");
  expect(keyHint(DEFAULT_KEYS, "back")).toBe("esc");
  expect(keyHint({ ...DEFAULT_KEYS, merge: [] }, "merge")).toBeNull();
});

describe("resolveKeys", () => {
  test("the defaults are whole and share no key in one place", () => {
    expect(Object.keys(DEFAULT_KEYS)).toEqual([...COMMANDS]);
    expect(resolveKeys({})).toEqual({ ok: true, value: DEFAULT_KEYS });
  });

  test("puts the keys given in place of the defaults, read and once each", () => {
    expect(resolveKeys({ down: ["n", "shift-n", "N"], fold: [] })).toEqual({
      ok: true,
      value: { ...DEFAULT_KEYS, down: ["n", "N"], fold: [] },
    });
  });

  test.each([
    [{ comment: ["x"] }, '"x" is both comment and read'],
    [{ copy: ["r"] }, '"r" is both refresh and copy'],
    [{ left: ["c"] }, '"c" is both left and copy,"c" is both left and comment'],
    [{ down: ["bad", "k"] }, '"bad" is not a key'],
    [{ back: [] }, "back needs a key"],
  ])("refuses %p", (overrides, message) => {
    const resolved = resolveKeys(overrides);
    expect(resolved.ok ? "" : resolved.error.join()).toContain(message);
  });

  test("lets one key do two things in two places", () => {
    expect(resolveKeys({ copy: ["m"] }).ok).toBe(true);
    expect(resolveKeys({ copy: ["c"], comment: ["c"] }).ok).toBe(true);
  });

  test("names a clash once", () => {
    const resolved = resolveKeys({ retry: ["o"] });
    expect(resolved.ok ? [] : resolved.error).toEqual(['"o" is both browser and retry']);
  });
});
