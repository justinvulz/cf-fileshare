/** Error codes from SPEC section 5; each maps to exactly one HTTP status. */
export const ERROR_STATUS = {
	invalid_path: 400,
	invalid_ttl: 400,
	invalid_request: 400,
	forbidden: 403,
	not_found: 404,
	method_not_allowed: 405,
	exists: 409,
	expired: 410,
	too_large: 413,
	internal: 500,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

export interface ErrorBody {
	error: ErrorCode;
	message: string;
}

/** Thrown anywhere in a request handler; the router turns it into an error() response. */
export class HttpError extends Error {
	constructor(
		readonly code: ErrorCode,
		message: string,
	) {
		super(message);
		this.name = 'HttpError';
	}

	get status(): number {
		return ERROR_STATUS[this.code];
	}
}

/** Everything a route handler needs. `now` comes from Date.now() once per request; tests inject it. */
export interface ApiContext {
	request: Request;
	env: Env;
	exec: ExecutionContext;
	url: URL;
	now: number;
}

/** Set by Cloudflare Access on every request it lets through. */
export const ACCESS_EMAIL_HEADER = 'Cf-Access-Authenticated-User-Email';

export function userEmail(request: Request): string | null {
	return request.headers.get(ACCESS_EMAIL_HEADER) || null;
}

export function json(body: unknown, status = 200, headers?: HeadersInit): Response {
	const h = new Headers(headers);
	h.set('Content-Type', 'application/json; charset=utf-8');
	return new Response(JSON.stringify(body), { status, headers: h });
}

export function error(code: ErrorCode, message: string, headers?: HeadersInit): Response {
	const body: ErrorBody = { error: code, message };
	return json(body, ERROR_STATUS[code], headers);
}

/** Map anything thrown by a handler to a response; unknown errors are logged and never leaked. */
export function toErrorResponse(err: unknown): Response {
	if (err instanceof HttpError) return error(err.code, err.message);
	console.error(err);
	return error('internal', 'Internal server error');
}
