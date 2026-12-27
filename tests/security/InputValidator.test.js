/**
 * Tests for InputValidator security utilities
 */

import { describe, it, expect, beforeEach } from "vitest";
import {
  SecuritySchemas,
  InputSanitizer,
  SecurityValidationError,
  ToolSchemas,
  SecurityLimiter,
  isSafeContentUpdate,
  isUnsafeWordPressContent,
} from "@/security/InputValidator.js";

describe("JavaScript URL context", () => {
  it.each([
    "<p>JavaScript: the basics</p>",
    '<p class="intro">Languages &amp; tools. JavaScript: the basics</p>',
    "<h2>JavaScript:</h2>",
    "Learn (JavaScript: a primer) today",
  ])("allows ordinary prose: %s", (value) => {
    expect(isUnsafeWordPressContent(value)).toBe(false);
    expect(SecuritySchemas.safeString.safeParse(value).success).toBe(true);
  });

  it.each([
    '<a href="JaVaScRiPt:alert(1)">x</a>',
    '<a href="&#x6a;ava&#115;cript&#58;alert(1)">x</a>',
    '<a href="java&#10;script:alert(1)">x</a>',
    '<a href="java\tscript:alert(1)">x</a>',
    '<a href="&#1;javascript:alert(1)">x</a>',
    '<a href="\u0001javascript: alert(1)">x</a>',
    '<a href="javascript: alert(1)">x</a>',
    "<a href= javascript: alert(1)>x</a>",
    '<a title=">" href="javascript: alert(1)">x</a>',
    '<animate attributeName="href" values="it\'s;javascript: alert(1)">',
    `<a href="${"x".repeat(5000)};javascript: alert(1)">x</a>`,
    '<iframe srcdoc="&lt;a href=&quot;javascript: alert(1)&quot;&gt;x&lt;/a&gt;"></iframe>',
    '<iframe srcdoc="&lt;a href=&amp;#106;avascript: alert(1)&gt;x"></iframe>',
    "[link](javascript:alert(1))",
    "[link]( javascript: alert(1))",
  ])("rejects an obfuscated URL: %s", (value) => {
    expect(isUnsafeWordPressContent(value)).toBe(true);
  });
});

describe("SecuritySchemas", () => {
  describe("safeString", () => {
    it("accepts normal text", () => {
      expect(SecuritySchemas.safeString.parse("Hello world")).toBe("Hello world");
    });

    it("rejects script tags", () => {
      expect(() => SecuritySchemas.safeString.parse("<script>alert(1)</script>")).toThrow();
    });

    it("rejects closing script tags", () => {
      expect(() => SecuritySchemas.safeString.parse("</script>")).toThrow();
    });

    it("rejects javascript: URLs", () => {
      expect(() => SecuritySchemas.safeString.parse("javascript:alert(1)")).toThrow();
    });

    it("rejects javascript: with whitespace", () => {
      expect(() => SecuritySchemas.safeString.parse("javascript :alert(1)")).toThrow();
    });

    it("rejects data: URLs", () => {
      expect(() => SecuritySchemas.safeString.parse("data:text/html,<h1>test</h1>")).toThrow();
    });

    it("rejects a data: URL embedded mid-string", () => {
      expect(() => SecuritySchemas.safeString.parse("<img src=data:image/png;base64,iVBORw0KGgo=>")).toThrow();
    });

    it("does not false-positive on ordinary words/prose containing 'data:' as a substring (regression: unanchored data\\s*: pattern)", () => {
      // A bare `/data\s*:/i` pattern matches "data:" inside "Metadata:" too, rejecting an
      // entirely ordinary title before its handler runs.
      expect(SecuritySchemas.safeString.parse("Metadata: Migration Guide")).toBe("Metadata: Migration Guide");
      expect(SecuritySchemas.safeString.parse("Postdata: see appendix")).toBe("Postdata: see appendix");
      expect(SecuritySchemas.safeString.parse("data: is explained in the docs below")).toBe(
        "data: is explained in the docs below",
      );
    });

    it("rejects onerror event handler", () => {
      expect(() => SecuritySchemas.safeString.parse("onerror=alert(1)")).toThrow();
    });

    it("rejects onload event handler", () => {
      expect(() => SecuritySchemas.safeString.parse("onload=alert(1)")).toThrow();
    });

    it("rejects onfocus event handler", () => {
      expect(() => SecuritySchemas.safeString.parse("onfocus=alert(1)")).toThrow();
    });

    it("does not false-positive on ordinary words starting with 'on' before an '=' (e.g. URL query params)", () => {
      // A generic `\bon[a-z]+\s*=` wildcard would also match harmless strings like these —
      // the event-handler check is an enumerated list of real DOM handler names specifically
      // to avoid rejecting legitimate input such as URL query strings.
      expect(SecuritySchemas.safeString.parse("?online=true")).toBe("?online=true");
      expect(SecuritySchemas.safeString.parse("onboarding=complete")).toBe("onboarding=complete");
      expect(SecuritySchemas.safeString.parse("ongoing=1")).toBe("ongoing=1");
    });

    it("rejects strings over 10000 chars", () => {
      expect(() => SecuritySchemas.safeString.parse("a".repeat(10001))).toThrow();
    });

    it("accepts strings at max length", () => {
      expect(SecuritySchemas.safeString.parse("a".repeat(10000))).toHaveLength(10000);
    });

    it("rejects the same malicious payload deterministically across repeated calls (regression: shared global regex lastIndex)", () => {
      // SCRIPT_TAG_PATTERN/SCRIPT_END_PATTERN used to be module-level singletons with the
      // `g` flag, and `.test()` on a global regex mutates `lastIndex` as a side effect — so
      // repeated validation of the identical string used to flip between pass/fail depending
      // on how many prior calls had happened. Every one of these must reject.
      for (let i = 0; i < 20; i++) {
        expect(SecuritySchemas.safeString.safeParse("<script>alert(1)</script>").success).toBe(false);
      }
    });

    it("rejects onclick and other event handlers beyond the original onerror/onload/onfocus list", () => {
      expect(() => SecuritySchemas.safeString.parse('<div onclick="alert(1)">x</div>')).toThrow();
      expect(() => SecuritySchemas.safeString.parse('<body onmouseover="alert(1)">x</body>')).toThrow();
    });

    it("rejects SVG SMIL animation event handlers (regression: security review found onbegin/onend/onrepeat were missing from the enumerated list)", () => {
      // <svg><animate onbegin=...> is a well-documented blocklist-bypass technique: SMIL
      // animation events fire automatically (no click needed) and are routinely missed by
      // filters built around common DOM events like onclick/onerror/onload.
      expect(() =>
        SecuritySchemas.safeString.parse(
          "<svg><animate onbegin=alert(1) attributeName=x dur=1s repeatCount=indefinite></animate></svg>",
        ),
      ).toThrow();
      expect(() => SecuritySchemas.safeString.parse("<svg><animate onend=alert(1)></animate></svg>")).toThrow();
      expect(() => SecuritySchemas.safeString.parse("<svg><animate onrepeat=alert(1)></animate></svg>")).toThrow();
    });

    it("rejects onfocusin/onfocusout/onbeforeinput/onauxclick (regression: also missing from the original enumerated list)", () => {
      expect(() => SecuritySchemas.safeString.parse("<input onfocusin=alert(1)>")).toThrow();
      expect(() => SecuritySchemas.safeString.parse("<input onfocusout=alert(1)>")).toThrow();
      expect(() => SecuritySchemas.safeString.parse("<input onbeforeinput=alert(1)>")).toThrow();
      expect(() => SecuritySchemas.safeString.parse("<div onauxclick=alert(1)>")).toThrow();
    });
  });

  describe("htmlContent", () => {
    it("accepts normal HTML", () => {
      expect(SecuritySchemas.htmlContent.parse("<p>Hello</p>")).toBe("<p>Hello</p>");
    });

    it("rejects script tags", () => {
      expect(() => SecuritySchemas.htmlContent.parse("<script>alert(1)</script>")).toThrow();
    });

    it("rejects javascript: URLs", () => {
      expect(() => SecuritySchemas.htmlContent.parse('<a href="javascript:void(0)">x</a>')).toThrow();
    });

    it("rejects strings over 100000 chars", () => {
      expect(() => SecuritySchemas.htmlContent.parse("a".repeat(100001))).toThrow();
    });

    it("rejects onerror event handlers (regression: literal-substring check never matched real payloads)", () => {
      // The previous check was `val.includes("on[a-z]+=")` — a literal 9-character substring
      // that real payloads never contain — instead of an actual regex test, so it silently
      // never rejected anything.
      expect(() => SecuritySchemas.htmlContent.parse("<img src=x onerror=alert(1)>")).toThrow();
    });

    it("rejects onclick and other event handlers", () => {
      expect(() => SecuritySchemas.htmlContent.parse('<div onclick="alert(1)">x</div>')).toThrow();
    });
  });

  describe("url", () => {
    it("accepts valid https URL", () => {
      expect(SecuritySchemas.url.parse("https://example.com/path")).toBe("https://example.com/path");
    });

    it("accepts valid http URL", () => {
      expect(SecuritySchemas.url.parse("http://example.com")).toBe("http://example.com");
    });

    it("rejects non-URL string", () => {
      expect(() => SecuritySchemas.url.parse("not a url")).toThrow();
    });

    it("rejects javascript: URL", () => {
      expect(() => SecuritySchemas.url.parse("javascript:alert(1)")).toThrow();
    });

    it("rejects data: URL", () => {
      expect(() => SecuritySchemas.url.parse("data:text/html,test")).toThrow();
    });
  });

  describe("email", () => {
    it("accepts valid email", () => {
      expect(SecuritySchemas.email.parse("user@example.com")).toBe("user@example.com");
    });

    it("rejects invalid email", () => {
      expect(() => SecuritySchemas.email.parse("notanemail")).toThrow();
    });

    it("rejects email over 254 chars", () => {
      const longEmail = "a".repeat(250) + "@b.co";
      expect(() => SecuritySchemas.email.parse(longEmail)).toThrow();
    });
  });

  describe("slug", () => {
    it("accepts valid slug", () => {
      expect(SecuritySchemas.slug.parse("my-post-123")).toBe("my-post-123");
    });

    it("rejects empty slug", () => {
      expect(() => SecuritySchemas.slug.parse("")).toThrow();
    });

    it("rejects slug with uppercase", () => {
      expect(() => SecuritySchemas.slug.parse("MyPost")).toThrow();
    });

    it("rejects slug with spaces", () => {
      expect(() => SecuritySchemas.slug.parse("my post")).toThrow();
    });

    it("rejects slug over 100 chars", () => {
      expect(() => SecuritySchemas.slug.parse("a".repeat(101))).toThrow();
    });
  });

  describe("wpContent", () => {
    it("accepts normal content", () => {
      expect(SecuritySchemas.wpContent.parse("<p>Blog post content</p>")).toBe("<p>Blog post content</p>");
    });

    it("rejects script tags", () => {
      expect(() => SecuritySchemas.wpContent.parse("<script>evil()</script>")).toThrow();
    });

    it("rejects javascript: URLs", () => {
      expect(() => SecuritySchemas.wpContent.parse('<img src="javascript:void(0)">')).toThrow();
    });

    it("rejects event handlers embedded in content", () => {
      expect(() => SecuritySchemas.wpContent.parse('<p onclick="alert(1)">Click me</p>')).toThrow();
    });

    it("rejects SVG SMIL animation event handlers in WordPress content (regression: security review finding, GHSA-class blocklist-bypass)", () => {
      // This is the exact vector a security review flagged in the content/excerpt path
      // (wp_create_post/wp_update_post/wp_create_comment/wp_update_comment): SVG SMIL events
      // fire automatically with no user interaction, and were missing from the original
      // enumerated event-handler list.
      expect(() =>
        SecuritySchemas.wpContent.parse(
          "<p>Welcome</p><svg><animate onbegin=alert(document.cookie) attributeName=x dur=1s repeatCount=indefinite></animate></svg>",
        ),
      ).toThrow();
    });

    it("accepts legitimate Gutenberg block markup (must not be blindly stripped)", () => {
      const gutenbergContent =
        "<!-- wp:paragraph --><p>Hello world</p><!-- /wp:paragraph -->" +
        '<!-- wp:image {"id":42} --><figure class="wp-block-image"><img src="https://example.com/photo.jpg" alt="A photo"/></figure><!-- /wp:image -->';

      expect(SecuritySchemas.wpContent.parse(gutenbergContent)).toBe(gutenbergContent);
    });

    it("accepts data: URLs (unlike safeString/htmlContent — legitimate in embedded block content)", () => {
      const content = '<img src="data:image/png;base64,iVBORw0KGgo=" alt="inline image">';
      expect(SecuritySchemas.wpContent.parse(content)).toBe(content);
    });
  });

  describe("siteId", () => {
    it("accepts valid site ID", () => {
      expect(SecuritySchemas.siteId.parse("site-1_prod")).toBe("site-1_prod");
    });

    it("rejects empty site ID", () => {
      expect(() => SecuritySchemas.siteId.parse("")).toThrow();
    });

    it("rejects site ID with special chars", () => {
      expect(() => SecuritySchemas.siteId.parse("site!@#")).toThrow();
    });

    it("rejects site ID over 50 chars", () => {
      expect(() => SecuritySchemas.siteId.parse("a".repeat(51))).toThrow();
    });
  });

  describe("wpId", () => {
    it("accepts positive integer", () => {
      expect(SecuritySchemas.wpId.parse(42)).toBe(42);
    });

    it("rejects zero", () => {
      expect(() => SecuritySchemas.wpId.parse(0)).toThrow();
    });

    it("rejects negative number", () => {
      expect(() => SecuritySchemas.wpId.parse(-1)).toThrow();
    });

    it("rejects float", () => {
      expect(() => SecuritySchemas.wpId.parse(1.5)).toThrow();
    });

    it("rejects too large ID", () => {
      expect(() => SecuritySchemas.wpId.parse(1000000000)).toThrow();
    });
  });

  describe("searchQuery", () => {
    it("accepts normal search query", () => {
      expect(SecuritySchemas.searchQuery.parse("hello world")).toBe("hello world");
    });

    it("rejects single quotes", () => {
      expect(() => SecuritySchemas.searchQuery.parse("'; DROP TABLE users; --")).toThrow();
    });

    it("rejects SQL double-hyphen comments", () => {
      expect(() => SecuritySchemas.searchQuery.parse("test -- comment")).toThrow();
    });

    it("rejects SQL block comments", () => {
      expect(() => SecuritySchemas.searchQuery.parse("test /* comment")).toThrow();
    });

    it("rejects query over 500 chars", () => {
      expect(() => SecuritySchemas.searchQuery.parse("a".repeat(501))).toThrow();
    });
  });

  describe("filePath", () => {
    it("accepts valid file path", () => {
      expect(SecuritySchemas.filePath.parse("/var/www/file.txt")).toBe("/var/www/file.txt");
    });

    it("rejects path traversal", () => {
      expect(() => SecuritySchemas.filePath.parse("../../etc/passwd")).toThrow();
    });

    it("rejects angle brackets", () => {
      expect(() => SecuritySchemas.filePath.parse("/path/<evil>")).toThrow();
    });

    it("rejects paths over 500 chars", () => {
      expect(() => SecuritySchemas.filePath.parse("/" + "a".repeat(500))).toThrow();
    });
  });

  describe("passwordMask", () => {
    it("redacts any password value", () => {
      expect(SecuritySchemas.passwordMask.parse("super-secret-password")).toBe("[REDACTED]");
    });

    it("redacts empty string", () => {
      expect(SecuritySchemas.passwordMask.parse("")).toBe("[REDACTED]");
    });
  });

  describe("appPassword", () => {
    it("accepts valid 24-char alphanumeric app password", () => {
      const valid = "abcdef123456ABCDEF123456";
      expect(SecuritySchemas.appPassword.parse(valid)).toBeDefined();
    });

    it("rejects password with wrong length", () => {
      expect(() => SecuritySchemas.appPassword.parse("tooshort")).toThrow();
    });

    it("rejects password with invalid characters", () => {
      expect(() => SecuritySchemas.appPassword.parse("abc!@#$%^&*()ABCDEFGHIJ")).toThrow();
    });
  });
});

describe("isUnsafeWordPressContent", () => {
  const ld = '<script type="application/ld+json">{"@type":"Organization","url":"javascript:x"}</script>';

  it("allows inert JSON-LD and JSON data blocks", () => {
    expect(isUnsafeWordPressContent(`<p>Hi</p>${ld}`)).toBe(false);
    expect(isUnsafeWordPressContent("<script type='application/json'>{}</script>")).toBe(false);
  });

  it("still rejects executable scripts, including next to JSON-LD", () => {
    expect(isUnsafeWordPressContent("<script>alert(1)</script>")).toBe(true);
    expect(isUnsafeWordPressContent(`${ld}<script>alert(1)</script>`)).toBe(true);
    expect(isUnsafeWordPressContent('<script type="text/javascript">x</script>')).toBe(true);
  });

  it.each([
    "<script data-type=application/json src=//evil.js></script>",
    '<script data-x="type=application/json">alert(1)</script>',
    '<script type="text/javascript" type="application/json">alert(1)</script>',
    '<script type="application/json" src="x.js"></script>',
    '<script type="application/json" data-a="1" type="text/javascript">alert(1)</script>',
  ])("rejects a script that only looks like JSON: %s", (payload) => {
    expect(isUnsafeWordPressContent(payload)).toBe(true);
  });

  it("allows JSON-LD with id, class or data attributes after type", () => {
    expect(
      isUnsafeWordPressContent('<script type="application/ld+json" class="schema" id="s1" data-x="1">{}</script>'),
    ).toBe(false);
  });

  it("does not let a JSON-LD block hide a nested script", () => {
    expect(isUnsafeWordPressContent('<script type="application/ld+json"><script>alert(1)</script></script>')).toBe(
      true,
    );
  });

  it.each([
    ["a comment", '<!-- <script type="application/ld+json"> --><script>alert(1)</script>'],
    ["a comment closed with --!>", '<!-- <script type="application/json"> --!><a href="javascript:x">y</a></script>'],
    ["an attribute value", `<a title='<script type="application/json">' onclick="x()" b='</script>'>y</a>`],
    ["a textarea", '<textarea><script type="application/json"></textarea><img src=x onerror=alert(1)></script>'],
    [
      "a textarea, with a link",
      '<textarea><script type="application/json"></textarea><a href="javascript:x">y</a></script>',
    ],
    [
      "an attribute value, with a link",
      `<a title='<script type="application/json">' href = " javascript:x" b='</script>'>y</a>`,
    ],
    ["a bogus comment, with a link", '<! <script type="application/json"><a href=javascript:x>y</a></script>'],
  ])("rejects markup hidden behind a JSON opener inside %s", (_where, payload) => {
    expect(isUnsafeWordPressContent(payload)).toBe(true);
  });

  it("allows an arrow in JSON-LD text, also after a block comment", () => {
    const block =
      '<!-- wp:html --><script type="application/ld+json">{"text":"Open --> Save"}</script><!-- /wp:html -->';
    expect(isUnsafeWordPressContent(block)).toBe(false);
  });

  it("allows JSON-LD that mentions javascript: without a link to it", () => {
    const text = '{"text":"<p>JavaScript: the basics</p>","url":"https://example.com/?q=","name":"JavaScript: intro"}';
    expect(isUnsafeWordPressContent(`<script type="application/ld+json">${text}</script>`)).toBe(false);
  });

  it("checks content with very many JSON blocks quickly", () => {
    const content = '<script type="application/json">{}</script>'.repeat(20000);
    const start = Date.now();
    expect(isUnsafeWordPressContent(content)).toBe(false);
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it("still rejects handlers and javascript: URLs outside JSON blocks", () => {
    expect(isUnsafeWordPressContent(`${ld}<a onclick="x()">y</a>`)).toBe(true);
    expect(isUnsafeWordPressContent(`${ld}<a href="javascript:x">y</a>`)).toBe(true);
  });
});

describe("InputSanitizer", () => {
  describe("sanitizeHtml", () => {
    it("removes script open tags", () => {
      const result = InputSanitizer.sanitizeHtml('<script type="text/javascript">alert(1)</script>');
      expect(result).not.toContain("<script");
      expect(result).not.toContain("</script");
    });

    it("removes javascript: URLs", () => {
      const result = InputSanitizer.sanitizeHtml('<a href="javascript:alert(1)">click</a>');
      expect(result).not.toContain("javascript:");
    });

    it("removes data: URLs", () => {
      const result = InputSanitizer.sanitizeHtml('<img src="data:text/html,<h1>test</h1>">');
      expect(result).not.toContain("data:");
    });

    it("removes vbscript: URLs", () => {
      const result = InputSanitizer.sanitizeHtml("vbscript:msgbox(1)");
      expect(result).not.toContain("vbscript:");
    });

    it("removes event handlers", () => {
      const result = InputSanitizer.sanitizeHtml('<img onerror="alert(1)" src="x">');
      expect(result).not.toContain("onerror=");
    });

    it("removes iframes", () => {
      const result = InputSanitizer.sanitizeHtml('<iframe src="http://evil.com"></iframe>');
      expect(result).not.toContain("<iframe");
    });

    it("removes object tags", () => {
      const result = InputSanitizer.sanitizeHtml('<object data="evil.swf"></object>');
      expect(result).not.toContain("<object");
    });

    it("removes embed tags", () => {
      const result = InputSanitizer.sanitizeHtml('<embed src="evil.swf">');
      expect(result).not.toContain("<embed");
    });

    it("handles nested dangerous patterns like jajavascript:", () => {
      const result = InputSanitizer.sanitizeHtml("jajavascript:vascript:alert(1)");
      expect(result).not.toContain("javascript:");
    });

    it("preserves safe HTML", () => {
      const safe = "<p>Hello <strong>world</strong></p>";
      expect(InputSanitizer.sanitizeHtml(safe)).toBe(safe);
    });

    it("handles empty string", () => {
      expect(InputSanitizer.sanitizeHtml("")).toBe("");
    });
  });

  describe("sanitizeSearchQuery", () => {
    it("removes single quotes", () => {
      expect(InputSanitizer.sanitizeSearchQuery("it's a test")).not.toContain("'");
    });

    it("removes double-hyphen SQL comments", () => {
      expect(InputSanitizer.sanitizeSearchQuery("test -- comment")).not.toContain("--");
    });

    it("removes block comment openers", () => {
      expect(InputSanitizer.sanitizeSearchQuery("test /* comment")).not.toContain("/*");
    });

    it("removes wildcards", () => {
      expect(InputSanitizer.sanitizeSearchQuery("test*")).not.toContain("*");
    });

    it("trims whitespace", () => {
      expect(InputSanitizer.sanitizeSearchQuery("  hello  ")).toBe("hello");
    });

    it("limits to 500 chars", () => {
      const long = "a".repeat(600);
      expect(InputSanitizer.sanitizeSearchQuery(long)).toHaveLength(500);
    });
  });

  describe("sanitizeFilePath", () => {
    it("removes path traversal sequences", () => {
      expect(InputSanitizer.sanitizeFilePath("../../etc/passwd")).not.toContain("..");
    });

    it("removes angle brackets", () => {
      expect(InputSanitizer.sanitizeFilePath("/path/<evil>")).not.toMatch(/[<>]/);
    });

    it("removes shell metacharacters", () => {
      const result = InputSanitizer.sanitizeFilePath("/path/|rm -rf");
      expect(result).not.toContain("|");
    });

    it("trims whitespace", () => {
      expect(InputSanitizer.sanitizeFilePath("  /path/file  ")).toBe("/path/file");
    });

    it("preserves valid path", () => {
      expect(InputSanitizer.sanitizeFilePath("/var/www/html/file.txt")).toBe("/var/www/html/file.txt");
    });
  });

  describe("encodeOutput", () => {
    it("encodes ampersands", () => {
      expect(InputSanitizer.encodeOutput("a & b")).toBe("a &amp; b");
    });

    it("encodes less-than", () => {
      expect(InputSanitizer.encodeOutput("<div>")).toBe("&lt;div&gt;");
    });

    it("encodes double quotes", () => {
      expect(InputSanitizer.encodeOutput('"hello"')).toBe("&quot;hello&quot;");
    });

    it("encodes single quotes", () => {
      expect(InputSanitizer.encodeOutput("it's")).toBe("it&#x27;s");
    });

    it("preserves plain text", () => {
      expect(InputSanitizer.encodeOutput("hello world 123")).toBe("hello world 123");
    });
  });
});

describe("SecurityValidationError", () => {
  it("has name SecurityValidationError", () => {
    const err = new SecurityValidationError("test");
    expect(err.name).toBe("SecurityValidationError");
  });

  it("stores the message", () => {
    const err = new SecurityValidationError("validation failed");
    expect(err.message).toBe("validation failed");
  });

  it("stores issues array", () => {
    const issues = [{ message: "bad input" }];
    const err = new SecurityValidationError("failed", issues);
    expect(err.issues).toEqual(issues);
  });

  it("defaults to empty issues array", () => {
    const err = new SecurityValidationError("failed");
    expect(err.issues).toEqual([]);
  });

  it("is an instance of Error", () => {
    expect(new SecurityValidationError("x")).toBeInstanceOf(Error);
  });
});

describe("ToolSchemas", () => {
  describe("postData", () => {
    it("accepts valid post data", () => {
      const data = { title: "My Post", status: "draft" };
      expect(ToolSchemas.postData.parse(data)).toMatchObject(data);
    });

    it("rejects invalid status", () => {
      expect(() => ToolSchemas.postData.parse({ status: "invalid" })).toThrow();
    });

    it("accepts empty object (all fields optional)", () => {
      expect(ToolSchemas.postData.parse({})).toEqual({});
    });
  });

  describe("idParams", () => {
    it("accepts valid id", () => {
      expect(ToolSchemas.idParams.parse({ id: 1 })).toMatchObject({ id: 1 });
    });

    it("rejects missing id", () => {
      expect(() => ToolSchemas.idParams.parse({})).toThrow();
    });

    it("rejects non-positive id", () => {
      expect(() => ToolSchemas.idParams.parse({ id: 0 })).toThrow();
    });
  });

  describe("searchParams", () => {
    it("accepts valid search params", () => {
      expect(ToolSchemas.searchParams.parse({ query: "hello" })).toMatchObject({ query: "hello" });
    });

    it("rejects missing query", () => {
      expect(() => ToolSchemas.searchParams.parse({})).toThrow();
    });
  });

  describe("listParams", () => {
    it("accepts empty object", () => {
      expect(ToolSchemas.listParams.parse({})).toEqual({});
    });

    it("accepts valid pagination", () => {
      expect(ToolSchemas.listParams.parse({ page: 1, perPage: 10 })).toMatchObject({ page: 1, perPage: 10 });
    });

    it("rejects invalid order", () => {
      expect(() => ToolSchemas.listParams.parse({ order: "invalid" })).toThrow();
    });
  });
});

describe("SecurityLimiter", () => {
  beforeEach(() => {
    // Clean up any state from previous tests
    SecurityLimiter.cleanup();
  });

  it("allows first request for a new identifier", () => {
    expect(SecurityLimiter.checkRateLimit("test-user-unique-1")).toBe(true);
  });

  it("allows multiple requests under the limit", () => {
    const id = "test-user-unique-2";
    for (let i = 0; i < 10; i++) {
      expect(SecurityLimiter.checkRateLimit(id)).toBe(true);
    }
  });

  it("tracks different identifiers independently", () => {
    expect(SecurityLimiter.checkRateLimit("user-a-x1")).toBe(true);
    expect(SecurityLimiter.checkRateLimit("user-b-x1")).toBe(true);
  });

  it("cleanup runs without error", () => {
    SecurityLimiter.checkRateLimit("cleanup-test");
    expect(() => SecurityLimiter.cleanup()).not.toThrow();
  });
});

describe("isSafeContentUpdate", () => {
  const embed = '<script src="https://forms.test/a.js"></script><script>intake("x");</script>';
  const ld = '<script type="application/ld+json">{"a":1}</script>';
  const page = `<!-- wp:html --><div id="f"></div>${embed}<!-- /wp:html --><p>Old text</p>${ld}`;

  it("allows other edits, and edits to JSON-LD, while the scripts stay the same", () => {
    expect(isSafeContentUpdate(page, page)).toBe(true);
    expect(isSafeContentUpdate(page, page.replace("Old text", "New text"))).toBe(true);
    expect(isSafeContentUpdate(page, page.replace('"a":1', '"a":2'))).toBe(true);
    expect(isSafeContentUpdate("<p>a</p>", "<p>b</p>")).toBe(true);
  });

  it("allows edits around ordinary markup before the script", () => {
    const before = `<style>a > b{}</style><a title="1 > 0" href='#'>5 < 6</a><svg><path d="M0 0"/></svg><br/>${page}`;
    expect(isSafeContentUpdate(before, before.replace("Old", "New"))).toBe(true);
  });

  it("refuses when a malformed script would swallow the new text", () => {
    const opener = '<script a="></script><script>x()</script>';
    expect(isSafeContentUpdate(opener, opener.replace("><script>x", '>">alert(1)//<script>x'))).toBe(false);
    const closer = "<script>a()//</script\u00a0><script>b()</script>";
    expect(isSafeContentUpdate(closer, closer.replace("><script>b", ">\nalert(1)//<script>b"))).toBe(false);
  });

  it("allows edits next to letters whose lowercase form is longer, and to empty comments", () => {
    const before = `<p>\u0130stanbul</p><!---->${page}`;
    expect(isSafeContentUpdate(before, before.replace("Old", "New"))).toBe(true);
  });

  it("stays fast on content full of broken or repeated tags", () => {
    const start = Date.now();
    for (const part of ["<script>", "<script", "<script>a()</script>", "<a title=", "<style>", "<!--"]) {
      const big = part.repeat(Math.ceil(500_000 / part.length)) + "<script>a()</script>";
      isSafeContentUpdate(big, big + "x");
    }
    expect(Date.now() - start).toBeLessThan(5000);
  });

  it.each([
    ["adds a script", (p) => p + "<script>alert(1)</script>"],
    ["repeats a script", (p) => p + '<script>intake("x");</script>'],
    ["changes a script", (p) => p.replace('intake("x")', 'intake("y")')],
    ["changes a script address", (p) => p.replace("forms.test", "evil.test")],
    ["removes one script", (p) => p.replace('<script>intake("x");</script>', "")],
    ["reorders scripts", (p) => p.replace(embed, embed.replace(/(<script src.*?<\/script>)(.*)/, "$2$1"))],
    ["adds an event handler", (p) => p.replace("<p>", '<p onclick="x()">')],
    ["adds a javascript: link", (p) => p.replace("Old text", '<a href="javascript:x()">y</a>')],
    ["adds an unclosed script", (p) => p + "<script>alert(1)"],
    ["hides a script in a comment", (p) => p.replace(embed, `<!-- ${embed} -->`)],
    ["adds a <base>", (p) => '<base href="https://evil.test/">' + p],
    ["puts a script inside a JSON block's broken tag", (p) => p.replace("<div", `<a title="${ld}<div`)],
    ["adds an unclosed plaintext", (p) => "<plaintext></plaintext>" + p],
    ["adds a textarea with a false end", (p) => "<textarea></textareax>" + p + "</textarea>"],
    ["hides a comment in an odd attribute", (p) => p.replace(embed, `<a ="><!-- ">${embed} -->`)],
    ["builds a tag around a script", (p) => p.replace(embed, `<scr${embed}ipt>alert(1)</scr${embed}ipt>`)],
  ])("refuses an edit that %s", (_name, edit) => {
    expect(isSafeContentUpdate(page, edit(page))).toBe(false);
  });

  it.each([
    ["a comment", "<!-- ", " -->"],
    ["a textarea", "<textarea>", "</textarea>"],
    ["a template", "<template>", "</template>"],
    ["an attribute", '<div title="', '"></div>'],
    ["an attribute after a >", '<div title="a > b', '"></div>'],
    ["an svg", "<svg>", "</svg>"],
    ["a broken tag", "</<", ""],
  ])("refuses to bring a script to life that was inside %s", (_name, open, close) => {
    expect(isSafeContentUpdate(`${open}<script>x()</script>${close}`, "<script>x()</script>")).toBe(false);
  });
});
