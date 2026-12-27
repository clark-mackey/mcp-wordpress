import { WordPressClient } from "@/client/api.js";
import { isSafeContentUpdate, isUnsafeWordPressContent } from "@/security/InputValidator.js";
import { WordPressAPIError } from "@/types/client.js";
import type { WordPressPost } from "@/types/wordpress.js";
import { pluginRestUrl, readFresh } from "./pluginRest.js";

type ContentType = "page" | "post";

/** Link WordPress adds in edit context only when this account may save scripts. */
const UNFILTERED_HTML_LINK = "wp:action-unfiltered-html";

/** Reads a page or post as stored. Bypasses the client cache: callers compare with it or write it back. */
export async function readStored(client: WordPressClient, type: ContentType, id: number): Promise<WordPressPost> {
  const path = `${type}s/${id}`;
  return readFresh<WordPressPost>(client, pluginRestUrl(client, "wp/v2", `${path}?context=edit`), path);
}

/**
 * Refuses content that holds a script or another XSS vector, except when its scripts are exactly those the
 * stored page or post already has. Content without any script passes, as it always did. Pass `stored` when it was just read; otherwise it is read when needed.
 */
export async function assertSafeUpdate(
  client: WordPressClient,
  type: ContentType,
  id: number,
  content: string,
  stored?: WordPressPost,
): Promise<void> {
  if (!isUnsafeWordPressContent(content)) return;
  const current = stored ?? (await readStored(client, type, id));
  if (current.content?.raw === undefined || !isSafeContentUpdate(current.content.raw, content)) {
    throw new WordPressAPIError(
      "Unsafe content (script tag, javascript: URL, or event handler). Scripts already on the page may stay, but only " +
        "exactly as they are and in the same order. Do not remove existing scripts or embeds to get past this; " +
        "ask the user to make the edit in WP admin.",
      400,
      "INVALID_PARAMETER",
    );
  }
  if (!(UNFILTERED_HTML_LINK in (current._links ?? {}))) {
    throw new WordPressAPIError(
      `This ${type} contains a script, and this WordPress account may not save scripts (no unfiltered_html ` +
        "capability): WordPress would delete the script on save. Ask an administrator to make the edit in WP admin.",
      400,
      "INVALID_PARAMETER",
    );
  }
}
