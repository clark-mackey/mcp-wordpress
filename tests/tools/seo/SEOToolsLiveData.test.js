/**
 * wp_seo_get_live_data requires a postId, so it must return that item and nothing else.
 */
import { vi } from "vitest";
import { SEOTools } from "../../../dist/tools/seo/SEOTools.js";
import { WordPressClient } from "../../../dist/client/api.js";
import { WordPressAPIError } from "../../../dist/types/client.js";

const client = {
  config: {
    baseUrl: "https://example.com",
    auth: { method: "app-password", username: "user", appPassword: "test" },
  },
};

const item = (id, type) => ({
  id,
  type,
  title: { rendered: `Item ${id}` },
  excerpt: { rendered: "" },
  link: `https://example.com/${id}/`,
  modified: "2026-01-02T03:04:05",
  meta: { _yoast_wpseo_title: `SEO title ${id}` },
});

describe("wp_seo_get_live_data", () => {
  let request;

  beforeEach(() => {
    request = vi.spyOn(WordPressClient.prototype, "request").mockImplementation(async (_method, endpoint) => {
      if (endpoint.startsWith("plugins")) return [{ plugin: "wordpress-seo/wp-seo", status: "active" }];
      if (endpoint.startsWith("posts/123?")) return item(123, "post");
      if (endpoint.startsWith("pages/7?")) return item(7, "page");
      if (endpoint.startsWith("posts/503?")) return "<html><body>Down for maintenance</body></html>";
      if (/^(posts|pages)\/500\?/.test(endpoint)) throw new WordPressAPIError("Server error", 500);
      if (/^(posts|pages)\/\d+\?/.test(endpoint)) throw new WordPressAPIError("Invalid post ID.", 404);
      if (/^(posts|pages)(\?|$)/.test(endpoint)) return [item(1, "post")];
      return {};
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const live = (postId) => new SEOTools().getLiveSEOData(client, { postId });

  it("returns the requested post", async () => {
    const result = await live(123);

    expect(result.posts.map((post) => post.id)).toEqual([123]);
    expect(result.posts[0].seoData).toMatchObject({ hasTitle: true, plugin: "yoast" });
    expect(request.mock.calls.filter(([, endpoint]) => endpoint.startsWith("posts/123"))).toHaveLength(1);
  });

  it("returns a page when the ID is a page", async () => {
    const result = await live(7);

    expect(result.posts.map((post) => [post.id, post.type])).toEqual([[7, "page"]]);
  });

  it("fails for an unknown ID instead of returning other items", async () => {
    await expect(live(999)).rejects.toThrow("Invalid post ID.");
  });

  it("fails when WordPress answers with a page of HTML instead of the item", async () => {
    await expect(live(503)).rejects.toThrow("WordPress did not return post 503");
  });

  it("does not look for a page after an error other than 404", async () => {
    await expect(live(500)).rejects.toThrow("Server error");
    expect(request.mock.calls.some(([, endpoint]) => endpoint.startsWith("pages/"))).toBe(false);
  });
});
