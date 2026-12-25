# Herdr platform facts

What the herdr-app runtime gives a mod, and where it falls short, as it
affects `forge`. Read it before a step that calls a `herdr` function, `fetch`
or `exec`.

Sources, as of herdr-app 0.1.18:

- `~/src/github.com/herdrdev/herdr-app`, cited as `file:line`
- `~/.config/herdr-app/herdr.d.ts` and `gpui-kit.d.ts`, which the app rewrites on
  every start
- Two published mods built on the same runtime, cited by path:
  - `~/src/github.com/munza/herdr-mods` (`branch-pr`, `better-sidebar`)
  - `~/src/github.com/cybertron288/herdr-mods/ci-dash`

## Loading and reload

- Herdr loads `mods/<name>/main.js` (`src/mods.rs:421`), an ES module whose
  default export is a class extending `View`. Relative imports between files
  work; `branch-pr` and `ci-dash` ship several files.
- When Herdr loads a mod, and when `herdr-app check` runs, it writes
  `gpui-kit.d.ts` and `jsconfig.json` into the mod folder (`src/mods.rs:336`),
  so `.gitignore` lists them.
- A symlinked mod folder loads, but never hot-reloads. Herdr watches its home
  (`src/files.rs:77`), and the OS reports a change at the link's target,
  outside that home, so `changes()` drops it. The `dev` window's mod is a
  copy for that reason.
- A copy starts when it is first shown. It stays alive while its block is in
  the layout, hidden or not. A closed window overlay is gone, so it does not
  poll; a panel block or a tab does.
- Saving any file in the mod reloads every copy, and the old timers stop. A
  value on `globalThis` survives the reload: key it with a versioned
  `Symbol.for(...)`, and keep the module's top level free of side effects.
- `herdr-app check <dir>` runs `init()` for real. Guard side effects with
  `if (checking()) return;`.

## Props

- A tab's copy (`tab.new {mod, props}`) gets `undefined` as `init`'s first
  argument; `props()` holds its props. Read `given ?? props()` in `init`, once,
  and keep the result: `ci-dash/mods/ci-dash/main.js:83` notes that `props()`
  called from a later callback can answer for another copy. A hot reload runs
  `init` again with the same props.
- `props()` is typed `any` and `terminals()` returns `Record<string, any>`
  (`herdr.d.ts`). Assign the result to `unknown` and parse it with Zod on the
  same line.

## Where a space is

- `spaces()[].folder` is the folder the space was made in. It never follows a
  `cd` (herdr-app `src/model.rs:697`), so a space can sit in another repo for
  weeks. `name` (when nobody named it) and `branch` do follow its terminals.
- The live folder is a pane's `cwd` (`panes()`). Herdr starts a space's new
  terminals in its shown tab's focused pane (`folder_for`,
  `src/window.rs:2817`), and `spaces()[].branch` is that same pane's.
- `panes()[].focused` is true in the shown space only. For another space, the
  pane of its active tab whose `branch` is the space's is the best guess
  (`forge/src/core/places.ts`).
- A mod's pane has no `cwd` and no `branch`.
- A pane's `cwd` can be a subfolder of its checkout. Compare checkouts by
  `git rev-parse --show-toplevel`, not by `cwd`.
- During a rebase HEAD is detached, and git keeps the branch's ref in
  `rebase-merge/head-name` or `rebase-apply/head-name` of its git folder.

## Commands and overlays

- A mod's own command (`<mod>.<command>`) carries no arguments.
  `src/window.rs:3273` keeps only the part after the first `.`, and
  `mods::send_command` delivers that string to the copies that are shown.
  With no copy shown, `run` fails with an "unknown command" error.
- `nextCommand(): Promise<string>` hands a copy the next of those strings.
  `herdr-app do <mod>.<command>` reaches it too, so a temporary command can
  drive a copy's keys in the development window (no other key injection).
  Every shown copy gets it, hidden tabs included: close extra copies first,
  or each one acts on its own selection.
- `mod.open {name}` takes no props and toggles: on an open overlay it closes
  it (`src/window.rs:3895`). The overlay spec comes from `mod.json` `overlay`
  (`fn mod_overlay`, `src/window.rs:5869`).
- So a notification that opens a PR uses
  `tab.new {mod: "forge", props: {select: <key>}}`. Each click opens a new
  tab.
- `space.new {folder, machine, tab, argv, task}` appends `task` to `argv`. The
  shipped `worktree` mod passes `argv` through but not `task`, so the prompt
  goes at the end of `argv`.
- The `worktree` dialog (`defaults/mods/worktree/main.js`), opened with
  `openOverlay({mod: "worktree", kind: "dialog", props})`, takes
  `{folder, machine, branch, tab, argv}`. With `branch` it creates at once:
  `git worktree add <worktrees.directory>/<repo>/<branch slug> <branch>` when
  the local branch exists, else `-b <branch> ... HEAD` (a new branch off the
  folder's HEAD, so make the local branch first). Then `space.new` with
  `tab` and `argv`. `worktrees.directory` (`settings.json`) defaults to
  `~/.herdr/worktrees`, shared by every app home, the dev window's too. It is
  a shipped mod, so it is always there.

## `exec`

```ts
exec(command: string, args?: string[], options?: { cwd?: string; on?: string | null; timeout?: number }): Promise<ExecResult>
// ExecResult = { code: number; stdout: string; stderr: string }
```

- It resolves with a non-zero `code`. It rejects when the program cannot
  start (`cannot run <cmd>: <why>`, `src/mods.rs:1031`), the folder is
  missing, the machine is unreachable, or it runs past `timeout`: Herdr
  kills it and rejects with `<cmd> took longer than <N> s and was stopped`
  (`src/mods.rs:1051`; `... s on <machine> ...` for `on`, `:1081`).
- `timeout` defaults to 30 s and is capped at 10 min. Output is capped at
  8 MiB.
- No `env` and no stdin. A token in argv shows in `ps`, so tokens never go
  into argv. `ci-dash/mods/ci-dash/gh.js:40` sets `GH_TOKEN` through
  `sh -c '…' gh <host> <user> …` to run `gh` as a non-active login.
- `on` runs on another machine (a space's `machine`) through herdr-core.
- It runs with the user's environment (HOME, PATH, auth), so `gh auth token`
  works.

## `fetch`

- Options: `method`, `headers` and `body` only.
- The response has `status`, `ok`, `url`, `text()` and `json(): unknown`, and
  no headers: no ETag/304, no `Link` pagination, no rate-limit headers.
  Paginate with GraphQL cursors, or loop pages until one is shorter than the
  limit.
- Requests time out after 30 s, follow at most 10 redirects, and bodies are
  capped at 8 MiB (`response body from <url> exceeded the 8388608 byte limit`;
  herdr-app `crates/herdr-shell/src/engine/quickjs/standard/fetch.rs`).
- Redirects are followed, and `url` is the final one. A cross-origin redirect
  of a request that carries an `Authorization` header rejects the promise:
  `cross-origin redirect from <from> to <to> refused because the request
  carries Authorization`. The target is in the message: fetch it again
  without the header when it needs none (GitHub job logs redirect to signed
  blob storage).

## Timers and visibility

- No `setTimeout`. Use `cx.timer.every` / `cx.timer.after`, and never keep a
  `cx` beyond its callback.
- Timers keep running while the window is hidden (`defaults/AGENTS.md:1145`,
  `:1298`). Check `window()?.visible` to poll gently.
- A task's `cx` belongs to the copy that started it: `cx.notify()` redraws that
  copy, even when another copy resolved the shared promise.
- A host call (`fetch`, `exec`, `readTextFile`) belongs to the copy that made
  it. When that copy closes, or the mod reloads, the promise never settles
  (herdr-app `crates/herdr-shell/src/host_modules.rs`, `async_function`). A
  promise shared between copies must not wait for ever on a gone copy: forge's
  store restarts a request whose copy stopped ticking (`COPY_TIMEOUT`). Only
  `watchFolder` can be cancelled.
- Herdr stops a script call that overruns its wall-clock budget: 50 ms for
  render and layout, 500 ms for an event or task step, 5 s for module
  evaluation (`crates/herdr-shell/src/engine/quickjs/sandbox.rs`, `Budgets`).
  A stopped render keeps the last frame that worked under "This view could
  not be re-rendered; showing the last version that worked / interrupted".
  Do heavy work (parsing a 1 MB log) when the data arrives, not in `render`.
- Do not trust a promise to settle, even while its copy lives: forge's GitHub
  listing once stayed busy for hours right after an interrupted render (cause
  not proven). forge's store restarts any request older than
  `FLIGHT_TIMEOUT` (2 min).
- A copy in a window nobody looks at is not rendered: work started from
  `render` waits for the next frame (`herdr-app shot` draws one).

## Notifications

- `notify({title, body, level, timeout, icon, action: {name, args}})` posts an
  in-app toast (the replaceable `toast` mod). Clicking it runs
  `run(action.name, action.args ?? {})` (`mods/toast/main.js:31` in the app
  home). It is not a system notification. Toasts stack, newest at the
  bottom, and leave after a few seconds unless `timeout` says otherwise.
- While the window is hidden only the macOS dock badge (`setBadge`) is seen.
  The last `setBadge` call wins, whichever mod made it, so a mod with
  nothing to count should not call it; `null` or `""` clears it. It does not
  outlive the app (`herdr.d.ts`).
- A host call made from a store's load (not from a render) posts toasts
  fine: forge notifies from the listing's fetch.

## Storage

- `localStorage` is kept per mod and props: copies with the same props share
  it, a copy opened with other props (forge's `select`) gets another. Herdr
  keeps it in memory and writes it in the background, atomically, to
  `data/<mod>/store.json` in the app home. Limits: 1 MiB per value, 4096
  keys, 8 MiB per store (herdr-app `crates/herdr-shell/src/storage.rs`).
  A value counts as Herdr writes it, a JSON string: text holding JSON
  pays its quotes and backslashes twice. A refused `setItem` throws.
  forge keeps each account's last listing, runs, details and logs there
  (`forge.cache.<account>`), written by copies without props.
- No database: no SQLite, no IndexedDB.
- `shared(key)` / `setShared(key, value)` is one persisted value every mod
  sees; `setShared` re-renders every mod (`herdr.d.ts`).
  - Herdr writes it to `shared.json` in the app home. An invalid file is kept
    as `shared.json.corrupt-<time>` and Herdr starts empty (`AGENTS.md`).
  - Herdr and its default mods use keys of their own (`layout`,
    `agents.sort`, `workspace.panels`): prefix a mod's keys with its name
    (`forge.state`).
- `readTextFile`, `writeTextFile(path, text, expected)` (rejected when the file
  no longer holds `expected`) and `watchFolder` cover files.

## Types

- `gpui-kit.d.ts` refers to `Crypto`, `globalThis.URL` and `URLSearchParams`,
  which `lib: ["es2022"]` does not declare. Adding `lib: ["dom"]` clashes with
  its own `window`, `fetch` and `console`.
- `URL` and `URLSearchParams` exist at runtime (`ci-dash` uses both).
  `ci-dash/mods/ci-dash/gh.js:126` reports that there is no `Buffer`.
- `es2022` has no `Array.prototype.toSorted`; sort a fresh array instead.
- `gpui-kit` has the elements and `View`; `gpui-base` has the components
  (`Input`, `InputState`, `ScrollHandle`, `h_flex`, `v_flex`) and the `Theme`
  that `cx.theme()` returns. A `Color` is a `#rrggbb` string.
- The code font is `theme.typography.mono`; `font_family("monospace")` is not
  a font.
- A plain `ScrollHandle` has only `scroll_to_item(index)`;
  `scroll_to_bottom()` is on `VirtualListScrollHandle`.
- `TextView.markdown(id, text)` renders Markdown, `.selectable()` lets the
  text be copied; `cx.write_to_clipboard(text)` and `cx.open_url(url)` (http
  and https only) are on every `cx`.
- `TextareaState` sends `submit` on Enter with `{secondary, shift}`;
  `secondary` is Cmd on macOS and Ctrl elsewhere, so Cmd/Ctrl-Enter sends and
  Enter keeps its newline (`crates/herdr-shell/src/engine/quickjs/mod.rs:4052`).
  Make it in `init`, not in `render`.
- `KeyEvent.key` is gpui's `Keystroke.key`, the unshifted key: Shift-r comes
  as `r` with `modifiers.shift`, and `key_char` holds `R`
  (`crates/herdr-shell/src/engine/quickjs/mod.rs:4616`).

## Patterns worth copying

- Repo of the focused place: focused pane, then its tab, then its space, with
  the last folder kept as a fallback (`ci-dash/mods/ci-dash/main.js:37-56`,
  `location()`).
- PR status per checkout, polled every 60 s, cached by `gh` argv, keeping the
  last good status on a network error but never across a branch switch
  (`better-sidebar/mods/better-sidebar/git/pr-status.js`).
- One PR state label, in priority order: merged, closed, draft, conflicts,
  checks failed, changes requested, ready (`mergeStateStatus` CLEAN and
  approved or no review required), open (`prAppearance`, same file).
- Messages to agents tell them to treat forge text as data, and not to push,
  post or resolve threads unless asked (`branch-pr/README.md`).
- Several `gh` logins: try the active one, then the others, and keep the first
  that sees the repo (`ci-dash/mods/ci-dash/gh.js`, `resolveRepo`).

## Layout

- `layout.select {stack, child}` switches a stack's child but leaves a hidden
  column hidden. To open the right panel on a child, run
  `layout.show {id: "panel"}` first.
- A mod in a hidden node, or in a stack's inactive child, is not shown, so
  `<mod>.<command>` never reaches it: commands go to shown copies only
  (herdr-app src/mods.rs:894 `send_command`, src/layout.rs:814
  `visible_blocks`). A key that must open a hidden mod runs a layout command,
  and a key runs one command.
- On a space switch the tab row (`sheet-tabs`) shows in `panel` the child it
  remembered for that space only if its id is in `shared("workspace.panels")`
  (default `["files", "changes"]`), else hides `panel`
  (defaults/mods/sheet-tabs/main.js:130). It never touches other nodes, so a
  column of your own beside `panel` keeps its state across spaces.
- `layout.clone` names take letters, digits, `-` and `_` only
  (`cannot clone layout: names use letters, digits, - or _`).
- `keys.json` sections `layout:<name>` apply while that layout shows; a share
  folder may carry a `keys.json` for the agent to merge.

## Hover

herdr-app 0.1.21.

- `on_hover` is called when the pointer enters an element and when it leaves.
- `.transition("height", { duration, easing })` animates natively, without a
  render per frame. It needs a stable `id` and a height in pixels.
- In a list, a row that shrinks alone pulls the next rows away from the
  pointer. Grow every row by the same height, and keep one grown until another
  is.

`HoverCard`, which forge used first and dropped because it hides other rows:

- `HoverCard` calls `on_open_change`, though `types/gpui-kit.d.ts:946` says it
  never does (`vendor/gpui-kit/crates/base/src/hover_card.rs`, `set_open`).
- Its content is an element, not a function: build the open card only, and
  `notify()` updates it in place.
- The card blocks the mouse and stays open while the pointer is on it
  (`popup.rs`, `occlude`). Under a row of a list it would hold a pointer
  moving down.
- `anchor("left_center")` puts it right of its trigger. The anchor names the
  card's own side, and the card is moved to fit in the window.
- The theme has no popover colors: use `surface`.

## Development window

`just forge dev` runs a second Herdr on its own home and core session, like
herdr-app's `scripts/sandbox`. `just forge app <args>` sends `herdr-app` commands
(`do`, `status`, `shot`, `ls`, `commands`) to it.

- On macOS the core puts its sockets in its state folder, and a socket path
  must fit in 103 bytes (`herdr-core/crates/herdr-core/src/paths.rs:38`). A
  state folder inside this repo is too long: it is `/var/tmp/herdr-forge-dev`.
- A fresh home opens the first-run welcome over everything. Setting the shared
  key `frame.welcomed` skips it (`src/window.rs:924`).
- `tab.new` needs a space: run `space.new` first in a fresh home.
- A dev window fully covered by another (your own Herdr) is not visible:
  `window()?.visible` is false, so forge polls at `poll_hidden_seconds`.
  `just forge app do forge.refresh '{}'` polls at once.

## Verified in the app

herdr-app 0.1.18, macOS, 2026-12-02.

- The bundle loads: `export default` survives `bun build`, and nothing needs
  `require`, `Buffer` or Node. 157.73 KB unminified, most of it Zod;
  `herdr-app check` takes about 0.6 s.
- Zod 4 parses with its default config; `jitless` was not needed.
- Class field initialisers on a `View` subclass work.
- Two clean builds are byte-identical.
- `types/gpui-kit.d.ts` needs `skipLibCheck` beside `lib: ["es2022"]` and
  `types: []`: without it, it fails on DOM names and its own `Buffer` class.
  `paths` resolves `"herdr"` to `types/herdr.d.ts`.
- `bunx tsc` and `bun test` run from `forge/` against the root `node_modules`.
- The `dev` window opens beside the real one, which is unaffected.
- `tab.new {mod: "forge", props: {select}}` through `herdr-app do`, and
  through `run()` in a mod (the toast's click), opens a tab whose copy gets
  `select`.
- `mod.open {name: "forge"}` opens the `mod.json` overlay.
- `herdr-app do <command> '<json args>'` takes the arguments as one JSON
  object after the command name.
- Copies of one mod share its module: a module-level store and counter are
  seen by the overlay and every tab.
- `watchFolder(appHome())` reports `forge.json` written, rewritten and
  removed.
- `exec("git", ["-C", folder, ...])` reads a space's folder on its `machine`,
  and `focused().space` follows `space.new`.
- A GitHub job log read through the refused redirect (about 1.5 s for
  800 KB), cut to its last lines when it arrives, renders in the log pane;
  parsed in `render`, the same log was interrupted.
- `TextView.markdown` renders a PR body with inline code and paragraphs.
- `setShared("forge.state", ...)` lands in `shared.json` at once.

## Wishes for Herdr

Upstream changes that would help, none needed today. Before proposing one,
answer the three questions in herdr-app `AGENTS.md` and get the maintainer to
agree before writing code (`crates/herdr-shell/src/engine/quickjs/standard/fetch.rs`,
then `just api-update`).

- `fetch` response headers, read-only: ETag/304 polling, `Link` paging,
  rate-limit backoff. The strongest case: polling cost on GitHub.
- `fetch` option `redirect: "manual"`: read the `Location` of GitHub's job
  log redirect. Forge already works around it (`fetch` above).
