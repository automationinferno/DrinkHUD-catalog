# DrinkHUD-catalog — agent guide

## Where to look first

- `.github/copilot-instructions.md` — detailed architecture, conventions, and field‑level data rules
- `README.md` — Pages URL layout, privacy‑policy publishing, and the evaluated (not applied) popularity method
- `.github/agents/catalog-validator.agent.md` — a pre‑built agent for validate‑and‑repair workflows
- `.agents/skills/create-drink-cards/SKILL.md` — workflow for adding or replacing drink image cards
- `COPILOT_PROMPT.md` — legacy bootstrap prompt; outdated (pre‑Pages, pre‑popularity decision). Do not treat as current spec.

## Commands

| Command | What it does |
|---|---|
| `npm run validate` | Schema + data‑type checks on `drinks.json` |
| `npm run validate:strict` | Same as validate plus **checks referenced image files exist on disk** |
| `npm run type-check` | TypeScript `--noEmit` — the closest thing to a typecheck pass |
| `npm run build` | Compile TS → `dist/` (CommonJS, ES2022) |
| `npm run thumbs` | Regenerate 512/1024 PNG thumbnails under `drinks/_thumbs/` via Sharp |
| `npm run placeholders -- <id> [more...]` | Write 1×1 placeholder PNGs to `drinks/<id>.png` (overwriting existing files). `build:site` needs square PNG originals of at least 1024×1024 px and refuses these, so they can't be published |
| `npm run build:site` | Encode missing WebP images into `docs/img/v1/`, update `docs/v1/drinks.json`, then run the site check (needs sharp from `npm ci`) |
| `npm run check:site` | Offline check of the Pages site in `docs/`: required files, drift from `drinks.json`, names, hashes, size budgets (never loads sharp) |
| `npm test` | `node --test scripts/`: runs every test file under `scripts/` with Node's built-in runner (`build-site.test.js` and `catalog-content.test.js`) |
| `node scripts/popularity.mjs` | Dry run for popularity scores. While the catalog is unrated (all `0`) it prints an intentional‑unrated notice and exits `0` without fetching; see `README.md` › "Drink popularity scores". `--write` repopulates `drinks.json` + snapshot (deliberate opt‑in only) |

Prerequisites: run `npm ci` first (Node ≥18; `scripts/popularity.mjs` needs Node 20+). Single test: `node --test --test-name-pattern="<name>" scripts/<file>.test.js`.

There is **no linter**. Tests exist for `scripts/build-site.js` (`build-site.test.js`) and for catalog display text (`catalog-content.test.js`: every drink `name` and `aliases` entry in `drinks.json` and `docs/v1/drinks.json` must pass an explicit-word deny list, so adding such a name or alias fails CI). The validator scripts and `check:site` are the safety gate: `.github/workflows/check-site.yml` runs `npm test`, `validate:strict` and `check:site` on every PR and on pushes to `main`, and on PRs it also fails if an existing file under `docs/img/` is deleted, modified, renamed or changes type.

## Key conventions

- **Display text stays clean** — the app shows `aliases` on screen ("Also known as: …") and uses `name` as the display name, so never put explicit text in either (`scripts/catalog-content.test.js` enforces this). IDs and image file names are permanent (changing them would break released builds and favorites), so a drink renamed for display keeps its original id (e.g. `adios_motherfucker` is displayed as "Adios MF").
- **IDs** — lowercase `snake_case`, must match image filenames (e.g. `old_fashioned` → `drinks/old_fashioned.png`)
- **Image paths** — main images under `drinks/`, thumbnails under `drinks/_thumbs/`. All `.png`.
- **`imageVariants`** — the validator prefers `{sm, md}` keys but tolerates numeric keys, while `scripts/build-site.js` supports **only** `{512, 1024, thumb}` and fails on any other key. The current data uses numeric keys; do not rewrite them without coordinating with the app and updating `build-site.js` together.
- **`popularity`** — required field, currently `0` (unrated) for every drink. `0` is the app's no‑badge sentinel. Do not hand‑assign scores: the pageview method in `scripts/popularity.mjs` + `data/popularity/en-wikipedia-2025-11_2026-10.json` (`"applied": false`) was evaluated and rejected as the displayed score. Re‑enabling needs `node scripts/popularity.mjs --write`, then `npm run build:site`, then `npm run check:site` — and only on explicit request.
- **`modifiersSupported`** — can be `boolean` or `string[]`. Do not narrow.
- **`flags.json`** — optional flat JSON (`forceTextOnly`, `catalogVersion`). It is **not** published to the Pages site.
- **`imageSource`** — optional provenance URL; validated for absolute http(s) format.
- **jsDelivr no longer serves this repository** - the app reads `docs/v1/drinks.json` and `docs/img/v1/...` from the GitHub Pages site. Builds that predate the Pages switch used a jsDelivr path keyed on the old `BarSignal-catalog` name; that path stopped resolving when the repository was renamed, so those builds fall back to their bundled catalog. Keep the root `drinks.json` and `drinks/` paths stable anyway: the Pages site is generated from them.
- **Thumbnails are CI‑generated** — `.github/workflows/build-thumbs.yml` runs on push to `main`, commits any changed thumbs back.
- **Pages site (`docs/`) is generated** — Pages publishes `main:/docs`. `npm run build:site` derives `docs/v1/drinks.json` (only `imagePath`/`imageVariants` rewritten; only the `512`, `1024` and `thumb` keys are supported) and `docs/img/v1/<id>_<512|1024>.<hash8>.webp` from `drinks.json` and each source `imagePath` (not `_thumbs`). Rerun it after any `drinks.json` or source-image change and commit `docs/`. Outputs are append-only (CI enforces this for `docs/img/` on PRs, not on direct pushes): never rename, overwrite or delete files in `docs/img/v1/` (released app builds may still reference them) and never hand-edit `docs/v1/drinks.json`. Never delete `docs/.nojekyll`. Details: README › "Catalog site (GitHub Pages)".
- **Privacy policy** — `docs/privacy-policy.md` is the editable source; `docs/privacy-policy.html` is maintained manually. Update both together (including last‑updated date); `check:site` fails if either is missing. Details: README › "Privacy Policy".

## Catalog change checklist

1. Edit `drinks.json` (and `flags.json` if needed); add a square PNG ≥1024×1024 under `drinks/<id>.png`. New drinks must include the required fields (`id`, `name`, `category`, `popularity: 0`, `imagePath`, `imageVariants`).
2. Run `npm run thumbs` (regenerates `drinks/_thumbs/`).
3. Run `npm run build:site` (encodes missing WebP, updates `docs/v1/drinks.json`, runs the site check). Commit the `docs/` changes; never hand‑edit `docs/v1/drinks.json` or delete `docs/.nojekyll`.
4. Validate: `npm run validate:strict`, `npm run check:site`, `npm test`. All must pass (CI runs the same three via `.github/workflows/check-site.yml`).

## Git aliases (team convention)

- `git new-work <base> <branch>` — checkout base, pull, create branch
- `git save` — `git add -A && git commit` (opens editor)
- `git savem <msg>` — `git add -A && git commit -m <msg>`
- `git done` — `git push -u origin HEAD`
- `git latest` — `git checkout main && git pull`

## Notable tsconfig quirks

- `exactOptionalPropertyTypes: true` — assigning `undefined` to an optional field where the type expects `string | null | undefined` (not just `string | undefined`) may cause type errors.
- `**/*.test.ts` is **excluded** from compilation — test files won't be built.
- `include` is `scripts/**/*` and `src/**/*` — all current code is in `scripts/` (`src/` does not exist yet); any new script must go under `scripts/`.
