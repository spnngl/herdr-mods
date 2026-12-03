# AGENTS.md

Herdr mods, one share folder per mod (`forge/` so far).

## Read before

- `ARCHITECTURE.md`: where code goes and the invariants each layer keeps.
  Read before adding a file or crossing a layer.
- `docs/platform.md`: what Herdr gives a mod (exec, fetch, props, storage,
  timers, layout), with sources. Read before using a Herdr API.
- `forge/docs/api-map.md`: endpoints per forge. Read before calling a forge.

Herdr's source is the truth: `~/src/github.com/herdrdev/herdr-app` and
`herdr-core` beside it. Cite `file:line`. Record each behaviour you verify in
the app in `docs/platform.md`.

## Loop

- `just check` is the gate: green before every commit. CI runs the same,
  minus `herdr-app check`.
- `just fix` formats (oxfmt formats Markdown too) and applies lint fixes.
- Try a change in the app with `just forge dev` and `just forge watch`, and
  drive that window with `just forge app <command>`. Your own Herdr stays
  untouched.
- Check an adapter against a live forge, read-only, with
  `just forge live <account>`; `just forge forgejo` starts a seeded local
  Forgejo to write to. Never write on a real forge without asking.
- Recipes: `just --list`, `just forge --list`.

## Rules

- `forge/mods/forge/main.js` is generated: edit `forge/src`, run
  `just forge build`, commit both. Bump `.bun-version` and rebuild in one
  commit.
- Keep the bundle's top level free of side effects: hot reload runs it
  again.
- Code follows the `ts-coding` skill (spnngl/agent-skills): strict types, no
  `any`, casts or `!`.
- Every parser of outside data gets table tests and a `fast-check` property:
  it never throws, and what it keeps is valid. `src/core` coverage stays at
  90% or more.
- `just mutate` (nightly in CI) stays at 90% or more: a surviving mutant is
  a missing test, unless it is equivalent.
- `types/` is Herdr's, copied by `just types` after a Herdr update. A type
  error there is an API change to read, not one to cast away.
- Dependencies are pinned exactly. `typescript` and `oxlint-tsgolint` move
  together: the linter embeds the compiler.
- A CLI run only from a justfile goes in `knip.jsonc` `ignoreDependencies`:
  knip reads no justfile.
- Commits follow Conventional Commits; CI checks each commit of a PR.
