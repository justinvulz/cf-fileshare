import { describe, expect, it } from 'vitest';
import { isInlineSafe } from '../src/api/files';
import { api, upload } from './helpers';

describe('cross-site writes', () => {
	it.each([['cross-site'], ['same-site'], ['none']])('DELETE with Sec-Fetch-Site: %s → 403', async (site) => {
		await upload('keep.txt', 'x');
		const res = await api('/api/file/keep.txt', { method: 'DELETE', headers: { 'Sec-Fetch-Site': site } });
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({ error: 'forbidden' });
		expect((await api('/api/file/keep.txt')).status).toBe(200);
	});

	it.each([
		['PUT', '/api/file/x.txt'],
		['POST', '/api/folder/x/'],
		['DELETE', '/api/folder/x/'],
	])('%s %s cross-site → 403', async (method, path) => {
		const res = await api(path, { method, body: method === 'PUT' ? 'x' : undefined, headers: { 'Sec-Fetch-Site': 'cross-site' } });
		expect(res.status).toBe(403);
	});

	it('allows same-origin writes and cross-site reads', async () => {
		const put = await upload('ok.txt', 'x', '', { 'Sec-Fetch-Site': 'same-origin' });
		expect(put.status).toBe(201);
		const get = await api('/api/file/ok.txt', { headers: { 'Sec-Fetch-Site': 'cross-site' } });
		expect(get.status).toBe(200);
	});
});

describe('uploaded content cannot run as the app', () => {
	it('serves HTML as an attachment with CSP sandbox even with ?inline=1', async () => {
		await upload('evil.html', '<script>alert(1)</script>', '', { 'Content-Type': 'text/html' });
		for (const method of ['GET', 'HEAD']) {
			const res = await api('/api/file/evil.html?inline=1', { method });
			expect(res.status).toBe(200);
			expect(res.headers.get('Content-Disposition')).toBe("attachment; filename*=UTF-8''evil.html");
			expect(res.headers.get('Content-Security-Policy')).toBe('sandbox');
			expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
		}
	});

	it('serves SVG as an attachment even with ?inline=1', async () => {
		await upload('pic.svg', '<svg/>', '', { 'Content-Type': 'image/svg+xml' });
		const res = await api('/api/file/pic.svg?inline=1');
		expect(res.headers.get('Content-Disposition')).toMatch(/^attachment;/);
	});

	it('honours ?inline=1 for safe types only when asked', async () => {
		await upload('pic.png', new Uint8Array([137, 80, 78, 71]), '', { 'Content-Type': 'image/png' });
		const inline = await api('/api/file/pic.png?inline=1');
		expect(inline.headers.get('Content-Disposition')).toBe("inline; filename*=UTF-8''pic.png");
		expect(inline.headers.get('Content-Security-Policy')).toBe('sandbox');
		const download = await api('/api/file/pic.png');
		expect(download.headers.get('Content-Disposition')).toMatch(/^attachment;/);
	});

	it('adds the protections to partial and not-modified responses', async () => {
		await upload('t.txt', 'abcdef', '', { 'Content-Type': 'text/plain' });
		const etag = (await api('/api/file/t.txt')).headers.get('ETag')!;
		const cases: Record<string, string>[] = [{ Range: 'bytes=1-2' }, { 'If-None-Match': etag }];
		for (const headers of cases) {
			const res = await api('/api/file/t.txt', { headers });
			expect(res.headers.get('Content-Security-Policy')).toBe('sandbox');
			expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
		}
	});
});

describe('isInlineSafe', () => {
	it.each([
		['image/png', true],
		['image/jpeg', true],
		['IMAGE/GIF', true],
		['video/mp4', true],
		['audio/mpeg', true],
		['application/pdf', true],
		['text/plain', true],
		['text/plain; charset=utf-8', true],
		['image/svg+xml', false],
		['image/svg+xml; charset=utf-8', false],
		[' Image/SVG+XML ', false],
		['text/html', false],
		['application/xhtml+xml', false],
		['text/javascript', false],
		['application/octet-stream', false],
		['text/plain-but-not', false],
		['', false],
	])('%j → %s', (type, safe) => {
		expect(isInlineSafe(type)).toBe(safe);
	});
});
