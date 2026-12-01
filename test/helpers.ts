import { env, SELF } from 'cloudflare:test';

export const ORIGIN = 'https://files.example.com';

export function api(path: string, init?: RequestInit): Promise<Response> {
	return SELF.fetch(ORIGIN + path, init);
}

/** Percent-encode each segment of a key for use in /api/file/{key}. */
export function encodeKey(key: string): string {
	return key.split('/').map(encodeURIComponent).join('/');
}

export function upload(key: string, body: BodyInit, query = '', headers?: HeadersInit): Promise<Response> {
	return api(`/api/file/${encodeKey(key)}${query}`, { method: 'PUT', body, headers });
}

/** Seed objects straight into R2, `concurrency` at a time. */
export async function seed(keys: string[], body: string | null = 'x', concurrency = 100): Promise<void> {
	for (let i = 0; i < keys.length; i += concurrency) {
		await Promise.all(keys.slice(i, i + concurrency).map((key) => env.BUCKET.put(key, body)));
	}
}

/** crypto.getRandomValues fills at most 64 KiB per call. */
export function randomBytes(size: number): Uint8Array {
	const out = new Uint8Array(size);
	for (let i = 0; i < size; i += 65536) crypto.getRandomValues(out.subarray(i, Math.min(i + 65536, size)));
	return out;
}

export async function sha256(data: ArrayBuffer | Uint8Array): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', data);
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export interface ListBody {
	prefix: string;
	folders: { key: string; name: string }[];
	files: { key: string; name: string; size: number; uploaded: string; contentType: string; expiresAt: number | null; uploadedBy: string }[];
	cursor: string | null;
}

export async function list(prefix = '', cursor?: string): Promise<ListBody> {
	const qs = new URLSearchParams({ prefix });
	if (cursor) qs.set('cursor', cursor);
	const res = await api(`/api/list?${qs}`);
	if (res.status !== 200) throw new Error(`list ${prefix} → ${res.status} ${await res.text()}`);
	return res.json();
}
