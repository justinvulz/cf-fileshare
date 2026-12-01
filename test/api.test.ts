import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { deleteFolder } from '../src/api/folders';
import { api, encodeKey, list, randomBytes, seed, sha256, upload } from './helpers';

const EMAIL = 'Cf-Access-Authenticated-User-Email';

describe('upload → list → download', () => {
	it('round-trips bytes and metadata', async () => {
		const bytes = randomBytes(1024 * 1024);
		const put = await upload('projects/2026/data.bin', bytes, '', { 'Content-Type': 'application/x-test', [EMAIL]: 'ada@example.com' });
		expect(put.status).toBe(201);
		const info = await put.json<Record<string, unknown>>();
		expect(info).toMatchObject({
			key: 'projects/2026/data.bin',
			name: 'data.bin',
			size: bytes.byteLength,
			contentType: 'application/x-test',
			expiresAt: null,
			uploadedBy: 'ada@example.com',
		});
		expect(new Date(info.uploaded as string).getTime()).toBeGreaterThan(0);

		const listing = await list('projects/2026/');
		expect(listing.files).toEqual([info]);

		const res = await api('/api/file/projects/2026/data.bin');
		expect(res.status).toBe(200);
		expect(res.headers.get('Content-Type')).toBe('application/x-test');
		expect(res.headers.get('Content-Length')).toBe(String(bytes.byteLength));
		expect(res.headers.get('Accept-Ranges')).toBe('bytes');
		expect(res.headers.get('Cache-Control')).toBe('private, no-store');
		expect(res.headers.get('ETag')).toMatch(/^"[0-9a-f]+"$/);
		expect(res.headers.get('Last-Modified')).toBe(new Date(info.uploaded as string).toUTCString());
		expect(res.headers.get('Content-Disposition')).toBe("attachment; filename*=UTF-8''data.bin");
		expect(await sha256(await res.arrayBuffer())).toBe(await sha256(bytes));

		const stored = await env.BUCKET.head('projects/2026/data.bin');
		expect(stored?.customMetadata).toEqual({ uploadedBy: 'ada@example.com', originalName: 'data.bin' });
	});

	it('defaults content type and uploader', async () => {
		const res = await upload('blob', new Uint8Array([1, 2, 3]));
		expect(await res.json()).toMatchObject({ contentType: 'application/octet-stream', uploadedBy: 'unknown', size: 3 });
	});

	it('accepts an empty file', async () => {
		const res = await upload('empty.txt', new Uint8Array(0), '', { 'Content-Type': 'text/plain' });
		expect(res.status).toBe(201);
		expect(await res.json()).toMatchObject({ size: 0 });
		expect(await (await api('/api/file/empty.txt')).text()).toBe('');
	});

	it('handles Unicode names end to end', async () => {
		const key = "資料/報告 it's (1) 🐱.txt";
		expect((await upload(key, 'hi')).status).toBe(201);

		const root = await list('');
		expect(root.folders).toEqual([{ key: '資料/', name: '資料' }]);
		const listing = await list('資料/');
		expect(listing.files.map((f) => f.name)).toEqual(["報告 it's (1) 🐱.txt"]);

		const res = await api(`/api/file/${encodeKey(key)}`);
		expect(await res.text()).toBe('hi');
		expect(res.headers.get('Content-Disposition')).toBe(
			"attachment; filename*=UTF-8''%E5%A0%B1%E5%91%8A%20it%27s%20%281%29%20%F0%9F%90%B1.txt",
		);
	});

	it('serves HEAD with the same headers and no body', async () => {
		await upload('h.txt', 'hello', '', { 'Content-Type': 'text/plain' });
		const get = await api('/api/file/h.txt');
		const head = await api('/api/file/h.txt', { method: 'HEAD' });
		expect(head.status).toBe(200);
		expect(await head.text()).toBe('');
		for (const name of ['Content-Type', 'Content-Length', 'ETag', 'Last-Modified', 'Accept-Ranges', 'Content-Disposition', 'Cache-Control']) {
			expect(head.headers.get(name), name).toBe(get.headers.get(name));
		}
		expect(head.headers.get('Content-Length')).toBe('5');
	});
});

describe('overwrite', () => {
	it('refuses to replace an existing file without overwrite=1', async () => {
		await upload('a.txt', 'one');
		const res = await upload('a.txt', 'two');
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({ error: 'exists', message: '"a.txt" already exists' });
		expect(await (await api('/api/file/a.txt')).text()).toBe('one');
	});

	it('replaces the file and its metadata with overwrite=1', async () => {
		await upload('a.txt', 'one', '', { 'Content-Type': 'text/plain', [EMAIL]: 'ada@example.com' });
		const res = await upload('a.txt', 'second', '?overwrite=1', { 'Content-Type': 'text/markdown' });
		expect(res.status).toBe(201);
		expect(await res.json()).toMatchObject({ size: 6, contentType: 'text/markdown', uploadedBy: 'unknown' });
		expect(await (await api('/api/file/a.txt')).text()).toBe('second');
	});
});

describe('Range and conditional requests', () => {
	async function etag(): Promise<string> {
		await upload('digits.txt', '0123456789');
		return (await api('/api/file/digits.txt', { method: 'HEAD' })).headers.get('ETag')!;
	}

	it.each([
		['bytes=2-5', '2345', 'bytes 2-5/10'],
		['bytes=5-', '56789', 'bytes 5-9/10'],
		['bytes=-3', '789', 'bytes 7-9/10'],
		['bytes=8-999', '89', 'bytes 8-9/10'],
	])('%s → 206 with the right bytes', async (range, body, contentRange) => {
		await etag();
		const res = await api('/api/file/digits.txt', { headers: { Range: range } });
		expect(res.status).toBe(206);
		expect(res.headers.get('Content-Range')).toBe(contentRange);
		expect(res.headers.get('Content-Length')).toBe(String(body.length));
		expect(await res.text()).toBe(body);
	});

	it('serves the whole file as 200 when the range covers it', async () => {
		await etag();
		const res = await api('/api/file/digits.txt', { headers: { Range: 'bytes=0-' } });
		expect(res.status).toBe(200);
		expect(res.headers.get('Content-Range')).toBeNull();
		expect(await res.text()).toBe('0123456789');
	});

	it('returns 304 when If-None-Match matches', async () => {
		const tag = await etag();
		const res = await api('/api/file/digits.txt', { headers: { 'If-None-Match': tag } });
		expect(res.status).toBe(304);
		expect(res.headers.get('ETag')).toBe(tag);
		expect(await res.text()).toBe('');
	});

	it('returns 200 when If-None-Match does not match', async () => {
		await etag();
		const res = await api('/api/file/digits.txt', { headers: { 'If-None-Match': '"other"' } });
		expect(res.status).toBe(200);
	});

	it('returns 412 when If-Match fails', async () => {
		await etag();
		const res = await api('/api/file/digits.txt', { headers: { 'If-Match': '"other"' } });
		expect(res.status).toBe(412);
	});
});

describe('PUT limits', () => {
	it('rejects bodies over 100 MB with 413', async () => {
		const res = await api('/api/file/huge.bin', { method: 'PUT', headers: { 'Content-Length': String(100 * 1024 * 1024 + 1) }, body: 'x' });
		expect(res.status).toBe(413);
		expect(await res.json()).toMatchObject({ error: 'too_large' });
		expect(await env.BUCKET.head('huge.bin')).toBeNull();
	});

	it('requires a known Content-Length', async () => {
		const body = new ReadableStream({
			start(c) {
				c.enqueue(new TextEncoder().encode('streamed'));
				c.close();
			},
		});
		const res = await api('/api/file/chunked.txt', { method: 'PUT', body });
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ error: 'invalid_request' });
	});
});

describe('DELETE /api/file', () => {
	it('deletes and is idempotent', async () => {
		await upload('gone.txt', 'x');
		expect((await api('/api/file/gone.txt', { method: 'DELETE' })).status).toBe(204);
		expect((await api('/api/file/gone.txt', { method: 'DELETE' })).status).toBe(204);
		const res = await api('/api/file/gone.txt');
		expect(res.status).toBe(404);
		expect(await res.json()).toEqual({ error: 'not_found', message: '"gone.txt" does not exist' });
	});
});

describe('GET /api/list', () => {
	it('lists one level, folders then files, case-insensitively by name, hiding markers and .sys/', async () => {
		await seed(['beta.txt', 'Alpha.txt', 'gamma/x', 'Delta/', 'alpha/deep/file', '.sys/cleanup-cursor', 'charlie.TXT']);
		const root = await list('');
		expect(root.prefix).toBe('');
		expect(root.folders).toEqual([
			{ key: 'alpha/', name: 'alpha' },
			{ key: 'Delta/', name: 'Delta' },
			{ key: 'gamma/', name: 'gamma' },
		]);
		expect(root.files.map((f) => f.name)).toEqual(['Alpha.txt', 'beta.txt', 'charlie.TXT']);
		expect(root.cursor).toBeNull();

		const delta = await list('Delta/');
		expect(delta).toEqual({ prefix: 'Delta/', folders: [], files: [], cursor: null });
	});

	it('pages with a cursor', async () => {
		const keys = Array.from({ length: 1005 }, (_, i) => `many/f${String(i).padStart(4, '0')}`);
		await seed(keys);
		const seen: string[] = [];
		let cursor: string | undefined;
		let pages = 0;
		do {
			const page = await list('many/', cursor);
			seen.push(...page.files.map((f) => f.key));
			cursor = page.cursor ?? undefined;
			pages++;
		} while (cursor);
		expect(pages).toBeGreaterThan(1);
		expect(seen.sort()).toEqual(keys);
	}, 30_000);

	it.each([['../'], ['.sys/'], ['nofolder'], ['/'], ['a//']])('rejects prefix %j', async (prefix) => {
		const res = await api(`/api/list?prefix=${encodeURIComponent(prefix)}`);
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ error: 'invalid_path' });
	});
});

describe('folders', () => {
	it('creates an empty folder that shows in its parent', async () => {
		const res = await api('/api/folder/projects/2026/', { method: 'POST' });
		expect(res.status).toBe(201);
		expect(await res.json()).toEqual({ key: 'projects/2026/', name: '2026' });
		expect((await list('projects/')).folders).toEqual([{ key: 'projects/2026/', name: '2026' }]);
		expect(await list('projects/2026/')).toMatchObject({ folders: [], files: [] });
	});

	it('deletes 1,500 nested objects in two batches', async () => {
		const keys = Array.from({ length: 1500 }, (_, i) => `big/${i % 3}/${i % 7}/f${i}`);
		await seed(['big/', 'bigger.txt', 'big-sibling/x']);
		await seed(keys);

		const batches: number[] = [];
		const spyEnv = {
			...env,
			BUCKET: {
				list: (o: R2ListOptions) => env.BUCKET.list(o),
				delete: (k: string[]) => {
					batches.push(k.length);
					return env.BUCKET.delete(k);
				},
			},
		} as unknown as Env;

		const res = await deleteFolder(spyEnv, 'big/');
		expect(await res.json()).toEqual({ deleted: 1501 }); // 1,500 files + the marker
		expect(batches).toEqual([1000, 501]);
		expect((await env.BUCKET.list({ prefix: 'big/' })).objects).toHaveLength(0);
		// Neighbours sharing the "big" prefix without the slash survive.
		expect((await list('')).folders.map((f) => f.key)).toEqual(['big-sibling/']);
		expect((await list('')).files.map((f) => f.key)).toEqual(['bigger.txt']);
	}, 30_000);

	it('deletes a folder over HTTP', async () => {
		await seed(['docs/a', 'docs/b/c']);
		const res = await api('/api/folder/docs/', { method: 'DELETE' });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ deleted: 2 });
	});

	it.each([['POST'], ['DELETE']])('%s on the root is invalid_path', async (method) => {
		const res = await api('/api/folder/', { method });
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ error: 'invalid_path' });
	});

	it('requires a trailing slash', async () => {
		const res = await api('/api/folder/docs', { method: 'POST' });
		expect(res.status).toBe(400);
	});
});

describe('whoami', () => {
	it('returns the Access email', async () => {
		const res = await api('/api/whoami', { headers: { [EMAIL]: 'ada@example.com' } });
		expect(await res.json()).toEqual({ email: 'ada@example.com' });
	});

	it('returns null without Access', async () => {
		expect(await (await api('/api/whoami')).json()).toEqual({ email: null });
	});
});

describe('routing errors', () => {
	it('405s unsupported methods with Allow', async () => {
		const res = await api('/api/file/a.txt', { method: 'PATCH', body: 'x' });
		expect(res.status).toBe(405);
		expect(res.headers.get('Allow')).toBe('GET, HEAD, PUT, DELETE');
		expect(await res.json()).toMatchObject({ error: 'method_not_allowed' });
		expect((await api('/api/list', { method: 'POST' })).headers.get('Allow')).toBe('GET');
	});

	it.each([['/api/file/a%2F..%2Fb'], ['/api/file/.sys/cleanup-cursor'], ['/api/file/a%5Cb'], ['/api/file/dir/'], ['/api/file/'], ['/api/file/%zz']])(
		'GET %s → invalid_path',
		async (path) => {
			const res = await api(path);
			expect(res.status).toBe(400);
			expect(await res.json()).toMatchObject({ error: 'invalid_path' });
		},
	);
});
