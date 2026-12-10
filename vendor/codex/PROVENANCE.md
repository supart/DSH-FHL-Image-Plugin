# Vendored Codex reference

These files are copies of the Codex plugin, kept in this repository so the DSH
port can be diffed against its source instead of being re-derived from prose.

- Upstream: `https://github.com/supart/FHL-Codex-Plugins`
- Commit: `584714fe247856d4a30a0fd26aa1154fbfc5034e`
- Upstream release: `0.3.2`
- Vendored on: 2026-12-10

| File | Upstream path | Role here |
| --- | --- | --- |
| `generate.mjs` | `plugins/fhl-image-gen/scripts/generate.mjs` | Authoritative implementation. Its model table, catalog filter, prompt suffixes and PNG alpha reader are ported into `src/codex/`. |
| `SKILL.md` | `plugins/fhl-image-gen/skills/fhl-image-gen/SKILL.md` | The usage rules; the essentials are distilled into this plugin's system-prompt section. |

`vendor/` is **not** published: `package.json`'s `files` does not list it, so the
released `.tgz` carries neither file. It exists for review and for the next
upstream sync.

The green-screen processor is different: `assets/green_screen_processor.py` is a
verbatim copy of `plugins/fhl-image-gen/scripts/green_screen_processor.py` and
**is** published, because `gpt-image-2` transparency shells out to it at runtime.

## Maintenance

When the upstream advances, refresh these copies and diff the ported modules in
`src/codex/` against `generate.mjs`:

- `IMAGE_MODEL_DESCRIPTIONS`, `isImageModelName`, `extractModelIds` →
  `src/codex/model-catalog.ts`
- `readPngAlphaInfo`, `readPngDimensions`, `paethPredictor` → `src/codex/alpha.ts`
- `TRANSPARENT_PROMPT_SUFFIX`, `GREEN_SCREEN_PROMPT_SUFFIX` →
  `src/codex/prompts.ts`

License: the upstream repository ships under the MIT license; `LICENSE` here
covers this repository, and the upstream notice travels with these copies.
