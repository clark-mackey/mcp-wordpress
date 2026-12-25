import { WordPressClient } from "@/client/api.js";
import { WordPressAPIError } from "@/types/client.js";
import type { MCPToolSchema } from "@/types/mcp.js";
import { CreatePageRequest, PostQueryParams as PageQueryParams, UpdatePageRequest } from "@/types/wordpress.js";
import { isPermissionError, preserveToolError } from "@/utils/error.js";
import { isUnsafeWordPressContent } from "@/security/InputValidator.js";
import { displayTitle, htmlToPlainText } from "@/utils/htmlText.js";
import {
  CONTENT_VIEW_PROPERTIES,
  ContentViewOptions,
  contentView,
  formatModified,
  wantsContentView,
} from "./format.js";
import { pageHint, parseId, parseIdAndForce, toolParams } from "./params.js";
import { countedText } from "@/server/toolResult.js";

/**
 * Provides tools for managing pages on a WordPress site.
 * This class encapsulates tool definitions and their corresponding handlers.
 */
export class PageTools {
  /**
   * Retrieves the list of page management tools.
   * @returns An array of MCPTool definitions.
   */
  public getTools(): Array<{
    name: string;
    description: string;
    inputSchema?: MCPToolSchema;
    handler: (client: WordPressClient, params: Record<string, unknown>) => Promise<unknown>;
  }> {
    return [
      {
        name: "wp_list_pages",
        description: "Lists pages from a WordPress site, with filters.",
        inputSchema: {
          type: "object",
          properties: {
            per_page: {
              type: "number",
              description: "Number of items to return per page (max 100).",
            },
            search: {
              type: "string",
              description: "Limit results to those matching a search term.",
            },
            status: {
              type: "string",
              description: "Filter by page status.",
              enum: ["publish", "future", "draft", "pending", "private"],
            },
            page: {
              type: "number",
              minimum: 1,
              description: "Page of results to return (default 1).",
            },
            orderby: {
              type: "string",
              description: "Sort field.",
              enum: ["date", "modified", "title", "slug", "id", "parent", "menu_order", "author"],
            },
            order: {
              type: "string",
              description: "Sort direction.",
              enum: ["asc", "desc"],
            },
            parent: {
              type: "number",
              description: "Only children of this page ID; 0 for top-level pages.",
            },
          },
          required: [],
        },
        handler: this.handleListPages.bind(this),
      },
      {
        name: "wp_get_page",
        description:
          "Retrieves a single page by its ID, optionally including its content as raw source for editing. " +
          "Pages can be tens of thousands of characters: to change part of one, read just that part with `find` " +
          "and change it with wp_edit_content.",
        inputSchema: {
          type: "object",
          properties: {
            id: {
              type: "number",
              description: "The unique identifier for the page.",
            },
            include_content: {
              type: "boolean",
              description:
                "If true, includes the full page content as raw source (context=edit), preserving Gutenberg block markup for editing. Default: false",
            },
            ...CONTENT_VIEW_PROPERTIES,
          },
          required: ["id"],
        },
        handler: this.handleGetPage.bind(this),
      },
      {
        name: "wp_create_page",
        description: "Creates a new page.",
        inputSchema: {
          type: "object",
          properties: {
            title: {
              type: "string",
              description: "The title for the page.",
            },
            content: {
              type: "string",
              description: "The content for the page, in HTML format.",
            },
            status: {
              type: "string",
              description: "The publishing status for the page.",
              enum: ["publish", "draft", "pending", "private"],
            },
            parent: {
              type: "number",
              description: "ID of the parent page; 0 makes it top level.",
            },
            featured_media: {
              type: "number",
              description: "Media ID of the featured image; 0 removes it.",
            },
          },
          required: ["title"],
        },
        handler: this.handleCreatePage.bind(this),
      },
      {
        name: "wp_update_page",
        description: "Updates an existing page.",
        inputSchema: {
          type: "object",
          properties: {
            id: {
              type: "number",
              description: "The ID of the page to update.",
            },
            title: {
              type: "string",
              description: "The new title for the page.",
            },
            content: {
              type: "string",
              description: "The new content for the page, in HTML format.",
            },
            status: {
              type: "string",
              description: "The new status for the page.",
              enum: ["publish", "draft", "pending", "private"],
            },
            parent: {
              type: "number",
              description: "ID of the parent page; 0 makes it top level.",
            },
            featured_media: {
              type: "number",
              description: "Media ID of the featured image; 0 removes it.",
            },
          },
          required: ["id"],
        },
        handler: this.handleUpdatePage.bind(this),
      },
      {
        name: "wp_delete_page",
        description: "Deletes a page.",
        inputSchema: {
          type: "object",
          properties: {
            id: {
              type: "number",
              description: "The ID of the page to delete.",
            },
            force: {
              type: "boolean",
              description: "If true, permanently delete. If false, move to trash. Defaults to false.",
            },
          },
          required: ["id"],
        },
        handler: this.handleDeletePage.bind(this),
      },
      {
        name: "wp_get_page_revisions",
        description: "Retrieves revisions for a specific page.",
        inputSchema: {
          type: "object",
          properties: {
            id: {
              type: "number",
              description: "The ID of the page to get revisions for.",
            },
          },
          required: ["id"],
        },
        handler: this.handleGetPageRevisions.bind(this),
      },
    ];
  }

  public async handleListPages(client: WordPressClient, params: Record<string, unknown>): Promise<unknown> {
    const queryParams = toolParams<PageQueryParams>(params);
    try {
      const pages = await client.getPages(queryParams);
      if (pages.length === 0) {
        return countedText("No pages found matching the criteria.", 0);
      }
      const content =
        `Found ${pages.length} pages:\n\n` +
        pages
          .map(
            (p) =>
              `- ID ${p.id}: **${displayTitle(p.title.rendered)}** (${p.status})\n  Link: ${p.link}\n  Last modified: ${formatModified(p)}`,
          )
          .join("\n") +
        pageHint(pages.length, params);
      return countedText(content, pages.length);
    } catch (_error) {
      preserveToolError("Failed to list pages", _error);
    }
  }

  public async handleGetPage(client: WordPressClient, params: Record<string, unknown>): Promise<unknown> {
    const id = parseId(params);
    const view = toolParams<ContentViewOptions & { include_content?: boolean }>(params);
    const include_content = view.include_content === true || wantsContentView(view);
    try {
      let page;
      if (include_content) {
        try {
          page = await client.getPage(id, "edit");
        } catch (error) {
          if (!isPermissionError(error)) {
            throw error;
          }
          // Credentials lack edit capability for context=edit — fall back to rendered content
          page = await client.getPage(id, "view");
        }
      } else {
        page = await client.getPage(id, "view");
      }
      let content =
        `**Page Details (ID: ${page.id})**\n\n` +
        `- **Title:** ${displayTitle(page.title.rendered)}\n` +
        `- **Status:** ${page.status}\n` +
        `- **Link:** ${page.link}\n` +
        `- **Date:** ${new Date(page.date).toLocaleString()}\n` +
        `- **Parent:** ${page.parent ? page.parent : "none (top level)"}\n` +
        `- **Featured image:** ${page.featured_media ? `media ${page.featured_media}` : "none"}`;

      if (include_content) {
        content +=
          `\n\n**Content:**\n\n` + `${contentView(page.content.raw ?? page.content.rendered ?? "", view) || "(empty)"}`;
      }

      return content;
    } catch (_error) {
      preserveToolError("Failed to get page", _error);
    }
  }

  public async handleCreatePage(client: WordPressClient, params: Record<string, unknown>): Promise<unknown> {
    const createParams = toolParams<CreatePageRequest>(params);
    try {
      // Defense-in-depth: the Zod schema at the MCP tool boundary (ToolRegistry.ts) already
      // rejects unmistakable XSS vectors in `content` via isUnsafeWordPressContent. Re-check
      // here rather than running content through the allowlist-based sanitizeHtml(), which
      // strips/escapes Gutenberg <!-- wp:* --> block markup and corrupts ordinary
      // block-editor page content.
      if (createParams.content !== undefined && isUnsafeWordPressContent(createParams.content)) {
        throw new WordPressAPIError(
          "Unsafe content (script tag, javascript: URL, or event handler). Do not remove existing scripts or embeds to get past this; ask the user to make the edit in WP admin.",
          400,
          "INVALID_PARAMETER",
        );
      }
      const page = await client.createPage(createParams);
      return `✅ Page created successfully!\n- ID: ${page.id}\n- Title: ${displayTitle(page.title.rendered)}\n- Link: ${page.link}`;
    } catch (_error) {
      preserveToolError("Failed to create page", _error);
    }
  }

  public async handleUpdatePage(client: WordPressClient, params: Record<string, unknown>): Promise<unknown> {
    const updateParams = toolParams<UpdatePageRequest & { id: number }>(params);
    try {
      if (updateParams.content !== undefined && isUnsafeWordPressContent(updateParams.content)) {
        throw new WordPressAPIError(
          "Unsafe content (script tag, javascript: URL, or event handler). Do not remove existing scripts or embeds to get past this; ask the user to make the edit in WP admin.",
          400,
          "INVALID_PARAMETER",
        );
      }
      const page = await client.updatePage(updateParams);
      return `✅ Page ${page.id} updated successfully.`;
    } catch (_error) {
      preserveToolError("Failed to update page", _error);
    }
  }

  public async handleDeletePage(client: WordPressClient, params: Record<string, unknown>): Promise<unknown> {
    const { id, force } = parseIdAndForce(params);
    try {
      const result = await client.deletePage(id, force);
      const action = force ? "permanently deleted" : "moved to trash";

      if (result?.deleted === false) {
        throw new Error(
          `WordPress refused to delete page ${id}. The page may be protected or the operation was rejected.`,
        );
      }

      if (result?.deleted) {
        const title = htmlToPlainText(result.previous?.title?.rendered);
        return title ? `✅ Page "${title}" has been ${action}.` : `✅ Page ${id} has been ${action}.`;
      }

      // Some WordPress installations return empty/null responses on successful deletion
      return `✅ Page ${id} has been ${action}.`;
    } catch (_error) {
      preserveToolError("Failed to delete page", _error);
    }
  }

  public async handleGetPageRevisions(client: WordPressClient, params: Record<string, unknown>): Promise<unknown> {
    const id = parseId(params);
    try {
      const revisions = await client.getPageRevisions(id);
      if (revisions.length === 0) {
        return `No revisions found for page ${id}.`;
      }
      const content =
        `Found ${revisions.length} revisions for page ${id}:\n\n` +
        revisions
          .map((r) => `- ID ${r.id}: Revision by user ID ${r.author} at ${new Date(r.modified).toLocaleString()}`)
          .join("\n");
      return content;
    } catch (_error) {
      preserveToolError("Failed to get page revisions", _error);
    }
  }
}

export default PageTools;
