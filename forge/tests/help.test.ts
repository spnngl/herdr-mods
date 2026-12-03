import { describe, expect, test } from "bun:test";
import { HELP, helpRows } from "../src/core/help";
import { DEFAULT_KEYS } from "../src/core/keymap";
import type { HelpRow } from "../src/core/help";

/** The rows of the README "## Keys" table, code marks taken out. */
const readmeKeys = async (): Promise<HelpRow[]> => {
  const text = await Bun.file(`${import.meta.dir}/../README.md`).text();
  const section = text.split("\n## Keys\n")[1]?.split("\n## ")[0] ?? "";
  return section
    .split("\n")
    .filter((line) => line.startsWith("|"))
    .slice(2)
    .map((line) => {
      const [keys = "", commands = "", does = ""] = line
        .split("|")
        .slice(1, -1)
        .map((cell) => cell.replaceAll("`", "").trim());
      return { keys, commands, does };
    });
};

describe("the key list", () => {
  test("is the README Keys table, with the default keys", async () => {
    expect(await readmeKeys()).toEqual(helpRows(DEFAULT_KEYS));
  });

  test("names every command once", () => {
    const named = HELP.flatMap(([commands]) => commands);
    expect<unknown>(new Set(named)).toEqual(new Set(Object.keys(DEFAULT_KEYS)));
    expect(named).toHaveLength(Object.keys(DEFAULT_KEYS).length);
  });

  test("leaves out a row with no key, and joins commands with a slash", () => {
    const rows = helpRows({ ...DEFAULT_KEYS, fold: [], up: [] });
    expect(rows.find((row) => row.commands === "fold")).toBeUndefined();
    expect(rows).toHaveLength(helpRows(DEFAULT_KEYS).length - 1);
    expect(rows[0]).toMatchObject({ keys: "j ↓", commands: "up, down" });
  });
});
