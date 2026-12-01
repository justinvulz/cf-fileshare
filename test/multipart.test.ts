import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { handle } from '../src/index';
import { api, encodeKey, list, ORIGIN, randomBytes, sha256, upload } from './helpers';

const MiB = 1024 * 1024;
const EMAIL = 'Cf-Access-Authenticated-User-Email';

function post(action: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
	return api(`/api/mpu/${action}`, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', ...headers } });
}

function putPart(key: string, uploadId: string, partNumber: number | string, bytes: Uint8Array): Promise<Response> {
	const qs = new URLSearchParams({ key, uploadId, partNumber: String(partNumber) });
	return api(`/api/mpu/part?${qs}`, { method: 'PUT', body: bytes });
}

async function create(body: Record<string, unknown>, headers?: Record<string, string>): Promise<{ key: string; uploadId: string }> {
	const res = await post('create', body, headers);
	if (res.status !== 201) throw new Error(`create → ${res.status} ${await res.text()}`);
	return res.json();
}

describe('multipart upload', () => {
	it('create → 3 parts → complete gives a file whose size and bytes match', async () => {
		// R2 needs every part but the last to be at least 5 MiB.
		const chunks = [randomBytes(5 * MiB), randomBytes(5 * MiB), randomBytes(1234)];
		const whole = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
		chunks.reduce((offset, c) => (whole.set(c, offset), offset + c.byteLength), 0);

		const key = 'videos/2026/clip 🎬.bin';
		const { uploadId, key: createdKey } = await create(
			{ key, contentType: 'video/mp4', originalName: 'clip 🎬.bin', ttl: 24 },
			{ [EMAIL]: 'ada@example.com' },
		);
		expect(createdKey).toBe(key);
		expect(uploadId).toEqual(expect.any(String));

		// Upload out of order, as three parallel requests would finish.
		const parts = [];
		for (const n of [2, 1, 3]) {
			const res = await putPart(key, uploadId, n, chunks[n - 1]);
			expect(res.status).toBe(200);
			const part = await res.json<{ partNumber: number; etag: string }>();
			expect(part).toEqual({ partNumber: n, etag: expect.any(String) });
			parts.push(part);
		}

		const done = await post('complete', { key, uploadId, parts });
		expect(done.status).toBe(201);
		const info = await done.json<Record<string, unknown>>();
		expect(info).toMatchObject({
			key,
			name: 'clip 🎬.bin',
			size: whole.byteLength,
			contentType: 'video/mp4',
			uploadedBy: 'ada@example.com',
			expiresAt: expect.any(Number),
		});

		const { files } = await list('videos/2026/');
		expect(files).toEqual([info]);

		const res = await api(`/api/file/${encodeKey(key)}`);
		expect(res.headers.get('Content-Length')).toBe(String(whole.byteLength));
		expect(await sha256(await res.arrayBuffer())).toBe(await sha256(whole));

		const stored = await env.BUCKET.head(key);
		expect(stored?.customMetadata).toMatchObject({ uploadedBy: 'ada@example.com', originalName: 'clip 🎬.bin' });
	}, 30_000);

	it('starts the expiry clock at create', async () => {
		const T0 = Date.UTC(2026, 11, 1, 12);
		const exec = createExecutionContext();
		const req = new Request(`${ORIGIN}/api/mpu/create`, { method: 'POST', body: JSON.stringify({ key: 'late.bin', ttl: '1' }) });
		const res = await handle(req, env, exec, T0);
		await waitOnExecutionContext(exec);
		const { uploadId } = await res.json<{ uploadId: string }>();

		const part = await (await putPart('late.bin', uploadId, 1, new Uint8Array([1, 2, 3]))).json();
		const info = await (await post('complete', { key: 'late.bin', uploadId, parts: [part] })).json();
		expect(info).toMatchObject({ expiresAt: T0 + 60 * 60 * 1000, size: 3 });
	});

	it('abort leaves nothing listed and the upload unusable', async () => {
		const { uploadId } = await create({ key: 'tmp/big.iso' });
		const part = await (await putPart('tmp/big.iso', uploadId, 1, randomBytes(1024))).json();

		const res = await post('abort', { key: 'tmp/big.iso', uploadId });
		expect(res.status).toBe(204);

		expect(await list('tmp/')).toMatchObject({ folders: [], files: [] });
		expect(await list('')).toMatchObject({ folders: [], files: [] });
		const complete = await post('complete', { key: 'tmp/big.iso', uploadId, parts: [part] });
		expect(complete.status).toBe(400);
		expect(await complete.json()).toMatchObject({ error: 'invalid_request' });
	});

	it('defaults content type, name and uploader', async () => {
		const { uploadId } = await create({ key: 'a/b.dat' });
		const part = await (await putPart('a/b.dat', uploadId, 1, new Uint8Array([9]))).json();
		const info = await (await post('complete', { key: 'a/b.dat', uploadId, parts: [part] })).json();
		expect(info).toMatchObject({ contentType: 'application/octet-stream', uploadedBy: 'unknown', expiresAt: null });
		expect((await env.BUCKET.head('a/b.dat'))?.customMetadata?.originalName).toBe('b.dat');
	});
});

describe('create validation', () => {
	it('refuses an existing file without overwrite (409) and allows it with overwrite', async () => {
		await upload('exists.bin', 'old');
		const res = await post('create', { key: 'exists.bin' });
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({ error: 'exists' });
		expect((await post('create', { key: 'exists.bin', overwrite: true })).status).toBe(201);
		expect((await post('create', { key: 'exists.bin', overwrite: 1 })).status).toBe(201);
	});

	it.each([[721], [-1], ['abc'], [1.5], [true], [{}]])('ttl %j → invalid_ttl', async (ttl) => {
		const res = await post('create', { key: 'x.bin', ttl });
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ error: 'invalid_ttl' });
	});

	it.each([[0], ['0'], [null], ['']])('ttl %j → never expires', async (ttl) => {
		expect((await post('create', { key: 'x.bin', ttl })).status).toBe(201);
	});

	it.each([['../x'], ['.sys/cleanup-cursor'], ['dir/'], ['a//b'], ['']])('key %j → invalid_path', async (key) => {
		const res = await post('create', { key });
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ error: 'invalid_path' });
	});

	it.each([
		['not json', 'garbage'],
		['an array', '[]'],
		['no key', '{}'],
		['a numeric key', '{"key":5}'],
		['a bad content type', '{"key":"a","contentType":"text/plain\\r\\nX: y"}'],
		['a bad original name', '{"key":"a","originalName":"a\\u0000b"}'],
	])('body with %s → invalid_request', async (_label, body) => {
		const res = await api('/api/mpu/create', { method: 'POST', body });
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ error: 'invalid_request' });
	});
});

describe('part and complete validation', () => {
	it.each([[0], [10_001], ['abc'], ['1.5'], ['-1']])('partNumber %j → invalid_request', async (n) => {
		const { uploadId } = await create({ key: 'p.bin' });
		const res = await putPart('p.bin', uploadId, n, new Uint8Array([1]));
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ error: 'invalid_request' });
	});

	it('accepts the extreme part numbers', async () => {
		const { uploadId } = await create({ key: 'p.bin' });
		expect((await putPart('p.bin', uploadId, 1, new Uint8Array([1]))).status).toBe(200);
		expect((await putPart('p.bin', uploadId, 10_000, new Uint8Array([1]))).status).toBe(200);
	});

	it('maps an unknown uploadId to invalid_request', async () => {
		const part = await putPart('p.bin', 'no-such-upload', 1, new Uint8Array([1]));
		expect(part.status).toBe(400);
		expect(await part.json()).toMatchObject({ error: 'invalid_request' });
		const complete = await post('complete', { key: 'p.bin', uploadId: 'no-such-upload', parts: [{ partNumber: 1, etag: 'x' }] });
		expect(complete.status).toBe(400);
	});

	it('maps a wrong ETag to invalid_request', async () => {
		const { uploadId } = await create({ key: 'p.bin' });
		await putPart('p.bin', uploadId, 1, new Uint8Array([1]));
		const res = await post('complete', { key: 'p.bin', uploadId, parts: [{ partNumber: 1, etag: 'wrong' }] });
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ error: 'invalid_request' });
		expect(await env.BUCKET.head('p.bin')).toBeNull();
	});

	it('rejects an undersized non-final part at complete', async () => {
		const { uploadId } = await create({ key: 'p.bin' });
		const p1 = await (await putPart('p.bin', uploadId, 1, new Uint8Array(1024))).json();
		const p2 = await (await putPart('p.bin', uploadId, 2, new Uint8Array(1024))).json();
		const res = await post('complete', { key: 'p.bin', uploadId, parts: [p1, p2] });
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ error: 'invalid_request' });
	});

	it.each([
		['missing parts', {}],
		['empty parts', { parts: [] }],
		['a part without etag', { parts: [{ partNumber: 1 }] }],
		['a repeated part', { parts: [{ partNumber: 1, etag: 'a' }, { partNumber: 1, etag: 'b' }] }],
		['a bad part number', { parts: [{ partNumber: 0, etag: 'a' }] }],
	])('complete with %s → invalid_request', async (_label, extra) => {
		const res = await post('complete', { key: 'p.bin', uploadId: 'u', ...extra });
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ error: 'invalid_request' });
	});

	it('requires uploadId and key on part', async () => {
		const res = await api('/api/mpu/part?partNumber=1', { method: 'PUT', body: 'x' });
		expect(res.status).toBe(400);
	});

	it('requires a known Content-Length on part', async () => {
		const { uploadId } = await create({ key: 'p.bin' });
		const body = new ReadableStream({
			start(c) {
				c.enqueue(new Uint8Array([1]));
				c.close();
			},
		});
		const qs = new URLSearchParams({ key: 'p.bin', uploadId, partNumber: '1' });
		const res = await api(`/api/mpu/part?${qs}`, { method: 'PUT', body });
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ error: 'invalid_request' });
	});
});

describe('multipart routing', () => {
	it('refuses cross-site requests', async () => {
		const res = await post('create', { key: 'x.bin' }, { 'Sec-Fetch-Site': 'cross-site' });
		expect(res.status).toBe(403);
	});

	it('405s the wrong method and 404s unknown actions', async () => {
		const get = await api('/api/mpu/create');
		expect(get.status).toBe(405);
		expect(get.headers.get('Allow')).toBe('POST');
		expect((await api('/api/mpu/part', { method: 'POST' })).headers.get('Allow')).toBe('PUT');
		expect((await api('/api/mpu/nope', { method: 'POST' })).status).toBe(404);
	});
});
