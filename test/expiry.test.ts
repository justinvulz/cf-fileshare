import { createExecutionContext, createScheduledController, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLEANUP_CURSOR_KEY, cleanup, expiresAtFrom, isExpired, maxTtlHours, parseTtl } from '../src/expiry';
import { HttpError } from '../src/http';
import worker, { handle } from '../src/index';
import { encodeKey, type ListBody, ORIGIN } from './helpers';

const HOUR = 60 * 60 * 1000;
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);

afterEach(() => {
	vi.restoreAllMocks();
});

/** Call the Worker with an injected clock and wait for its waitUntil() work. */
async function at(now: number, path: string, init?: RequestInit): Promise<Response> {
	const exec = createExecutionContext();
	const res = await handle(new Request(ORIGIN + path, init), env, exec, now);
	await waitOnExecutionContext(exec);
	return res;
}

async function uploadAt(now: number, key: string, query = '', body = 'x'): Promise<Response> {
	// A constructed Request has no Content-Length header; real uploads always do.
	const headers = { 'Content-Length': String(new TextEncoder().encode(body).byteLength) };
	return at(now, `/api/file/${encodeKey(key)}${query}`, { method: 'PUT', body, headers });
}

async function listAt(now: number, prefix = ''): Promise<ListBody> {
	return (await at(now, `/api/list?prefix=${encodeURIComponent(prefix)}`)).json();
}

function quietLog() {
	return vi.spyOn(console, 'log').mockImplementation(() => {});
}

describe('parseTtl', () => {
	it.each([
		[null, null],
		['', null],
		['0', null],
		['00', null],
		['1', 1],
		['24', 24],
		['720', 720],
	])('%j → %j', (raw, hours) => {
		expect(parseTtl(raw, 720)).toBe(hours);
	});

	it.each([['721'], ['-1'], ['abc'], ['1.5'], ['1e2'], ['+1'], [' 1'], ['0x10'], ['999999999999999999999']])('%j → invalid_ttl', (raw) => {
		expect(() => parseTtl(raw, 720)).toThrow(HttpError);
		try {
			parseTtl(raw, 720);
		} catch (err) {
			expect((err as HttpError).code).toBe('invalid_ttl');
			expect((err as HttpError).status).toBe(400);
		}
	});

	it('respects a lower maximum', () => {
		expect(parseTtl('24', 24)).toBe(24);
		expect(() => parseTtl('25', 24)).toThrow(HttpError);
	});
});

describe('maxTtlHours', () => {
	it('reads MAX_TTL_HOURS and falls back to 720', () => {
		expect(maxTtlHours(env)).toBe(720);
		expect(maxTtlHours({ MAX_TTL_HOURS: '48' } as unknown as Env)).toBe(48);
		expect(maxTtlHours({ MAX_TTL_HOURS: 'lots' } as unknown as Env)).toBe(720);
		expect(maxTtlHours({} as unknown as Env)).toBe(720);
	});
});

describe('expiresAtFrom', () => {
	it('adds whole hours to now as an epoch-ms string', () => {
		expect(expiresAtFrom(1, T0)).toBe(String(T0 + HOUR));
		expect(expiresAtFrom(720, T0)).toBe(String(T0 + 720 * HOUR));
		expect(expiresAtFrom(null, T0)).toBeUndefined();
	});
});

describe('isExpired', () => {
	const meta = { expiresAt: String(T0) };

	it('is false before the boundary and true at and after it', () => {
		expect(isExpired(meta, T0 - 1)).toBe(false);
		expect(isExpired(meta, T0)).toBe(true);
		expect(isExpired(meta, T0 + 1)).toBe(true);
	});

	it('never expires files without a valid expiresAt', () => {
		expect(isExpired(undefined, T0)).toBe(false);
		expect(isExpired({}, T0)).toBe(false);
		expect(isExpired({ expiresAt: '' }, T0)).toBe(false);
		expect(isExpired({ expiresAt: 'soon' }, T0)).toBe(false);
	});
});

describe('expiry end to end', () => {
	it('hides, 410s and cleans up expired files; files without a TTL are untouched', async () => {
		const put = await uploadAt(T0, 'reports/old.txt', '?ttl=1');
		expect(put.status).toBe(201);
		expect(await put.json()).toMatchObject({ expiresAt: T0 + HOUR });
		await uploadAt(T0, 'reports/other.txt', '?ttl=1');
		await uploadAt(T0, 'reports/keep.txt');

		// One millisecond before expiry everything is still there.
		const before = await listAt(T0 + HOUR - 1, 'reports/');
		expect(before.files.map((f) => f.name)).toEqual(['keep.txt', 'old.txt', 'other.txt']);
		expect((await at(T0 + HOUR - 1, '/api/file/reports/old.txt')).status).toBe(200);

		// At expiry: hidden from the listing, 410 on GET and HEAD.
		const later = T0 + HOUR;
		expect((await listAt(later, 'reports/')).files.map((f) => f.name)).toEqual(['keep.txt']);
		const head = await at(later, '/api/file/reports/other.txt', { method: 'HEAD' });
		expect(head.status).toBe(410);
		const get = await at(later, '/api/file/reports/old.txt');
		expect(get.status).toBe(410);
		expect(await get.json()).toEqual({ error: 'expired', message: '"old.txt" has expired' });

		// GET/HEAD deleted their objects in the background (waitUntil).
		expect(await env.BUCKET.head('reports/old.txt')).toBeNull();
		expect(await env.BUCKET.head('reports/other.txt')).toBeNull();

		// Cleanup removes the rest; the file without a TTL survives.
		await uploadAt(T0, 'reports/unread.txt', '?ttl=1');
		quietLog();
		expect(await cleanup(env, later)).toEqual({ scanned: 2, deleted: 1, done: true });
		expect(await env.BUCKET.head('reports/unread.txt')).toBeNull();
		expect((await env.BUCKET.list()).objects.map((o) => o.key)).toEqual(['reports/keep.txt']);
	});

	it('returns 410 even for Range and conditional requests', async () => {
		await uploadAt(T0, 'r.txt', '?ttl=1', '0123456789');
		const etag = (await at(T0, '/api/file/r.txt', { method: 'HEAD' })).headers.get('ETag')!;
		expect((await at(T0 + HOUR, '/api/file/r.txt', { headers: { Range: 'bytes=0-1' } })).status).toBe(410);
		await uploadAt(T0, 'r.txt', '?ttl=1&overwrite=1', '0123456789');
		expect((await at(T0 + HOUR, '/api/file/r.txt', { headers: { 'If-None-Match': etag } })).status).toBe(410);
	});

	it('does not count an expired file as existing (no 409)', async () => {
		await uploadAt(T0, 'a.txt', '?ttl=1', 'old');
		expect((await uploadAt(T0 + HOUR - 1, 'a.txt', '', 'new')).status).toBe(409);
		const res = await uploadAt(T0 + HOUR, 'a.txt', '', 'new');
		expect(res.status).toBe(201);
		expect(await (await at(T0 + HOUR, '/api/file/a.txt')).text()).toBe('new');
	});

	it('clears the old expiry when a file is replaced without ttl', async () => {
		await uploadAt(T0, 'a.txt', '?ttl=1');
		const res = await uploadAt(T0, 'a.txt', '?overwrite=1');
		expect(await res.json()).toMatchObject({ expiresAt: null });
		expect((await env.BUCKET.head('a.txt'))?.customMetadata?.expiresAt).toBeUndefined();
		expect((await at(T0 + 1000 * HOUR, '/api/file/a.txt')).status).toBe(200);
	});

	it('lists expiresAt as a number', async () => {
		await uploadAt(T0, 'a.txt', '?ttl=24');
		await uploadAt(T0, 'b.txt');
		const { files } = await listAt(T0);
		expect(files.map((f) => f.expiresAt)).toEqual([T0 + 24 * HOUR, null]);
	});

	it.each([['721'], ['-1'], ['abc'], ['1.5']])('PUT ?ttl=%s → 400 invalid_ttl and nothing stored', async (ttl) => {
		const res = await uploadAt(T0, 'bad.txt', `?ttl=${ttl}`);
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ error: 'invalid_ttl' });
		expect(await env.BUCKET.head('bad.txt')).toBeNull();
	});
});

describe('cleanup', () => {
	async function seedExpiring(count: number, expiresAt: number, prefix: string): Promise<void> {
		await Promise.all(
			Array.from({ length: count }, (_, i) =>
				env.BUCKET.put(`${prefix}${String(i).padStart(3, '0')}`, 'x', { customMetadata: { expiresAt: String(expiresAt) } }),
			),
		);
	}

	it('resumes across runs with a saved cursor and removes it when done', async () => {
		// 25 objects at 10 per page = 3 pages; 20 expired, 5 permanent.
		await seedExpiring(20, T0, 'e');
		await Promise.all(Array.from({ length: 5 }, (_, i) => env.BUCKET.put(`k${i}`, 'x')));
		const log = quietLog();
		const opts = { maxPages: 1, pageSize: 10 };

		const run1 = await cleanup(env, T0, opts);
		expect(run1).toEqual({ scanned: 10, deleted: 10, done: false });
		expect(await env.BUCKET.head(CLEANUP_CURSOR_KEY)).not.toBeNull();

		const run2 = await cleanup(env, T0, opts);
		expect(run2).toEqual({ scanned: 10, deleted: 10, done: false });

		const run3 = await cleanup(env, T0, opts);
		expect(run3).toEqual({ scanned: 5, deleted: 0, done: true });

		expect(await env.BUCKET.head(CLEANUP_CURSOR_KEY)).toBeNull();
		expect((await env.BUCKET.list()).objects.map((o) => o.key)).toEqual(['k0', 'k1', 'k2', 'k3', 'k4']);
		expect(log.mock.calls.map((c) => c[0])).toEqual([
			'cleanup scanned=10 deleted=10 done=false',
			'cleanup scanned=10 deleted=10 done=false',
			'cleanup scanned=5 deleted=0 done=true',
		]);
	});

	it('finishes in one run within the page budget', async () => {
		await seedExpiring(30, T0, 'e');
		quietLog();
		expect(await cleanup(env, T0, { maxPages: 20, pageSize: 10 })).toEqual({ scanned: 30, deleted: 30, done: true });
		expect(await env.BUCKET.head(CLEANUP_CURSOR_KEY)).toBeNull();
	});

	it('leaves files that have not expired yet', async () => {
		await seedExpiring(3, T0 + 1, 'later');
		quietLog();
		expect(await cleanup(env, T0)).toEqual({ scanned: 3, deleted: 0, done: true });
	});

	it('restarts from the beginning when the saved cursor is rejected', async () => {
		await env.BUCKET.put(CLEANUP_CURSOR_KEY, 'stale-cursor');
		await seedExpiring(3, T0, 'e');
		const flaky = {
			BUCKET: {
				get: (k: string) => env.BUCKET.get(k),
				put: (k: string, v: string) => env.BUCKET.put(k, v),
				delete: (k: string | string[]) => env.BUCKET.delete(k),
				list: (o: R2ListOptions) => (o.cursor ? Promise.reject(new Error('invalid cursor')) : env.BUCKET.list(o)),
			},
		} as unknown as Env;
		quietLog();
		vi.spyOn(console, 'error').mockImplementation(() => {});

		expect(await cleanup(flaky, T0)).toEqual({ scanned: 4, deleted: 3, done: true });
		expect(await env.BUCKET.head(CLEANUP_CURSOR_KEY)).toBeNull();
	});
});

describe('scheduled()', () => {
	it('runs cleanup with the real clock', async () => {
		await env.BUCKET.put('past', 'x', { customMetadata: { expiresAt: String(Date.now() - 1000) } });
		await env.BUCKET.put('future', 'x', { customMetadata: { expiresAt: String(Date.now() + HOUR) } });
		const log = quietLog();

		const exec = createExecutionContext();
		await worker.scheduled(createScheduledController({ cron: '0 * * * *' }), env, exec);
		await waitOnExecutionContext(exec);

		expect(log).toHaveBeenCalledWith('cleanup scanned=2 deleted=1 done=true');
		expect((await env.BUCKET.list()).objects.map((o) => o.key)).toEqual(['future']);
	});
});
