/**
 * wp_seo_generate_schema returns markup that is ready to publish, so it must hold real site data and the caller's
 * customData, and leave out what is unknown.
 */
import { vi } from "vitest";
import { SEOTools } from "../../../dist/tools/seo/SEOTools.js";
import { WordPressAPIError } from "../../../dist/types/client.js";

const SITE = "https://shop.example.org";
let nextId = 9400;

const generate = async (schemaType, { customData, getSiteSettings, content = "<p>Text</p>" } = {}) => {
  // A new ID per call, because results are cached per post.
  const id = nextId++;
  const client = {
    getSiteUrl: () => SITE,
    getSiteSettings: getSiteSettings ?? vi.fn(async () => ({ title: "Example Shop", description: "Hand tools" })),
    getPost: vi.fn(async () => ({
      id,
      title: { rendered: "Post title" },
      content: { rendered: content },
      excerpt: { rendered: "" },
      link: `${SITE}/post/`,
      date: "2026-01-02T03:04:05",
      modified: "2026-01-02T03:04:05",
      author: 1,
    })),
  };
  return new SEOTools().generateSchema(client, { postId: id, schemaType, customData });
};

describe("wp_seo_generate_schema data", () => {
  it("names the real site", async () => {
    expect(await generate("Organization")).toMatchObject({
      name: "Example Shop",
      description: "Hand tools",
      url: SITE,
    });
    expect((await generate("BreadcrumbList")).itemListElement[0].item).toBe(SITE);
  });

  it("falls back to the host name when the account may not read the settings", async () => {
    const getSiteSettings = vi.fn(async () => {
      throw new WordPressAPIError("Sorry, you are not allowed to do that.", 403);
    });

    expect(await generate("Organization", { getSiteSettings })).toMatchObject({ name: "shop.example.org", url: SITE });
  });

  it("does not invent a rating, a reviewed item or an author", async () => {
    const review = await generate("Review");

    expect(review).not.toHaveProperty("reviewRating");
    expect(review).not.toHaveProperty("author");
    expect(review.itemReviewed).toEqual({ "@type": "Thing" });
  });

  it("keeps a rating found in the content", async () => {
    const review = await generate("Review", { content: "<p>I give it 4 out of 5.</p>" });

    expect(review.reviewRating).toMatchObject({ ratingValue: 4, bestRating: 5 });
  });

  it.each([
    ["an upload path", '<p>Nice.</p><img src="https://shop.example.org/uploads/2026/01/k.jpg">'],
    ["opening hours", "<p>Open 24/7.</p>"],
    ["a share of people", "<p>3 out of 10 people agree.</p>"],
    ["a large number", "<p>Used by 8 out of 10,000 shops.</p>"],
    ["part of a decimal number", "<p>It gets 4,5 out of 5.</p>"],
  ])("does not read %s as a rating", async (_what, content) => {
    expect(await generate("Review", { content })).not.toHaveProperty("reviewRating");
  });

  it.each(["<h2>4.5 out of 5</h2><p>Great value.</p>", "<p>We give it 4.5 out of 5 stars overall.</p>"])(
    "reads the rating in %s",
    async (content) => {
      expect((await generate("Review", { content })).reviewRating).toMatchObject({ ratingValue: 4.5, bestRating: 5 });
    },
  );

  it("fails on a temporary settings error instead of publishing the host name as the site name", async () => {
    const getSiteSettings = vi.fn(async () => {
      throw new WordPressAPIError("Server error", 500);
    });

    await expect(generate("Organization", { getSiteSettings })).rejects.toThrow("Server error");
  });

  it("does not invent an event date", async () => {
    expect(await generate("Event")).not.toHaveProperty("startDate");
  });

  it("merges customData over the generated values", async () => {
    const event = await generate("Event", { customData: { startDate: "2027-03-01T19:00", name: "Open day" } });

    expect(event).toMatchObject({ "@type": "Event", startDate: "2027-03-01T19:00", name: "Open day" });
  });
});
