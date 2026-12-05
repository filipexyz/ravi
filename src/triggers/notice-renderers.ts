import {
  PAGE_COMMENT_CREATED_TEMPLATE_ID,
  PAGE_COMMENT_RESOLVED_TEMPLATE_ID,
  renderPageCommentNotice,
} from "../watch/page-comment.js";
import { oneLineValue } from "./one-line.js";

/**
 * Catalog notices that need more than `{{data.<path>}}` placeholders: optional
 * fields (a comment with or without an anchor, a reply or not) would leave a
 * literal `{{...}}` in the prompt. Keyed by catalog template id, and read at fire
 * time, so triggers saved with an older copy of the template get the current
 * notice too.
 */
const RENDERERS: Record<string, (data: unknown) => string | null> = {
  [PAGE_COMMENT_CREATED_TEMPLATE_ID]: (data) => renderPageCommentNotice("created", data, oneLineValue),
  [PAGE_COMMENT_RESOLVED_TEMPLATE_ID]: (data) => renderPageCommentNotice("resolved", data, oneLineValue),
};

export function renderCatalogNotice(templateId: string | null | undefined, data: unknown): string | null {
  if (!templateId) return null;
  const render = RENDERERS[templateId];
  return render ? render(data) : null;
}
