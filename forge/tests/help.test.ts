import { describe, expect, test } from "bun:test";
import { KEYS } from "../src/core/help";

/** The rows of the README's "## Keys" table, code marks taken out. */
const readmeKeys = async (): Promise<[string, string][]> => {
  const text = await Bun.file(`${import.meta.dir}/../README.md`).text();
  const section = text.split("\n## Keys\n")[1]?.split("\n## ")[0] ?? "";
  return section
    .split("\n")
    .filter((line) => line.startsWith("|"))
    .slice(2)
    .map((line) => {
      const [keys = "", does = ""] = line
        .split("|")
        .slice(1, -1)
        .map((cell) => cell.replaceAll("`", "").trim());
      return [keys, does];
    });
};

describe("the key list", () => {
  test("is the README's Keys table", async () => {
    expect(await readmeKeys()).toEqual(KEYS.map(([keys, does]) => [keys, does]));
  });
});
