import { HttpError } from './http';

const HOUR_MS = 60 * 60 * 1000;
export const DEFAULT_MAX_TTL_HOURS = 720;

/** Where cleanup() remembers how far it got when one run could not finish the listing. */
export const CLEANUP_CURSOR_KEY = '.sys/cleanup-cursor';

/** MAX_TTL_HOURS from wrangler.jsonc, falling back to 720 if it is missing or not a positive integer. */
export function maxTtlHours(env: Env): number {
	const n = Number(env.MAX_TTL_HOURS);
	return Number.isSafeInteger(n) && n > 0 ? n : DEFAULT_MAX_TTL_HOURS;
}

/**
 * Parse the `ttl` upload parameter: whole hours from 1 to `maxHours`.
 * Absent, empty or "0" means never expires (null). Anything else throws 400 invalid_ttl.
 */
export function parseTtl(raw: string | null, maxHours: number): number | null {
	if (raw === null || raw === '') return null;
	if (!/^\d+$/.test(raw)) throw new HttpError('invalid_ttl', `ttl must be a whole number of hours (got "${raw}")`);
	const hours = Number(raw);
	if (hours === 0) return null;
	if (hours > maxHours) throw new HttpError('invalid_ttl', `ttl must be between 1 and ${maxHours} hours`);
	return hours;
}

/** The `expiresAt` metadata value (epoch ms as a string), or undefined for files that never expire. */
export function expiresAtFrom(ttlHours: number | null, now = Date.now()): string | undefined {
	return ttlHours === null ? undefined : String(now + ttlHours * HOUR_MS);
}

/** A file is expired once now >= expiresAt. Missing or malformed values never expire. */
export function isExpired(meta: Record<string, string> | undefined, now = Date.now()): boolean {
	const raw = meta?.expiresAt;
	if (!raw) return false;
	const expiresAt = Number(raw);
	return Number.isFinite(expiresAt) && now >= expiresAt;
}

export interface CleanupOptions {
	/** List pages per run; keeps one run well inside Workers subrequest and CPU limits. */
	maxPages?: number;
	/** Objects per list page (R2 maximum 1,000). Tests lower it. */
	pageSize?: number;
}

/**
 * Physically delete expired objects (SPEC section 6, layer 2). Scans at most `maxPages` list pages per run,
 * saving the cursor in `.sys/cleanup-cursor` so the next run resumes where this one stopped.
 */
export async function cleanup(
	env: Env,
	now = Date.now(),
	{ maxPages = 20, pageSize = 1000 }: CleanupOptions = {},
): Promise<{ scanned: number; deleted: number; done: boolean }> {
	const saved = await env.BUCKET.get(CLEANUP_CURSOR_KEY);
	let cursor = (saved ? await saved.text() : '') || undefined;

	let scanned = 0;
	let deleted = 0;
	let done = false;

	for (let page = 0; page < maxPages; page++) {
		let listing: R2Objects;
		try {
			listing = await env.BUCKET.list({ cursor, include: ['customMetadata'], limit: pageSize });
		} catch (err) {
			// A saved cursor that R2 no longer accepts would wedge every future run; start over instead.
			if (cursor === undefined) throw err;
			console.error('cleanup: saved cursor rejected, restarting from the beginning', err);
			cursor = undefined;
			continue;
		}

		scanned += listing.objects.length;
		const expired = listing.objects.filter((obj) => isExpired(obj.customMetadata, now)).map((obj) => obj.key);
		if (expired.length > 0) {
			await env.BUCKET.delete(expired);
			deleted += expired.length;
		}

		if (!listing.truncated) {
			done = true;
			break;
		}
		cursor = listing.cursor;
	}

	if (done) {
		if (saved) await env.BUCKET.delete(CLEANUP_CURSOR_KEY);
	} else if (cursor !== undefined) {
		await env.BUCKET.put(CLEANUP_CURSOR_KEY, cursor);
	}

	console.log(`cleanup scanned=${scanned} deleted=${deleted} done=${done}`);
	return { scanned, deleted, done };
}
