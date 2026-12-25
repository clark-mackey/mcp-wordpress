# src/client/

## Purpose

The WordPress REST API client: authentication, request pipeline, and per-resource CRUD operations.

## Ownership

Owns `src/client/` including `operations/` (per-resource CRUD). Consumed by `src/tools/AGENTS.md`; depends on
`src/cache/AGENTS.md` (via `CachedWordPressClient`) and `src/config/AGENTS.md` (via `ServerConfiguration`).

## Local Contracts

**Composition, not inheritance**: `WordPressClient` (`api.ts:121`, `implements IWordPressClient`) builds seven operation
instances in its constructor (`api.ts:161`) — `PostsOperations`, `PagesOperations`, `MediaOperations`,
`UsersOperations`, `CommentsOperations`, `TaxonomiesOperations`, `SiteOperations` — passing itself in as a narrow
interface (e.g. `PostsClientBase` in `operations/posts.ts:11` exposes only `get/post/put/delete`). Public methods (e.g.
`getPosts()`, `api.ts:1023`) delegate to the matching operations instance. New resource operations should follow this
same narrow-interface pattern. `src/client/managers/` (a parallel, unwired client architecture) and `src/client/auth.ts`
(a second, unwired auth implementation) were both confirmed dead — no production path imported either — and deleted;
`api.ts` has always been the sole production client.

**Auth methods** (5, implemented directly in `api.ts`): App Passwords, JWT, Basic, API Key — all four configurable via
`.env`/`mcp-wordpress.config.json` (`ConfigurationSchema`'s `AuthMethodSchema`) — plus Cookie, which is implemented
(`api.ts:433`, `473`, `561`) but intentionally excluded from `AuthMethodSchema` and only constructible programmatically
(`{ method: "cookie", nonce }`), not via config. `authenticateWithBasic` (`api.ts:492`, covers both App Passwords and
Basic), `authenticateWithJWT` (`api.ts:519`, POSTs to `${baseUrl}/wp-json/jwt-auth/v1/token` with a timeout; normal
requests authenticate before sending unless a JWT token was supplied), API Key header
(`api.ts:427-431`, `X-API-Key`, no handshake).

**URL validation (SSRF/HTTPS)**: `validateAndSanitizeUrl` (constructor + any `request()` call whose endpoint has an
`http:`/`https:` scheme, any case — `isAbsoluteHttpUrl`) requires `https:` and rejects
private/loopback/link-local/metadata hostnames via the shared `isDisallowedHostname` helper
(`src/utils/validation/network.ts`) — same policy as `ConfigurationSchema`'s `UrlSchema` (`src/config/AGENTS.md`).
Escape hatches: `ALLOW_INSECURE_HTTP=true`, `ALLOW_PRIVATE_URLS=true`. Don't add a second hostname/protocol check here —
extend the shared helper instead.

**Absolute endpoints stay on the site** (`validateSiteUrl`): `requestRaw()` attaches the site's auth header to every
request, so an absolute endpoint (`isAbsoluteHttpUrl`, scheme matched case-insensitively) must, after
`validateAndSanitizeUrl`, have exactly the configured site's origin (protocol, host, port — `www.` vs bare host and
`http:` vs `https:` differ). Anything else throws `WordPressAPIError` before `fetch` runs or `stats.totalRequests`
counts it. `CachedWordPressClient.buildRequestUrl()` runs the same check before the cache lookup, because cache keys
drop the host and a hit never reaches `requestRaw()`. Callers that need a non-`wp/v2` namespace build the URL from
`client.getSiteUrl()` (e.g. `${client.getSiteUrl()}/wp-json/<ns>/...`), never from tool input or a URL WordPress
returned. Absolute endpoints keep their query string (re-appended after `validateAndSanitizeUrl`, which keeps only
origin + path) but lose any fragment. Relative endpoints are unchanged: leading slashes are stripped and the path is
appended to `${baseUrl}/wp-json/wp/v2/`.

**Request pipeline**: tool → `WordPressClient` public method → `operations/*.ts` → `request()` (`api.ts:568`) →
`requestRaw()` (`api.ts:601`) — builds URL/auth headers, applies `rateLimit()` (`api.ts:444`), retries GETs always and
mutating requests only when `idempotent:true` (linear backoff, `api.ts:728`), retries only on 5xx/network errors
(`shouldRetryError`, `api.ts:793`), and falls back to `index.php?rest_route=` on pretty-permalink 404s
(`tryIndexPhpFallback`, `api.ts:897`). Throws `WordPressAPIError` / `AuthenticationError` / `RateLimitError`
(`src/types/client.ts:285/299/307`) — when retries are exhausted, the terminal error re-throws the original typed
instance (preserving `statusCode`/`code`/`data`) rather than wrapping it in a new statusless `WordPressAPIError`; only a
genuinely untyped error (e.g. a raw network `Error`) gets wrapped, with the code from `error.cause` (e.g.
`ECONNREFUSED`) added. A non-JSON error body is cut to 500 characters. `src/tools/*.ts` handlers must use
`preserveToolError()` (`src/utils/error.ts`) when rewrapping a caught client error with an operation-specific message,
for the same reason — a plain `throw new Error(...)` silently discards this metadata.

**Non-JSON success answers**: a write (any method but GET) answered with 2xx and a non-JSON body throws
`WordPressAPIError` with code `INVALID_JSON_RESPONSE`, because its outcome is unknown; `CachedWordPressClient` still
invalidates the cache for it. The message quotes the start of the answer, except for `application-passwords` (it would
contain the new password), so classify errors by `code`/`statusCode`, never by searching the message. An empty body is a
valid answer (`null`). A GET returns the text, except `users/me`, which throws. The `index.php` fallback follows the
same rule for writes, and a write whose fallback request fails reports that failure, not the original 404.

**Redirects** (`fetchWithSafeRedirects`, also used by the `index.php` fallback): requests with a credential in a custom
header, and every write, use `redirect: "manual"` and throw `REDIRECT_BLOCKED` (fetch would turn a write into a GET on
303, and a POST also on 301/302). The one exception is a write without such a header, which follows up to five
same-origin hops that keep its method: 307/308, plus 301/302 for PUT, PATCH and DELETE. If the fallback is refused this
way, a 404 with a WordPress error code from the first request wins.

**Subclasses**: `CachedWordPressClient` (transparent GET caching + write-invalidation via `src/cache/`; except
`GET users/me`, which `request()` always sends to WordPress because the auth tools use it to check that the login still
works, and any GET with `context=edit`, because its body is written back and an old copy would undo newer edits;
`getCurrentUser()` must go through `this.request()`, not `super`, or the performance monitor misses it),
`SEOWordPressClient` (Yoast/RankMath/SEOPress metadata; Yoast's `yoast_head_json` sits beside `meta` in the REST
response, so read content through `metaOf()`), `MockWordPressClient` (tests/CI, no live WP backend).

**Cached client rules**: writes invalidate in a `finally`, so a write that throws (WordPress may have saved it before a
timeout) still clears the cache. This covers `request()` and `requestWithMetadata()`, with relative endpoints or full
`/wp-json/wp/v2/` URLs; plugin routes outside `/wp/v2` have no invalidation rules, so read them back with
`requestWithMetadata()`. Array values in `options.params` go out as one comma-separated value, because PHP keeps only
the last repeated key; keys that end in `[]` are repeated instead.

## Work Guidance

New auth methods or request-pipeline changes go in `api.ts`, matching existing method signatures.

## Verification

```bash
npm run build && npx vitest run tests/client/
```

## Child DOX Index

None.
