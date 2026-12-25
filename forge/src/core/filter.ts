import { err, ok } from "./result";
import type { Result } from "./result";

/** What a filter can name, as in `repo:images`. */
export const FILTER_FIELDS = ["repo", "title", "author", "branch", "workflow"] as const;
export type FilterField = (typeof FILTER_FIELDS)[number];

/** What a row offers to a filter. `number` has no field name: `#12` and `!12` say it. */
export type Searched = Readonly<Partial<Record<FilterField | "number", readonly string[]>>>;

/** `field` is `null` for a term that looks everywhere. */
export type Filter =
  | { readonly kind: "all" }
  | { readonly kind: "text"; readonly field: FilterField | null; readonly text: string }
  | { readonly kind: "regex"; readonly field: FilterField | null; readonly regex: RegExp }
  | { readonly kind: "not"; readonly of: Filter }
  | { readonly kind: "and" | "or"; readonly of: readonly [Filter, Filter] };

export const ALL: Filter = { kind: "all" };

type Token =
  | { readonly kind: "(" | ")" | "!" | "and" | "or" }
  | { readonly kind: "field"; readonly field: FilterField }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "regex"; readonly regex: RegExp };

const SPACE = /\s+/y;
const SYMBOL = /\|\||&&|[()]/y;
/** A GitLab MR's number, not a negation. */
const MR_NUMBER = /!\d+(?![^\s()|&])/y;
const QUOTED = /"([^"]*)"/y;
const REGEX = /\/((?:\\.|[^\\/])+)\//y;
/** Its value follows at once, so that the `title: words` of a commit stays text. */
const FIELD = new RegExp(`(${FILTER_FIELDS.join("|")}):(?!\\s)`, "iy");
const WORD = /(?:[^\s()|&]|\|(?!\|)|&(?!&))+/y;

const SYMBOLS: Readonly<Record<string, Token>> = {
  "(": { kind: "(" },
  ")": { kind: ")" },
  "&&": { kind: "and" },
  "||": { kind: "or" },
};
const WORDS: ReadonlyMap<string, Token> = new Map([
  ["and", { kind: "and" }],
  ["or", { kind: "or" }],
]);

function regexToken(source: string): Result<Token, string> {
  try {
    return ok({ kind: "regex", regex: new RegExp(source, "i") });
  } catch {
    return err("bad regex");
  }
}

function tokens(input: string): Result<Token[], string> {
  const found: Token[] = [];
  let at = 0;
  const take = (pattern: RegExp): RegExpExecArray | null => {
    pattern.lastIndex = at;
    const match = pattern.exec(input);
    if (match !== null) at = pattern.lastIndex;
    return match;
  };
  while (at < input.length) {
    if (take(SPACE) !== null) continue;
    const symbol = SYMBOLS[take(SYMBOL)?.[0] ?? ""];
    if (symbol !== undefined) {
      found.push(symbol);
      continue;
    }
    const number = take(MR_NUMBER);
    if (number !== null) {
      found.push({ kind: "text", text: number[0] });
      continue;
    }
    const first = input[at];
    if (first === "!") {
      at += 1;
      found.push({ kind: "!" });
      continue;
    }
    if (first === '"') {
      const text = take(QUOTED)?.[1];
      if (text === undefined) return err('missing "');
      found.push({ kind: "text", text: text.toLowerCase() });
      continue;
    }
    if (first === "/") {
      const source = take(REGEX)?.[1];
      if (source === undefined) return err("missing /");
      const regex = regexToken(source);
      if (!regex.ok) return regex;
      found.push(regex.value);
      continue;
    }
    const name = take(FIELD)?.[1]?.toLowerCase();
    const field = FILTER_FIELDS.find((one) => one === name);
    if (field !== undefined) {
      found.push({ kind: "field", field });
      continue;
    }
    const text = (take(WORD)?.[0] ?? "").toLowerCase();
    found.push(WORDS.get(text) ?? { kind: "text", text });
  }
  return ok(found);
}

/**
 * Reads a filter: words, `"quoted text"` and `/regexes/`, all without case,
 * joined by `and` (also `&&`, or nothing) and `or` (`||`), which binds less;
 * `!` negates, and `field:` holds what follows, a group too, to that field.
 * The error says what is missing.
 */
export function parseFilter(input: string): Result<Filter, string> {
  const read = tokens(input);
  if (!read.ok) return read;
  const list = read.value;
  if (list.length === 0) return ok(ALL);
  let at = 0;

  const term = (field: FilterField | null): Result<Filter, string> => {
    const token = list[at];
    at += 1;
    if (token === undefined) return err("unfinished");
    switch (token.kind) {
      case "text":
        return ok({ kind: "text", field, text: token.text });
      case "regex":
        return ok({ kind: "regex", field, regex: token.regex });
      case "field":
        return term(token.field);
      case "!": {
        const of = term(field);
        return of.ok ? ok({ kind: "not", of: of.value }) : of;
      }
      case "(": {
        const group = either(field);
        if (!group.ok) return group;
        if (list[at]?.kind !== ")") return err("missing )");
        at += 1;
        return group;
      }
      case ")":
      case "and":
      case "or":
        return err(`unexpected ${token.kind}`);
      default:
        token satisfies never;
        throw new Error("unknown token");
    }
  };

  const both = (field: FilterField | null): Result<Filter, string> => {
    let left = term(field);
    for (;;) {
      const next = list[at]?.kind;
      if (!left.ok || next === undefined || next === "or" || next === ")") return left;
      if (next === "and") at += 1;
      const right = term(field);
      if (!right.ok) return right;
      left = ok({ kind: "and", of: [left.value, right.value] });
    }
  };

  function either(field: FilterField | null): Result<Filter, string> {
    let left = both(field);
    while (left.ok && list[at]?.kind === "or") {
      at += 1;
      const right = both(field);
      if (!right.ok) return right;
      left = ok({ kind: "or", of: [left.value, right.value] });
    }
    return left;
  }

  const filter = either(null);
  return filter.ok && at < list.length ? err("unexpected )") : filter;
}

const valuesOf = (row: Searched, field: FilterField | null): readonly string[] =>
  field === null ? Object.values(row).flat() : (row[field] ?? []);

/** Whether `filter` keeps `row`. */
export function matches(filter: Filter, row: Searched): boolean {
  switch (filter.kind) {
    case "all":
      return true;
    case "text":
      return valuesOf(row, filter.field).some((value) => value.toLowerCase().includes(filter.text));
    case "regex":
      return valuesOf(row, filter.field).some((value) => filter.regex.test(value));
    case "not":
      return !matches(filter.of, row);
    case "and":
      return filter.of.every((one) => matches(one, row));
    case "or":
      return filter.of.some((one) => matches(one, row));
    default:
      filter satisfies never;
      throw new Error("unknown filter");
  }
}
