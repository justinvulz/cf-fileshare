import { HttpError, json, userEmail } from '../http';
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

/** Metadata stored on every upload (SPEC section 4); the expiry field is added by the caller. */
export function uploadMetadata(
	request: Request,
	key: string,
	contentType: string | null | undefined,
): { httpMetadata: R2HTTPMetadata; customMetadata: Record<string, string> } {
	return {
		httpMetadata: { contentType: contentType || DEFAULT_CONTENT_TYPE },
		customMetadata: { uploadedBy: userEmail(request) ?? 'unknown', originalName: baseName(key) },
	};
}

/** Throw 409 unless overwriting was asked for or nothing is stored at `key`. */
export async function assertCanWrite(env: Env, key: string, overwrite: boolean): Promise<void> {
	if (overwrite) return;
	if (await env.BUCKET.head(key)) throw new HttpError('exists', `"${baseName(key)}" already exists`);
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

export async function getFile(request: Request, env: Env, key: string, wantInline: boolean): Promise<Response> {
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

	const headers = fileHeaders(obj, wantInline);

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

export async function headFile(env: Env, key: string, wantInline: boolean): Promise<Response> {
	const obj = await env.BUCKET.head(key);
	if (obj === null) throw new HttpError('not_found', `"${baseName(key)}" does not exist`);
	return new Response(null, { status: 200, headers: fileHeaders(obj, wantInline) });
}

// --- Upload / delete ------------------------------------------------------------------------

export async function putFile(request: Request, env: Env, key: string, url: URL): Promise<Response> {
	const overwrite = url.searchParams.get('overwrite') === '1';

	// R2 needs a body of known length, and Cloudflare caps single requests; larger files use multipart.
	const lengthHeader = request.headers.get('Content-Length');
	const length = Number(lengthHeader);
	if (lengthHeader === null || lengthHeader.trim() === '' || !Number.isSafeInteger(length) || length < 0) {
		throw new HttpError('invalid_request', 'Content-Length header is required');
	}
	if (length > MAX_SINGLE_PUT_BYTES) {
		throw new HttpError('too_large', 'Files over 100 MB must be uploaded with multipart (/api/mpu)');
	}

	await assertCanWrite(env, key, overwrite);

	// Stream straight through; the body is never buffered in the Worker.
	const obj = await env.BUCKET.put(key, request.body, uploadMetadata(request, key, request.headers.get('Content-Type')));
	return json(fileInfo(obj), 201);
}

export async function deleteFile(env: Env, key: string): Promise<Response> {
	await env.BUCKET.delete(key);
	return new Response(null, { status: 204 });
}
