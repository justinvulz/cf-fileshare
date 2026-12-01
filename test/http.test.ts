import { afterEach, describe, expect, it, vi } from 'vitest';
import { error, ERROR_STATUS, HttpError, json, toErrorResponse } from '../src/http';

afterEach(() => {
	vi.restoreAllMocks();
});

describe('json', () => {
	it('serialises the body with a JSON content type', async () => {
		const res = json({ a: 1 }, 201, { 'X-Test': 'yes' });
		expect(res.status).toBe(201);
		expect(res.headers.get('Content-Type')).toBe('application/json; charset=utf-8');
		expect(res.headers.get('X-Test')).toBe('yes');
		expect(await res.json()).toEqual({ a: 1 });
	});

	it('defaults to 200', () => {
		expect(json(null).status).toBe(200);
	});
});

describe('error', () => {
	it.each(Object.entries(ERROR_STATUS))('%s → %i with the standard body', async (code, status) => {
		const res = error(code as keyof typeof ERROR_STATUS, 'human text');
		expect(res.status).toBe(status);
		expect(await res.json()).toEqual({ error: code, message: 'human text' });
	});
});

describe('toErrorResponse', () => {
	it('maps HttpError to its code and status', async () => {
		const res = toErrorResponse(new HttpError('exists', 'File already exists'));
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({ error: 'exists', message: 'File already exists' });
	});

	it('logs unknown errors and does not leak them', async () => {
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		const res = toErrorResponse(new Error('secret stack detail'));
		expect(res.status).toBe(500);
		const body = await res.text();
		expect(body).not.toContain('secret');
		expect(JSON.parse(body)).toEqual({ error: 'internal', message: 'Internal server error' });
		expect(log).toHaveBeenCalledOnce();
	});
});
