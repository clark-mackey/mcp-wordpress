import { google } from "googleapis";
import { getErrorMessage } from "@/utils/error.js";
import type { SERPPositionData, KeywordSuggestion } from "../../../types/seo.js";

type SearchAnalyticsRow = {
  keys?: string[];
  clicks?: number;
  impressions?: number;
  ctr?: number;
  position?: number;
};

export class SearchConsoleProvider {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private webmasters: any;
  private verifiedSites: string[] | null = null;

  constructor(
    clientId: string,
    clientSecret: string,
    refreshToken: string,
    // Injected in tests to avoid real Google API calls
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    webmastersClient?: any,
  ) {
    if (webmastersClient) {
      this.webmasters = webmastersClient;
    } else {
      const auth = new google.auth.OAuth2(clientId, clientSecret);
      auth.setCredentials({ refresh_token: refreshToken });
      this.webmasters = google.webmasters({ version: "v3", auth });
    }
  }

  private dateRange(): { startDate: string; endDate: string } {
    const end = new Date();
    const start = new Date();
    start.setDate(end.getDate() - 28);
    const fmt = (d: Date) => d.toISOString().split("T")[0];
    return { startDate: fmt(start), endDate: fmt(end) };
  }

  /**
   * Resolves the exact Search Console property URL for a given site URL.
   * Prefer a matching URL-prefix property, then a matching domain property.
   */
  async resolvePropertyUrl(siteUrl: string): Promise<string> {
    if (!this.verifiedSites) {
      const res = await this.webmasters.sites.list();
      this.verifiedSites = (res.data.siteEntry ?? []).map((s: { siteUrl?: string }) => s.siteUrl ?? "");
    }

    const site = new URL(siteUrl);
    const properties = this.verifiedSites ?? [];
    const prefixes = properties.filter((property) => {
      try {
        const url = new URL(property);
        const prefix = url.pathname.replace(/\/+$/, "") || "/";
        return url.origin === site.origin &&
          (prefix === "/" || site.pathname === prefix || site.pathname.startsWith(`${prefix}/`));
      } catch {
        return false;
      }
    });
    prefixes.sort((a, b) => b.length - a.length);
    const domain = properties
      .filter((property) => property.startsWith("sc-domain:"))
      .find((property) => {
        const host = property.slice("sc-domain:".length).toLowerCase();
        return site.hostname === host || site.hostname.endsWith(`.${host}`);
      });
    const match = prefixes[0] ?? domain;
    if (!match) throw new Error(`No Search Console property matches ${siteUrl}`);
    return match;
  }

  /**
   * Query rows of the last 28 days. An API error is thrown, never turned into "no data", which reads as not ranking.
   */
  private async queryRows(
    siteUrl: string,
    keyword: string,
    operator: "EQUALS" | "CONTAINS",
    expression: string,
    rowLimit: number,
    page?: string,
  ): Promise<SearchAnalyticsRow[]> {
    const { startDate, endDate } = this.dateRange();
    try {
      const response = await this.webmasters.searchanalytics.query({
        siteUrl,
        requestBody: {
          startDate,
          endDate,
          dimensions: ["query"],
          dimensionFilterGroups: [{ filters: [
            { dimension: "QUERY", operator, expression },
            ...(page ? [{ dimension: "PAGE", operator: "EQUALS", expression: page }] : []),
          ] }],
          rowLimit,
        },
      });
      return response.data.rows ?? [];
    } catch (error) {
      throw new Error(`Search Console query for "${keyword}" failed: ${getErrorMessage(error)}`);
    }
  }

  /**
   * Fetches real SERP positions for each keyword from Google Search Console.
   * Uses the last 28 days of data.
   */
  async getPositions(siteUrl: string, keywords: string[], page?: string): Promise<SERPPositionData[]> {
    const resolvedUrl = await this.resolvePropertyUrl(siteUrl);
    const results: SERPPositionData[] = [];

    for (const keyword of keywords) {
      // EQUALS, because CONTAINS returns the best row of any longer query. Search Console stores queries in lower case.
      const [row] = await this.queryRows(resolvedUrl, keyword, "EQUALS", keyword.trim().toLowerCase(), 1, page);

      results.push({
        keyword,
        estimatedPosition: row?.position != null ? Math.round(row.position) : null,
        matchingPosts: [],
        contentScore: 0,
        checkedAt: new Date().toISOString(),
        clicks: row?.clicks ?? 0,
        impressions: row?.impressions ?? 0,
        ctr: row?.ctr ?? 0,
      });
    }

    return results;
  }

  /**
   * Returns top queries from Search Console that contain the seed keyword,
   * sorted by impressions descending, mapped to KeywordSuggestion format.
   */
  async getTopQueries(siteUrl: string, seedKeyword: string, limit = 25): Promise<KeywordSuggestion[]> {
    const resolvedUrl = await this.resolvePropertyUrl(siteUrl);

    const rows = await this.queryRows(resolvedUrl, seedKeyword, "CONTAINS", seedKeyword, limit);

    // Sort by impressions descending (API doesn't guarantee order)
    rows.sort((a, b) => (b.impressions ?? 0) - (a.impressions ?? 0));

    return rows.map((row) => {
      const query = row.keys?.[0] ?? seedKeyword;
      const impressions = row.impressions ?? 0;
      const position = row.position ?? 50;
      const isSeed = query === seedKeyword;

      return {
        keyword: query,
        type: isSeed ? "seed" : "related",
        estimatedVolume: impressions,
        // High position (rank 1-10) = high difficulty; lower ranks = lower difficulty
        difficulty: Math.min(100, Math.max(0, Math.round(100 - (position / 100) * 100))),
        relevance: isSeed ? 100 : 80,
        existingCoverage: row.clicks ?? 0,
      } satisfies KeywordSuggestion;
    });
  }
}
