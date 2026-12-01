# Decisions

Choices made where SPEC.md was silent or out of date, newest milestone last.

## Owner action required

- **Custom domain.** `wrangler.jsonc` routes to the placeholder `files.example.com`. Change it to your real hostname before `npx wrangler deploy`.

## Milestone 1 — Scaffold

- **Repo root is the project root.** The spec's `fileshare/` folder is this repository itself; `npm create cloudflare` was run in a scratch directory and its output copied in, because C3 refuses a non-empty directory.
- **C3 options.** `--type=hello-world --lang=ts --no-git --no-deploy --no-agents`. The generated `wrangler.jsonc` (observability, source-map upload) was replaced with the spec's config verbatim.
- **Test package renamed.** `@cloudflare/vitest-pool-workers` is deprecated ("renamed to `@cloudflare/vitest-plugin`"). We use `@cloudflare/vitest-plugin` 1.x with Vitest 5, as C3 now generates. It is configured as a Vite plugin (`cloudflareTest()` in `vitest.config.mts`) that reads `wrangler.jsonc`.
- **`npm test` runs once.** `test` is `vitest run`, so it exits for the milestone gate; `test:watch` keeps watch mode.
- **Type-checking tests.** The root `tsconfig.json` (what `npx tsc --noEmit` checks) excludes `test/`, as C3 generates it. `npm run typecheck` checks both `src/` and `test/`.
- **Placeholder `public/index.html`.** Wrangler refuses to start if the `assets.directory` does not exist, so a stub page stands in until milestone 5.
- **Static assets in tests.** `SELF.fetch` in the Vitest pool reaches the Worker directly, not the assets layer, so asset serving is checked with `wrangler dev`, not unit tests.
- **Error helpers.** Each error code maps to exactly one status (SPEC section 5), so `error(code, message)` derives the status. Handlers throw `HttpError`; the router converts it. Unknown errors are logged with `console.error` and returned as a generic 500 `internal`.

### Key validation (`src/keys.ts`)

- **Decode once, only for URL paths.** `decodePath()` is applied to keys taken from the request path (`/api/file/{key}`). Keys from query strings (`?prefix=`, `?key=`) and JSON bodies are already decoded by `URLSearchParams`/`JSON.parse` and are not decoded again, so a file named `100%.txt` works everywhere. Malformed percent-encoding is `invalid_path`.
- **Check order.** Strip one leading `/`, then check: non-empty, well-formed Unicode, ≤ 1,024 UTF-8 bytes, no `\`, no control characters, trailing-slash rule, no empty / `.` / `..` segments, not under `.sys/`.
- **"Control character"** means Unicode category Cc: U+0000–U+001F and U+007F–U+009F.
- **Ill-formed Unicode** (lone surrogates, possible from JSON bodies) is rejected as `invalid_path`; R2 keys must be valid UTF-8.
- **`.sys` reservation** follows the spec literally: anything starting with `.sys/` is rejected. A file named exactly `.sys` at the root is allowed (it is a different key and is not hidden).
- **Root.** `validatePrefix("")` accepts the root for listing; `validateFolderKey("")` rejects it, which gives folder create/delete their 400 on the root.
- **Test isolation.** Unlike the old pool, `@cloudflare/vitest-plugin` keeps R2 data between tests. `test/setup.ts` empties the bucket after each test. (`reset()` from `cloudflare:test` also works but floods stderr with Durable Object teardown logs.)

## Milestone 2 — Core API

- **Router.** `matchRoute()` maps the path to one of `list | whoami | file | folder`; a `switch` on `"<METHOD> <route>"` dispatches. A known route with the wrong method is 405 with an `Allow` header; an unknown path is 404 `not_found`.
- **Cross-site check comes first**, before routing, for every `PUT`/`POST`/`DELETE`. Following the spec literally, any `Sec-Fetch-Site` value other than `same-origin` (including `same-site` and `none`) is refused. Requests without the header (curl, scripts) are allowed.
- **TTL is milestone 3.** In this milestone `PUT` ignores `?ttl=`; files never expire yet.
- **Names.** `name` in listings and the `Content-Disposition` filename are the key's last segment. A single `PUT` has no other source for the browser's file name, so `originalName` is also stored as the key's last segment.
- **`uploaded`** is an ISO 8601 string.
- **`uploadedBy`** reads `unknown` for objects that have no such metadata (e.g. written outside the API).
- **Sorting** uses `Intl.Collator('en', { sensitivity: 'base' })` with a case-sensitive tie-break. Sorting is per page: with more than one page (over ~1,000 entries) each page is sorted on its own.
- **PUT needs `Content-Length`.** R2 rejects bodies of unknown length, so a chunked `PUT` with no `Content-Length` is 400 `invalid_request`. The 413 limit is 100 MiB (104,857,600 bytes).
- **Overwrite check is head-then-put.** Two simultaneous uploads to the same new key can both succeed (the last one wins). That is acceptable for a private share.
- **Ranges.** `range` and `onlyIf` are passed to R2 as request headers, per the spec. R2 serves one satisfiable range and otherwise returns the whole object, so the response is 206 only when R2 returned part of the object. A range that covers the whole file (`bytes=0-`) gets 200. Local R2 does not reject unsatisfiable ranges; if production R2 throws a range error, the Worker answers 416 (this path is not covered by tests).
- **Failed preconditions.** 304 for `If-None-Match` / `If-Modified-Since`. 412 (empty body) if the request carried `If-Match` or `If-Unmodified-Since`, since a 304 would be wrong there. 412 and 416 are outside the spec's error table and have no JSON body.
- **HEAD** uses `BUCKET.head()` and ignores `Range` and conditional headers; it always answers 200 or 404.
- **Inline allow-list** compares the media type without parameters, case-insensitively (`Text/Plain; charset=utf-8` counts as `text/plain`).
- **Folder create is idempotent**: 201 with `{ key, name }` even if the folder exists or has contents.
- **Folder delete count** includes folder marker objects (`{ deleted }` is the number of R2 objects removed).

## Milestone 3 — Expiry

- **`lifecycle.json` is the spec's JSON, unchanged.** Checked against Wrangler 4.170: `lifecycle set --file` passes `rules` straight to the API. Its own `lifecycle add` builds the same field names (`deleteObjectsTransition` / `abortMultipartUploadsTransition`, `condition: { type: "Age", maxAge: <seconds> }`). Not applied: that needs the owner's account.
- **Injected clock.** `src/index.ts` exports `handle(request, env, exec, now = Date.now())`; `fetch` calls it. Handlers receive an `ApiContext` holding `now`, read once per request. Tests call `handle()` with a chosen `now`; `cleanup(env, now)` works the same way.
- **`ttl` parsing.** Digits only, so `+1`, `1e2`, ` 1` and `0x10` are `invalid_ttl`. Absent, empty (`?ttl=`) and `0` all mean "never". `MAX_TTL_HOURS` falls back to 720 if it is missing or not a positive integer.
- **Malformed `expiresAt`** metadata (not a number) is treated as "never expires", so a bad value can't make a file vanish.
- **Expired files on GET and HEAD** answer 410 and are deleted via `waitUntil`. HEAD does this too, so it matches GET. The 410 check runs before Range/conditional handling, so an expired file never answers 206/304/412.
- **Cleanup options.** `cleanup(env, now, { maxPages = 20, pageSize = 1000 })`: the optional third argument lets tests use small pages. The cron always uses the defaults.
- **Stale cleanup cursor.** If R2 rejects the saved cursor, cleanup logs it and restarts from the beginning within the same run, instead of failing every hour.
- **Cursor object.** It is written only when a run stops early, and deleted only when a run finishes after having started from a saved cursor. It has no `expiresAt`, so cleanup never deletes it as expired.
- **Background-delete race.** Between a GET seeing an expired file and its `waitUntil` delete, a new upload to the same key could be deleted. The window is a few milliseconds and R2 has no conditional delete; accepted.

## Milestone 4 — Multipart

- **Status codes.** `create` → 201 `{ key, uploadId }`, `part` → 200 `{ partNumber, etag }`, `complete` → 201 with the file object (same as a single `PUT`), `abort` → 204.
- **Request fields.** `key` in JSON or the query string is already decoded and goes straight to `validateFileKey`. A missing or non-string `key` is `invalid_request`; a malformed one is `invalid_path`. `ttl` may be a number or a string (`24` or `"24"`), and `null`, `0` and `""` mean never; it then goes through the same `parseTtl` as `PUT`. `overwrite` accepts `true`, `1` or `"1"`.
- **`contentType` / `originalName`.** Optional. `contentType` must be printable ASCII, at most 255 characters, otherwise `invalid_request` (a bad value could otherwise break the stored header). `originalName` defaults to the key's last segment; it must be at most 1,024 bytes with no control characters.
- **Part bodies** follow the single-`PUT` rules: `Content-Length` is required and over 100 MiB is 413. The part streams straight to R2.
- **`partNumber`** must be a whole number from 1 to 10,000, as digits in the query string or a JSON number in `complete`. `complete` sorts parts by number, since R2 needs ascending order and parallel uploads finish out of order, and rejects a repeated part number.
- **R2 errors** from `uploadPart`/`complete`/`abort` (unknown `uploadId`, wrong ETag, a non-final part under 5 MiB) become 400 `invalid_request`. The message includes R2's text, which is useful when debugging the UI and contains no stack trace.
- **409 is checked only at `create`**, as the spec says. A file written to the same key while a multipart upload is in flight is replaced when it completes.
