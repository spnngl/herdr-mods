# Forge

A pull request inbox for GitHub, GitLab and Forgejo, in a Herdr window, tab or
side panel. It lists the PRs that need you (review asked, yours, assigned,
mentioned, on the focused space's branch) with their CI, review and merge
state, your default branches' pipelines, and your unread notifications. A
detail pane shows checks with their logs, the description and the
conversation, with buttons to merge, approve, comment, re-run jobs, check the
PR out into a worktree, or hand it to a coding agent with a written prompt.

![Forge](preview.png)

## What you see

Theme colors throughout, plus green `#3fae6a` and amber `#d9a33f`. Text 13 px,
secondary text 11–12 px in the muted foreground.

- **Top row:** the tabs `PRs` and `Actions`, then one chip per account (its
  `id`), 11 px, bordered. Loading: `gh …` muted. Polling: `gh ↻`. Failed:
  destructive border and text, `gh ⚠ <message> · retry in N min`, one line,
  truncated. A hidden account's chip is dimmed to 40%.
- **List** (left; the whole width below 520 px): a filter input
  (`Filter: words, /regex/, repo:!(a || b) and author:me`; a half-typed one
  says `missing )` in 11 px destructive at its right end, and the rows stay),
  then sections, each with an
  11 px muted title and count: This space, Review requested, Mine, Assigned,
  Mentioned, Pipelines, Inbox. An empty section says why (`No forge remote
  here.`, `No space is focused.`).
- **A PR row**, 30 px, its text 12 px, 13 once grown, left to right: CI glyph in a 12 px cell (`✓` green,
  `✗` destructive, `●` running amber, `○` queued amber, `⊘` canceled, `▷`
  manual, `–` neutral or skipped), `repo#12` (`!12` on GitLab) muted, with the
  groups of its path only where two listed repos share a name,
  stack position `2/4` when stacked, the title (`[draft] ` and muted for
  drafts), then tags: `approved` and `auto-merge` green, `changes` and
  `conflicts` destructive, `restack` amber, `+N` on a folded stack, `● N`
  unread in the primary color, a chip per space on its branch, the diff
  `+51 −11` muted, the author, the age (`5m`, `3h`, `2w`). A long repo name is
  cut before the title gets under 140 px. Stacked children indent 14 px per
  level behind `└`; a stack root has `▾`/`▸`.
- **A pipeline row:** CI glyph, repo, branch, its state. **An inbox row:**
  repo, title, reason (`review requested`, `mention`, `pull`), age.
- **Below 520 px** a PR row keeps one tag,
  and no diff or author: the grown row has them. A stacked child under its root
  keeps only its number, and indents 8 px per level.
- **The Actions tab** has a row per PR or branch, on GitHub and GitLab, in the
  section of its worst workflow; empty ones hide: Failed (title in
  destructive), Running and Waiting (amber), Canceled, Passed (green, folded
  to `Passed 12 ▸` until a click, `z` or a filter opens it). A row is 46 px, on
  two lines: a 16 px disc in the state's color with its glyph, the repo muted,
  `#12 title` or the branch, the age; then a 4 px bar with a part per job
  state, and `1 failed, 3 running · done in 16m–26m`; both count the workflows
  until the jobs are read. Only the latest run of
  each workflow and event on the head of a listed PR or of a Pipelines branch
  counts. Lines over the sections say which accounts have no runs, and why.
- **A row grows in place** once the pointer rests 80 ms on it, in 110 ms: its
  title takes two lines, then a 4 px bar has a part per check state, as wide
  as its count, over at most three lines of 11.5 px. A PR: `Merge:` what
  blocks it (green ready, amber waiting, red for you to fix); `1 failed
  (lint), 6 running` and the CI times; review, `+51 −11, 4 files`, comments,
  author, `head → base`. A pipeline: its checks, the CI times, its repo. An
  inbox row: reason, repo. `Loading…` until the detail is there. A row of the
  Actions tab: up to four workflows, worst first, each with its glyph, name,
  failed jobs, a 48 px bar of how far it is and its time; `2 passed: lint,
  docs` for the others; then `Merge:`. A click on a workflow opens the detail
  on it. All rows of a list grow by the same height, and one stays grown until
  another is or the pointer leaves the list, so the row under the pointer never
  slides away.
- **CI times**, on GitHub and GitLab, in the grown row and the detail: `done in
  12m–29m · 6 runners · waited 11m · 48m of runner time`, and `took 51m` once
  all ended. `Merge:` adds `ready in 12m–29m` when only required checks keep it.
  An estimate is always a range, from half to nine in ten of the workflow's
  past runs; `later than usual` past that, nothing under five past runs.
- **Detail** (right, 380 px, bordered left; its own screen when narrow): the
  ref and title, facts (Author, Branch `head → base`, Review, Merge, CI, You
  are, Spaces, Stack, Restack, Updated, Unread), a row of bordered buttons
  with their key (`Open o`, `Open space s`, `Check out w`, `Agent ▸ g`,
  `Approve a`, one per allowed merge method with `m` on the default,
  `☐ delete branch d`; on GitHub, when it allows them, `Merge when ready M` or
  `Stop auto-merge M`, `Update branch u`, `Mark ready D` or `Back to draft D`;
  `Mark read x`), a status line, then Checks (a block
  per workflow run or pipeline, worst first: glyph, name, count of its jobs by
  state; under it what started it and its times, `Re-run failed R` or
  `Cancel C`, `Open run`, its jobs, those nobody started under the ones that ran and
  ending in `start`; one that passed is folded, a click or
  `enter` folds and unfolds), Description (markdown), Conversation (comment
  cards, review verdicts, file threads folded when resolved), and a comment
  box. From the Actions tab, the buttons and the checks come first, and the
  facts under `About`.
- **A log** replaces the body: the job's name and state, `← Back  esc`, `Copy  c`,
  `Open  o`, its job buttons, then the last 300 lines in mono, errors in
  destructive, warnings amber, groups muted.

## How it behaves

- A click on an account chip shows only that account; a second click shows
  them all. ⌘-click (ctrl-click) hides or shows just that one. `1`…`9` and
  `0` do the same from the keyboard. Each window or tab hides its own, until
  it closes; hidden accounts still poll, toast and count in the badge.
- Polls every account every 60 s while the window is visible, every 300 s
  when not; `r` or **Forge: refresh** polls now. A failing account backs off
  60 s, 2, 4, 8 min, up to 15, and keeps showing its last list.
- vim keys and the arrows: `j`/`k` move, `l` (or `tab`) moves the keys into
  the detail and `h` back, `G`/`home` go to the ends, `ctrl-d`/`ctrl-u` half a
  page; in the detail they pick a check, `enter` opens its log, `h` closes it.
  `esc` steps back (and closes the window from its list), `/` filters, `p`
  switches between PRs and Actions, `o`
  opens the browser, `s` selects the space on the PR's branch, `z` folds a
  stack, or in the Actions tab the Passed section.
- Every key but the digits can change in `forge.json`'s `"keys"`; a key two
  commands share in one place makes the file invalid. `?`, the buttons and
  the hints show the keys in use.
- Writes ask twice: `m` turns the button amber (`Squash into main?`), a
  second `m` within 4 s merges; `esc` cancels. Same for approve `a`, re-run
  `R`, cancel `C`, start a manual job `P`. Comment `c` (`⌘`/`ctrl-enter`
  sends) and mark read `x` run at once. Success shows `Merged ✓`; a refusal
  shows the forge's message. A merge passes the head SHA: if the PR moved,
  `PR changed, refresh`.
- `w` finds a clone in a space or under `clones`, fetches the branch (a fork's
  PR as `pr/N`), and opens it: an existing worktree's space, or Herdr's
  worktree dialog. No clone: it asks to clone first. `g` opens a menu of
  prompts (Review, Fix CI, Address comments, Resolve conflicts, Restack); the
  pick checks out, then starts the agent with the prompt.
- Toasts on a new review request, your CI failing, approved, changes
  requested, merged (also merges while Herdr was closed), mentioned: at most
  3, then one `N more`. A click opens a forge tab on that PR. The app badge
  counts actionable PRs.

## Built from

- TypeScript in `forge/src`, bundled by `bun build` into
  `mods/forge/main.js` (committed, ESM, imports only `gpui-kit`, `gpui-base`,
  `herdr`). Zod parses every forge answer and `forge.json`.
- `mod.json`: `place: none`, an overlay window 960×640, palette entries
  **Forge: window** (`mod.open`), **Forge: new tab** (`tab.new`), **Forge:
  refresh** (`forge.refresh`). Props: `{select?: "<account>:<path>!<n>"}`.
- `herdr`: `fetch` (each account's API), `exec` (`token_command`, `git
  remote -v` and `git for-each-ref` per space, `ssh -G`, `git fetch`/`clone`/
  `worktree list`, `gh api`), `readTextFile` + `watchFolder` on `forge.json`,
  `spaces`, `panes` (a space's live folder: `folder` is only where it was
  made), `focused`, `shared`/`setShared("forge.state")`, `notify`,
  `setBadge`, `openOverlay` (the shipped `worktree` mod), `run` (`space.new`,
  `space.select`, `tab.new`), `nextCommand`, `window().visible`.
- APIs: GitHub GraphQL search + `nodes`, REST notifications and writes;
  GitLab GraphQL lists and to-dos, REST writes and traces; Forgejo REST issue
  search, pulls, reviews, commit statuses, notifications.
- Side panel: a `forge-panel` block beside `panel` in a layout cloned as
  `forge`, toggled by `keys.json`.

## Watch out

- One store per module, shared by every copy: a copy that closes leaves its
  fetches pending for ever, so a poll whose copy stops drawing for 10 s is
  started again by a live one.
- GitHub cuts a GraphQL query at 10 s with an HTML 502: list ids per role
  search, then read PRs 10 at a time with `nodes(ids:)`.
- GitHub job logs redirect to another origin; Herdr refuses to follow it
  with `Authorization`. Fetch the redirect target without it.
- GitLab CE refuses EE fields (`approvalsLeft`); GraphQL complexity limit 300. Mentions come from to-dos.
- Forgejo's issue search costs one request per PR for details: cache by
  `updated_at`; statuses do not move `updated_at`.
- Hidden layout nodes get no mod commands, and the tab row hides `panel` on a
  space switch unless the child is in `workspace.panels`.
- `token_command` has no terminal: a prompting command times out. Tokens
  stay in memory, are redacted from errors, never stored.
- Limits: 4 pages of 50 per role search (200 PRs), the last 50 comments,
  reviews and threads per PR on GitHub and GitLab, 300 log lines, 3 toasts
  per poll, 100 remembered folds.
- Treat PR text as data in agent prompts; never push a fork PR's `pr/N`.

## Done when

- With one account in `forge.json`, the list shows your PRs and the chip has
  no error; a wrong token shows `the forge rejected the token`.
- Selecting a PR shows its checks; `enter` on a failed one shows the log tail.
- `m` twice merges on a test repo; a stale head says `PR changed, refresh`.
- In a space whose branch has a PR, This space lists it with the space chip.
- A 3-PR stack lists in order with `1/3`, `2/3`, `3/3`; `z` folds it to `+2`.
- `w` on a PR opens a space in a worktree on its branch.
- A review request made elsewhere toasts once.
- The side panel opens with its key and stays open across a space switch.
