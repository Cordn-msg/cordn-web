/**
 * CLI entry for the static/version.json deploy marker. Logic lives in scripts/version.mjs
 * so `vite.config.ts` and this script never disagree on SHA or semver. Runs via `prebuild`
 * and `predev`; Vite build also falls back to writeVersionJson() if invoked directly.
 */
import { writeVersionJson } from './version.mjs';

const payload = writeVersionJson();
console.log(`[write-version] static/version.json <- ${JSON.stringify(payload)}`);
