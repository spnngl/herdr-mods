# forge

Your pull requests, reviews, CI and notifications from GitHub, GitLab and
Forgejo, in a Herdr window, tab or side panel. Merge now or when ready,
approve, comment, re-run jobs, check a PR out into a worktree, or hand it to
your coding agent.

![forge](preview.png)

## Install

Give your agent: `Read ~/.config/herdr-app/AGENTS.md, then add this mod:
https://github.com/spnngl/herdr-mods/tree/main/forge`.

Or by hand: copy `mods/forge/` into `~/.config/herdr-app/mods/`, merge
`keys.json` into yours, and write `~/.config/herdr-app/forge.json` (below).
The bundle is committed: no build, no bun. From a clone with bun,
`just forge install` builds and copies it, and Herdr reloads it.

The palette then has **Forge: window**, **Forge: new tab** and **Forge:
refresh**. Without `forge.json`, forge shows an example to start from.

## What it reaches

- **Network:** each account's API, and the log storage GitHub redirects job
  logs to.
- **Programs:** each account's `token_command`; `git` and `ssh -G` in your
  spaces' folders (on their machine); `gh api` for a GitHub log the redirect
  refuses, when the token comes from `gh`; your `agent`.
- **Files:** reads `forge.json` in the app home. Clones into `clones` when
  you ask a checkout and no clone is found.
- **Storage:** `shared("forge.state")`: merge methods, folded stacks, and
  what was seen per account. `localStorage`: each account's last list,
  details and logs, shown at start while forge loads them again. Never a
  token.

## Configure: `~/.config/herdr-app/forge.json`

```json
{
  "accounts": [
    {
      "id": "gh",
      "forge": "github",
      "host": "github.com",
      "token_command": ["gh", "auth", "token"]
    },
    {
      "id": "work",
      "forge": "gitlab",
      "host": "gitlab.example.com",
      "token_command": ["glab", "config", "get", "token", "--host", "gitlab.example.com"],
      "ssh_aliases": ["gitlab-work"]
    },
    {
      "id": "cb",
      "forge": "forgejo",
      "host": "codeberg.org",
      "token_command": ["security", "find-generic-password", "-s", "codeberg", "-w"]
    }
  ],
  "watch": ["github.com/owner/repo@main"],
  "agent": { "argv": ["claude"] }
}
```

The file is read again when it changes. An invalid file shows each bad key.

| Key                   | Default                 | Meaning                                                                                                                |
| --------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `accounts`            | required                | One per forge account; see below.                                                                                      |
| `poll_seconds`        | `60` (min 10)           | How often to poll while the window is visible.                                                                         |
| `poll_hidden_seconds` | `300` (min 60)          | The same while it is not.                                                                                              |
| `sections`            | all, in this order      | `this_space`, `review_requested`, `mine`, `assigned`, `mentioned`, `pipelines`, `inbox`.                               |
| `watch`               | `[]`                    | Extra branches whose CI shows in Pipelines, as `host/path@branch`. Default branches of your spaces' repos show anyway. |
| `clones`              | `"~/src/{host}/{path}"` | Where a checkout looks for, or makes, a clone. Must contain `{path}`.                                                  |
| `agent`               | none                    | `{"argv": [...]}`: the program a handoff starts, the prompt as its last argument. Without it, handoffs only check out. |
| `notify`              | all                     | Toasts: `review_requested`, `ci_failed`, `approved`, `changes_requested`, `merged`, `mentioned`.                       |
| `badge`               | `"actionable"`          | The app badge: `actionable` PRs, `unread` inbox items, or `off`.                                                       |
| `keys`                | the [Keys](#keys) table | Keys per command, in place of the defaults; see [Keys](#keys).                                                         |

An account:

| Key             | Default       | Meaning                                                                                           |
| --------------- | ------------- | ------------------------------------------------------------------------------------------------- |
| `id`            | required      | Lowercase letters, digits, `-`. Shown on its chip.                                                |
| `forge`         | required      | `github`, `gitlab` or `forgejo`.                                                                  |
| `host`          | required      | `github.com`, `gitlab.example.com`, `codeberg.org`; a port is allowed.                            |
| `api`           | from the host | `https://api.github.com`, `https://<host>/api/v3` (GHE), `/api/v4` (GitLab), `/api/v1` (Forgejo). |
| `token_command` | required      | Prints the token. It runs with no terminal, so it must not prompt.                                |
| `ssh_aliases`   | `[]`          | SSH host aliases your remotes use for this host (`~/.ssh/config` is also read with `ssh -G`).     |
| `repos`         | `[]`          | Globs (`owner/*`, `group/**`) that pick this account when several share a host.                   |

### Token scopes

| Forge   | Read only                                            | Writes too                                                                                     |
| ------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| GitHub  | `gh auth token`, or a classic token with `repo`      | same (`repo` covers notifications, merges and Actions re-runs)                                 |
| GitLab  | `read_api`                                           | `api`                                                                                          |
| Forgejo | `read:issue`, `read:repository`, `read:notification` | `write:issue` (comment), `write:repository` (approve, merge), `write:notification` (mark read) |

- GitHub fine-grained tokens cannot read notifications. Orgs with SAML SSO
  hide their PRs from a token not authorized for them, without an error.
- Forgejo 16 or later. Its CI shows from commit statuses; logs, re-runs and
  cancels open in the browser.
- Codeberg through `fj` (forgejo-cli): its token expires, and `fj` renews
  it only when it runs. Run it first, then read the token (macOS path):

  ```json
  "token_command": [
    "sh", "-c",
    "fj -H codeberg.org whoami >/dev/null && jq -r '.hosts[\"codeberg.org\"].token' \"$HOME/Library/Application Support/forgejo-cli.forgejo-cli/keys.json\""
  ]
  ```

## Side panel

Herdr's own panel (`panel`) holds Files and Changes, and the tab row hides
anything else in it when you switch space. So forge gets a column of its own,
beside it, in a copy of the main layout:

1. Run `layout.clone {"name": "main", "as": "forge"}`. It shows the copy,
   `layouts/forge.json`.
2. In that file, find the row whose children are `main` and `panel`
   (`work-body`), and add as its last child:

   ```json
   {
     "id": "forge-panel",
     "type": "block",
     "hidden": true,
     "size": { "px": 368 },
     "min": 280,
     "max": 900,
     "padding": [1, 0],
     "content": { "mod": "forge" }
   }
   ```

3. `keys.json` binds `cmd-shift-g` (macOS) and `ctrl-shift-g` (elsewhere) to
   `layout.toggle:forge-panel` while the `forge` layout shows. Keep the one for
   your system.

The panel stays open across space switches, and can show beside Files or
Changes. `layout.switch` (`cmd-shift-l`, `ctrl-shift-l`) goes back to the main
layout.

## Filter

`repo:!(images || charts) and author:spnngl` keeps your PRs outside two repos.

| Write                                                | To keep what has                                      |
| ---------------------------------------------------- | ----------------------------------------------------- |
| `haproxy`, `"two words"`                             | That text anywhere, in any case                       |
| `#12`, `!12`                                         | That number                                           |
| `/^feat\(.+\)/`                                      | A match of that regex, in any case; write `/` as `\/` |
| `repo:`, `title:`, `author:`, `branch:`, `workflow:` | What follows at once, a group too, in that field      |
| `a b`, `a and b`, `a && b`                           | Both                                                  |
| `a or b`, <code>a \|\| b</code>                      | Either; `and` binds first, `( )` groups               |
| `!a`                                                 | Not that                                              |

A pipeline has a repo and a branch; an inbox row, a repo and a title; only the
Actions have workflows. While a filter is half typed, the field says what is
missing and the rows stay.

## Keys

Click an account chip to show only that account, again to show them all;
⌘-click (ctrl-click) hides or shows just that one. Hidden accounts still
refresh, toast and count in the badge.

| Keys                | Commands                               | Does                                                                             |
| ------------------- | -------------------------------------- | -------------------------------------------------------------------------------- |
| `k` `↑` / `j` `↓`   | `up`, `down`                           | Move in the list; in the detail, move between checks                             |
| `h` `←` / `l` `→`   | `left`, `right`                        | Go to the list, to the detail; in a log, close it                                |
| `home` / `G` `end`  | `top`, `bottom`                        | Go to the first, the last row                                                    |
| `ctrl-u` / `ctrl-d` | `half_up`, `half_down`                 | Move half a page                                                                 |
| `enter`             | `open`                                 | Open the detail; on a check, its log; on a workflow, fold or unfold it           |
| `tab`               | `switch`                               | Switch between the list and the detail                                           |
| `/`                 | `filter`                               | Filter by words, /regex/ or field: see the README                                |
| `p`                 | `view`                                 | Switch between the PRs and the Actions                                           |
| `o`                 | `browser`                              | Open in the browser                                                              |
| `s`                 | `space`                                | Go to the space on this PR's branch                                              |
| `r`                 | `refresh`                              | Refresh now (in a log: read it again)                                            |
| `z`                 | `fold`                                 | Fold or unfold a stack; in the Actions, what passed                              |
| `m` / `a`           | `merge`, `approve`                     | Merge, approve: press twice within 4 s                                           |
| `M` / `u` / `D`     | `auto_merge`, `update_branch`, `draft` | Merge when ready, update the branch, draft or ready (press twice)                |
| `d`                 | `delete_branch`                        | Delete the branch after the merge                                                |
| `c`                 | `comment`                              | Comment (⌘/ctrl-enter sends)                                                     |
| `c`                 | `copy`                                 | In a log, copy it                                                                |
| `x`                 | `read`                                 | Mark read                                                                        |
| `w`                 | `checkout`                             | Check out into a worktree and open its space                                     |
| `g`                 | `agent`                                | Hand to your agent: review, fix CI, address comments, resolve conflicts, restack |
| `R` / `C` / `P`     | `retry`, `cancel`, `play`              | On a check or a workflow: re-run, cancel, start a manual job (press twice)       |
| `esc`               | `back`                                 | Step back; on the list, close the window                                         |
| `?`                 | `help`                                 | Show or hide these keys                                                          |
| `1-9` / `0`         |                                        | Show only one account (press again for all) / show all                           |

Every key but the digits can change: add a `"keys"` object to `forge.json`
that maps a command to a key or a list of keys. The commands you leave out
keep their defaults, and `[]` turns one off. Keys are written as in Herdr's
`keys.json`: a character (`j`, `G`, `?`), a named key (`enter`, `escape`,
`tab`, `up`, `home`, `pagedown`, `f1`…), with `ctrl-`, `alt-`, `shift-` or
`cmd-` in front (`ctrl-d`, `shift-tab`).

```json
"keys": { "down": ["n", "down"], "up": ["e", "up"], "fold": [] }
```

A key that two commands share where both apply (in a log, or everywhere
else) makes `forge.json` invalid, and the error names both. The `?` list and
the button hints show your keys.

## Developing

From the repo root: `bun install`, then `just forge dev` (a second Herdr on a
scratch home), `just forge watch` (rebuild on save), `just check` (the CI
gate). See the root README and `AGENTS.md`.
