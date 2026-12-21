// Math needs browser flow layout: a fraction isn't a fixed number of
// monospace cells. Messages with math use the existing .md styles; other
// messages keep the terminal renderer, including its box-drawing tables.
import { configureMarked, escHtml } from "./render.js";
import { markHeadingSections, quoteSource } from "./quote-reply.js";

// Scan before Markdown unescapes \( and \[ or treats TeX underscores as
// emphasis. Marked's code/link tokenizers still own code and destinations.
function readMath(src, block = false) {
  const leading = block ? /^( {0,3})/.exec(src)[0].length : 0;
  const input = src.slice(leading);
  const open = ["\\[", "$$", "\\(", "$"].find((d) => input.startsWith(d));
  if (!open || (block && open !== "\\[" && open !== "$$")) return;
  const close = open === "\\[" ? "\\]" : open === "\\(" ? "\\)" : open;
  const display = open === "\\[" || open === "$$";
  if (open === "$" && /\s/.test(input[1] || " ")) return;

  let braces = 0;
  for (let i = open.length; i < input.length; i++) {
    const ch = input[i];
    // Dollar inline math cannot cross a newline (or eat a later price).
    if (open === "$" && ch === "\n") return;
    if (braces === 0 && input.startsWith(close, i)) {
      if (open === "$" && (/\s/.test(input[i - 1]) || /[\d$]/.test(input[i + 1] || ""))) return;
      const end = leading + i + close.length;
      if (block && !/^(?:[^\S\n]*(?:\n|$))/.test(src.slice(end))) return;
      return { raw: src.slice(0, end), text: input.slice(open.length, i), display, complete: true };
    }
    if (ch === "\\") i++; // escaped dollar/brace/backslash, not a delimiter
    else if (ch === "{") braces++;
    else if (ch === "}") braces = Math.max(0, braces - 1);
  }
  // Keep partially streamed TeX literal, including its backslashes. A lone
  // dollar is ordinary prose, so it doesn't select the math layout.
  if (open !== "$") {
    return { raw: src, text: input.slice(open.length), display, complete: false };
  }
}

const formulaCache = new Map();
let cachedKatex;
function renderFormula(token) {
  const katex = globalThis.katex;
  const fallback = () => `<code class="math-fallback">${escHtml(token.raw)}</code>`;
  if (!token.complete || !katex) return fallback();
  if (cachedKatex !== katex) {
    formulaCache.clear();
    cachedKatex = katex;
  }
  const key = `${token.display}:${token.text}`;
  if (formulaCache.has(key)) return formulaCache.get(key);
  try {
    const html = katex.renderToString(token.text, {
      displayMode: token.display,
      output: "htmlAndMathml",
      throwOnError: true,
      trust: false,
      strict: "ignore",
      maxExpand: 1000,
      maxSize: 20,
    });
    // Completed equations recur on every streaming delta. Bound retention
    // across long chats, and never share TeX macro state between equations.
    if (formulaCache.size >= 128) formulaCache.delete(formulaCache.keys().next().value);
    formulaCache.set(key, html);
    return html;
  } catch {
    // Unsupported/malformed TeX must not break the surrounding message.
    return fallback();
  }
}

let markedGlobal;
let instances = {};
/** `breaks` keeps a single newline as a line break, as the terminal
 *  renderer does. Prose-font messages want that; math messages in the
 *  terminal layout keep Markdown's default. */
function getMathMarked(breaks = false) {
  const marked = globalThis.marked;
  if (!marked?.Marked) return null;
  if (markedGlobal !== marked) instances = {};
  markedGlobal = marked;
  if (instances[breaks]) return instances[breaks];
  const mathMarked = (instances[breaks] = new marked.Marked({ breaks }));
  configureMarked(mathMarked);
  mathMarked.use({
    extensions: [false, true].map((block) => ({
      name: block ? "mathBlock" : "mathInline",
      level: block ? "block" : "inline",
      start(src) {
        const match = block
          ? /(?:^|\n) {0,3}(?:\\\[|\$\$)/.exec(src)
          : /\\[([]|\$/.exec(src);
        return match?.index;
      },
      tokenizer(src) {
        const math = readMath(src, block);
        if (math) return { type: block ? "mathBlock" : "mathInline", ...math };
      },
      renderer(token) {
        const html = renderFormula(token);
        return block ? `<div class="math-block">${html}</div>\n` : html;
      },
    })),
  });
  return mathMarked;
}

function listItems(token, out = []) {
  for (const item of token.items || []) {
    out.push(item);
    for (const child of item.tokens || []) listItems(child, out);
  }
  if (token.type !== "list") for (const child of token.tokens || []) listItems(child, out);
  return out;
}

/** One top-level block's HTML, with its markdown source stamped on its
 *  element (on each `<li>`, for a list) for quote-reply.js. Source HTML is
 *  escaped by the renderer, so a literal `<li>` is always a list item. */
function parseQuotable(marked, token) {
  const html = marked.parser([token]);
  const attr = (raw) => {
    const text = quoteSource(raw);
    return text ? ` data-quote="${escHtml(text)}"` : "";
  };
  if (token.type === "list") {
    const items = listItems(token);
    if ((html.match(/<li>/g) || []).length !== items.length) return html;
    let i = 0;
    return html.replace(/<li>/g, () => `<li${attr(items[i++].raw)}>`);
  }
  return html.replace(/^<[a-z0-9]+/i, (tag) => tag + attr(token.quoteRaw ?? token.raw));
}

/** Return sanitized flow-layout HTML, or null when there is no math.
 *  A tokenizer (not a regexp substitution) keeps code and URLs literal. */
export function renderMathMarkdown(text, { quotable = false } = {}) {
  if (!text || !/\\[([]|\$/.test(text)) return null;
  return renderFlow(text, { quotable, onlyMath: true });
}

/** Flow-layout HTML for any message, math or not, with single newlines
 *  kept as line breaks. Null when the Markdown libraries are missing. */
export function renderFlowMarkdown(text, { quotable = false } = {}) {
  if (!text) return "";
  return renderFlow(text, { quotable, onlyMath: false });
}

function renderFlow(text, { quotable, onlyMath }) {
  if (!globalThis.DOMPurify) return null;
  const marked = getMathMarked(!onlyMath);
  if (!marked) return null;
  try {
    const tokens = marked.lexer(text);
    if (onlyMath) {
      let hasMath = false;
      marked.walkTokens(tokens, (token) => {
        if (token.type === "mathInline" || token.type === "mathBlock") hasMath = true;
      });
      if (!hasMath) return null;
    }
    // Parsed a block at a time, a run of top-level text tokens would no
    // longer merge into one paragraph.
    const html = quotable && !tokens.some((t) => t.type === "text")
      ? markHeadingSections(tokens).map((t) => parseQuotable(marked, t)).join("")
      : marked.parser(tokens);
    return globalThis.DOMPurify.sanitize(html, {
      ADD_ATTR: ["target"],
      // KaTeX includes the source in a MathML annotation for accessibility
      // and copy tools. Without these, sanitization unwraps it into visible
      // MathML text. Do not enable annotation-xml (an HTML integration point).
      ADD_TAGS: ["semantics", "annotation"],
    });
  } catch {
    return escHtml(text);
  }
}
