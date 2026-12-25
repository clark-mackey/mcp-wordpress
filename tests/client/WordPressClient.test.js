/**
 * Tests for WordPressClient
 *
 * Basic test coverage for the main WordPress REST API client.
 * Tests core functionality, authentication, and error handling.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { WordPressClient } from "@/client/api.js";
import { WordPressAPIError, RateLimitError } from "@/types/client.js";

// Mock fetch
const mockFetch = vi.fn();
global.fetch = mockFetch;

// Mock logger to avoid console output
vi.mock("../../dist/utils/logger.js", () => {
  const mockLog = () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    time: vi.fn().mockImplementation((name, fn) => fn()),
  });
  return {
    LoggerFactory: {
      api: mockLog,
      client: mockLog,
    },
    startTimer: () => ({ end: () => 0 }),
  };
});

// Mock config
vi.mock("../../dist/config/Config.js", () => ({
  config: () => ({
    api: {
      timeout: 30000,
      retries: 3,
      rateLimitDelay: 1000,
    },
    cache: {
      enabled: false,
    },
    wordpress: {
      siteUrl: "",
      timeout: 30000,
      maxRetries: 3,
    },
    security: {
      rateLimit: 60,
    },
    app: {
      isProduction: false,
      isDevelopment: true,
      isTest: true,
    },
    error: {
      legacyLogsEnabled: false,
    },
    debug: {
      enabled: false,
    },
  }),
  ConfigHelpers: {
    getTimeout: vi.fn(() => 30000),
    shouldUseCache: vi.fn(() => false),
    isTest: vi.fn(() => true),
    shouldDebug: vi.fn(() => false),
  },
}));

// Helper: encode a string to UTF-8 Buffer (TextDecoder.decode() accepts Uint8Array/Buffer)
const utf8Buf = (text) => Buffer.from(text, "utf-8");

describe("WordPressClient", () => {
  let client;
  let mockResponse;

  beforeEach(() => {
    // Default successful response
    mockResponse = {
      ok: true,
      status: 200,
      headers: new Map([["content-type", "application/json"]]),
      json: vi.fn().mockResolvedValue({ id: 1, title: "Test" }),
      text: vi.fn().mockResolvedValue('{"id": 1, "title": "Test"}'),
      arrayBuffer: vi.fn().mockResolvedValue(utf8Buf('{"id": 1, "title": "Test"}')),
    };

    mockFetch.mockResolvedValue(mockResponse);

    const config = {
      baseUrl: "https://test.example.com",
      auth: {
        method: "app-password",
        username: "testuser",
        appPassword: "test pass word",
      },
    };

    client = new WordPressClient(config);
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("Constructor", () => {
    it("should initialize with basic configuration", () => {
      expect(client).toBeDefined();
      expect(client.config.baseUrl).toBe("https://test.example.com");
      expect(client.config.auth.method).toBe("app-password");
    });

    it("should handle default authentication method", () => {
      const minimalConfig = {
        baseUrl: "https://example.com",
        auth: {
          username: "user",
          appPassword: "pass",
        },
      };

      const minimalClient = new WordPressClient(minimalConfig);
      expect(minimalClient.config.auth.method).toBe("app-password");
    });

    it("should validate required configuration", () => {
      expect(() => new WordPressClient({})).toThrow();
    });

    describe("URL security (SSRF/HTTPS enforcement)", () => {
      const authConfig = { username: "user", appPassword: "pass" };
      const originalAllowPrivateUrls = process.env.ALLOW_PRIVATE_URLS;
      const originalAllowInsecureHttp = process.env.ALLOW_INSECURE_HTTP;

      afterEach(() => {
        if (originalAllowPrivateUrls === undefined) {
          delete process.env.ALLOW_PRIVATE_URLS;
        } else {
          process.env.ALLOW_PRIVATE_URLS = originalAllowPrivateUrls;
        }
        if (originalAllowInsecureHttp === undefined) {
          delete process.env.ALLOW_INSECURE_HTTP;
        } else {
          process.env.ALLOW_INSECURE_HTTP = originalAllowInsecureHttp;
        }
      });

      it("should reject http:// URLs by default", () => {
        delete process.env.ALLOW_INSECURE_HTTP;
        expect(() => new WordPressClient({ baseUrl: "http://example.com", auth: authConfig })).toThrow(
          /HTTP is not allowed/,
        );
      });

      it("should accept http:// URLs when ALLOW_INSECURE_HTTP=true", () => {
        process.env.ALLOW_INSECURE_HTTP = "true";
        expect(() => new WordPressClient({ baseUrl: "http://example.com", auth: authConfig })).not.toThrow();
      });

      it("should reject private/localhost/link-local hostnames by default", () => {
        delete process.env.ALLOW_PRIVATE_URLS;
        expect(() => new WordPressClient({ baseUrl: "https://localhost", auth: authConfig })).toThrow(
          /Private\/localhost/,
        );
        expect(() => new WordPressClient({ baseUrl: "https://169.254.169.254", auth: authConfig })).toThrow(
          /Private\/localhost/,
        );
      });

      it("should accept private/localhost hostnames when ALLOW_PRIVATE_URLS=true", () => {
        process.env.ALLOW_PRIVATE_URLS = "true";
        expect(() => new WordPressClient({ baseUrl: "https://localhost", auth: authConfig })).not.toThrow();
      });

      it("should reject IPv4-mapped IPv6 metadata addresses even in the hex form new URL() canonicalizes to", () => {
        delete process.env.ALLOW_PRIVATE_URLS;
        // new URL("https://[::ffff:169.254.169.254]/").hostname === "[::ffff:a9fe:a9fe]"
        expect(() => new WordPressClient({ baseUrl: "https://[::ffff:169.254.169.254]", auth: authConfig })).toThrow(
          /Private\/localhost/,
        );
      });
    });
  });

  describe("Authentication", () => {
    it("should set app-password authentication headers", async () => {
      await client.get("posts");

      expect(mockFetch).toHaveBeenCalled();
      const [_url, options] = mockFetch.mock.calls[0];
      expect(options.headers.Authorization).toMatch(/^Basic /);
    });

    it("should handle JWT authentication", async () => {
      const jwtConfig = {
        baseUrl: "https://test.example.com",
        auth: {
          method: "jwt",
          username: "testuser",
          password: "testpass",
          secret: "test-jwt-secret",
        },
      };

      const jwtClient = new WordPressClient(jwtConfig);

      // Mock JWT token response
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Map([["content-type", "application/json"]]),
        json: vi.fn().mockResolvedValue({ token: "jwt-token-123" }),
        text: vi.fn().mockResolvedValue('{"token": "jwt-token-123"}'),
        arrayBuffer: vi.fn().mockResolvedValue(utf8Buf('{"token": "jwt-token-123"}')),
      });

      await jwtClient.authenticate();
      expect(mockFetch).toHaveBeenCalled();
    });

    it("logs in before a normal JWT request and uses the token", async () => {
      const jwtClient = new WordPressClient({
        baseUrl: "https://test.example.com",
        auth: { method: "jwt", username: "user", password: "password", secret: "secret" },
      });
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ token: "token" }) });
      await jwtClient.get("posts");
      expect(mockFetch.mock.calls[0][0]).toContain("jwt-auth/v1/token");
      expect(mockFetch.mock.calls[1][1].headers.Authorization).toBe("Bearer token");
    });

    it("should handle basic authentication", async () => {
      const basicConfig = {
        baseUrl: "https://test.example.com",
        auth: {
          method: "basic",
          username: "testuser",
          password: "testpass",
        },
      };

      const basicClient = new WordPressClient(basicConfig);
      await basicClient.get("posts");

      const [_url, options] = mockFetch.mock.calls[0];
      expect(options.headers.Authorization).toMatch(/^Basic /);
    });
  });

  describe("HTTP Methods", () => {
    it("should make GET requests", async () => {
      const result = await client.get("posts");

      expect(mockFetch).toHaveBeenCalledWith(
        "https://test.example.com/wp-json/wp/v2/posts",
        expect.objectContaining({
          method: "GET",
          headers: expect.any(Object),
        }),
      );
      expect(result).toEqual({ id: 1, title: "Test" });
    });

    it("should keep the query string of an absolute endpoint", async () => {
      await client.get("https://test.example.com/wp-json/redirection/v1/redirect?filterBy%5Burl%5D=%2Fold&page=0");

      expect(mockFetch).toHaveBeenCalledWith(
        "https://test.example.com/wp-json/redirection/v1/redirect?filterBy%5Burl%5D=%2Fold&page=0",
        expect.objectContaining({ method: "GET" }),
      );
    });

    it("should make POST requests with data", async () => {
      const postData = { title: "New Post", content: "Content" };

      await client.post("posts", postData);

      expect(mockFetch).toHaveBeenCalledWith(
        "https://test.example.com/wp-json/wp/v2/posts",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify(postData),
          headers: expect.objectContaining({
            "Content-Type": "application/json",
          }),
        }),
      );
    });

    it("should make PUT requests", async () => {
      const putData = { id: 1, title: "Updated Post" };

      await client.put("posts/1", putData);

      expect(mockFetch).toHaveBeenCalledWith(
        "https://test.example.com/wp-json/wp/v2/posts/1",
        expect.objectContaining({
          method: "PUT",
          body: JSON.stringify(putData),
        }),
      );
    });

    it("should make DELETE requests", async () => {
      await client.delete("posts/1");

      expect(mockFetch).toHaveBeenCalledWith(
        "https://test.example.com/wp-json/wp/v2/posts/1",
        expect.objectContaining({
          method: "DELETE",
        }),
      );
    });
  });

  describe("Error Handling", () => {
    it("should handle 404 errors", async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 404,
        statusText: "Not Found",
        headers: new Map([["content-type", "application/json"]]),
        json: vi.fn().mockResolvedValue({
          code: "rest_post_invalid_id",
          message: "Invalid post ID",
        }),
        arrayBuffer: vi.fn().mockResolvedValue(utf8Buf('{"code":"rest_post_invalid_id","message":"Invalid post ID"}')),
      });

      const notFoundError = await client.get("posts/999").catch((e) => e);
      expect(notFoundError).toBeInstanceOf(WordPressAPIError);
      expect(notFoundError.statusCode).toBe(404);
    });

    it("should handle 401 authentication errors", async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 401,
        statusText: "Unauthorized",
        headers: new Map([["content-type", "application/json"]]),
        json: vi.fn().mockResolvedValue({
          code: "rest_forbidden",
          message: "Sorry, you are not allowed to do that",
        }),
        arrayBuffer: vi
          .fn()
          .mockResolvedValue(utf8Buf('{"code":"rest_forbidden","message":"Sorry, you are not allowed to do that"}')),
      });

      // A bare 401 on a non-media endpoint surfaces as WordPressAPIError with statusCode 401
      // (not the AuthenticationError subclass, which is used for media-upload 401s and handshake failures) —
      // this must survive to the caller so ToolRegistry's isAuthenticationError() can act on it.
      const authError = await client.get("posts").catch((e) => e);
      expect(authError).toBeInstanceOf(WordPressAPIError);
      expect(authError.statusCode).toBe(401);
    });

    it("should handle 429 rate limit errors", async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 429,
        statusText: "Too Many Requests",
        headers: new Map([
          ["content-type", "application/json"],
          ["retry-after", "60"],
        ]),
        json: vi.fn().mockResolvedValue({
          code: "rest_too_many_requests",
          message: "Too many requests",
        }),
        arrayBuffer: vi
          .fn()
          .mockResolvedValue(utf8Buf('{"code":"rest_too_many_requests","message":"Too many requests"}')),
      });

      const rateLimitError = await client.get("posts").catch((e) => e);
      expect(rateLimitError).toBeInstanceOf(RateLimitError);
      expect(rateLimitError.statusCode).toBe(429);
      expect(rateLimitError.code).toBe("rate_limit_exceeded");
    });

    it("should handle 403 forbidden errors", async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 403,
        statusText: "Forbidden",
        headers: new Map([["content-type", "application/json"]]),
        json: vi.fn().mockResolvedValue({
          code: "rest_forbidden",
          message: "Sorry, you are not allowed to do that",
        }),
        arrayBuffer: vi
          .fn()
          .mockResolvedValue(utf8Buf('{"code":"rest_forbidden","message":"Sorry, you are not allowed to do that"}')),
      });

      const forbiddenError = await client.get("posts").catch((e) => e);
      expect(forbiddenError).toBeInstanceOf(WordPressAPIError);
      expect(forbiddenError.statusCode).toBe(403);
      // WordPress's own error code must survive: it is what lets callers tell a capability
      // denial (rest_forbidden) from a bare 403 produced by a firewall or security plugin.
      expect(forbiddenError.code).toBe("rest_forbidden");
    });

    it("keeps the WordPress error code and data from a JSON error body", async () => {
      const body = '{"code":"rest_cannot_view","message":"Sorry, you cannot view this.","data":{"status":403}}';
      mockFetch.mockResolvedValue({
        ok: false,
        status: 403,
        statusText: "Forbidden",
        headers: new Map([["content-type", "application/json"]]),
        json: vi.fn().mockResolvedValue(JSON.parse(body)),
        arrayBuffer: vi.fn().mockResolvedValue(utf8Buf(body)),
      });

      const error = await client.get("settings").catch((e) => e);
      expect(error.code).toBe("rest_cannot_view");
      expect(error.data).toEqual({ status: 403 });
      expect(error.message).toBe("Sorry, you cannot view this.");
    });

    // Regression: a media-upload 403 was wrapped in AuthenticationError, whose constructor rewrites the
    // status to 401 and drops the WordPress code — so wp_upload_media kept saying "check your credentials"
    // for a capability or plugin denial.
    it("keeps a media-upload 403 as a 403 permission error with its WordPress code", async () => {
      const body =
        '{"code":"rest_cannot_create","message":"Sorry, you are not allowed to upload files.","data":{"status":403}}';
      mockFetch.mockResolvedValue({
        ok: false,
        status: 403,
        statusText: "Forbidden",
        headers: new Map([["content-type", "application/json"]]),
        json: vi.fn().mockResolvedValue(JSON.parse(body)),
        arrayBuffer: vi.fn().mockResolvedValue(utf8Buf(body)),
      });

      const error = await client.post("media", {}).catch((e) => e);

      expect(error).toBeInstanceOf(WordPressAPIError);
      expect(error.name).toBe("WordPressAPIError");
      expect(error.statusCode).toBe(403);
      expect(error.code).toBe("rest_cannot_create");
      expect(error.message).toContain("Media upload blocked");
      expect(error.message).toContain("Sorry, you are not allowed to upload files.");
    });

    it("still reports a media-upload 401 as an authentication error", async () => {
      const body = '{"code":"rest_cannot_create","message":"You are not logged in."}';
      mockFetch.mockResolvedValue({
        ok: false,
        status: 401,
        statusText: "Unauthorized",
        headers: new Map([["content-type", "application/json"]]),
        json: vi.fn().mockResolvedValue(JSON.parse(body)),
        arrayBuffer: vi.fn().mockResolvedValue(utf8Buf(body)),
      });

      const error = await client.post("media", {}).catch((e) => e);

      expect(error.name).toBe("AuthenticationError");
      expect(error.statusCode).toBe(401);
    });

    it("leaves the error code undefined when the 403 body is not JSON (e.g. a firewall page)", async () => {
      const body = "<html><body>Access denied</body></html>";
      mockFetch.mockResolvedValue({
        ok: false,
        status: 403,
        statusText: "Forbidden",
        headers: new Map([["content-type", "text/html"]]),
        arrayBuffer: vi.fn().mockResolvedValue(utf8Buf(body)),
      });

      const error = await client.get("posts").catch((e) => e);
      expect(error.statusCode).toBe(403);
      expect(error.code).toBeUndefined();
    });

    it("should handle network errors", async () => {
      mockFetch.mockRejectedValue(new Error("Network error"));

      await expect(client.get("posts")).rejects.toThrow("Network error");
    });

    it("retries a read on an error cause but does not retry a write", async () => {
      const failure = () => new Error("fetch failed", { cause: { code: "ECONNRESET" } });
      mockFetch.mockRejectedValueOnce(failure()).mockResolvedValueOnce(mockResponse);
      await client.get("posts");
      expect(mockFetch).toHaveBeenCalledTimes(2);
      mockFetch.mockClear();
      mockFetch.mockRejectedValueOnce(failure());
      await expect(client.request("POST", "posts", {}, { idempotent: true })).rejects.toThrow();
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it("should retry on ECONNRESET (normalized to 'Network connection lost')", async () => {
      const successResponse = {
        ok: true,
        status: 200,
        headers: new Map([["content-type", "application/json"]]),
        arrayBuffer: vi.fn().mockResolvedValue(utf8Buf('{"id": 1}')),
      };

      mockFetch.mockRejectedValueOnce(new Error("ECONNRESET")).mockResolvedValueOnce(successResponse);

      const result = await client.get("posts");

      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(result).toEqual({ id: 1 });
    });

    it("preserves statusCode when retries are exhausted on a persistent 5xx error", async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 503,
        statusText: "Service Unavailable",
        headers: new Map([["content-type", "application/json"]]),
        arrayBuffer: vi.fn().mockResolvedValue(utf8Buf('{"code":"internal_error","message":"Service Unavailable"}')),
      });

      const exhaustedError = await client.get("posts").catch((e) => e);

      // Default maxRetries is 3 (WORDPRESS_MAX_RETRIES), and GET is always retry-eligible.
      expect(mockFetch).toHaveBeenCalledTimes(3);
      expect(exhaustedError).toBeInstanceOf(WordPressAPIError);
      expect(exhaustedError.statusCode).toBe(503);
    });

    it("wraps with the actual attempt count (not the configured max) when a non-retryable error breaks early", async () => {
      mockFetch.mockRejectedValue(new Error("Unexpected client failure"));

      const earlyBreakError = await client.get("posts").catch((e) => e);

      // "Unexpected client failure" matches none of shouldRetryError's retryable patterns, so
      // the loop must break after exactly 1 attempt — the wrapped message must reflect that
      // reality, not the configured maxAttempts (3), which would misleadingly claim 3 attempts.
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(earlyBreakError.message).toContain("Request failed after 1 attempt:");
    });

    it("includes the network error code that fetch keeps in error.cause", async () => {
      mockFetch.mockRejectedValue(
        new TypeError("fetch failed", { cause: Object.assign(new Error(""), { code: "ECONNREFUSED" }) }),
      );

      const error = await client.get("posts").catch((e) => e);

      expect(error.message).toBe("Request failed after 1 attempt: fetch failed (ECONNREFUSED)");
    });

    it("keeps the HTTP status when users/me answers with a page instead of JSON", async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Map([["content-type", "text/html"]]),
        arrayBuffer: vi.fn().mockResolvedValue(utf8Buf("<html>Login</html>")),
      });

      const error = await client.requestWithMetadata("GET", "users/me?context=edit").catch((e) => e);

      expect(error.message).toContain("Invalid JSON response");
      // Without a status, wp_test_auth would call a site that answered unreachable
      expect(error.statusCode).toBe(200);
    });

    it("cuts a non-JSON error page short instead of putting all of it in the message", async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 401,
        statusText: "Unauthorized",
        headers: new Map([["content-type", "text/html"]]),
        arrayBuffer: vi.fn().mockResolvedValue(utf8Buf(`<h1>Blocked by firewall</h1>${"x".repeat(5000)}`)),
      });

      const error = await client.get("posts").catch((e) => e);

      expect(error.statusCode).toBe(401);
      expect(error.message).toContain("Blocked by firewall");
      expect(error.message).toHaveLength(500);
    });

    it("does not retry a POST after an ambiguous network failure (avoids duplicate mutation)", async () => {
      // Simulates: the server actually processed the POST, but the connection
      // reset before the client saw the response. Retrying here would risk
      // creating a second resource server-side.
      const successResponse = {
        ok: true,
        status: 201,
        headers: new Map([["content-type", "application/json"]]),
        arrayBuffer: vi.fn().mockResolvedValue(utf8Buf('{"id": 1}')),
      };

      mockFetch.mockRejectedValueOnce(new Error("ECONNRESET")).mockResolvedValueOnce(successResponse);

      await expect(client.post("posts", { title: "New Post" })).rejects.toThrow();

      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it("retries a POST after an ambiguous network failure only when explicitly marked idempotent", async () => {
      const successResponse = {
        ok: true,
        status: 201,
        headers: new Map([["content-type", "application/json"]]),
        arrayBuffer: vi.fn().mockResolvedValue(utf8Buf('{"id": 1}')),
      };

      mockFetch.mockRejectedValueOnce(new Error("ECONNRESET")).mockResolvedValueOnce(successResponse);

      const result = await client.post("posts", { title: "New Post" }, { idempotent: true });

      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(result).toEqual({ id: 1 });
    });

    it("should handle malformed JSON responses", async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Map([["content-type", "application/json"]]),
        json: vi.fn().mockRejectedValue(new Error("Invalid JSON")),
        text: vi.fn().mockResolvedValue("invalid json"),
        arrayBuffer: vi.fn().mockResolvedValue(utf8Buf("invalid json")),
      });

      const result = await client.get("posts");
      expect(result).toBe("invalid json");
    });
  });

  describe("URL Construction", () => {
    it("should build correct URLs with base path", () => {
      const url = client.buildUrl("posts");
      expect(url).toBe("https://test.example.com/wp-json/wp/v2/posts");
    });

    it("should handle query parameters", () => {
      const url = client.buildUrl("posts", { per_page: 10, status: "publish" });
      expect(url).toBe("https://test.example.com/wp-json/wp/v2/posts?per_page=10&status=publish");
    });

    it("should handle trailing slashes correctly", () => {
      const clientWithSlash = new WordPressClient({
        baseUrl: "https://test.example.com/",
        auth: { method: "app-password", username: "user", appPassword: "pass" },
      });

      const url = clientWithSlash.buildUrl("posts");
      expect(url).toBe("https://test.example.com/wp-json/wp/v2/posts");
    });
  });

  describe("Absolute endpoint origin guard", () => {
    it("should send same-origin absolute URLs with auth headers", async () => {
      await client.get("https://test.example.com/wp-json/seopress/v1/posts/1");

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [url, options] = mockFetch.mock.calls[0];
      expect(url).toBe("https://test.example.com/wp-json/seopress/v1/posts/1");
      expect(options.headers.Authorization).toMatch(/^Basic /);
    });

    it.each([
      ["another host", "https://evil.example.net/wp-json/wp/v2/posts"],
      ["a www/non-www mismatch", "https://www.test.example.com/wp-json/wp/v2/posts"],
      ["a lookalike host suffix", "https://test.example.com.evil.net/wp-json/wp/v2/posts"],
      ["userinfo pointing elsewhere", "https://test.example.com@evil.example.net/wp-json/wp/v2/posts"],
      ["a different port", "https://test.example.com:8443/wp-json/wp/v2/posts"],
      ["an uppercase scheme", "HTTPS://evil.example.net/wp-json/wp/v2/posts"],
      ["a mixed-case scheme", "Https://evil.example.net/wp-json/wp/v2/posts"],
      ["a scheme without slashes", "https:evil.example.net/wp-json/wp/v2/posts"],
    ])("should reject %s without calling fetch", async (_label, endpoint) => {
      const before = client.stats.totalRequests;

      await expect(client.request("PUT", endpoint, { title: "x" })).rejects.toThrow(WordPressAPIError);
      await expect(client.get(endpoint)).rejects.toThrow(/configured site origin https:\/\/test\.example\.com/);

      expect(mockFetch).not.toHaveBeenCalled();
      expect(client.stats.totalRequests).toBe(before);
    });

    it("should send a same-origin absolute URL with an uppercase scheme to the site, not as a relative path", async () => {
      await client.get("HTTPS://test.example.com/wp-json/seopress/v1/posts/1");

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch.mock.calls[0][0]).toBe("https://test.example.com/wp-json/seopress/v1/posts/1");
    });

    it("should reject an http:// downgrade of the site host when insecure HTTP is allowed", async () => {
      const original = process.env.ALLOW_INSECURE_HTTP;
      process.env.ALLOW_INSECURE_HTTP = "true";
      try {
        await expect(client.get("http://test.example.com/wp-json/wp/v2/posts")).rejects.toThrow(WordPressAPIError);
        expect(mockFetch).not.toHaveBeenCalled();
      } finally {
        if (original === undefined) delete process.env.ALLOW_INSECURE_HTTP;
        else process.env.ALLOW_INSECURE_HTTP = original;
      }
    });

    it("should leave relative endpoints on the site's REST API", async () => {
      await client.get("//evil.example.net/posts");

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch.mock.calls[0][0]).toBe("https://test.example.com/wp-json/wp/v2/evil.example.net/posts");
    });
  });

  describe("Request Options", () => {
    it("should set correct headers", async () => {
      await client.get("posts");

      const [_url, options] = mockFetch.mock.calls[0];
      expect(options.headers).toEqual(
        expect.objectContaining({
          "User-Agent": expect.stringMatching(/mcp-wordpress/),
          "Content-Type": "application/json",
          Authorization: expect.any(String),
        }),
      );
    });

    it("sends the login header fallback only when WORDPRESS_AUTH_HEADER_FALLBACK=true", async () => {
      await client.get("posts");
      expect(mockFetch.mock.calls[0][1].headers["X-MCP-WP-Auth"]).toBeUndefined();

      process.env.WORDPRESS_AUTH_HEADER_FALLBACK = "true";
      try {
        await client.get("pages");
        const headers = mockFetch.mock.calls[1][1].headers;
        expect(headers["X-MCP-WP-Auth"]).toBe(headers.Authorization);
      } finally {
        delete process.env.WORDPRESS_AUTH_HEADER_FALLBACK;
      }
    });

    it("never follows a redirect while the fallback header is on", async () => {
      process.env.WORDPRESS_AUTH_HEADER_FALLBACK = "true";
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 301,
        headers: { get: (name) => (name === "location" ? "https://elsewhere.example/wp-json/wp/v2/posts" : null) },
      });
      try {
        await expect(client.get("posts")).rejects.toThrow(/redirected/);
        expect(mockFetch.mock.calls[0][1].redirect).toBe("manual");
      } finally {
        delete process.env.WORDPRESS_AUTH_HEADER_FALLBACK;
      }
    });

    it("never follows a redirect with API-key auth, since fetch would forward X-API-Key", async () => {
      const apiKeyClient = new WordPressClient({
        baseUrl: "https://test.example.com",
        auth: { method: "api-key", apiKey: "secret-key" },
      });
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 302,
        headers: { get: (name) => (name === "location" ? "https://elsewhere.example/wp-json/wp/v2/posts" : null) },
      });

      await expect(apiKeyClient.get("posts")).rejects.toMatchObject({ code: "REDIRECT_BLOCKED", statusCode: 302 });
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch.mock.calls[0][1].headers["X-API-Key"]).toBe("secret-key");
      expect(mockFetch.mock.calls[0][1].redirect).toBe("manual");
    });

    it("never follows a redirect with cookie auth, since fetch would forward X-WP-Nonce", async () => {
      const cookieClient = new WordPressClient({
        baseUrl: "https://test.example.com",
        auth: { method: "cookie", nonce: "nonce-123" },
      });
      await cookieClient.get("posts");
      expect(mockFetch.mock.calls[0][1].headers["X-WP-Nonce"]).toBe("nonce-123");
      expect(mockFetch.mock.calls[0][1].redirect).toBe("manual");
    });

    it("never follows a redirect when a caller passes a credential header in any case", async () => {
      await client.request("GET", "posts", null, { headers: { "x-api-key": "caller-key" } });
      expect(mockFetch.mock.calls[0][1].redirect).toBe("manual");
    });

    it("lets fetch follow redirects when only Authorization carries credentials", async () => {
      await client.get("posts");
      expect(mockFetch.mock.calls[0][1].redirect).toBeUndefined();
    });

    describe("redirected POST", () => {
      const redirectTo = (status, location) => ({
        ok: false,
        status,
        headers: new Map([["location", location]]),
      });
      const created = () => ({
        ok: true,
        status: 201,
        headers: new Map([["content-type", "application/json"]]),
        arrayBuffer: vi.fn().mockResolvedValue(utf8Buf('{"id": 7}')),
      });

      it.each([301, 302, 303])("refuses a %i, which fetch would follow as a GET", async (status) => {
        mockFetch.mockResolvedValueOnce(redirectTo(status, "https://www.test.example.com/wp-json/wp/v2/categories"));

        await expect(client.post("categories", { name: "News" })).rejects.toMatchObject({
          code: "REDIRECT_BLOCKED",
          statusCode: status,
        });
        expect(mockFetch).toHaveBeenCalledTimes(1);
        expect(mockFetch.mock.calls[0][1].redirect).toBe("manual");
      });

      it.each([307, 308])("still follows a same-origin %i with the method and body intact", async (status) => {
        mockFetch.mockResolvedValueOnce(redirectTo(status, "/wp-json/wp/v2/categories/"));
        mockFetch.mockResolvedValueOnce(created());

        await expect(client.post("categories", { name: "News" })).resolves.toEqual({ id: 7 });
        const [url, options] = mockFetch.mock.calls[1];
        expect(url).toBe("https://test.example.com/wp-json/wp/v2/categories/");
        expect(options).toMatchObject({ method: "POST", body: '{"name":"News"}', redirect: "manual" });
      });

      it("refuses a 308 to another origin, where fetch would drop the login", async () => {
        mockFetch.mockResolvedValueOnce(redirectTo(308, "https://www.test.example.com/wp-json/wp/v2/categories"));

        await expect(client.post("categories", { name: "News" })).rejects.toMatchObject({ code: "REDIRECT_BLOCKED" });
        expect(mockFetch).toHaveBeenCalledTimes(1);
      });

      it("gives the Site URL advice only when the redirect leaves the site", async () => {
        mockFetch.mockResolvedValueOnce(redirectTo(301, "/wp-json/wp/v2/moved/"));
        const sameSite = await client.post("categories", { name: "News" }).catch((e) => e);
        expect(sameSite.code).toBe("REDIRECT_BLOCKED");
        expect(sameSite.message).toContain("/wp-json/wp/v2/moved/");
        expect(sameSite.message).not.toContain("as the Site URL");

        mockFetch.mockResolvedValueOnce(redirectTo(301, "https://www.test.example.com/wp-json/wp/v2/categories"));
        await expect(client.post("categories", { name: "News" })).rejects.toThrow("as the Site URL");
      });

      it.each([undefined, "https://"])("refuses a redirect with the unusable location %s", async (location) => {
        mockFetch.mockResolvedValueOnce(redirectTo(308, location));

        await expect(client.post("categories", { name: "News" })).rejects.toMatchObject({ code: "REDIRECT_BLOCKED" });
      });

      it("releases the connection of a refused redirect", async () => {
        const cancel = vi.fn().mockResolvedValue(undefined);
        mockFetch.mockResolvedValueOnce({ ...redirectTo(301, "/elsewhere"), body: { cancel } });

        await expect(client.post("categories", { name: "News" })).rejects.toMatchObject({ code: "REDIRECT_BLOCKED" });
        expect(cancel).toHaveBeenCalledTimes(1);
      });

      it("stops a same-origin redirect loop", async () => {
        mockFetch.mockResolvedValue(redirectTo(308, "/wp-json/wp/v2/categories"));

        await expect(client.post("categories", { name: "News" })).rejects.toMatchObject({ code: "REDIRECT_BLOCKED" });
        expect(mockFetch.mock.calls.length).toBeLessThanOrEqual(6);
      });
    });

    describe.each(["PUT", "PATCH", "DELETE"])("redirected %s", (method) => {
      const redirectTo = (status, location) => ({ ok: false, status, headers: new Map([["location", location]]) });

      it("refuses a 303, which fetch would follow as a GET", async () => {
        mockFetch.mockResolvedValueOnce(redirectTo(303, "/wp-json/wp/v2/posts"));

        await expect(client.request(method, "posts/5", { title: "New" })).rejects.toMatchObject({
          code: "REDIRECT_BLOCKED",
          statusCode: 303,
        });
        expect(mockFetch).toHaveBeenCalledTimes(1);
      });

      it.each([301, 302, 307, 308])("still follows a same-origin %i with the method intact", async (status) => {
        mockFetch.mockResolvedValueOnce(redirectTo(status, "/wp-json/wp/v2/posts/5/"));

        await expect(client.request(method, "posts/5", { title: "New" })).resolves.toMatchObject({ id: 1 });
        const [url, options] = mockFetch.mock.calls[1];
        expect(url).toBe("https://test.example.com/wp-json/wp/v2/posts/5/");
        expect(options).toMatchObject({ method, redirect: "manual" });
      });
    });

    describe("index.php fallback", () => {
      const answer = (status, body, headers = {}) => ({
        ok: status < 300,
        status,
        headers: new Map(Object.entries(headers)),
        arrayBuffer: vi.fn().mockResolvedValue(utf8Buf(body)),
      });
      const noPermalinks = () => answer(404, "<html>Not Found</html>");

      it.each(["POST", "PUT", "PATCH", "DELETE"])("reports an unreadable %s answer, not a 404", async (method) => {
        mockFetch.mockResolvedValueOnce(noPermalinks());
        mockFetch.mockResolvedValueOnce(answer(200, 'PHP Warning: oops {"id":5}'));

        await expect(client.request(method, "posts/5", { title: "New" })).rejects.toMatchObject({
          code: "INVALID_JSON_RESPONSE",
          statusCode: 200,
        });
        expect(mockFetch).toHaveBeenCalledTimes(2);
      });

      it("reports a fallback server error instead of the original 404", async () => {
        mockFetch.mockResolvedValueOnce(noPermalinks()).mockResolvedValueOnce(answer(503, "unavailable"));
        await expect(client.post("posts", {})).rejects.toMatchObject({ statusCode: 503 });
      });

      it("reports a lost connection on a write, not a 404, since it may have been saved", async () => {
        mockFetch.mockResolvedValueOnce(noPermalinks());
        mockFetch.mockRejectedValueOnce(new Error("socket hang up"));

        await expect(client.post("posts", { title: "New" })).rejects.toThrow("Network connection lost");
        expect(mockFetch).toHaveBeenCalledTimes(2);
      });

      it("follows a same-origin 308 with the method and body intact", async () => {
        mockFetch.mockResolvedValueOnce(noPermalinks());
        mockFetch.mockResolvedValueOnce(answer(308, "", { location: "/blog/index.php?rest_route=/wp/v2/posts" }));
        mockFetch.mockResolvedValueOnce(answer(201, '{"id":9}'));

        await expect(client.post("posts", { title: "New" })).resolves.toEqual({ id: 9 });
        const [url, options] = mockFetch.mock.calls[2];
        expect(url).toBe("https://test.example.com/blog/index.php?rest_route=/wp/v2/posts");
        expect(options).toMatchObject({ method: "POST", body: '{"title":"New"}' });
      });

      it("reports a refused redirect when the first 404 did not come from WordPress", async () => {
        mockFetch.mockResolvedValueOnce(noPermalinks());
        mockFetch.mockResolvedValueOnce(answer(301, "", { location: "https://www.test.example.com/" }));

        await expect(client.post("posts", { title: "New" })).rejects.toMatchObject({ code: "REDIRECT_BLOCKED" });
      });

      it("keeps WordPress's own 404 when the fallback is redirected", async () => {
        mockFetch.mockResolvedValueOnce(answer(404, '{"code":"rest_post_invalid_id","message":"Invalid post ID."}'));
        mockFetch.mockResolvedValueOnce(answer(301, "", { location: "https://www.test.example.com/" }));

        await expect(client.delete("posts/999")).rejects.toMatchObject({
          code: "rest_post_invalid_id",
          statusCode: 404,
        });
      });

      it("keeps the 404 of a GET whose fallback answers with a page", async () => {
        mockFetch.mockResolvedValueOnce(noPermalinks());
        mockFetch.mockResolvedValueOnce(answer(200, "<html>Home</html>"));

        await expect(client.get("posts/5")).rejects.toMatchObject({ statusCode: 404 });
      });
    });

    it("refuses redirects on the JWT token request so credentials are not resent", async () => {
      const jwtClient = new WordPressClient({
        baseUrl: "https://test.example.com",
        auth: { method: "jwt", username: "testuser", password: "testpass", secret: "test-jwt-secret" },
      });
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Map([["content-type", "application/json"]]),
        json: vi.fn().mockResolvedValue({ token: "jwt-token-123" }),
        text: vi.fn().mockResolvedValue('{"token": "jwt-token-123"}'),
        arrayBuffer: vi.fn().mockResolvedValue(utf8Buf('{"token": "jwt-token-123"}')),
      });

      await jwtClient.authenticate();
      const [url, options] = mockFetch.mock.calls[0];
      expect(url).toBe("https://test.example.com/wp-json/jwt-auth/v1/token");
      expect(options.redirect).toBe("error");
    });

    it("should handle custom headers", async () => {
      const customHeaders = { "X-Custom-Header": "test-value" };

      await client.request("GET", "posts", null, {
        headers: customHeaders,
      });

      const [_url, options] = mockFetch.mock.calls[0];
      expect(options.headers["X-Custom-Header"]).toBe("test-value");
    });

    it("should set timeout", async () => {
      await client.get("posts");

      const [_url, options] = mockFetch.mock.calls[0];
      expect(options.signal).toBeDefined();
    });
  });

  describe("WordPress-specific Methods", () => {
    it("should get posts", async () => {
      const postsBody = JSON.stringify([
        { id: 1, title: { rendered: "Post 1" } },
        { id: 2, title: { rendered: "Post 2" } },
      ]);
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Map([["content-type", "application/json"]]),
        json: vi.fn().mockResolvedValue([
          { id: 1, title: { rendered: "Post 1" } },
          { id: 2, title: { rendered: "Post 2" } },
        ]),
        text: vi.fn().mockResolvedValue(postsBody),
        arrayBuffer: vi.fn().mockResolvedValue(utf8Buf(postsBody)),
      });

      const posts = await client.getPosts();
      expect(posts).toHaveLength(2);
      expect(posts[0].title.rendered).toBe("Post 1");
    });

    it("should get posts with parameters", async () => {
      await client.getPosts({ per_page: 5, status: "publish" });

      const [url] = mockFetch.mock.calls[0];
      expect(url).toContain("per_page=5");
      expect(url).toContain("status=publish");
    });

    it("should get single post", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Map([["content-type", "application/json"]]),
        json: vi.fn().mockResolvedValue({ id: 1, title: { rendered: "Single Post" } }),
        text: vi.fn().mockResolvedValue('{"id": 1, "title": {"rendered": "Single Post"}}'),
        arrayBuffer: vi.fn().mockResolvedValue(utf8Buf('{"id": 1, "title": {"rendered": "Single Post"}}')),
      });

      const post = await client.getPost(1);
      expect(post.id).toBe(1);
      expect(post.title.rendered).toBe("Single Post");
    });

    it("should create posts", async () => {
      const newPost = {
        title: "New Post",
        content: "Post content",
        status: "draft",
      };

      const createBody = JSON.stringify({ id: 3, ...newPost });
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 201,
        headers: new Map([["content-type", "application/json"]]),
        json: vi.fn().mockResolvedValue({ id: 3, ...newPost }),
        text: vi.fn().mockResolvedValue(createBody),
        arrayBuffer: vi.fn().mockResolvedValue(utf8Buf(createBody)),
      });

      const result = await client.createPost(newPost);
      expect(result.id).toBe(3);
      expect(result.title).toBe("New Post");
    });

    it("should update posts", async () => {
      const updatedPost = { id: 1, title: "Updated Title" };

      const updateBody = JSON.stringify(updatedPost);
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Map([["content-type", "application/json"]]),
        json: vi.fn().mockResolvedValue(updatedPost),
        text: vi.fn().mockResolvedValue(updateBody),
        arrayBuffer: vi.fn().mockResolvedValue(utf8Buf(updateBody)),
      });

      const result = await client.updatePost(updatedPost);
      expect(result.title).toBe("Updated Title");
    });

    it("should delete posts", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Map([["content-type", "application/json"]]),
        json: vi.fn().mockResolvedValue({ deleted: true, previous: { id: 1 } }),
        text: vi.fn().mockResolvedValue('{"deleted": true, "previous": {"id": 1}}'),
        arrayBuffer: vi.fn().mockResolvedValue(utf8Buf('{"deleted": true, "previous": {"id": 1}}')),
      });

      const result = await client.deletePost(1);
      expect(result.deleted).toBe(true);
    });
  });

  describe("Statistics and Monitoring", () => {
    it("should track request statistics", async () => {
      await client.get("posts");
      await client.get("pages");

      const stats = client.stats;
      expect(stats.totalRequests).toBe(2);
      expect(stats.successfulRequests).toBe(2);
    });

    it("should track error statistics", async () => {
      mockFetch.mockRejectedValue(new Error("Network error"));

      try {
        await client.get("posts");
      } catch (_e) {
        // Expected error
      }

      const stats = client.stats;
      expect(stats.totalRequests).toBe(1);
      expect(stats.failedRequests).toBe(1);
    });
  });

  describe("Edge Cases", () => {
    it("should handle empty responses", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Map([["content-type", "application/json"]]),
        json: vi.fn().mockResolvedValue(null),
        text: vi.fn().mockResolvedValue("null"),
        arrayBuffer: vi.fn().mockResolvedValue(utf8Buf("null")),
      });

      const result = await client.get("posts");
      expect(result).toBeNull();
    });

    it("should handle non-JSON responses", async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Map([["content-type", "text/html"]]),
        json: vi.fn().mockRejectedValue(new Error("Not JSON")),
        text: vi.fn().mockResolvedValue("<html>Not JSON</html>"),
        arrayBuffer: vi.fn().mockResolvedValue(utf8Buf("<html>Not JSON</html>")),
      });

      const result = await client.get("posts");
      expect(result).toBe("<html>Not JSON</html>");
    });

    it.each(["POST", "PUT", "PATCH", "DELETE"])("rejects a %s answered with a page instead of JSON", async (method) => {
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Map([["content-type", "text/html"]]),
        arrayBuffer: vi.fn().mockResolvedValue(utf8Buf(`<html>Down for maintenance</html>${"x".repeat(5000)}`)),
      });

      const error = await client.request(method, "pages/5", { title: "New" }, { idempotent: true }).catch((e) => e);

      expect(error).toBeInstanceOf(WordPressAPIError);
      expect(error).toMatchObject({ code: "INVALID_JSON_RESPONSE", statusCode: 200 });
      expect(error.message).toContain("Down for maintenance");
      expect(error.message).toContain("may or may not have been saved");
      expect(error.message.length).toBeLessThan(800);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it("keeps the error code when the page text looks like a network error", async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Map(),
        arrayBuffer: vi.fn().mockResolvedValue(utf8Buf("<html>Upstream said ECONNRESET</html>")),
      });

      await expect(
        client.request("PUT", "posts/5", { title: "New" }, { idempotent: true, retries: 2 }),
      ).rejects.toMatchObject({ code: "INVALID_JSON_RESPONSE", statusCode: 200 });
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["direct", []],
      ["index.php fallback", [404]],
    ])("keeps a new application password out of the error (%s)", async (_label, firstStatuses) => {
      for (const status of firstStatuses) {
        mockFetch.mockResolvedValueOnce({
          ok: false,
          status,
          headers: new Map(),
          arrayBuffer: vi.fn().mockResolvedValue(utf8Buf("<html>Not Found</html>")),
        });
      }
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 201,
        headers: new Map(),
        arrayBuffer: vi.fn().mockResolvedValue(utf8Buf('PHP Warning: oops {"password":"not-a-real-password"}')),
      });

      const error = await client.createApplicationPassword(1, "Test app").catch((e) => e);

      expect(error).toMatchObject({ code: "INVALID_JSON_RESPONSE" });
      expect(error.message).toContain("may or may not have been saved");
      expect(error.message).not.toContain("not-a-real-password");
    });

    it("accepts a write with an empty body", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Map(),
        arrayBuffer: vi.fn().mockResolvedValue(utf8Buf("")),
      });

      await expect(client.delete("posts/1")).resolves.toBeNull();
    });

    it("should handle very large responses", async () => {
      const largeArray = Array.from({ length: 1000 }, (_, i) => ({ id: i, title: `Post ${i}` }));
      const largeBody = JSON.stringify(largeArray);
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Map([["content-type", "application/json"]]),
        json: vi.fn().mockResolvedValue(largeArray),
        text: vi.fn().mockResolvedValue(largeBody),
        arrayBuffer: vi.fn().mockResolvedValue(utf8Buf(largeBody)),
      });

      const result = await client.get("posts");
      expect(result).toHaveLength(1000);
    });
  });
});
