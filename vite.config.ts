import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vitest/config';
import { playwright } from '@vitest/browser-playwright';
import { sveltekit } from '@sveltejs/kit/vite';
import { readFileSync } from 'node:fs';
import { resolveVersions, writeVersionJson } from './scripts/version.mjs';

/**
 * Build-time version stamps injected via Vite `define`. Two distinct values (see docs/versioning.md):
 *  - `appSha`    → `__APP_VERSION__`: per-build git SHA. Drives web deploy-change detection in
 *                  appUpdate.svelte.ts (must change on every deploy; semver is too coarse).
 *  - `appSemver` → `__APP_SEMVER__`: product version from package.json, for user-facing display.
 * Builds use the marker written by `prebuild` (or write it on direct `vite build`) so compiled
 * constants and /version.json match byte-for-byte. Dev NEVER reads that build artifact — it
 * resolves live from package.json + git at dev-server start so stale markers cannot leak in.
 */
export default defineConfig(({ command }) => {
	let appSha: string;
	let appSemver: string;
	if (command === 'build') {
		let marker: { version?: unknown; semver?: unknown } = {};
		try {
			marker = JSON.parse(readFileSync(new URL('./static/version.json', import.meta.url), 'utf8'));
		} catch {
			// missing marker (e.g. direct vite build) → written fresh below
		}
		if (typeof marker.version === 'string' && typeof marker.semver === 'string') {
			appSha = marker.version;
			appSemver = marker.semver;
		} else {
			const written = writeVersionJson();
			appSha = written.version;
			appSemver = written.semver;
		}
	} else {
		const live = resolveVersions();
		appSha = live.sha;
		appSemver = live.semver;
	}

	return {
		define: {
			__APP_VERSION__: JSON.stringify(appSha),
			__APP_SEMVER__: JSON.stringify(appSemver)
		},
		plugins: [tailwindcss(), sveltekit()],
		test: {
			expect: { requireAssertions: true },
			projects: [
				{
					extends: './vite.config.ts',
					test: {
						name: 'client',
						browser: {
							enabled: true,
							provider: playwright(),
							instances: [{ browser: 'chromium', headless: true }]
						},
						include: ['src/**/*.svelte.{test,spec}.{js,ts}'],
						exclude: ['src/lib/server/**']
					}
				},

				{
					extends: './vite.config.ts',
					test: {
						name: 'server',
						environment: 'node',
						include: ['src/**/*.{test,spec}.{js,ts}'],
						exclude: ['src/**/*.svelte.{test,spec}.{js,ts}']
					}
				}
			]
		}
	};
});
