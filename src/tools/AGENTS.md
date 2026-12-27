# src/tools/

## Purpose

The 90 MCP tools the server exposes, grouped by WordPress resource.

## Ownership

Owns `src/tools/` including `posts/`, `performance/`, `seopress/`, `redirection/`, and `seo/` (with `analyzers/`,
`auditors/`, `generators/`, `optimizers/`, `providers/`, `validators/`). Does not own the WordPress client
(`src/client/AGENTS.md`) or input sanitization internals (`src/security/AGENTS.md`) that tools call into.

## Local Contracts

**Tool anatomy**: a tool is a plain object `{ name, description, inputSchema }` matching `MCPTool`
(`src/types/mcp.ts:33-37`) with hand-written JSON-Schema `inputSchema`, paired with an `async handler(client, params)`
function. Zod is applied centrally at registration time (`src/server/ToolRegistry.ts`), not at the definition site —
don't add per-tool Zod schemas.

**Taxonomy deletes are permanent**: `wp_delete_category` and `wp_delete_tag` must pass `force=true` to the client.
WordPress terms have no trash, so the client's default `force=false` is always rejected; there is deliberately no
`force` input. Keep the tool descriptions saying "Permanently deletes".

**Post trash and dates**: a delete without `force` is answered with the trashed post (`status: "trash"`, no `deleted`
key), which is success. A post `date` without a UTC offset is the site's local time and is sent to WordPress as written
(missing time or seconds filled in), never converted through this machine's timezone; one with an offset is sent as UTC.
Any other date without an offset (`2026-01-15 9:00`, `January 15, 2026`) is rejected. A delete answered with an empty
body (`null`) is also success.

**Registration contract**: each exported class (`src/tools/index.ts`) must implement
`getTools(): { name, description, inputSchema, handler }[]`. `ToolRegistry.registerAllTools()` instantiates every class
(some, like `CacheTools`/`PerformanceTools`, take the `wordpressClients` map in their constructor), converts each
`inputSchema` to a strict Zod object at runtime (an undeclared argument fails the call with the accepted names, never a
silent drop; the cached tools/list schema says `additionalProperties: false`), auto-injects a `site` parameter
(advertised as required with multiple sites and no default, but optional in the Zod schema so a call without it gets the
list of configured sites), and wraps handlers in try/catch for auth-error/`EnhancedError` handling. A new tool must
satisfy this contract to be picked up.

**File pattern**: multiple tools per file, grouped by resource — not file-per-tool. Newer/larger categories (`posts/`,
`seo/`, `performance/`, `seopress/`, `redirection/`) split into `*ToolDefinitions.ts` (schemas) + `*Handlers.ts`
(logic) + `index.ts` (class wiring); older categories (`pages.ts`, `users.ts`, `comments.ts`, `taxonomies.ts`,
`cache.ts`, `site.ts`, `auth.ts`) are single files. `posts.ts` and `performance.ts` are `@deprecated` re-export shims —
edit the subdirectory versions, not the shims.

**Category map** (90 tools / 17 categories — verified against source):

| Category    | File(s)                                     | Count |
| ----------- | ------------------------------------------- | ----- |
| Posts       | `posts/PostToolDefinitions.ts`              | 6     |
| Pages       | `pages.ts`                                  | 6     |
| Media       | `media.ts`                                  | 5     |
| Users       | `users.ts`                                  | 6     |
| Comments    | `comments.ts`                               | 7     |
| Taxonomies  | `taxonomies.ts`                             | 10    |
| Site        | `site.ts` (settings/search)                 | 3     |
| Auth        | `auth.ts` (3) + `site.ts` app-passwords (3) | 6     |
| Cache       | `cache.ts`                                  | 4     |
| Performance | `performance/PerformanceTools.ts`           | 6     |
| SEO         | `seo/SEOToolDefinitions.ts`                 | 11    |
| SEOPress    | `seopress/SEOPressToolDefinitions.ts`       | 10    |
| Redirection | `redirection/RedirectionToolDefinitions.ts` | 6     |
| Revisions   | `revisions.ts` (restore only)               | 1     |
| System      | `version.ts` (wrapped by `system.ts`)       | 1     |
| ContentEdit | `contentEdit.ts`                            | 1     |
| RestRead    | `restRead.ts`                               | 1     |

**SEO engines** (`seo/`) — each subdirectory is one engine-per-concern, orchestrated by `seo/SEOTools.ts`:
`analyzers/ContentAnalyzer.ts` (readability/keyword scoring), `auditors/SiteAuditor.ts` (site-wide audit),
`generators/MetaGenerator.ts` + `SchemaGenerator.ts` (meta tags, JSON-LD), `optimizers/InternalLinkingSuggester.ts`,
`providers/SearchConsoleProvider.ts` (Google Search Console). `validators/` is currently empty (reserved).

**Plugin REST routes**: tools for a plugin's own REST namespace (e.g. `seopress/` → `/seopress/v1`) pass an absolute URL
built with `pluginRestUrl()` (`src/tools/pluginRest.ts`), because relative endpoints are prefixed with `/wp-json/wp/v2`.
Writes are verified by reading back through `client.requestWithMetadata()`, which bypasses the GET cache, and a mismatch
is a tool error — these plugin routes report success even when they store nothing or a sanitized value. Some page caches
(LiteSpeed Cache) store plugin REST responses to Application Password requests as anonymous, so reads send `NO_CACHE`
headers, `readFresh()` (or `uncachedUrl()` when the response headers are needed) adds a unique `_nocache` query value to
each URL, and a response with a cache-hit header (`x-litespeed-cache`, `x-cache`, `cf-cache-status`) is an error, never
data (`assertNotPageCached`). Absolute URLs keep their query string. Only a 403 is explained as a role or plugin
permission problem; a 401, or a 403 with code `rest_not_logged_in`, is a refused login and passes through
`preserveToolError()`.

**SEOPress** (`seopress/`): per-item tools use the `/seopress/v1/posts/{id}/*` field routes (they work on SEOPress
releases that do not expose its meta in `/wp/v2`); robots/redirect checkboxes read back as `"yes"`/`true`, and fields
SEOPress global settings force (`can_modify: false`) are refused before writing. `/options/{section}-settings` POST
replaces the whole option, so `wp_seopress_update_settings` reads, deep-merges, then writes, one update per site and
section at a time (overlapping ones would erase each other). Sections holding credentials (indexing, license, analytics,
Pro) and the `/tools` export/import/reset routes are never called.

**Redirection** (`redirection/`): only the `/redirection/v1` redirect, bulk enable/disable, and group routes are called
— the log, 404, settings, plugin, import, and export routes hold visitor IPs or the log feed token, and redirects are
disabled, never deleted. Create and update rebuild the whole redirect, so update sends every field of the current one;
only plain URL redirects (match `url`, action `url`) are written. Writes refuse a source another redirect handles
(case-insensitive, trailing slash ignored) and loops, then read the redirect back by ID (a title matches as sent, or
once the stored HTML entities are decoded). The create route answers with a list page, so the new redirect is the one
whose ID exceeds the newest ID, read before the conflict check; when several do (another redirect was added in between),
it is the only one stored exactly as requested, and the conflict check is repeated. `wp_redirection_check_redirect` uses
global `fetch` without credentials (`redirect: "manual"`), never the client.

**Rendered fields are HTML**: WordPress returns `title.rendered`, `excerpt.rendered` and `caption.rendered`
entity-encoded (`Q&#038;A`); excerpts and captions come wrapped in `<p>`, titles can contain inline markup. The post,
page and media tools print them through `displayTitle()` / `htmlToPlainText()` (`src/utils/htmlText.ts`); do the same in
any new text output. The SEO engines (`seo/`) still pass `title.rendered` through unchanged in their structured results.

**Partial reads and edits** (token cost): `wp_get_page` / `wp_get_post` take `find` (exact, case-sensitive matches with
200 characters of context) and `max_chars`; either implies `include_content`. `contentView()` in `format.ts` is the one
implementation. `wp_edit_content` (`contentEdit.ts`) reads its baseline with `readFresh()` (never the client cache: the
whole body is written back, so a stale copy would undo newer edits) and applies exact `old_string`/`new_string`
replacements to the raw body: each must match once unless `replace_all`, every edit is checked before anything is
written (all or nothing), the saved body passes the same `assertSafeUpdate()` check as `wp_update_page`
(`old_string`/`new_string` are in `WORDPRESS_CONTENT_PARAM_NAMES`, so JSON-LD fragments are allowed), `new_string` is
inserted literally (no `$` patterns), and a saved body that differs from what was sent is reported, not hidden. It edits
`post_content` only.

**Scripts already on a page** (`contentGuard.ts`): `assertSafeUpdate()` is the one check for content that replaces
stored content (`wp_update_page`, `wp_update_post`, `wp_edit_content`, `wp_restore_revision`). Content that is safe by
itself passes without a read. Otherwise its script blocks must equal the stored ones, byte for byte and in the same
order (`isSafeContentUpdate()`), and the account needs `unfiltered_html`, because WordPress deletes scripts on save
without it. The update tools mark `content` with `checkedByHandler`, so `ToolRegistry` leaves it to the handler: a tool
with that mark MUST call `assertSafeUpdate()`. Creating content never allows a script.

**Generic REST read** (`restRead.ts`): `wp_rest_get` is GET-only and limited to `/wp/v2` routes matching `[a-z0-9_-/]`;
`users`, `settings`, `application-passwords`, `plugins`, `themes` and `comments` are refused (dedicated tools, account
data, or commenter emails/IPs in edit context). Plugin namespaces stay closed until each gets the route review
`seopress/` and `redirection/` had. `fields` becomes `_fields`; query values must be scalars and keys starting with `_`
or named `rest_route` are refused (WordPress honors `_method` on a GET and lets `rest_route` override the path; `_embed`
pulls in users); output is compact JSON cut at `max_chars`.

**Pagination contract**: list tools accept `page` and `per_page` (max 100) in their `inputSchema` — a property missing
from the schema is rejected by the argument validator, so it never reaches the handler. Handlers forward them to
WordPress, which defaults to 10 per page, and end a full page with a next-page note (`pageHint()` in `params.ts`;
`postsPaginationNote()` for posts), including the >50-post and >30-user streaming paths. `wp_search_site` has no paging
inputs, so its note asks for a narrower search instead. The note is the only signal that more results exist because the
X-WP-Total header is not exposed to tools; never label a page's size as a site total.

**Schema and descriptions are the contract**: where a tool checks required parameters in code (the SEO tools'
`validateRequired()`), the list must not be stricter than its `inputSchema.required`, and a default named in a property
description ("default: full") must be the one the code applies, and a documented parameter must change the result —
remove one the code ignores rather than keep it. SEO results are cached under `seoResultKey()` keys with
`SEOCacheManager.ttlFor()` TTLs (seconds); a post-based tool fetches the post before the cache lookup, because the
post's last modification is part of the key; the schema key also holds the site name and description (contract:
`src/cache/AGENTS.md`).

**SEO data is never made up**: `wp_seo_generate_schema` leaves out values it does not know (author, rating, event date),
takes the site name and URL from the site (the host name only if the login may not read the settings), and merges
`customData` last. A Search Console API error fails the call; only an answer without rows means "no position".
`wp_seo_get_live_data` returns the one item `postId` names, post or page.

**Shared imports**: `@/client/api.js` (`WordPressClient`), `@/utils/error.js`, `@/types/wordpress.js`,
`@/utils/validation/security.js` (`sanitizeHtml`), `@/utils/htmlText.js` (`displayTitle`, `htmlToPlainText`),
`src/tools/params.ts` (`toolParams<T>`, `parseId`, `parseIdAndForce`).

**Auth tool isolation**: `wp_switch_auth_method` must never mutate the shared per-site `WordPressClient` instance stored
by the server for later tool invocations. When validating alternate credentials, verify them with an isolated throwaway
client and leave the shared client/config/cache untouched.

**Auth checks are live**: `wp_test_auth` and `wp_get_auth_status` read `users/me` once through
`client.requestWithMetadata()`, which bypasses the GET cache. Don't use `ping()` or `getCurrentUser()` there: cached
answers report a revoked login as working, and a second request can use up the 10-second limit.

**Performance and cache output** (`performance/`, `cache.ts`): scope labels, hit-rate formatting, history windows and
alert-number rounding are contracts in `src/performance/AGENTS.md` — read it before editing these files.

## Work Guidance

Adding a `wp_*` tool: define it alongside its category's existing tools, register a handler, and ensure the class's
`getTools()` includes it. Mirror the test layout in `tests/tools/`.

## Verification

```bash
npm run build && npx vitest run tests/tools/
```

## Child DOX Index

None — SEO engine subdirectories are covered above; no further AGENTS.md files under `src/tools/`.
