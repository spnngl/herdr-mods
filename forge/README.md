# forge

Pull requests, reviews, CI and notifications from GitHub, GitLab and Forgejo,
in a Herdr window, tab or side panel. Work in progress.

## Install

Give your agent: `Read ~/.config/herdr-app/AGENTS.md, then add this mod:
https://github.com/spnngl/herdr-mods/tree/main/forge`. Or copy `mods/forge/`
into `~/.config/herdr-app/mods/` and merge `keys.json` into yours.

The palette then has **Forge: window** and **Forge: new tab**.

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
Changes. `ctrl-shift-l` switches back to the main layout.
