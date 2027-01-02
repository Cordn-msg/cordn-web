/**
 * Single owner of build/dev version resolution and the static/version.json deploy marker.
 * Two tokens, never collapsed (docs/versioning.md):
 *  - sha (git short SHA) → `version` in version.json and `__APP_VERSION__`: deploy-change token.
 *  - semver (package.json version) → `semver` in version.json and `__APP_SEMVER__`.
 * Paths anchor to this file, not process.cwd(), so callers may run from any directory.
 */
import { execSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const repoRoot = new URL('../', import.meta.url);
const packageJsonUrl = new URL('../package.json', import.meta.url);
const staticDirUrl = new URL('../static/', import.meta.url);
const versionJsonUrl = new URL('../static/version.json', import.meta.url);

/**
 * Fresh values from package.json and git — never from an earlier static/version.json.
 * @returns {{ sha: string, semver: string, builtAt: string }}
 */
export function resolveVersions() {
	let sha;
	try {
		sha = execSync('git rev-parse --short HEAD', {
			cwd: repoRoot,
			stdio: ['ignore', 'pipe', 'ignore']
		})
			.toString()
			.trim();
	} catch {
		sha = `dev-${Date.now().toString(36)}`;
	}
	let semver = '0.0.0';
	try {
		const pkg = JSON.parse(readFileSync(packageJsonUrl, 'utf8'));
		if (pkg && typeof pkg.version === 'string') semver = pkg.version;
	} catch {
		// package.json unreadable — keep 0.0.0
	}
	return { sha, semver, builtAt: new Date().toISOString() };
}

/**
 * Writes static/version.json ({ version: sha, semver, builtAt }) and returns the exact payload.
 * @returns {{ version: string, semver: string, builtAt: string }}
 */
export function writeVersionJson() {
	const { sha, semver, builtAt } = resolveVersions();
	const payload = { version: sha, semver, builtAt };
	mkdirSync(staticDirUrl, { recursive: true });
	writeFileSync(versionJsonUrl, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
	return payload;
}
