/**
 * Output regressions for the smaller list/info tools: category/tag/comment pagination, term name
 * decoding, wp_cache_info's configuration values and the users roles summary.
 */
import { vi } from "vitest";
import { TaxonomyTools } from "../../dist/tools/taxonomies.js";
import { CommentTools } from "../../dist/tools/comments.js";
import { UserTools } from "../../dist/tools/users.js";
import { PageTools } from "../../dist/tools/pages.js";
import { MediaTools } from "../../dist/tools/media.js";
import { SiteTools } from "../../dist/tools/site.js";
import { handleListPosts } from "../../dist/tools/posts/PostHandlers.js";
import { CacheTools } from "../../dist/tools/cache.js";
import { CachedWordPressClient } from "../../dist/client/CachedWordPressClient.js";
import { SecurityConfig } from "../../dist/security/SecurityConfig.js";
import { pageHint } from "../../dist/tools/params.js";

const toolByName = (instance, name) => instance.getTools().find((t) => t.name === name);

describe("pageHint", () => {
  it("is empty while the page is not full", () => {
    expect(pageHint(3, {})).toBe("");
    expect(pageHint(9, { per_page: 10 })).toBe("");
  });

  it("points at the next page once a page is full (WordPress defaults to 10 per page)", () => {
    expect(pageHint(10, {})).toContain("`page=2`");
    expect(pageHint(20, { per_page: 20, page: 3 })).toContain("`page=4`");
    expect(pageHint(20, { per_page: 20, page: 3 })).toContain("Page 3");
  });

  it("suggests a larger per_page only while one is allowed", () => {
    expect(pageHint(99, { per_page: 99 })).toContain("or raise `per_page` (max 100).");

    const atMaximum = pageHint(100, { per_page: 100 });
    expect(atMaximum).toContain("request `page=2`.");
    expect(atMaximum).not.toContain("raise `per_page`");
  });

  it("tolerates non-numeric params", () => {
    expect(pageHint(10, { per_page: "x", page: null })).toContain("`page=2`");
  });
});

describe("list tool pagination parameters", () => {
  // Regression: these tools had no per_page/page in their schema, so the argument validator dropped
  // them and every listing was silently capped at WordPress's default of 10.
  it.each([
    ["wp_list_categories", new TaxonomyTools()],
    ["wp_list_tags", new TaxonomyTools()],
    ["wp_list_comments", new CommentTools()],
  ])("%s accepts per_page and page", (name, instance) => {
    const { properties } = toolByName(instance, name).inputSchema;
    expect(properties.per_page).toMatchObject({ type: "number" });
    expect(properties.page).toMatchObject({ type: "number" });
  });
});

describe("wp_list_categories / wp_list_tags output", () => {
  const tools = new TaxonomyTools();

  it("decodes entity-encoded term names", async () => {
    const client = { getCategories: vi.fn().mockResolvedValue([{ id: 1, name: "Tips &amp; Tricks", count: 4 }]) };

    const text = await tools.handleListCategories(client, {});

    expect(text).toContain("**Tips & Tricks**");
    expect(text).not.toContain("&amp;");
  });

  it("points at the next page when a full page came back", async () => {
    const tags = Array.from({ length: 10 }, (_, i) => ({ id: i + 1, name: `t${i}`, count: 0 }));
    const client = { getTags: vi.fn().mockResolvedValue(tags) };

    const text = await tools.handleListTags(client, {});

    expect(text).toContain("`page=2`");
  });

  it("forwards per_page and page to the client", async () => {
    const client = { getCategories: vi.fn().mockResolvedValue([{ id: 1, name: "A", count: 0 }]) };

    await tools.handleListCategories(client, { per_page: 50, page: 2 });

    expect(client.getCategories).toHaveBeenCalledWith({ per_page: 50, page: 2 });
  });
});

describe("wp_list_comments output", () => {
  it("points at the next page when a full page came back", async () => {
    const comments = Array.from({ length: 10 }, (_, i) => ({
      id: i + 1,
      author_name: "A",
      post: 1,
      date: "2024-01-01T00:00:00",
      status: "approved",
      content: { rendered: "<p>hi</p>" },
    }));
    const client = { getComments: vi.fn().mockResolvedValue(comments) };

    const text = await new CommentTools().handleListComments(client, {});

    expect(text).toContain("`page=2`");
  });
});

// Regression: these lists printed "Found 10 ..." for a full default page, as if nothing else existed.
describe("page, media and user lists that fill a page", () => {
  const pages = (count) =>
    Array.from({ length: count }, (_, i) => ({
      id: i + 1,
      title: { rendered: `Page ${i + 1}` },
      status: "publish",
      link: `https://x.example/${i + 1}`,
      modified: "2024-01-01T00:00:00",
    }));
  const media = (count) =>
    Array.from({ length: count }, (_, i) => ({
      id: i + 1,
      title: { rendered: `File ${i + 1}` },
      mime_type: "image/png",
      source_url: `https://x.example/${i + 1}.png`,
    }));
  const users = (count) =>
    Array.from({ length: count }, (_, i) => ({ id: i + 1, name: `U${i + 1}`, slug: `u${i + 1}` }));

  const lists = [
    ["wp_list_pages", new PageTools(), "getPages", pages],
    ["wp_list_media", new MediaTools(), "getMedia", media],
    ["wp_list_users", new UserTools(), "getUsers", users],
  ];

  it.each(lists)("%s ends a full page with the next-page note", async (name, instance, method, items) => {
    const { handler } = toolByName(instance, name);

    const byDefault = await handler({ [method]: vi.fn().mockResolvedValue(items(10)) }, {});
    const explicit = await handler({ [method]: vi.fn().mockResolvedValue(items(20)) }, { per_page: 20, page: 3 });

    expect(byDefault.endsWith(pageHint(10, {}))).toBe(true);
    expect(explicit.endsWith(pageHint(20, { per_page: 20, page: 3 }))).toBe(true);
  });

  it.each(lists)("%s adds no note to a page that is not full", async (name, instance, method, items) => {
    const text = await toolByName(instance, name).handler({ [method]: vi.fn().mockResolvedValue(items(9)) }, {});

    expect(text).not.toContain("more may exist");
  });

  it("wp_list_users keeps the note on the streaming path (more than 30 users)", async () => {
    const { handler } = toolByName(new UserTools(), "wp_list_users");

    const full = await handler({ getUsers: vi.fn().mockResolvedValue(users(40)) }, { per_page: 40 });
    const notFull = await handler({ getUsers: vi.fn().mockResolvedValue(users(40)) }, { per_page: 100 });

    expect(full).toContain("`page=2`");
    expect(notFull).not.toContain("more may exist");
  });

  it("wp_list_users labels the count as this page's size, not the site total", async () => {
    const { handler } = toolByName(new UserTools(), "wp_list_users");

    const text = await handler({ getUsers: vi.fn().mockResolvedValue(users(10)) }, {});

    expect(text).toContain("**Users Summary**: 10 on this page");
    expect(text).not.toContain("total users");
  });
});

describe("wp_search_site result cap", () => {
  const results = (count) =>
    Array.from({ length: count }, (_, i) => ({
      id: i + 1,
      title: `R${i + 1}`,
      url: `https://x.example/${i + 1}`,
      type: "post",
      subtype: "post",
    }));
  const search = (count, params = {}) =>
    new SiteTools().handleSearchSite({ search: vi.fn().mockResolvedValue(results(count)) }, { term: "r", ...params });

  it("says more may exist when the page is full, without naming inputs the tool does not accept", async () => {
    const text = await search(10);

    expect(text).toContain("more may exist");
    expect(text).not.toMatch(/`(per_)?page/);
  });

  it("suggests setting type only when the search did not set it", async () => {
    expect(await search(10)).toContain("or set `type`");

    const typed = await search(10, { type: "post" });
    expect(typed).toContain("use a more specific `term`.");
    expect(typed).not.toContain("set `type`");
  });

  it("does not claim a result count that differs from the list", async () => {
    const text = await search(12);

    expect(text).toContain("more may exist");
    expect(text).not.toContain("first 10");
  });

  it("adds no note below the cap", async () => {
    expect(await search(9)).not.toContain("more may exist");
  });
});

// Regression: the streaming formatter printed titles only, so a large list could not be acted on.
describe("large lists keep the fields needed to act on an item", () => {
  it("prints every post ID and link above 50 posts", async () => {
    const posts = Array.from({ length: 51 }, (_, i) => ({
      id: 1000 + i,
      title: { rendered: `Post ${i}` },
      excerpt: { rendered: "" },
      status: "publish",
      date: "2024-01-01T00:00:00",
      link: `https://x.example/post-${i}/`,
    }));

    const text = await handleListPosts({ getPosts: vi.fn().mockResolvedValue(posts) }, { per_page: 100 });

    for (const post of posts) {
      expect(text).toContain(`ID ${post.id}: **${post.title.rendered}**\n`);
      expect(text).toContain(`${post.link}\n`);
    }
  });

  it("prints every user ID above 30 users, and roles when WordPress returned them", async () => {
    const users = Array.from({ length: 31 }, (_, i) => ({
      id: 500 + i,
      name: `User ${i}`,
      slug: `user${i}`,
      ...(i === 0 ? { roles: ["editor", "author"] } : {}),
    }));

    const text = await new UserTools().handleListUsers({ getUsers: vi.fn().mockResolvedValue(users) }, {});

    for (const user of users) {
      expect(text).toContain(`ID ${user.id}: **${user.name}**\n`);
    }
    expect(text).toContain("Roles: editor, author\n");
    expect(text.match(/Roles:/g)).toHaveLength(1);
  });
});

// Regression: the streaming header said "processed total" and "Status: Complete" above the next-page note.
describe("large lists do not present one page as the whole site", () => {
  const items = Array.from({ length: 100 }, (_, i) => ({
    id: i + 1,
    name: `User ${i}`,
    title: { rendered: `Post ${i}` },
    status: "publish",
    date: "2024-01-01T00:00:00",
  }));

  it.each([
    ["users", (params) => new UserTools().handleListUsers({ getUsers: vi.fn().mockResolvedValue(items) }, params)],
    ["posts", (params) => handleListPosts({ getPosts: vi.fn().mockResolvedValue(items) }, params)],
  ])("scopes the %s summary and status to this page", async (_label, list) => {
    const text = await list({ per_page: 100 });

    expect(text).toContain("100 items displayed, 100 processed on this page\n");
    expect(text).toContain("**Status**: This page is complete\n");
    expect(text).not.toContain("processed total");
    expect(text).toContain("`page=2`");
  });
});

describe("wp_list_users roles summary", () => {
  const baseUser = { id: 1, name: "Ann", slug: "ann", description: "", url: "" };

  // Regression: without list_users/edit capability WordPress omits `roles`, and the summary line
  // printed "Roles Distribution: " with nothing after it.
  it("says the distribution is restricted instead of printing an empty line", async () => {
    const client = {
      getSiteUrl: () => "https://x.example",
      getUsers: vi.fn().mockResolvedValue([baseUser, { ...baseUser, id: 2, slug: "bob" }]),
    };

    const text = await new UserTools().handleListUsers(client, {});

    expect(text).toContain("**Roles Distribution**: Restricted (requires admin)");
    expect(text).not.toMatch(/Roles Distribution\*\*: ?(\n|$)/);
  });

  it("still lists the distribution when roles are available", async () => {
    const client = {
      getSiteUrl: () => "https://x.example",
      getUsers: vi.fn().mockResolvedValue([
        { ...baseUser, roles: ["editor"] },
        { ...baseUser, id: 2, slug: "bob", roles: ["editor"] },
        { ...baseUser, id: 3, slug: "cy", roles: ["author"] },
      ]),
    };

    const text = await new UserTools().handleListUsers(client, {});

    expect(text).toContain("**Roles Distribution**: editor: 2, author: 1");
  });
});

describe("wp_cache_info configuration", () => {
  function cachedClient() {
    const client = {
      getCacheStats: vi.fn().mockReturnValue({
        cache: { totalSize: 3, hitRate: 0.5, hits: 3, misses: 3, evictions: 0, expirations: 0 },
        invalidation: { queueSize: 0, rulesCount: 1, processing: false },
      }),
    };
    return Object.setPrototypeOf(client, CachedWordPressClient.prototype);
  }

  // Regression: these were the literal strings "Configured in SecurityConfig.cache.maxSize" etc.
  it("reports the effective cache settings, not pointers to where they are configured", async () => {
    const tools = new CacheTools(new Map([["default", cachedClient()]]));
    const info = await toolByName(tools, "wp_cache_info").handler(cachedClient(), {});

    expect(info.cache_configuration).toEqual({
      max_size: SecurityConfig.cache.maxSize,
      default_ttl: expect.stringMatching(/^\d+ ?(seconds?|minutes?|hours?)/),
      default_ttl_ms: SecurityConfig.cache.defaultTTL,
      lru_enabled: SecurityConfig.cache.enableLRU,
      stats_enabled: SecurityConfig.cache.enableStats,
    });
    expect(JSON.stringify(info)).not.toContain("Configured in SecurityConfig");
  });

  it("derives the TTL presets from the configured values", async () => {
    const tools = new CacheTools(new Map([["default", cachedClient()]]));
    const info = await toolByName(tools, "wp_cache_info").handler(cachedClient(), {});

    expect(info.ttl_presets.static_data).toBe("4 hours (site settings, user roles)");
    expect(info.ttl_presets.semi_static_data).toBe("2 hours (categories, tags, user profiles)");
    expect(info.ttl_presets.dynamic_data).toBe("15 minutes (posts, pages, comments)");
    expect(info.ttl_presets.session_data).toBe("30 minutes (authentication, current user)");
    expect(info.ttl_presets.realtime_data).toBe("1 minute (real-time data)");
  });
});
