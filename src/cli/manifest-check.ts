/**
 * Validates data/manifest.csv against contract C1: row schema, then the
 * composition rules. Prints the counts; exits 1 on any violation.
 * Run with: pnpm manifest:check [path]  (no env needed).
 */
import { resolve } from 'node:path';
import { MANIFEST_RULES } from '../schemas/video.js';
import {
  ManifestParseError,
  checkComposition,
  loadManifest,
  manifestCounts,
} from '../ingest/manifest.js';

async function main(): Promise<number> {
  const path = resolve(process.argv[2] ?? 'data/manifest.csv');
  console.log(`manifest: ${path}`);
  const rows = await loadManifest(path);
  const c = manifestCounts(rows);
  const r = MANIFEST_RULES;
  console.log(`rows                 ${c.rows} (need exactly ${r.rows})`);
  console.log(`distinct brands      ${c.distinctBrands} (need >= ${r.minDistinctBrands})`);
  console.log(`distinct categories  ${c.distinctCategories} (need >= ${r.minDistinctCategories})`);
  console.log(`non-English rows     ${c.nonEnglishRows} (need >= ${r.minNonEnglishRows})`);
  console.log(`priceComplaint=yes   ${c.priceComplaintRows} (need >= ${r.minPriceComplaintRows})`);
  console.log(`kind=adversarial     ${c.adversarialRows} (need exactly ${r.adversarialRows})`);
  const violations = checkComposition(rows);
  if (violations.length === 0) {
    console.log('\nmanifest OK');
    return 0;
  }
  console.error(
    `\nmanifest INVALID (${violations.length} violation${violations.length === 1 ? '' : 's'}):`,
  );
  for (const v of violations) console.error(`  - ${v}`);
  return 1;
}

main().then(
  (code) => {
    process.exit(code);
  },
  (err: unknown) => {
    if (err instanceof ManifestParseError) console.error(err.message);
    else console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  },
);
