#!/usr/bin/env node
/**
 * Recompute DrinkHUD popularity scores from Wikimedia pageviews.
 *
 * The recipe is recorded in data/popularity/en-wikipedia-2025-11_2026-10.json:
 * that file holds the id -> article mapping, the measurement period and the
 * scores that produced the committed catalog. This script re-fetches each mapped
 * article, rebuilds the monthly view counts and applies the documented percentile
 * rule, so the numbers can always be audited and reproduced.
 *
 *   node scripts/popularity.mjs           # dry run: prints every mismatch, exits 1 on drift
 *   node scripts/popularity.mjs --write   # writes scores into drinks.json and refreshes the snapshot
 *
 * After --write, run `npm run build:site` to regenerate docs/v1/drinks.json.
 * This script never touches docs/.
 */
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SNAPSHOT_PATH = path.join(ROOT, "data", "popularity", "en-wikipedia-2025-11_2026-10.json");
const CATALOG_PATH = path.join(ROOT, "drinks.json");

const API = "https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article";
const USER_AGENT =
  "DrinkHUD-catalog-popularity/1.0 (https://github.com/automationinferno/DrinkHUD-catalog)";
const REQUIRED_MONTHS = 12; // a shorter history cannot be compared with a full year
const CONCURRENCY = 4; // the pageviews API is rate limited; keep the parallel requests low
const ATTEMPTS = 5;
const MAX_RETRY_DELAY_MS = 30_000;

const shouldWrite = process.argv.includes("--write");

const STATUS_APPLIED =
  "Applied: drinks.json publishes the percentile scores recorded in this snapshot.";
const STATUS_REFERENCE =
  "Evaluated, not applied: the catalog publishes popularity 0 for every drink. " +
  "This snapshot is the reference for a future decision.";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Honour Retry-After when the API sends one, otherwise back off exponentially. */
function retryDelay(response, attempt) {
  const header = response?.headers.get("retry-after");
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds)) return Math.min(MAX_RETRY_DELAY_MS, seconds * 1000);
    const date = Date.parse(header);
    if (!Number.isNaN(date)) return Math.min(MAX_RETRY_DELAY_MS, Math.max(0, date - Date.now()));
  }
  return Math.min(MAX_RETRY_DELAY_MS, 500 * 2 ** (attempt - 1));
}

/** "2025-11-01" -> "20251101" (the date format the API expects). */
const toApiDate = (isoDate) => isoDate.replaceAll("-", "");

/** Wikipedia titles use underscores in URLs; everything else stays percent-encoded. */
const articleSlug = (article) => encodeURIComponent(article.replaceAll(" ", "_"));

/**
 * Fetch one article's monthly pageviews for the period.
 * Returns the monthly items, or null when the article does not exist (HTTP 404).
 * Other non-200 responses are retried with backoff.
 */
async function fetchArticle(article, period) {
  const url = `${API}/en.wikipedia/all-access/user/${articleSlug(article)}/monthly/${toApiDate(period.start)}/${toApiDate(period.end)}`;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    let response;
    try {
      response = await fetch(url, {
        headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      });
    } catch (error) {
      if (attempt === ATTEMPTS) {
        throw new Error(`${article}: request failed after ${ATTEMPTS} attempts (${error.message})`);
      }
      await sleep(retryDelay(undefined, attempt));
      continue;
    }
    if (response.status === 404) return null;
    if (response.ok) {
      const body = await response.json();
      return body.items ?? [];
    }
    if (attempt === ATTEMPTS) {
      throw new Error(`${article}: HTTP ${response.status} ${response.statusText} after ${ATTEMPTS} attempts`);
    }
    await sleep(retryDelay(response, attempt));
  }
  throw new Error(`${article}: unreachable`);
}

/** Run `task` over `items` with a fixed number of concurrent workers. */
async function mapPool(items, concurrency, task) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await task(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Percentile rank 1-100 among the drinks with a full history:
 * clamp(1..100, round(100 * (less + 0.5 * equal) / scored)).
 * Ties share a score; drinks without a full history stay 0 ("unrated").
 */
function scoreRows(rows) {
  const scored = rows.filter((row) => (row.months ?? 0) >= REQUIRED_MONTHS);
  const scores = new Map();
  for (const row of rows) {
    if ((row.months ?? 0) < REQUIRED_MONTHS) {
      scores.set(row.id, 0);
      continue;
    }
    const less = scored.filter((other) => other.views < row.views).length;
    const equal = scored.filter((other) => other.views === row.views).length;
    const score = Math.round((100 * (less + 0.5 * equal)) / scored.length);
    scores.set(row.id, Math.min(100, Math.max(1, score)));
  }
  return scores;
}

/**
 * Rewrite every "popularity" value in drinks.json without reformatting the file.
 * The regex walks the file in order, which is the same order as the parsed array.
 */
function applyScores(text, catalog, scores) {
  let index = 0;
  const updated = text.replace(/("popularity"\s*:\s*)(\d+)/g, (_match, prefix) => {
    if (index >= catalog.length) {
      throw new Error("drinks.json has more popularity fields than drinks");
    }
    const id = catalog[index].id;
    index += 1;
    return prefix + scores.get(id);
  });
  if (index !== catalog.length) {
    throw new Error(`drinks.json has ${index} popularity fields, expected ${catalog.length}`);
  }
  return updated;
}

/** Serialize the snapshot in the layout it is checked in with: one drink per line. */
function formatSnapshot(meta, rows) {
  const quote = (value) => JSON.stringify(value);
  const head = JSON.stringify(meta, null, 2).replace(/\n}$/, "");
  const lines = rows.map(
    (row) =>
      "    " +
      `{ "id": ${quote(row.id)}, "article": ${quote(row.article)}, "views": ${row.views}, ` +
      `"months": ${quote(row.months)}, "score": ${row.score}, "note": ${quote(row.note)} }`,
  );
  return `${head},\n  "drinks": [\n${lines.join(",\n")}\n  ]\n}\n`;
}

function describeDrift(rows, storedById) {
  return rows.filter((row) => {
    const stored = storedById.get(row.id);
    return (
      row.score !== stored.score ||
      row.views !== stored.views ||
      row.months !== stored.months
    );
  });
}

async function main() {
  const snapshotText = await readFile(SNAPSHOT_PATH, "utf8");
  const snapshot = JSON.parse(snapshotText);
  const catalogText = await readFile(CATALOG_PATH, "utf8");
  const catalog = JSON.parse(catalogText);

  const storedById = new Map(snapshot.drinks.map((drink) => [drink.id, drink]));
  const catalogIds = new Set(catalog.map((drink) => drink.id));
  const unmapped = catalog.filter((drink) => !storedById.has(drink.id)).map((drink) => drink.id);
  if (unmapped.length > 0) {
    throw new Error(
      `no mapping in ${path.relative(ROOT, SNAPSHOT_PATH)} for: ${unmapped.join(", ")}. ` +
        "Add an article mapping (or an explicit null) for each drink.",
    );
  }
  const orphaned = snapshot.drinks.filter((drink) => !catalogIds.has(drink.id)).map((drink) => drink.id);
  if (orphaned.length > 0) {
    console.warn(`warning: mapping entries not in drinks.json: ${orphaned.join(", ")}`);
  }

  // An all-zero catalog is a deliberate state: the scores are reference data, not published
  // values. Do not fetch, do not fail, do not rewrite anything; --write is the opt-in.
  const catalogIsUnrated = catalog.every((drink) => drink.popularity === 0);
  if (!shouldWrite && catalogIsUnrated) {
    console.log(
      `The catalog is intentionally unrated: all ${catalog.length} drinks publish popularity 0, so the ` +
        `pageview scores in ${path.relative(ROOT, SNAPSHOT_PATH)} are reference data, not published values.`,
    );
    console.log(
      "Nothing fetched or written. Run `node scripts/popularity.mjs --write` to republish the scores deliberately.",
    );
    return;
  }

  const articles = [...new Set(snapshot.drinks.map((drink) => drink.article).filter(Boolean))];
  console.log(
    `Fetching ${articles.length} article histories for ${snapshot.period.start} to ${snapshot.period.end} ...`,
  );
  const startedAt = Date.now();
  const fetched = await mapPool(articles, CONCURRENCY, async (article) => [
    article,
    await fetchArticle(article, snapshot.period),
  ]);
  const viewsByArticle = new Map(fetched);
  console.log(`Fetched ${articles.length} articles in ${((Date.now() - startedAt) / 1000).toFixed(1)}s.`);

  const rows = snapshot.drinks.map((drink) => {
    const items = drink.article ? viewsByArticle.get(drink.article) : null;
    if (!items) {
      // No article (null) stays null; a mapped article that returns 404 counts as zero months.
      const mapped = drink.article !== null;
      return {
        id: drink.id,
        article: drink.article,
        views: mapped ? 0 : null,
        months: mapped ? 0 : null,
        note: drink.note,
      };
    }
    const months = new Set(items.map((item) => item.timestamp)).size;
    const views = items.reduce((total, item) => total + item.views, 0);
    return { id: drink.id, article: drink.article, views, months, note: drink.note };
  });

  const scores = scoreRows(rows);
  for (const row of rows) row.score = scores.get(row.id);
  const unrated = rows.filter((row) => row.score === 0).length;
  console.log(`Computed scores: ${rows.length - unrated} rated, ${unrated} unrated.`);

  const snapshotDrift = describeDrift(rows, storedById);
  const catalogDrift = catalog.filter((drink) => drink.popularity !== scores.get(drink.id));

  if (!shouldWrite) {
    if (snapshotDrift.length > 0) {
      console.error(
        `Snapshot drift: ${snapshotDrift.length} entries in ${path.relative(ROOT, SNAPSHOT_PATH)} ` +
          "disagree with the fetched counts (views, months or score):",
      );
      for (const row of snapshotDrift.slice(0, 20)) {
        const stored = storedById.get(row.id);
        console.error(
          `  ${row.id}: views ${stored.views} -> ${row.views}, months ${stored.months} -> ${row.months}, ` +
            `score ${stored.score} -> ${row.score}`,
        );
      }
    }
    if (catalogDrift.length > 0) {
      console.error(`drinks.json drift: ${catalogDrift.length} popularity values differ from the computed scores:`);
      for (const drink of catalogDrift.slice(0, 20)) {
        console.error(`  ${drink.id}: ${drink.popularity} -> ${scores.get(drink.id)}`);
      }
    }
    if (snapshotDrift.length > 0 || catalogDrift.length > 0) {
      console.error("Run `node scripts/popularity.mjs --write`, then `npm run build:site`.");
      process.exitCode = 1;
      return;
    }
    console.log(`No mismatches: drinks.json reproduces all ${rows.length} checked-in scores.`);
    return;
  }

  const nextMeta = {
    ...snapshot,
    retrieved: new Date().toISOString().slice(0, 10),
    applied: true,
    status: STATUS_APPLIED,
    scoredDrinks: rows.length - unrated,
    unratedDrinks: unrated,
  };
  delete nextMeta.drinks;
  const nextSnapshot = formatSnapshot(nextMeta, rows);
  const nextCatalog = applyScores(catalogText, catalog, scores);

  const wrote = [];
  if (nextCatalog !== catalogText) {
    await writeFile(CATALOG_PATH, nextCatalog, "utf8");
    wrote.push(`drinks.json (${catalogDrift.length} popularity values)`);
  }
  if (nextSnapshot !== snapshotText) {
    await writeFile(SNAPSHOT_PATH, nextSnapshot, "utf8");
    wrote.push(path.relative(ROOT, SNAPSHOT_PATH));
  }

  if (wrote.length === 0) {
    console.log("drinks.json and the snapshot already match the computed scores; nothing written.");
    return;
  }
  console.log(`Updated ${wrote.join(" and ")}.`);
  console.log("Next: run `npm run build:site` to regenerate docs/v1/drinks.json.");
}

main().catch((error) => {
  console.error(`popularity: ${error.message}`);
  process.exitCode = 1;
});
