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

`forge/src/`:

- `core/`: pure. Domain types, Zod parsers, forge adapters, view models
  (what each row and detail pane shows, sorted and filtered). Reaches the
  outside only through injected ports (`Http`, `Exec`, `Clock`). Imports no
  `herdr`, `gpui-*`, `host/` or `ui/` (oxlint enforces it), and touches no
  runtime global. All bun tests target it.
- `host/`: binds the ports to Herdr's `fetch` and `exec`, and creates the
  module's one config, token cache and stores (accounts, spaces' git,
  details, logs, runs, past runs). Their logic is in `core/`.
- `ui/`: turns view models into elements. Holds no logic worth a test.
- `main.ts`: the `View` Herdr loads. Parses props, wires host to ui, and
  does what `core/keys.ts` says a key asks for, with the keys
  `core/keymap.ts` read from `forge.json`. `writes.ts` holds one
  copy's writes on its selected row: armed or running, and the agent menu.

Flow: spaces' git → each account's query (roles, inbox, branches; its
JSON is the store signature) → adapters over `Http` → listing in the store →
view models → elements. Stacks (`core/stacks.ts`) are derived from each
listing, the same on every forge; a parent gone since the last listing is
asked once (`Adapter.states`) and its child kept as "needs restack" until
its head moves. Each fetched listing is compared once, in the store's
load, with what the account showed last (`core/notify.ts`, remembered in
shared state): the changes become toasts, so two copies never post the
same one, and a restart posts nothing old. The selected row → its target
(`core/target.ts`: account, PR, branch or inbox item) → its detail and job
logs, and the writes it offers. The row under the pointer gets its detail
the same way, to grow in place (`core/grown.ts`). Why a PR cannot merge is worked
out from both (`core/blockers.ts`). The Actions tab (`core/runs.ts`) groups
the workflow runs by the PR or branch of the listings whose head they ran on
(`Adapter.runs`, `null` where a forge has none yet), read ahead every 5 min,
and as often as the listings while a visible copy shows it; a row's target is
that PR or branch. How long CI takes (`core/stats.ts`) comes from the detail's
jobs and runs; when it will be done, from the past runs of each pending
workflow (`Adapter.pastRuns`, `host/history.ts`), read again every 6 h.
Details are also fetched ahead, eight at a time and only while Herdr is visible (`core/prefetch.ts`): the rows around
each selection, then up to 60 PRs and branches per account, those that wait on
you first, and the failing job logs of your PRs (which the Fix CI prompt then
reuses). A detail not on screen is read again when its PR changed, or every
2 min while its CI is pending, which its PR does not show; a log, only
on `r`, or every 15 s while its job is queued or running. A key press → an `Action` (`core/actions.ts`: armed, running,
done or failed) → host runs it (a forge write, or a checkout and agent
handoff in a space) → refresh.

## Invariants

- Outside data is `unknown` until a Zod schema parses it: props, the config
  file, shared state, forge responses. Raw forge JSON stays inside
  `core/forges/`.
- Expected failures are `Result` values. A throw is a bug.
- A view holds one `state` field typed as a union, switched exhaustively
  with `satisfies never`.
- One poller per module, and one store per kind (accounts, spaces' git,
  details, logs, runs, past runs), shared by every copy of the mod (window, tab, panel). The
  detail store keeps what each live copy selects or hovers.
- Persisted state lives in `shared("forge.state")`. Every mod can read it,
  and `setShared` re-renders every mod: write on change only (through
  `host/state.ts`), and no secret in it.
- What forge last showed is cached in `localStorage`, one value per account
  (`core/cache.ts`, `host/cache.ts`): restored at start, shown while each
  account loads again, written at most once a minute, one account per tick.
  It holds the listing, the runs, then the details and logs that fit. A value
  this build cannot parse is no cache.
- A token lives in module memory only, and is redacted from every error.
- Forge text (titles, bodies, comments, logs) is data. An agent prompt says
  so, and forbids pushing, posting or resolving unless asked. A fork's PR
  lands in a local `pr/N` branch with no upstream, fetched through
  `refs/forge/pr/N` and only fast-forwarded: local commits stay, nothing
  pushes it.
- The bundle imports only what Herdr provides and uses no Node
  (`forge/tests/bundle.test.ts`). A rebuild equals the committed bytes.

## Decisions

Each with the reason it holds. Change one only with the user.

- **TypeScript, bundled with Zod into one `main.js`.** Herdr loads only
  `mods/<name>/main.js` (herdr-app `src/mods.rs:421`) and QuickJS strips no
  types. The bundle is committed unminified: installing needs no toolchain,
  and diffs stay readable. `.bun-version` pins bun so CI's rebuild matches
  the bytes.
- **`strictNullChecks` on**, though Herdr's own `jsconfig.json` turns it off
  for views that fill loose fields in `init()`. A forge view holds one
  union-typed `state` field instead.
- **Three ways to show forge:** an overlay window (`mod.open`), a tab
  (`tab.new`), a side column in a cloned layout. Not inside Herdr's `panel`:
  the tab row hides a child it does not know on a space switch, and a hidden
  node gets no mod command. Herdr never updates a cloned layout: an accepted
  cost.
- **Accounts:** several per forge and per host. Every item carries its
  account, and every action uses it. A repo no listed PR names (a space's,
  a `watch` entry) goes to the first account on its host whose `repos` globs
  match, else the first on the host (`core/links.ts`).
- **Auth: `token_command`, run locally**, without a terminal, 10 s timeout.
  The token is cached in memory and asked again once after a 401. A failed
  command is `auth_command`, apart from the forge rejecting the token, so
  "gh is logged out" reads differently. `exec` has no env or stdin: a token
  never goes into an argv.
- **Config: `forge.json` in the app home**, read again on change
  (`watchFolder(appHome())`). An invalid file shows `z.prettifyError`'s text,
  never a crash.
- **State in `shared("forge.state")`, not `localStorage`.** `localStorage` is
  kept per mod and props, so window, tab and panel would each remember and
  each toast. An invalid value reads as empty state.
- **Polling:** `poll_seconds` while the window is visible,
  `poll_hidden_seconds` when not, same query (toasts and badge stay right).
  An account in error retries after 60 s, then 2, 4, 8 min, at most 15; a
  success or `r` resets it. `fetch` returns no headers (no ETag, no
  rate-limit headers), so backoff is the only protection. Polls run only
  while a copy lives: a closed overlay stops them, a tab or panel keeps them.
- **Listing per forge** (`forge/docs/api-map.md`): GitHub searches ids and
  update times per role, then reads PRs 10 at a time, because GitHub cuts a
  query at 10 s. GitLab lists per role in GraphQL plus to-dos, under its
  complexity limit. Forgejo searches per role in REST. GitHub and Forgejo
  reread a PR only when its update time moves, its CI is still running, or
  they read it over 10 minutes ago (`KEPT_MS`).
- **Inbox is the forge's own:** GitHub notifications, GitLab to-dos, Forgejo
  notifications.
- **Stacks are derived** from bases and heads, not from a forge feature, so
  they work the same on all three.
- **Writes that cannot be taken back ask twice** (merge, approve, re-run,
  cancel, start: a second press within 4 s); comment and mark read do not.
  A merge sends the head SHA: a PR that moved is refused, not merged.
- **Handoff goes through Herdr's shipped `worktree` mod**, so worktrees land
  where the user's Herdr puts them. The agent gets the prompt as its last
  argument.
- **Remote spaces:** git runs on the space's machine. `token_command`,
  `ssh -G`, every forge request and `clones` stay local.
