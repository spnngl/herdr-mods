# The toolchain every mod shares. A mod's own recipes: `just <mod> <recipe>`.

mod forge

herdr_home := env("HERDR_APP_HOME", home_directory() / ".config/herdr-app")

# Copy the Herdr API types the mods compile against, with the app version.
types:
    cp "{{ herdr_home }}/herdr.d.ts" "{{ herdr_home }}/gpui-kit.d.ts" types/
    herdr-app --version > types/VERSION

# Format, lint, unused code, then every mod's own check. CI runs this with CI set.
check:
    bunx oxfmt --check
    bunx oxlint --type-aware --deny-warnings
    bunx knip
    just forge check

# Apply the formatter and the lint fixes.
fix:
    bunx oxfmt
    bunx oxlint --fix
