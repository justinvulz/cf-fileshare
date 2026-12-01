import { type ApiContext, HttpError, json } from '../http';
import { validateFileKey } from '../keys';
import { assertCanWrite, expiryFor, fileInfo, requireBodyLength, uploadMetadata } from './files';

/** R2 (like S3) numbers parts 1 to 10,000. */
export const MAX_PART_NUMBER = 10_000;

const CONTROL = /\p{Cc}/u;
const encoder = new TextEncoder();

function invalid(message: string): never {
	throw new HttpError('invalid_request', message);
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		invalid('Request body must be JSON');
	}
	if (typeof body !== 'object' || body === null || Array.isArray(body)) invalid('Request body must be a JSON object');
	return body as Record<string, unknown>;
}

/** Keys from JSON or the query string are already decoded, so they skip decodePath(). */
function keyFrom(value: unknown): string {
	if (typeof value !== 'string') invalid('key is required');
	return validateFileKey(value);
}

function uploadIdFrom(value: unknown): string {
	if (typeof value !== 'string' || value === '') invalid('uploadId is required');
	return value;
}

/** A part number from JSON (number) or the query string (digits). */
function partNumberFrom(value: unknown): number {
	const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
	if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > MAX_PART_NUMBER) {
		invalid(`partNumber must be a whole number from 1 to ${MAX_PART_NUMBER}`);
	}
	return n;
}

/** ttl in the create body may be a number or a string; parseTtl() does the real validation. */
function ttlFrom(value: unknown): string | null {
	if (value === undefined || value === null) return null;
	if (typeof value === 'number' || typeof value === 'string') return String(value);
	throw new HttpError('invalid_ttl', 'ttl must be a whole number of hours');
}

function contentTypeFrom(value: unknown): string | undefined {
	if (value === undefined || value === null || value === '') return undefined;
	if (typeof value !== 'string' || value.length > 255 || !/^[\x20-\x7e]+$/.test(value)) invalid('contentType is not a valid media type');
	return value;
}

function originalNameFrom(value: unknown): string | undefined {
	if (value === undefined || value === null || value === '') return undefined;
	if (typeof value !== 'string' || CONTROL.test(value) || !value.isWellFormed() || encoder.encode(value).byteLength > 1024) {
		invalid('originalName must be a file name of at most 1,024 bytes');
	}
	return value;
}

function partsFrom(value: unknown): R2UploadedPart[] {
	if (!Array.isArray(value) || value.length === 0 || value.length > MAX_PART_NUMBER) invalid('parts must be a non-empty array');
	const parts = value.map((p: unknown) => {
		if (typeof p !== 'object' || p === null) invalid('each part needs partNumber and etag');
		const { partNumber, etag } = p as Record<string, unknown>;
		if (typeof etag !== 'string' || etag === '') invalid('each part needs an etag');
		return { partNumber: partNumberFrom(partNumber), etag };
	});
	// R2 wants parts in ascending order, each once; the browser may finish them out of order.
	parts.sort((a, b) => a.partNumber - b.partNumber);
	if (parts.some((p, i) => i > 0 && p.partNumber === parts[i - 1].partNumber)) invalid('parts must not repeat a partNumber');
	return parts;
}

/** R2 signals a bad uploadId, wrong ETag or undersized part by throwing; those are client errors. */
async function r2<T>(op: () => Promise<T>): Promise<T> {
	try {
		return await op();
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		throw new HttpError('invalid_request', `Multipart upload rejected by storage: ${detail}`);
	}
}

/** POST /api/mpu/create — same key, TTL and 409 rules as a single PUT; the expiry clock starts now. */
export async function createUpload(c: ApiContext): Promise<Response> {
	const body = await readJson(c.request);
	const key = keyFrom(body.key);
	const expiresAt = expiryFor(c.env, ttlFrom(body.ttl), c.now);
	const overwrite = body.overwrite === true || body.overwrite === 1 || body.overwrite === '1';
	const contentType = contentTypeFrom(body.contentType);
	const originalName = originalNameFrom(body.originalName);

	await assertCanWrite(c.env, key, overwrite, c.now);

	const upload = await c.env.BUCKET.createMultipartUpload(key, uploadMetadata(c.request, key, contentType, expiresAt, originalName));
	return json({ key: upload.key, uploadId: upload.uploadId }, 201);
}

/** PUT /api/mpu/part?key=&uploadId=&partNumber= — body is the raw bytes of one part, streamed to R2. */
export async function uploadPart(c: ApiContext): Promise<Response> {
	const query = c.url.searchParams;
	const key = keyFrom(query.get('key'));
	const uploadId = uploadIdFrom(query.get('uploadId'));
	const partNumber = partNumberFrom(query.get('partNumber'));
	requireBodyLength(c.request);

	const body = c.request.body ?? new Uint8Array(0);
	const part = await r2(() => c.env.BUCKET.resumeMultipartUpload(key, uploadId).uploadPart(partNumber, body));
	return json({ partNumber: part.partNumber, etag: part.etag });
}

/** POST /api/mpu/complete — returns the finished file like a listing entry. */
export async function completeUpload(c: ApiContext): Promise<Response> {
	const body = await readJson(c.request);
	const key = keyFrom(body.key);
	const uploadId = uploadIdFrom(body.uploadId);
	const parts = partsFrom(body.parts);

	const obj = await r2(() => c.env.BUCKET.resumeMultipartUpload(key, uploadId).complete(parts));
	return json(fileInfo(obj), 201);
}

/** POST /api/mpu/abort — discard the upload and any parts already stored. */
export async function abortUpload(c: ApiContext): Promise<Response> {
	const body = await readJson(c.request);
	const key = keyFrom(body.key);
	const uploadId = uploadIdFrom(body.uploadId);

	await r2(() => c.env.BUCKET.resumeMultipartUpload(key, uploadId).abort());
	return new Response(null, { status: 204 });
}
