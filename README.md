# herdr-mods

Mods for [Herdr](https://github.com/herdrdev/herdr-app). Each folder is one mod, laid out to be
shared: give your agent `Read ~/.config/herdr-app/AGENTS.md, then add this mod:
<folder url>`, or copy its `mods/<name>/` into `~/.config/herdr-app/mods/`.

| Mod             | What it does                                                                  |
| --------------- | ----------------------------------------------------------------------------- |
| [forge](forge/) | Pull requests, reviews, CI and notifications from GitHub, GitLab and Forgejo. |

## Developing

Needs [bun](https://bun.sh) (the version in `.bun-version`) and
[just](https://just.systems). The built `main.js` is committed, so installing a
mod needs neither.

```sh
bun install
just check          # format, lint, unused code, types, tests, bundle
just forge dev      # a second Herdr window on a scratch home, with the mod
just forge watch    # rebuild into that window on save; it reloads the mod
just forge live gh  # run account gh of forge.dev.json, read-only
just forge forgejo  # a seeded local Forgejo on localhost:3300
just forge install  # build and copy the mod into your real Herdr

just mutate         # mutation testing of src/core (nightly in CI)
just types          # refresh types/ after a Herdr update
```

`docs/platform.md` lists what Herdr gives a mod, with sources.
