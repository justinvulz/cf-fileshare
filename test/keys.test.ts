import { describe, expect, it } from 'vitest';
import { HttpError } from '../src/http';
import { decodePath, MAX_KEY_BYTES, validateFileKey, validateFolderKey, validatePrefix } from '../src/keys';

function rejects(fn: () => unknown): HttpError {
	try {
		fn();
	} catch (err) {
		expect(err).toBeInstanceOf(HttpError);
		expect((err as HttpError).code).toBe('invalid_path');
		expect((err as HttpError).status).toBe(400);
		return err as HttpError;
	}
	throw new Error('expected invalid_path');
}

describe('validateFileKey', () => {
	it.each([
		['report.pdf', 'report.pdf'],
		['projects/2026/report.pdf', 'projects/2026/report.pdf'],
		['/projects/2026/report.pdf', 'projects/2026/report.pdf'],
		['tmp/scratch.txt', 'tmp/scratch.txt'],
		['.hidden', '.hidden'],
		['a/...', 'a/...'],
		['name with spaces & symbols (1).txt', 'name with spaces & symbols (1).txt'],
		['100%.txt', '100%.txt'],
	])('accepts %j', (input, expected) => {
		expect(validateFileKey(input)).toBe(expected);
	});

	it.each([['資料/報告 2026.pdf'], ['Ünïcödé/naïve café.txt'], ['фото/🐱 cat.jpg'], ['עברית/ملف.txt']])(
		'accepts Unicode name %j',
		(input) => {
			expect(validateFileKey(input)).toBe(input);
		},
	);

	it('strips only one leading slash', () => {
		rejects(() => validateFileKey('//a.txt'));
	});

	it.each([[''], ['/']])('rejects empty path %j', (input) => {
		rejects(() => validateFileKey(input));
	});

	it.each([['..'], ['../etc/passwd'], ['a/../b'], ['a/..'], ['.'], ['./a'], ['a/./b']])('rejects dot segment in %j', (input) => {
		rejects(() => validateFileKey(input));
	});

	it.each([['a//b'], ['a///b.txt']])('rejects empty segment in %j', (input) => {
		rejects(() => validateFileKey(input));
	});

	it.each([['a\\b'], ['..\\evil'], ['\\']])('rejects backslash in %j', (input) => {
		rejects(() => validateFileKey(input));
	});

	it.each([['a\0b'], ['a\nb'], ['a\rb'], ['a\tb'], ['a\x1fb'], ['a\x7fb'], ['a\u0085b']])('rejects control character in %j', (input) => {
		rejects(() => validateFileKey(input));
	});

	it('rejects ill-formed Unicode', () => {
		rejects(() => validateFileKey('a\uD800b'));
	});

	it('rejects a trailing slash', () => {
		rejects(() => validateFileKey('projects/2026/'));
	});

	it.each([['.sys/cleanup-cursor'], ['/.sys/x'], ['.sys/a/b']])('rejects reserved path %j', (input) => {
		rejects(() => validateFileKey(input));
	});

	it('measures length in UTF-8 bytes', () => {
		expect(validateFileKey('a'.repeat(MAX_KEY_BYTES))).toHaveLength(MAX_KEY_BYTES);
		expect(validateFileKey('/' + 'a'.repeat(MAX_KEY_BYTES))).toHaveLength(MAX_KEY_BYTES);
		rejects(() => validateFileKey('a'.repeat(MAX_KEY_BYTES + 1)));
		// 342 × 3-byte character = 1,026 bytes but only 342 UTF-16 code units
		rejects(() => validateFileKey('日'.repeat(342)));
		expect(validateFileKey('日'.repeat(341))).toHaveLength(341);
	});
});

describe('validateFolderKey', () => {
	it.each([
		['projects/', 'projects/'],
		['projects/2026/', 'projects/2026/'],
		['/projects/2026/', 'projects/2026/'],
		['tmp/', 'tmp/'],
		['写真/2026/', '写真/2026/'],
	])('accepts %j', (input, expected) => {
		expect(validateFolderKey(input)).toBe(expected);
	});

	it.each([[''], ['/'], ['projects'], ['a//'], ['a//b/'], ['../'], ['a/../'], ['a/./'], ['.sys/'], ['.sys/x/'], ['a\\b/']])(
		'rejects %j',
		(input) => {
			rejects(() => validateFolderKey(input));
		},
	);
});

describe('validatePrefix', () => {
	it('accepts the root', () => {
		expect(validatePrefix('')).toBe('');
	});

	it('accepts a folder key', () => {
		expect(validatePrefix('projects/2026/')).toBe('projects/2026/');
	});

	it.each([['/'], ['projects'], ['.sys/'], ['../']])('rejects %j', (input) => {
		rejects(() => validatePrefix(input));
	});
});

describe('decodePath', () => {
	it('decodes percent-encoding exactly once', () => {
		expect(decodePath('projects/2026/report%20final.pdf')).toBe('projects/2026/report final.pdf');
		expect(decodePath('%E8%B3%87%E6%96%99/a.txt')).toBe('資料/a.txt');
		expect(decodePath('100%2525.txt')).toBe('100%25.txt');
	});

	it('exposes encoded attacks to validation', () => {
		rejects(() => validateFileKey(decodePath('a/%2E%2E/b')));
		rejects(() => validateFileKey(decodePath('a%2F%2Fb')));
		rejects(() => validateFileKey(decodePath('a%5Cb')));
		rejects(() => validateFileKey(decodePath('a%00b')));
		rejects(() => validateFileKey(decodePath('%2Esys/x')));
	});

	it.each([['%'], ['%zz'], ['%E8%B3']])('rejects malformed encoding %j', (input) => {
		rejects(() => decodePath(input));
	});
});
