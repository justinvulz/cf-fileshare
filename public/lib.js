// @ts-check
// FileShare browser logic that does not touch the DOM: formatting, folder paths and uploads.
// Kept separate from app.js so the tests can run it against the real Worker.

const KiB = 1024;
const MiB = 1024 * KiB;
const GiB = 1024 * MiB;

/** Files below this size go up in one PUT; larger ones use multipart (SPEC section 8). */
export const SINGLE_PUT_LIMIT = 50 * MiB;
/** All parts are this size except the last (SPEC section 7). */
export const PART_SIZE = 20 * MiB;
export const MAX_FILE_SIZE = 5 * GiB;
export const PART_CONCURRENCY = 3;
/** Back-off before each retry of a failed part. */
export const RETRY_DELAYS = [1000, 2000, 4000];

/** The "Expires" dropdown (SPEC section 8). */
export const TTL_OPTIONS = [
	{ label: 'Never', ttl: null },
	{ label: '1 hour', ttl: 1 },
	{ label: '1 day', ttl: 24 },
	{ label: '7 days', ttl: 168 },
	{ label: '30 days', ttl: 720 },
];

export const TMP_PREFIX = 'tmp/';

// --- Formatting ---------------------------------------------------------------------------------

/** @param {number} bytes */
export function formatSize(bytes) {
	if (bytes < KiB) return `${bytes} B`;
	const units = ['KB', 'MB', 'GB', 'TB'];
	let value = bytes / KiB;
	let unit = 0;
	while (value >= KiB && unit < units.length - 1) {
		value /= KiB;
		unit++;
	}
	return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

/**
 * Relative expiry for the "Expires" column: "in 45 min", "in 5 h", "in 7 d", or "—" for never.
 * @param {number | null} expiresAt epoch ms
 * @param {number} now
 */
export function formatExpiry(expiresAt, now) {
	if (expiresAt === null) return '—';
	const ms = expiresAt - now;
	if (ms <= 0) return 'expired';
	const minutes = Math.ceil(ms / 60_000);
	if (minutes < 60) return `in ${minutes} min`;
	const hours = Math.round(ms / 3_600_000);
	if (hours < 48) return `in ${hours} h`;
	return `in ${Math.round(ms / 86_400_000)} d`;
}

// --- Paths --------------------------------------------------------------------------------------

/** Percent-encode each segment of a key, keeping the slashes: for /api/file/{key} and the URL hash. */
/** @param {string} key */
export function encodeKeyPath(key) {
	return key.split('/').map(encodeURIComponent).join('/');
}

/**
 * The folder shown for a URL hash: "#/projects/2026/" → "projects/2026/", "" or "#/" → "" (root).
 * @param {string} hash
 */
export function prefixFromHash(hash) {
	const raw = hash.replace(/^#\/?/, '');
	if (raw === '') return '';
	let path;
	try {
		path = decodeURIComponent(raw);
	} catch {
		return '';
	}
	return path.endsWith('/') ? path : `${path}/`;
}

/** @param {string} prefix */
export function hashForPrefix(prefix) {
	return `#/${encodeKeyPath(prefix)}`;
}

/**
 * Breadcrumb trail for a folder, starting at the root.
 * @param {string} prefix
 * @returns {{ name: string, prefix: string }[]}
 */
export function breadcrumbs(prefix) {
	const trail = [{ name: 'Home', prefix: '' }];
	let path = '';
	for (const segment of prefix.split('/').filter(Boolean)) {
		path += `${segment}/`;
		trail.push({ name: segment, prefix: path });
	}
	return trail;
}

/** @param {string} prefix */
export function isTemporary(prefix) {
	return prefix.startsWith(TMP_PREFIX);
}

// --- API transport ------------------------------------------------------------------------------

/**
 * One HTTP exchange. The browser implements it with XMLHttpRequest (for upload progress);
 * tests implement it with fetch against the Worker.
 * @typedef {{
 *   method: string,
 *   url: string,
 *   body?: Blob,
 *   json?: unknown,
 *   headers?: Record<string, string>,
 *   onProgress?: (loaded: number) => void,
 *   signal?: AbortSignal,
 * }} SendRequest
 * @typedef {{ status: number, data: any }} SendResult  status 0 = network error
 * @typedef {(req: SendRequest) => Promise<SendResult>} Send
 */

export class ApiError extends Error {
	/**
	 * @param {number} status
	 * @param {string} code
	 * @param {string} message
	 */
	constructor(status, code, message) {
		super(message);
		this.name = 'ApiError';
		this.status = status;
		this.code = code;
	}
}

/**
 * Send a request and return the JSON body, or throw ApiError with the API's message.
 * @param {Send} send
 * @param {SendRequest} req
 */
export async function call(send, req) {
	const { status, data } = await send(req);
	if (status >= 200 && status < 300) return data;
	if (status === 0) throw new ApiError(0, 'network', 'Network error: the server could not be reached.');
	const code = typeof data?.error === 'string' ? data.error : 'http_error';
	const message = typeof data?.message === 'string' ? data.message : `Request failed with status ${status}.`;
	throw new ApiError(status, code, message);
}

/** Network failures and server-side errors may succeed on retry; 4xx answers will not. */
/** @param {unknown} err */
function isRetryable(err) {
	return err instanceof ApiError && (err.status === 0 || err.status === 408 || err.status === 429 || err.status >= 500);
}

/**
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
export function sleep(ms, signal) {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason);
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener(
			'abort',
			() => {
				clearTimeout(timer);
				reject(signal.reason);
			},
			{ once: true },
		);
	});
}

// --- Uploads ------------------------------------------------------------------------------------

/**
 * @typedef {{
 *   blob: Blob,
 *   key: string,
 *   ttl: number | null,
 *   overwrite?: boolean,
 *   contentType?: string,
 *   originalName?: string,
 * }} UploadSpec
 * @typedef {{
 *   onProgress?: (loaded: number, total: number) => void,
 *   signal?: AbortSignal,
 *   sleep?: (ms: number, signal?: AbortSignal) => Promise<void>,
 *   partSize?: number,
 *   concurrency?: number,
 *   retryDelays?: number[],
 * }} UploadOptions
 */

/**
 * Upload one file, choosing a single PUT or multipart by size. Resolves to the API's file object.
 * A 409 rejects with ApiError status 409 before any bytes are sent; retry with overwrite: true.
 * @param {Send} send
 * @param {UploadSpec} spec
 * @param {UploadOptions} [options]
 */
export function uploadFile(send, spec, options = {}) {
	if (spec.blob.size > MAX_FILE_SIZE) {
		return Promise.reject(new ApiError(413, 'too_large', `"${spec.key.split('/').pop()}" is larger than 5 GB.`));
	}
	return spec.blob.size < SINGLE_PUT_LIMIT ? uploadSingle(send, spec, options) : uploadMultipart(send, spec, options);
}

/**
 * @param {Send} send
 * @param {UploadSpec} spec
 * @param {UploadOptions} [options]
 */
export function uploadSingle(send, { blob, key, ttl, overwrite, contentType }, { onProgress, signal } = {}) {
	const query = new URLSearchParams();
	if (ttl) query.set('ttl', String(ttl));
	if (overwrite) query.set('overwrite', '1');
	const qs = query.toString();
	return call(send, {
		method: 'PUT',
		url: `/api/file/${encodeKeyPath(key)}${qs ? `?${qs}` : ''}`,
		body: blob,
		headers: contentType ? { 'Content-Type': contentType } : {},
		onProgress: (loaded) => onProgress?.(loaded, blob.size),
		signal,
	});
}

/**
 * Byte ranges for each part: all `partSize` long except the last.
 * @param {number} size
 * @param {number} partSize
 */
export function planParts(size, partSize) {
	const parts = [];
	for (let start = 0, partNumber = 1; start < size || partNumber === 1; start += partSize, partNumber++) {
		parts.push({ partNumber, start, end: Math.min(start + partSize, size) });
	}
	return parts;
}

/**
 * Multipart upload (SPEC section 7): up to `concurrency` parts in flight, each retried with back-off.
 * On cancel or final failure the upload is aborted on the server, then the error is rethrown.
 * @param {Send} send
 * @param {UploadSpec} spec
 * @param {UploadOptions} [options]
 */
export async function uploadMultipart(send, spec, options = {}) {
	const { blob, key, ttl, overwrite, contentType, originalName } = spec;
	const {
		onProgress,
		signal,
		sleep: wait = sleep,
		partSize = PART_SIZE,
		concurrency = PART_CONCURRENCY,
		retryDelays = RETRY_DELAYS,
	} = options;

	const { uploadId } = await call(send, {
		method: 'POST',
		url: '/api/mpu/create',
		json: { key, ttl, overwrite: Boolean(overwrite), contentType: contentType || undefined, originalName },
		signal,
	});

	// One controller for this upload: the caller's cancel and our own failure both stop every part.
	const controller = new AbortController();
	const stop = () => controller.abort(signal?.reason);
	signal?.addEventListener('abort', stop, { once: true });
	if (signal?.aborted) stop();

	const parts = planParts(blob.size, partSize);
	const loaded = parts.map(() => 0);
	const report = () => onProgress?.(loaded.reduce((a, b) => a + b, 0), blob.size);

	try {
		/** @param {{ partNumber: number, start: number, end: number }} part @param {number} index */
		const sendPart = async (part, index) => {
			const query = new URLSearchParams({ key, uploadId, partNumber: String(part.partNumber) });
			for (let attempt = 0; ; attempt++) {
				controller.signal.throwIfAborted();
				loaded[index] = 0;
				try {
					/** @type {{ partNumber: number, etag: string }} */
					const result = await call(send, {
						method: 'PUT',
						url: `/api/mpu/part?${query}`,
						body: blob.slice(part.start, part.end),
						onProgress: (n) => {
							loaded[index] = n;
							report();
						},
						signal: controller.signal,
					});
					loaded[index] = part.end - part.start;
					report();
					return result;
				} catch (err) {
					if (attempt >= retryDelays.length || !isRetryable(err) || controller.signal.aborted) throw err;
					await wait(retryDelays[attempt], controller.signal);
				}
			}
		};

		const uploaded = await runPool(parts, concurrency, sendPart);
		controller.signal.throwIfAborted();
		return await call(send, { method: 'POST', url: '/api/mpu/complete', json: { key, uploadId, parts: uploaded }, signal: controller.signal });
	} catch (err) {
		stop();
		// Best effort; the 1-day lifecycle rule cleans up anything this misses.
		await call(send, { method: 'POST', url: '/api/mpu/abort', json: { key, uploadId } }).catch(() => {});
		throw err;
	} finally {
		signal?.removeEventListener('abort', stop);
	}
}

/**
 * Run `task` over `items` with at most `limit` running at once; results keep the input order.
 * The first failure rejects immediately; tasks already running are stopped by the caller's abort.
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<R>} task
 * @returns {Promise<R[]>}
 */
export async function runPool(items, limit, task) {
	/** @type {R[]} */
	const results = new Array(items.length);
	let next = 0;
	let failed = false;
	const lane = async () => {
		while (next < items.length && !failed) {
			const index = next++;
			try {
				results[index] = await task(items[index], index);
			} catch (err) {
				failed = true;
				throw err;
			}
		}
	};
	await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, lane));
	return results;
}

/**
 * Count everything inside a folder, for the delete confirmation. Walks the listing API level by
 * level and stops at `cap` so a huge tree can't stall the dialog.
 * @param {Send} send
 * @param {string} prefix
 * @param {number} [cap]
 * @returns {Promise<{ count: number, capped: boolean }>}
 */
export async function countFolder(send, prefix, cap = 5000) {
	let count = 0;
	const queue = [prefix];
	while (queue.length > 0) {
		const folder = /** @type {string} */ (queue.shift());
		let cursor = null;
		do {
			const query = new URLSearchParams({ prefix: folder });
			if (cursor) query.set('cursor', cursor);
			const page = await call(send, { method: 'GET', url: `/api/list?${query}` });
			count += page.files.length + page.folders.length;
			if (count >= cap) return { count: cap, capped: true };
			queue.push(...page.folders.map((/** @type {{ key: string }} */ f) => f.key));
			cursor = page.cursor;
		} while (cursor);
	}
	return { count, capped: false };
}
