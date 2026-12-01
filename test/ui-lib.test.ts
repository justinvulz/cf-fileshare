import { env, SELF } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import {
	ApiError,
	breadcrumbs,
	call,
	countFolder,
	encodeKeyPath,
	formatExpiry,
	formatSize,
	hashForPrefix,
	planParts,
	prefixFromHash,
	runPool,
	SINGLE_PUT_LIMIT,
	uploadFile,
	uploadMultipart,
	type SendRequest,
	type SendResult,
} from '../public/lib.js';
import { list, ORIGIN, randomBytes, seed, sha256 } from './helpers';

const MiB = 1024 * 1024;

/** The browser's XHR transport, re-done with fetch against the Worker. */
async function send({ method, url, body, json, headers = {}, onProgress, signal }: SendRequest): Promise<SendResult> {
	signal?.throwIfAborted();
	const init: RequestInit = { method, headers: { ...headers } };
	if (json !== undefined) {
		init.body = JSON.stringify(json);
		(init.headers as Record<string, string>)['Content-Type'] = 'application/json';
	} else if (body !== undefined) {
		init.body = body;
	}
	const res = await SELF.fetch(ORIGIN + url, init);
	if (body) onProgress?.(body.size);
	const text = await res.text();
	signal?.throwIfAborted();
	return { status: res.status, data: text ? JSON.parse(text) : null };
}

const noSleep = vi.fn(async (_ms: number) => {});

describe('formatting', () => {
	it.each([
		[0, '0 B'],
		[1023, '1023 B'],
		[1024, '1.0 KB'],
		[1536, '1.5 KB'],
		[10 * 1024, '10 KB'],
		[20 * MiB, '20 MB'],
		[1.25 * 1024 * MiB, '1.3 GB'],
	])('formatSize(%i) → %s', (bytes, text) => {
		expect(formatSize(bytes)).toBe(text);
	});

	const now = Date.UTC(2026, 11, 1);
	const H = 3_600_000;
	it.each([
		[null, '—'],
		[now - 1, 'expired'],
		[now + 30_000, 'in 1 min'],
		[now + 45 * 60_000, 'in 45 min'],
		[now + H - 1000, 'in 1 h'],
		[now + 5 * H, 'in 5 h'],
		[now + 24 * H, 'in 24 h'],
		[now + 168 * H, 'in 7 d'],
		[now + 720 * H, 'in 30 d'],
	])('formatExpiry(%s) → %s', (expiresAt, text) => {
		expect(formatExpiry(expiresAt, now)).toBe(text);
	});
});

describe('paths', () => {
	it.each([
		['', ''],
		['#', ''],
		['#/', ''],
		['#/projects/2026/', 'projects/2026/'],
		['#/projects/2026', 'projects/2026/'],
		['#/%E8%B3%87%E6%96%99/a%20b/', '資料/a b/'],
		['#/%zz/', ''],
	])('prefixFromHash(%j) → %j', (hash, prefix) => {
		expect(prefixFromHash(hash)).toBe(prefix);
	});

	it('round-trips folder hashes', () => {
		for (const prefix of ['', 'a/', '資料/a b/', '100%/#x?/']) {
			expect(prefixFromHash(hashForPrefix(prefix))).toBe(prefix);
		}
	});

	it('encodes each key segment but keeps slashes', () => {
		expect(encodeKeyPath('a b/c#d?.txt')).toBe('a%20b/c%23d%3F.txt');
	});

	it('builds breadcrumbs from the root', () => {
		expect(breadcrumbs('')).toEqual([{ name: 'Home', prefix: '' }]);
		expect(breadcrumbs('projects/2026/')).toEqual([
			{ name: 'Home', prefix: '' },
			{ name: 'projects', prefix: 'projects/' },
			{ name: '2026', prefix: 'projects/2026/' },
		]);
	});
});

describe('planParts', () => {
	it('splits into equal parts with a shorter last one', () => {
		expect(planParts(50, 20)).toEqual([
			{ partNumber: 1, start: 0, end: 20 },
			{ partNumber: 2, start: 20, end: 40 },
			{ partNumber: 3, start: 40, end: 50 },
		]);
		expect(planParts(40, 20)).toHaveLength(2);
		expect(planParts(0, 20)).toEqual([{ partNumber: 1, start: 0, end: 0 }]);
	});
});

describe('runPool', () => {
	it('keeps at most `limit` tasks running and preserves order', async () => {
		let running = 0;
		let peak = 0;
		const out = await runPool([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
			running++;
			peak = Math.max(peak, running);
			await new Promise((r) => setTimeout(r, 5));
			running--;
			return n * 10;
		});
		expect(out).toEqual([10, 20, 30, 40, 50, 60, 70]);
		expect(peak).toBe(3);
	});

	it('stops starting new tasks after a failure', async () => {
		const started: number[] = [];
		await expect(
			runPool([1, 2, 3, 4, 5, 6], 2, async (n) => {
				started.push(n);
				if (n === 2) throw new Error('boom');
				await new Promise((r) => setTimeout(r, 5));
				return n;
			}),
		).rejects.toThrow('boom');
		expect(started.length).toBeLessThan(6);
	});
});

describe('call', () => {
	it('returns data on 2xx and throws ApiError with the API message otherwise', async () => {
		expect(await call(send, { method: 'GET', url: '/api/whoami' })).toEqual({ email: null });
		const err = await call(send, { method: 'GET', url: '/api/file/missing.txt' }).catch((e) => e);
		expect(err).toBeInstanceOf(ApiError);
		expect(err).toMatchObject({ status: 404, code: 'not_found', message: '"missing.txt" does not exist' });
	});

	it('reports network errors as status 0', async () => {
		const err = await call(async () => ({ status: 0, data: null }), { method: 'GET', url: '/' }).catch((e) => e);
		expect(err).toMatchObject({ status: 0, code: 'network' });
	});
});

describe('uploadFile', () => {
	it('uses a single PUT under 50 MB and reports progress', async () => {
		const blob = new Blob([randomBytes(1000)], { type: 'image/png' });
		const progress: [number, number][] = [];
		const info = await uploadFile(send, { blob, key: 'pics/a.png', ttl: 24 }, { onProgress: (l, t) => progress.push([l, t]) });
		expect(info).toMatchObject({ key: 'pics/a.png', size: 1000, contentType: 'image/png', expiresAt: expect.any(Number) });
		expect(progress.at(-1)).toEqual([1000, 1000]);
	});

	it('surfaces 409 so the page can ask to replace, then overwrites', async () => {
		const blob = new Blob(['one']);
		await uploadFile(send, { blob, key: 'a.txt', ttl: null });
		const err = await uploadFile(send, { blob: new Blob(['two']), key: 'a.txt', ttl: null }).catch((e) => e);
		expect(err).toMatchObject({ status: 409, code: 'exists' });
		await uploadFile(send, { blob: new Blob(['two'], { type: 'text/plain' }), key: 'a.txt', ttl: null, overwrite: true });
		expect(await (await SELF.fetch(`${ORIGIN}/api/file/a.txt`)).text()).toBe('two');
	});

	it('refuses files over 5 GB before sending anything', async () => {
		const huge = { size: 5 * 1024 * MiB + 1 } as Blob;
		const spy = vi.fn(send);
		await expect(uploadFile(spy, { blob: huge, key: 'huge.iso', ttl: null })).rejects.toMatchObject({ code: 'too_large' });
		expect(spy).not.toHaveBeenCalled();
	});

	it('picks multipart from 50 MB', () => {
		expect(SINGLE_PUT_LIMIT).toBe(50 * MiB);
	});
});

describe('uploadMultipart against the Worker', () => {
	const partSize = 5 * MiB; // R2's minimum; the browser uses 20 MiB

	function sample() {
		const bytes = randomBytes(2 * partSize + 4321);
		return { bytes, blob: new Blob([bytes], { type: 'video/mp4' }) };
	}

	it('uploads 3 parts, 3 at a time, and the bytes match', async () => {
		const { bytes, blob } = sample();
		const seen: string[] = [];
		const tracking = async (req: SendRequest) => {
			seen.push(`${req.method} ${req.url.split('?')[0]}`);
			return send(req);
		};
		const progress: number[] = [];
		const info = await uploadMultipart(
			tracking,
			{ blob, key: 'v/clip.mp4', ttl: null, contentType: 'video/mp4', originalName: 'clip.mp4' },
			{ partSize, onProgress: (loaded) => progress.push(loaded) },
		);
		expect(info).toMatchObject({ key: 'v/clip.mp4', size: bytes.byteLength, contentType: 'video/mp4' });
		expect(seen).toEqual(['POST /api/mpu/create', 'PUT /api/mpu/part', 'PUT /api/mpu/part', 'PUT /api/mpu/part', 'POST /api/mpu/complete']);
		expect(progress.at(-1)).toBe(bytes.byteLength);
		const res = await SELF.fetch(`${ORIGIN}/api/file/v/clip.mp4`);
		expect(await sha256(await res.arrayBuffer())).toBe(await sha256(bytes));
	}, 30_000);

	it('retries a failing part with 1 s, 2 s back-off and succeeds', async () => {
		const { blob } = sample();
		let failures = 0;
		const flaky = async (req: SendRequest) => {
			if (req.url.includes('partNumber=2') && failures < 2) {
				failures++;
				return { status: 0, data: null };
			}
			return send(req);
		};
		noSleep.mockClear();
		await uploadMultipart(flaky, { blob, key: 'retry.bin', ttl: null }, { partSize, sleep: noSleep });
		expect(noSleep.mock.calls.map((c) => c[0])).toEqual([1000, 2000]);
		expect((await list('')).files.map((f) => f.key)).toEqual(['retry.bin']);
	}, 30_000);

	it('aborts the upload after the third retry fails', async () => {
		const { blob } = sample();
		const calls: string[] = [];
		const broken = async (req: SendRequest) => {
			calls.push(req.url.split('?')[0]);
			if (req.url.includes('partNumber=2')) return { status: 503, data: { error: 'internal', message: 'down' } };
			return send(req);
		};
		noSleep.mockClear();
		const err = await uploadMultipart(broken, { blob, key: 'fail.bin', ttl: null }, { partSize, sleep: noSleep }).catch((e) => e);
		expect(err).toMatchObject({ status: 503, message: 'down' });
		expect(noSleep.mock.calls.map((c) => c[0])).toEqual([1000, 2000, 4000]);
		expect(calls.filter((u) => u === '/api/mpu/part').length).toBeGreaterThanOrEqual(4);
		expect(calls.at(-1)).toBe('/api/mpu/abort');
		expect((await list('')).files).toEqual([]);
	}, 30_000);

	it('does not retry client errors', async () => {
		const { blob } = sample();
		const rejecting = async (req: SendRequest) =>
			req.url.includes('partNumber=1') ? { status: 400, data: { error: 'invalid_request', message: 'nope' } } : send(req);
		noSleep.mockClear();
		await expect(uploadMultipart(rejecting, { blob, key: 'x.bin', ttl: null }, { partSize, sleep: noSleep })).rejects.toMatchObject({
			status: 400,
		});
		expect(noSleep).not.toHaveBeenCalled();
	}, 30_000);

	it('aborts on the server when the user cancels', async () => {
		const { blob } = sample();
		const controller = new AbortController();
		const calls: string[] = [];
		const cancelling = async (req: SendRequest) => {
			calls.push(req.url.split('?')[0]);
			const result = await send(req);
			if (req.url.startsWith('/api/mpu/part')) controller.abort(new DOMException('Upload cancelled', 'AbortError'));
			return result;
		};
		const err = await uploadMultipart(cancelling, { blob, key: 'cancel.bin', ttl: null }, { partSize, signal: controller.signal }).catch((e) => e);
		expect(err).toMatchObject({ name: 'AbortError' });
		expect(calls.at(-1)).toBe('/api/mpu/abort');
		expect(calls).not.toContain('/api/mpu/complete');
		expect((await list('')).files).toEqual([]);
	}, 30_000);

	it('surfaces 409 from create without uploading parts', async () => {
		await env.BUCKET.put('taken.bin', 'x');
		const { blob } = sample();
		const calls: string[] = [];
		const tracking = async (req: SendRequest) => (calls.push(req.url), send(req));
		await expect(uploadMultipart(tracking, { blob, key: 'taken.bin', ttl: null }, { partSize })).rejects.toMatchObject({ status: 409 });
		expect(calls).toEqual(['/api/mpu/create']);
	});
});

describe('countFolder', () => {
	it('counts files and subfolders recursively', async () => {
		await seed(['d/a', 'd/b', 'd/sub/c', 'd/sub/deeper/e', 'd/empty/', 'other/x']);
		// d/: a, b, sub/, empty/  +  sub/: c, deeper/  +  deeper/: e  = 7
		expect(await countFolder(send, 'd/')).toEqual({ count: 7, capped: false });
	});

	it('stops at the cap', async () => {
		await seed(Array.from({ length: 30 }, (_, i) => `d/f${i}`));
		expect(await countFolder(send, 'd/', 10)).toEqual({ count: 10, capped: true });
	});
});
