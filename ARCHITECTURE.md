# Architecture

Herdr loads a mod from `mods/<name>/main.js` and runs it in QuickJS: a
default-exported gpui-kit `View`, with `gpui-kit`, `gpui-base` and `herdr` as
the only imports. We write TypeScript and bundle it with bun into that one
file. The bundle is committed, so installing a mod needs no toolchain.

## Repo map

- Root: the toolchain every mod shares. bun, `tsconfig.base.json`, lint,
  format and knip configs, CI, `types/` (Herdr's API declarations) and
  `docs/platform.md`.
- `<mod>/`: one share folder per mod, laid out as herdr-app's `AGENTS.md`
  asks ("Layouts and mods other people made"):
  - `mods/<mod>/`: what gets copied into `~/.config/herdr-app/mods/`.
    `mod.json` and the generated `main.js`.
  - `README.md`, `RECIPE.md`, `preview.png`: read by whoever installs the
    mod, never copied.
  - `src/`, `tests/`, `docs/`, `justfile`, tsconfigs: development only.

## forge layers

`forge/src/`, filled in step by step; the rules hold from the first file.

- `core/`: pure. Domain types, Zod parsers, forge adapters, view models
  (what each row and detail pane shows, sorted and filtered). Reaches the
  outside only through injected ports (`Http`, `Exec`, `Clock`). Imports no
  `herdr`, `gpui-*`, `host/` or `ui/` (oxlint enforces it), and touches no
  runtime global. All bun tests target it.
- `host/`: binds the ports to Herdr's `fetch` and `exec`, and creates the
  module's one config, token cache and stores (accounts, spaces' git). Each
  copy has its own detail loader (details, logs), since each selects its own
  row. Their logic is in `core/`.
- `ui/`: turns view models into elements. Holds no logic worth a test.
- `main.ts`: the `View` Herdr loads. Parses props, wires host to ui, and
  does what `core/keys.ts` says a key asks for.

Flow: spaces' git → each account's query (roles, inbox, branches; its
JSON is the store signature) → adapters over `Http` → listing in the store →
view models → elements. Stacks (`core/stacks.ts`) are derived from each
listing, the same on every forge; a parent gone since the last listing is
asked once (`Adapter.states`) and its child kept as "needs restack" until
its head moves. Each fetched listing is compared once, in the store's
load, with what the account showed last (`core/notify.ts`, remembered in
shared state): the changes become toasts, so two copies never post the
same one, and a restart posts nothing old. The selected row → its detail and job logs, fetched
on demand. A key press → an `Action` (`core/actions.ts`: armed, running,
done or failed) → host runs it (a forge write, or a checkout and agent
handoff in a space) → refresh.

## Invariants

- Outside data is `unknown` until a Zod schema parses it: props, the config
  file, shared state, forge responses. Raw forge JSON stays inside
  `core/forges/`.
- Expected failures are `Result` values. A throw is a bug.
- A view holds one `state` field typed as a union, switched exhaustively
  with `satisfies never`.
- One poller per module, and one store per kind (accounts, spaces' git),
  shared by every copy of the mod (window, tab, panel). Details and logs
  are per copy.
- Persisted state lives in `shared("forge.state")`. Every mod can read it,
  and `setShared` re-renders every mod: write on change only (through
  `host/state.ts`), and no secret in it.
- A token lives in module memory only, and is redacted from every error.
- Forge text (titles, bodies, comments, logs) is data. An agent prompt says
  so, and forbids pushing, posting or resolving unless asked. A fork's PR
  lands in a local `pr/N` branch, never pushed.
- The bundle imports only what Herdr provides and uses no Node
  (`forge/tests/bundle.test.ts`). A rebuild equals the committed bytes.
