import { expiresAtFrom, isExpired, maxTtlHours, parseTtl } from '../expiry';
import { type ApiContext, HttpError, json, userEmail } from '../http';
import { baseName } from '../keys';

/** Cloudflare rejects larger request bodies on Free and Pro plans; bigger files go through multipart. */
export const MAX_SINGLE_PUT_BYTES = 100 * 1024 * 1024;
export const DEFAULT_CONTENT_TYPE = 'application/octet-stream';

/** The file object returned by list, PUT and multipart complete (SPEC section 5). */
export interface FileInfo {
	key: string;
	name: string;
	size: number;
	uploaded: string;
	contentType: string;
	expiresAt: number | null;
	uploadedBy: string;
}

export function fileInfo(obj: R2Object): FileInfo {
	const rawExpiry = obj.customMetadata?.expiresAt;
	const expiresAt = rawExpiry ? Number(rawExpiry) : NaN;
	return {
		key: obj.key,
		name: baseName(obj.key),
		size: obj.size,
		uploaded: obj.uploaded.toISOString(),
		contentType: obj.httpMetadata?.contentType || DEFAULT_CONTENT_TYPE,
		expiresAt: Number.isFinite(expiresAt) ? expiresAt : null,
		uploadedBy: obj.customMetadata?.uploadedBy || 'unknown',
	};
}

/** Metadata stored on every upload (SPEC section 4). Replacing a file replaces all of it, expiry included. */
export function uploadMetadata(
	request: Request,
	key: string,
	contentType: string | null | undefined,
	expiresAt: string | undefined,
	originalName = baseName(key),
): { httpMetadata: R2HTTPMetadata; customMetadata: Record<string, string> } {
	const customMetadata: Record<string, string> = { uploadedBy: userEmail(request) ?? 'unknown', originalName };
	if (expiresAt !== undefined) customMetadata.expiresAt = expiresAt;
	return { httpMetadata: { contentType: contentType || DEFAULT_CONTENT_TYPE }, customMetadata };
}

/** Validate `ttl` against MAX_TTL_HOURS and turn it into the expiresAt value; the clock starts now. */
export function expiryFor(env: Env, rawTtl: string | null, now: number): string | undefined {
	return expiresAtFrom(parseTtl(rawTtl, maxTtlHours(env)), now);
}

/** Throw 409 unless overwriting was asked for or nothing live is stored at `key` (expired files don't count). */
export async function assertCanWrite(env: Env, key: string, overwrite: boolean, now: number): Promise<void> {
	if (overwrite) return;
	const existing = await env.BUCKET.head(key);
	if (existing && !isExpired(existing.customMetadata, now)) throw new HttpError('exists', `"${baseName(key)}" already exists`);
}

/** An expired file answers 410 and is deleted in the background (SPEC section 6, layer 1). */
function expired(c: ApiContext, key: string): never {
	c.exec.waitUntil(c.env.BUCKET.delete(key));
	throw new HttpError('expired', `"${baseName(key)}" has expired`);
}

// --- Download -------------------------------------------------------------------------------

/** Types a browser may render in place; everything else (HTML, SVG, scripts, ...) is always a download. */
export function isInlineSafe(contentType: string): boolean {
	const essence = contentType.split(';')[0].trim().toLowerCase();
	if (essence === 'image/svg+xml') return false;
	return (
		essence.startsWith('image/') ||
		essence.startsWith('video/') ||
		essence.startsWith('audio/') ||
		essence === 'application/pdf' ||
		essence === 'text/plain'
	);
}

/** RFC 8187 ext-value: percent-encode everything outside attr-char. */
function encodeExtValue(value: string): string {
	return encodeURIComponent(value).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function fileHeaders(obj: R2Object, wantInline: boolean): Headers {
	const contentType = obj.httpMetadata?.contentType || DEFAULT_CONTENT_TYPE;
	const disposition = wantInline && isInlineSafe(contentType) ? 'inline' : 'attachment';
	return new Headers({
		'Content-Type': contentType,
		'Content-Length': String(obj.size),
		ETag: obj.httpEtag,
		'Last-Modified': obj.uploaded.toUTCString(),
		'Accept-Ranges': 'bytes',
		'Content-Disposition': `${disposition}; filename*=UTF-8''${encodeExtValue(baseName(obj.key))}`,
		'Cache-Control': 'private, no-store',
		// Uploaded content must never run as the app (SPEC section 9).
		'X-Content-Type-Options': 'nosniff',
		'Content-Security-Policy': 'sandbox',
	});
}

function wantsInline(c: ApiContext): boolean {
	return c.url.searchParams.get('inline') === '1';
}

export async function getFile(c: ApiContext, key: string): Promise<Response> {
	const { request, env } = c;
	let obj: R2ObjectBody | R2Object | null;
	try {
		obj = await env.BUCKET.get(key, { range: request.headers, onlyIf: request.headers });
	} catch (err) {
		// Local R2 clamps bad ranges to the whole object; production R2 may reject them instead.
		if (err instanceof Error && /range/i.test(err.message)) {
			return new Response(null, { status: 416, headers: { 'X-Content-Type-Options': 'nosniff' } });
		}
		throw err;
	}
	if (obj === null) throw new HttpError('not_found', `"${baseName(key)}" does not exist`);

	if (isExpired(obj.customMetadata, c.now)) expired(c, key);

	const headers = fileHeaders(obj, wantsInline(c));

	if (!('body' in obj)) {
		// A precondition failed. If-Match / If-Unmodified-Since → 412, otherwise a revalidation hit → 304.
		headers.delete('Content-Length');
		const strict = request.headers.has('If-Match') || request.headers.has('If-Unmodified-Since');
		return new Response(null, { status: strict ? 412 : 304, headers });
	}

	// R2 honours a single satisfiable Range and ignores the rest; a partial body means 206.
	const { offset, length } = servedRange(obj.range, obj.size);
	if (offset > 0 || length < obj.size) {
		headers.set('Content-Range', `bytes ${offset}-${offset + length - 1}/${obj.size}`);
		headers.set('Content-Length', String(length));
		return new Response(obj.body, { status: 206, headers });
	}
	return new Response(obj.body, { status: 200, headers });
}

/** Normalise any R2Range shape to the offset and length of the bytes actually returned. */
function servedRange(range: R2Range | undefined, size: number): { offset: number; length: number } {
	// The runtime's object carries every field, unset ones as undefined, so test values rather than `in`.
	const r = (range ?? {}) as { offset?: number; length?: number; suffix?: number };
	if (r.suffix !== undefined) {
		const length = Math.min(r.suffix, size);
		return { offset: size - length, length };
	}
	const offset = Math.min(r.offset ?? 0, size);
	return { offset, length: Math.min(r.length ?? size - offset, size - offset) };
}

export async function headFile(c: ApiContext, key: string): Promise<Response> {
	const obj = await c.env.BUCKET.head(key);
	if (obj === null) throw new HttpError('not_found', `"${baseName(key)}" does not exist`);
	if (isExpired(obj.customMetadata, c.now)) expired(c, key);
	return new Response(null, { status: 200, headers: fileHeaders(obj, wantsInline(c)) });
}

// --- Upload / delete ------------------------------------------------------------------------

/**
 * R2 needs a body of known length, and Cloudflare caps a single request at 100 MB.
 * Applies to single PUTs and to each multipart part.
 */
export function requireBodyLength(request: Request): number {
	const header = request.headers.get('Content-Length');
	const length = Number(header);
	if (header === null || header.trim() === '' || !Number.isSafeInteger(length) || length < 0) {
		throw new HttpError('invalid_request', 'Content-Length header is required');
	}
	if (length > MAX_SINGLE_PUT_BYTES) {
		throw new HttpError('too_large', 'Request bodies over 100 MB are not accepted; upload large files in parts (/api/mpu)');
	}
	return length;
}

export async function putFile(c: ApiContext, key: string): Promise<Response> {
	const { request, env, url, now } = c;
	const expiresAt = expiryFor(env, url.searchParams.get('ttl'), now);
	const overwrite = url.searchParams.get('overwrite') === '1';
	requireBodyLength(request);

	await assertCanWrite(env, key, overwrite, now);

	// Stream straight through; the body is never buffered in the Worker.
	const metadata = uploadMetadata(request, key, request.headers.get('Content-Type'), expiresAt);
	const obj = await env.BUCKET.put(key, request.body, metadata);
	return json(fileInfo(obj), 201);
}

export async function deleteFile(env: Env, key: string): Promise<Response> {
	await env.BUCKET.delete(key);
	return new Response(null, { status: 204 });
}
