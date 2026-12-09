// Shared by finalized messages and the live streaming update path.
import { escHtml, enhanceImagePaths, renderMarkdown } from "./render.js";
import { renderMarkdownPi } from "./pi-markdown.js";
import { renderFlowMarkdown, renderMathMarkdown } from "./math-markdown.js";

/** `flow` lays every message out as ordinary wrapped HTML, for a
 *  proportional font; otherwise only math does, and the rest use the
 *  terminal renderer at `widthCols` monospace columns. */
export function renderMessageMarkdown(text, { widthCols, flow: wantFlow = false, raw = false, agentId, cursor = "", quotable = false } = {}) {
  if (raw) {
    return `<pre class="whitespace-pre-wrap text-base16-600 font-mono">${escHtml(text)}${cursor}</pre>`;
  }
  const math = wantFlow ? renderFlowMarkdown(text, { quotable }) : renderMathMarkdown(text, { quotable });
  const flow = wantFlow || math !== null || !widthCols;
  const rendered = math ?? (widthCols && !wantFlow ? renderMarkdownPi(text, widthCols, { quotable }) : renderMarkdown(text));
  const { html, thumbnails } = agentId
    ? enhanceImagePaths(rendered, agentId)
    : { html: rendered, thumbnails: "" };
  if (flow) {
    // Keep the streaming cursor on the last line of text, not below it.
    const tail = cursor && /<\/(?:p|h[1-6])>\s*$/.exec(html);
    const body = tail ? html.slice(0, tail.index) + cursor + tail[0] : html + cursor;
    return `<div class="md text-base16-600${math !== null ? " math-document" : ""}">${body}</div>${thumbnails}`;
  }
  return `<pre class="pi-md">${html}${cursor}</pre>${thumbnails}`;
}
