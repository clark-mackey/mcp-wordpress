/**
 * Comprehensive Input Validation and Sanitization System
 * Provides security-focused validation for all MCP tool inputs
 */

import { z } from "zod";
import { LoggerFactory } from "@/utils/logger.js";

const logger = LoggerFactory.security();

// Common validation patterns
const URL_PATTERN = /^https?:\/\/[^\s<>'"{}|\\^`\[\]]+$/;
const EMAIL_PATTERN = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
const SLUG_PATTERN = /^[a-z0-9-]+$/;
// Patterns for detecting dangerous content (used for validation, not sanitization).
// Deliberately NOT global (`g`/`y`) — these are only ever used with `.test()` for a boolean
// check, and a global flag makes `.test()` mutate `lastIndex` on the shared instance below,
// so repeated calls against the same (or even identical) input nondeterministically flip
// between matching and not matching. Use a fresh regex literal (safe, no shared state) or one
// of these non-global constants; never add `g`/`y` back without also switching every caller
// off `.test()`.
const SCRIPT_TAG_PATTERN = /<script/i;
const SCRIPT_END_PATTERN = /<\/script/i;
// Browsers ignore tabs and line breaks inside a URL scheme, so they may sit between any two letters.
const JAVASCRIPT_SCHEME_PATTERN = new RegExp([..."javascript"].join("[\\t\\n\\r]*") + "\\s*:", "gi");
// Anchored to an actual `data:` URI scheme rather than a bare `data\s*:` substring match: the
// latter also matches ordinary words/prose ending in "...data:" (e.g. a title like "Metadata:
// Migration Guide") or plain sentences mentioning "data:" as a topic, rejecting legitimate
// input before its handler runs. Requires a word boundary before "data" (so it can't match
// inside "Metadata") and no whitespace between the colon and the following comma (real data
// URIs never have one; prose like "data: is dangerous" always does).
const DATA_URL_PATTERN = /\bdata:[^\s,]*,/i;
// Matches a real event-handler attribute (onerror=, onclick=, onload=, ...). The previous
// version of this check used `val.includes("on[a-z]+=")`, which looks for that literal
// 9-character substring — a string that real payloads never contain — instead of compiling
// the pattern as a regex, so it silently never matched anything.
//
// Deliberately an enumerated list of actual DOM event-handler attribute names rather than a
// generic `\bon[a-z]+\s*=` wildcard: the wildcard also matches ordinary words that happen to
// start with "on" and appear before an "=" — e.g. a URL query string like `?online=true` or
// `?onboarding=1` — which would reject legitimate, harmless input.
//
// Includes the SVG SMIL animation handlers (begin/end/repeat — e.g. `<svg><animate onbegin=...>`,
// a well-known blocklist-bypass technique since generic filters built around common DOM events
// routinely miss them) and the newer focusin/focusout/beforeinput/beforetoggle/auxclick handlers,
// alongside the original DOM event list. A security review of this exact pattern flagged the
// initial version for omitting these — keep this comprehensive rather than trimming it back to
// "common" handlers only.
const EVENT_HANDLER_PATTERN =
  /\bon(?:error|load|click|dblclick|auxclick|contextmenu|mouse(?:over|out|enter|leave|down|up|move)|focus|focusin|focusout|blur|key(?:down|up|press)|submit|change|input|beforeinput|drag(?:start|end|over|enter|leave)?|drop|wheel|scroll|resize|animation(?:start|end|iteration)|transitionend|begin|end|repeat|pointer(?:down|up|move|over|out|enter|leave|cancel)|touch(?:start|end|move|cancel)|beforeunload|beforetoggle|unload|popstate|hashchange|message|copy|cut|paste|toggle|reset|select|abort|canplay|ended|pause|play|seeked|seeking|stalled|suspend|waiting|invalid|search)\s*=/i;
// Global on purpose: used with String.replace only, never .test().
const INERT_JSON_SCRIPT_PATTERN =
  // `type` must be the first attribute (browsers use the first one), and only id, class and data-*
  // may follow, so a src, a second type or "type=" inside another attribute's value never matches.
  /<script\s+type\s*=\s*(?:"application\/(?:ld\+)?json"|'application\/(?:ld\+)?json'|application\/(?:ld\+)?json(?=[\s>]))(?:\s+(?:id|class|data-[\w-]+)\s*=\s*(?:"[^"<>]*"|'[^'<>]*'|[^\s"'<>]+))*\s*>[\s\S]*?<\/script\s*>/gi;
// A javascript: URL as an attribute value. JSON-LD text may mention "javascript:", but not after `=` or `="`.
const JAVASCRIPT_ATTRIBUTE_PATTERN = /=\s*(?:"[^"]*|'[^']*|[^\s"'>\\=]*)javascript\s*:/i;
// Text just before a scheme that makes it a URL: an attribute value still open, or a Markdown link target.
const URL_CONTEXT_PATTERN = /(?:=\s*(?:"[^"]*|'[^']*|[^\s"'>]*)|\]\(\s*<?\s*)$/;

const NAMED_CHARACTERS: Record<string, string> = {
  colon: ":",
  tab: "\t",
  newline: "\n",
  quot: '"',
  apos: "'",
  lt: "<",
  gt: ">",
  equals: "=",
  amp: "&",
};

/** Decodes the character references that can hide a scheme, and drops the control characters browsers skip. */
function decodeForSchemeCheck(value: string): string {
  let decoded = value;
  // Three passes cover markup nested in an attribute such as srcdoc.
  for (let pass = 0; pass < 3 && decoded.includes("&"); pass++) {
    decoded = decoded
      .replace(/&#(?:x([0-9a-f]+)|([0-9]+));?/gi, (_match, hex: string | undefined, decimal: string) => {
        const code = hex ? parseInt(hex, 16) : parseInt(decimal, 10);
        return code <= 0x10ffff ? String.fromCodePoint(code) : "\uFFFD";
      })
      .replace(/&([a-z]+);/gi, (match, name: string) => NAMED_CHARACTERS[name.toLowerCase()] ?? match);
  }
  // eslint-disable-next-line no-control-regex
  return decoded.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "");
}

/**
 * True for a javascript: URL. Prose such as "JavaScript: The Good Parts" passes: a space or a tag follows
 * the colon and the text is not in an attribute or a link. Anything else is treated as a URL.
 */
function hasJavascriptUrl(value: string): boolean {
  const text = decodeForSchemeCheck(value);
  for (const match of text.matchAll(JAVASCRIPT_SCHEME_PATTERN)) {
    const next = text[match.index + match[0].length];
    if (next !== undefined && !/[\s<]/.test(next)) return true;
    if (URL_CONTEXT_PATTERN.test(text.slice(0, match.index))) return true;
  }
  return false;
}
const SQL_INJECTION_PATTERN = /('|(\\')|(;)|(\\x00)|(\\n)|(\\r)|(\\x1a)|(\\x22)|(\\x27)|(\\x5c)|(\\x60))/i;

/**
 * True when a string contains an unmistakable XSS vector (script tag, javascript:/data: URL
 * scheme, or an inline event-handler attribute). Intended for general free-text MCP tool
 * parameters (titles, search queries, usernames, etc.) — NOT WordPress content fields, which
 * legitimately contain rich HTML/Gutenberg block markup; use isUnsafeWordPressContent instead.
 */
export function isUnsafePlainText(value: string): boolean {
  return (
    SCRIPT_TAG_PATTERN.test(value) ||
    SCRIPT_END_PATTERN.test(value) ||
    hasJavascriptUrl(value) ||
    DATA_URL_PATTERN.test(value) ||
    EVENT_HANDLER_PATTERN.test(value)
  );
}

/**
 * True when WordPress post/page/comment content contains an unmistakable XSS vector. Narrower
 * than isUnsafePlainText: does not reject `data:` URLs (legitimate in embedded block content)
 * and carries no length cap of its own — callers apply their own maxLength.
 */
export function isUnsafeWordPressContent(value: string): boolean {
  // JSON-LD / JSON data blocks never execute, so they are removed before testing. Without
  // this, any page carrying schema markup could not be edited at all, and the obvious
  // workaround (dropping the block) silently deletes the schema. The lazy match ends at the
  // first `</script>`, the same place a browser ends the element, so a following executable
  // <script> is still tested and rejected. Removal repeats until nothing changes, so pieces
  // joined by one pass are checked again (removal only ever leaves more to reject).
  // A block is kept, and so tested, when its opener may not be a real element (it can sit in a
  // comment, an attribute value or a textarea) and the "JSON" may therefore be live markup.
  let checked = value;
  let previous;
  do {
    previous = checked;
    checked = checked.replace(INERT_JSON_SCRIPT_PATTERN, (block, offset: number, whole: string) => {
      const body = block.slice("<script".length);
      // The body is tested first: searching back through the content for every block is slow.
      const endsComment =
        /--!?>/.test(body) && whole.lastIndexOf("<!--", offset - 1) > whole.lastIndexOf("-->", offset - 1);
      const mayBeLive =
        endsComment ||
        SCRIPT_TAG_PATTERN.test(body) ||
        EVENT_HANDLER_PATTERN.test(body) ||
        JAVASCRIPT_ATTRIBUTE_PATTERN.test(body);
      return mayBeLive ? block : "";
    });
  } while (checked !== previous);
  return (
    SCRIPT_TAG_PATTERN.test(checked) ||
    SCRIPT_END_PATTERN.test(checked) ||
    hasJavascriptUrl(checked) ||
    EVENT_HANDLER_PATTERN.test(checked)
  );
}

// Each block costs a look back through the content before it.
const MAX_SCRIPT_BLOCKS = 30;
const JSON_SCRIPT_OPENER_PATTERN = /^<script\s+type\s*=\s*["']?application\/(?:ld\+)?json/i;
// Elements whose content a browser reads as text up to the closing tag.
const TEXT_ELEMENTS = "textarea|title|style|xmp|noscript|iframe|noembed|noframes|plaintext";
// Elements in which a <script> does not run, or its text is read by other rules.
const NESTED_ELEMENTS = "template|svg|math|select|frameset";
const SPECIAL_TAG_PATTERN = new RegExp(`^<(/?)(?:(${TEXT_ELEMENTS})|(${NESTED_ELEMENTS}))[\\t\\n\\f\\r />]`);

/** Lowercases ASCII only, as browsers do for tags, so every position stays the same. */
const lowerAscii = (text: string): string => text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());

/** Index just after the `>` that ends the tag opened at `start`, or -1. Reads attributes as browsers do. */
function tagEnd(text: string, start: number): number {
  const skip = (from: number, stop: RegExp): number => {
    let i = from;
    while (i < text.length && !stop.test(text[i])) i++;
    return i;
  };
  let i = skip(start + 1, /[\t\n\f\r />]/);
  while (i < text.length) {
    i = skip(i, /[^\t\n\f\r /]/);
    if (text[i] === ">") return i + 1;
    i = skip(i + 1, /[\t\n\f\r />=]/); // the name; a leading `=` belongs to it
    const equals = skip(i, /[^\t\n\f\r ]/);
    if (text[equals] !== "=") continue;
    i = skip(equals + 1, /[^\t\n\f\r ]/);
    if (text[i] === '"' || text[i] === "'") {
      i = text.indexOf(text[i], i + 1) + 1;
      if (i === 0) return -1;
    } else {
      i = skip(i, /[\t\n\f\r >]/);
    }
  }
  return -1;
}

/**
 * True when a script placed right after `prefix` might not run as an ordinary script: the prefix ends inside a
 * comment, a tag or an element listed above, or has markup too odd to be sure. Reads tags as browsers do.
 */
function endsInsideSpecialMarkup(prefix: string): boolean {
  const text = lowerAscii(prefix);
  const open: string[] = []; // NESTED_ELEMENTS not closed yet
  for (let i = text.indexOf("<"); i !== -1; i = text.indexOf("<", i)) {
    if (text.startsWith("<!--", i)) {
      const close = text.indexOf("-->", i + 4);
      // Browsers also end a comment at `<!-->`, `<!--->` and `--!>`.
      const oddEnd = text.startsWith(">", i + 4) || text.startsWith("->", i + 4);
      if (close === -1 || oddEnd || text.slice(i + 4, close).includes("--!>")) return true;
      i = close + 3;
    } else if (/[!?]/.test(text[i + 1] ?? "") || /^<\/[^a-z]/.test(text.slice(i, i + 3))) {
      i = text.indexOf(">", i) + 1;
      if (i === 0 || open.length > 0) return true; // inside an svg this may be CDATA
    } else if (/[a-z/]/.test(text[i + 1] ?? "")) {
      const end = tagEnd(text, i);
      if (end === -1) return true;
      const [, slash, textName, nestedName] = SPECIAL_TAG_PATTERN.exec(text.slice(i, i + 12)) ?? [];
      i = end;
      if (nestedName && !slash) open.push(nestedName);
      if (nestedName && slash && open.pop() !== nestedName) return true;
      if (!textName || slash) continue;
      const closer = new RegExp(`</${textName}[\\t\\n\\f\\r />]`, "g");
      closer.lastIndex = end;
      i = textName === "plaintext" ? -1 : (closer.exec(text)?.index ?? -1); // plaintext never closes
      // An svg has its own <title> and <style>, which can hold tags.
      if (i === -1 || (open.length > 0 && text.slice(end, i).includes("<"))) return true;
    } else {
      i++;
    }
  }
  return open.length > 0;
}

/**
 * Splits content into its executable script blocks and the rest. Undefined when a `<script` is not a plain, complete
 * block. Scans forward once: a regex would take quadratic time on content full of unclosed tags.
 */
function splitScripts(content: string): { scripts: string[]; rest: string } | undefined {
  const lower = lowerAscii(content);
  const scripts: string[] = [];
  let rest = "";
  let context = ""; // the rest, without JSON data: that is text, not tags
  let end = 0;
  let blocks = 0;
  for (let start = lower.indexOf("<script"); start !== -1; start = lower.indexOf("<script", end)) {
    const openerEnd = tagEnd(lower, start);
    const closer = openerEnd === -1 ? -1 : lower.indexOf("</script", openerEnd);
    const blockEnd = closer === -1 ? -1 : lower.indexOf(">", closer) + 1;
    if (blockEnd < 1 || !/^<\/script[\t\n\f\r ]*>$/.test(lower.slice(closer, blockEnd))) return undefined;
    const block = content.slice(start, blockEnd);
    // JSON data stays in the rest, where isUnsafeWordPressContent judges it as it always does.
    const isJson = JSON_SCRIPT_OPENER_PATTERN.test(block);
    rest += content.slice(end, isJson ? blockEnd : start);
    context += `${content.slice(end, start)} `;
    end = blockEnd;
    if (++blocks > MAX_SCRIPT_BLOCKS || endsInsideSpecialMarkup(context)) return undefined;
    if (isJson) continue;
    // A second <script in the block can move the place where a browser ends the element.
    if (lower.indexOf("<script", start + 1) < closer && lower.indexOf("<script", start + 1) !== -1) return undefined;
    scripts.push(block);
    rest += " "; // so the text on either side cannot join into new markup
  }
  return { scripts, rest: rest + content.slice(end) };
}

/**
 * True when `after` may replace `before`: either it is safe by itself, or its only unsafe parts are the
 * script blocks `before` already has, byte for byte and in the same order. Nothing is added, changed or
 * removed, so an embed someone placed on a page no longer blocks every other edit to it.
 */
export function isSafeContentUpdate(before: string, after: string): boolean {
  if (!isUnsafeWordPressContent(after)) return true;
  const old = splitScripts(before);
  const next = splitScripts(after);
  return (
    old !== undefined &&
    next !== undefined &&
    old.scripts.length === next.scripts.length &&
    old.scripts.every((script, i) => script === next.scripts[i]) &&
    // A <base> tag would make a kept script with a relative address load from another site.
    !/<base[\t\n\f\r />]/i.test(old.rest + next.rest) &&
    !isUnsafeWordPressContent(next.rest)
  );
}

/**
 * Security validation schemas
 */
export const SecuritySchemas = {
  // Safe string with XSS protection
  safeString: z
    .string()
    .max(10000, "String too long")
    .refine((val) => !isUnsafePlainText(val), "Unsafe content (script tag, javascript:/data: URL, or event handler)"),

  // HTML content with basic sanitization
  htmlContent: z
    .string()
    .max(100000, "Content too long")
    .refine((val) => !isUnsafePlainText(val), "Unsafe content (script tag, javascript:/data: URL, or event handler)"),

  // URL validation
  url: z
    .string()
    .url("Invalid URL format")
    .regex(URL_PATTERN, "URL contains invalid characters")
    .refine((val) => !/javascript\s*:/i.test(val), "JavaScript URLs not allowed")
    .refine((val) => !/data\s*:/i.test(val), "Data URLs not allowed"),

  // Email validation
  email: z
    .string()
    .email("Invalid email format")
    .regex(EMAIL_PATTERN, "Email contains invalid characters")
    .max(254, "Email too long"),

  // Slug validation (for URLs, usernames, etc.)
  slug: z
    .string()
    .min(1, "Slug cannot be empty")
    .max(100, "Slug too long")
    .regex(SLUG_PATTERN, "Slug can only contain lowercase letters, numbers, and hyphens"),

  // WordPress post/page/comment content: deliberately more permissive than safeString/
  // htmlContent (no data: URL restriction, no length cap of its own) since legitimate
  // Gutenberg block markup and rich content must not be blindly stripped — see
  // isUnsafeWordPressContent's docstring for the exact, narrower boundary this enforces.
  wpContent: z
    .string()
    .max(1000000, "Content too long")
    .refine((val) => !isUnsafeWordPressContent(val), "Unsafe content (script tag, javascript: URL, or event handler)"),

  // Site ID validation
  siteId: z
    .string()
    .min(1, "Site ID cannot be empty")
    .max(50, "Site ID too long")
    .regex(/^[a-zA-Z0-9\-_]+$/, "Site ID can only contain letters, numbers, hyphens, and underscores"),

  // WordPress ID (numeric)
  wpId: z.number().int("ID must be an integer").positive("ID must be positive").max(999999999, "ID too large"),

  // Search query with SQL injection protection
  searchQuery: z
    .string()
    .max(500, "Search query too long")
    .refine((val) => !SQL_INJECTION_PATTERN.test(val), "Invalid characters in search query")
    .refine((val) => !val.includes("--"), "SQL comments not allowed")
    .refine((val) => !val.includes("/*"), "SQL comments not allowed"),

  // File path validation
  filePath: z
    .string()
    .max(500, "File path too long")
    .refine((val) => !val.includes(".."), "Path traversal not allowed")
    .refine((val) => !val.includes("<"), "Invalid characters in path")
    .refine((val) => !val.includes(">"), "Invalid characters in path"),

  // Password (for display/logging - never log actual passwords)
  passwordMask: z.string().transform(() => "[REDACTED]"),

  // WordPress application password format
  appPassword: z
    .string()
    .regex(/^[a-zA-Z0-9\s]{24}$/, "Invalid application password format")
    .transform((val) => val.replace(/\s/g, " ")), // Normalize spaces
};

/**
 * Input sanitization functions
 */
export class InputSanitizer {
  /**
   * Sanitize HTML content by removing dangerous elements
   */
  static sanitizeHtml(input: string): string {
    let result = input;
    let previous = "";

    // Apply sanitization repeatedly until no more changes occur
    // This prevents bypass via nested dangerous patterns like "jajavascript:vascript:"
    while (result !== previous) {
      previous = result;
      result = result
        .replace(/<script[^>]*>/gi, "") // Remove script open tags
        .replace(/<\/script[^>]*>/gi, "") // Remove script close tags
        .replace(/javascript\s*:/gi, "") // Remove javascript: URLs (with optional whitespace)
        .replace(/data\s*:/gi, "") // Remove data: URLs (with optional whitespace)
        .replace(/vbscript\s*:/gi, "") // Remove vbscript: URLs
        .replace(/on[a-z]+\s*=/gi, "") // Remove event handlers
        .replace(/<iframe[^>]*>/gi, "") // Remove iframes
        .replace(/<object[^>]*>/gi, "") // Remove objects
        .replace(/<embed[^>]*>/gi, ""); // Remove embeds
    }

    return result;
  }

  /**
   * Sanitize search queries to prevent SQL injection
   */
  static sanitizeSearchQuery(query: string): string {
    return query
      .replace(/['"\\;]/g, "") // Remove quotes and backslashes
      .replace(/--/g, "") // Remove SQL comments
      .replace(/\/\*/g, "") // Remove SQL comments
      .replace(/\*/g, "") // Remove wildcards
      .trim()
      .substring(0, 500); // Limit length
  }

  /**
   * Sanitize file paths to prevent directory traversal
   */
  static sanitizeFilePath(path: string): string {
    return path
      .replace(/\.\./g, "") // Remove directory traversal
      .replace(/[<>]/g, "") // Remove angle brackets
      .replace(/[|&;$`\\]/g, "") // Remove shell metacharacters
      .trim();
  }

  /**
   * Encode output for safe display
   */
  static encodeOutput(input: string): string {
    return input
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#x27;");
  }
}

/**
 * Security validation decorator for tool methods
 */
export function validateSecurity(schema: z.ZodSchema) {
  return function (target: unknown, propertyName: string, descriptor: PropertyDescriptor) {
    const method = descriptor.value;

    descriptor.value = async function (...args: unknown[]) {
      try {
        // Validate input parameters
        const params = args[0] || {};
        const validatedParams = schema.parse(params);

        // Log security validation (without sensitive data)
        logger.info(`Security validation passed for ${propertyName}`, {
          timestamp: new Date().toISOString(),
          method: propertyName,
          paramCount: typeof validatedParams === "object" && validatedParams ? Object.keys(validatedParams).length : 0,
        });

        // Call original method with validated params
        return await method.call(this, validatedParams, ...args.slice(1));
      } catch (_error) {
        // Log security validation failure
        logger.error(`Security validation failed for ${propertyName}`, {
          timestamp: new Date().toISOString(),
          method: propertyName,
          _error:
            _error instanceof z.ZodError ? _error.issues : _error instanceof Error ? _error.message : String(_error),
        });

        throw new SecurityValidationError(
          `Security validation failed for ${propertyName}`,
          _error instanceof z.ZodError
            ? _error.issues
            : [
                {
                  message: _error instanceof Error ? _error.message : String(_error),
                },
              ],
        );
      }
    };

    return descriptor;
  };
}

/**
 * Custom security validation error
 */
export class SecurityValidationError extends Error {
  public readonly issues: Array<z.ZodIssue | { message: string }>;

  constructor(message: string, issues: Array<z.ZodIssue | { message: string }> = []) {
    super(message);
    this.name = "SecurityValidationError";
    this.issues = issues;
  }
}

/**
 * Tool-specific validation schemas
 */
export const ToolSchemas = {
  // Post creation/update
  postData: z.object({
    site: SecuritySchemas.siteId.optional(),
    title: SecuritySchemas.safeString.optional(),
    content: SecuritySchemas.wpContent.optional(),
    excerpt: SecuritySchemas.safeString.optional(),
    status: z.enum(["publish", "draft", "private", "pending"]).optional(),
    slug: SecuritySchemas.slug.optional(),
    categories: z.array(SecuritySchemas.wpId).optional(),
    tags: z.array(SecuritySchemas.wpId).optional(),
  }),

  // User creation/update
  userData: z.object({
    site: SecuritySchemas.siteId.optional(),
    username: SecuritySchemas.slug,
    email: SecuritySchemas.email,
    password: SecuritySchemas.safeString.optional(),
    roles: z.array(z.string()).optional(),
    firstName: SecuritySchemas.safeString.optional(),
    lastName: SecuritySchemas.safeString.optional(),
  }),

  // Search parameters
  searchParams: z.object({
    site: SecuritySchemas.siteId.optional(),
    query: SecuritySchemas.searchQuery,
    type: z.enum(["post", "page", "any"]).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),

  // Media upload
  mediaUpload: z.object({
    site: SecuritySchemas.siteId.optional(),
    filename: SecuritySchemas.filePath,
    title: SecuritySchemas.safeString.optional(),
    caption: SecuritySchemas.safeString.optional(),
    description: SecuritySchemas.safeString.optional(),
  }),

  // Site settings
  siteSettings: z.object({
    site: SecuritySchemas.siteId.optional(),
    title: SecuritySchemas.safeString.optional(),
    description: SecuritySchemas.safeString.optional(),
    url: SecuritySchemas.url.optional(),
    adminEmail: SecuritySchemas.email.optional(),
  }),

  // Generic list parameters
  listParams: z.object({
    site: SecuritySchemas.siteId.optional(),
    page: z.number().int().min(1).max(1000).optional(),
    perPage: z.number().int().min(1).max(100).optional(),
    search: SecuritySchemas.searchQuery.optional(),
    orderBy: z.string().max(50).optional(),
    order: z.enum(["asc", "desc"]).optional(),
  }),

  // ID-based operations
  idParams: z.object({
    site: SecuritySchemas.siteId.optional(),
    id: SecuritySchemas.wpId,
  }),
};

/**
 * Rate limiting and DoS protection
 */
export class SecurityLimiter {
  private static requestCounts = new Map<string, { count: number; resetTime: number }>();
  private static readonly RATE_LIMIT = 1000; // requests per window
  private static readonly WINDOW_MS = 60 * 1000; // 1 minute

  /**
   * Check if request is within rate limits
   */
  static checkRateLimit(identifier: string): boolean {
    const now = Date.now();
    const key = identifier;
    const current = this.requestCounts.get(key);

    if (!current || now > current.resetTime) {
      this.requestCounts.set(key, {
        count: 1,
        resetTime: now + this.WINDOW_MS,
      });
      return true;
    }

    if (current.count >= this.RATE_LIMIT) {
      return false;
    }

    current.count++;
    return true;
  }

  /**
   * Clean up expired rate limit entries
   */
  static cleanup(): void {
    const now = Date.now();
    for (const [key, data] of this.requestCounts.entries()) {
      if (now > data.resetTime) {
        this.requestCounts.delete(key);
      }
    }
  }
}

// Start cleanup interval. unref() so this background timer never keeps the
// process (or a test worker) alive on its own — importing this module must
// not create a ref'ed global timer that blocks a clean process exit.
setInterval(() => SecurityLimiter.cleanup(), 60000).unref(); // Clean up every minute
