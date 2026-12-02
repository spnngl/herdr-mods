// CI has no Herdr to load the bundle, so this checks what QuickJS needs from
// it (docs/platform.md, Loading and Types): a default export, and no Node.
import { describe, expect, test } from "bun:test";

const bundle = await Bun.file(`${import.meta.dir}/../mods/forge/main.js`).text();

describe("mods/forge/main.js", () => {
  test("exports a default", () => {
    expect(bundle).toMatch(/export\s*\{[^}]*\bas default\b[^}]*\}/);
  });

  test("imports only what Herdr provides", () => {
    // `from "x"`, `import "x"` and `import("x")`, on one line or several.
    const specifiers = [...bundle.matchAll(/(?:\bfrom|\bimport\s*\(?)\s*["']([^"']+)["']/g)].map(
      (match) => match[1],
    );
    expect(specifiers).toContain("gpui-kit");
    expect(
      specifiers.filter((s) => s !== "gpui-kit" && s !== "gpui-base" && s !== "herdr"),
    ).toEqual([]);
  });

  test.each([
    ["require()", /\brequire\(/],
    ["Buffer", /\bBuffer\b/],
    ["process", /\bprocess\./],
    ["node: modules", /["']node:/],
  ])("uses no %s", (_name, pattern) => {
    expect(bundle).not.toMatch(pattern);
  });
});
