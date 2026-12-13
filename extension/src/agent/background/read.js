// agent/background/read.js — LLM-friendly reader (port of read.rs).
//
// Runs in the persistent background page, so cross-origin fetches use the
// extension's <all_urls> host permissions and are not blocked by page CORS.
//
// Modes:
//   * Active tab: convert the live DOM to markdown.
//   * URL: negotiate markdown, try the `.md` sibling, consult llms.txt, or
//     convert the fetched HTML.
//   * llms: 'index' | 'full': walk ancestor directories for llms.txt /
//     llms-full.txt.

import { discoverFrames, sendFrame } from "./frames.js";

const SKIP_TAGS = new Set([
    "script", "style", "noscript", "template", "svg", "head", "meta", "link",
    "title", "base", "iframe", "object", "embed",
]);

const BLOCK_TAGS = new Set([
    "address", "article", "aside", "blockquote", "details", "dialog", "dd",
    "div", "dl", "dt", "fieldset", "figcaption", "figure", "footer", "form",
    "header", "hgroup", "hr", "li", "main", "nav", "ol", "p", "pre", "section",
    "table", "ul",
]);

const READ_ACCEPT = "text/markdown, text/plain;q=0.9, text/html;q=0.7, */*;q=0.1";
const MAX_BYTES = 8 * 1024 * 1024;
const LLMS_CACHE_TTL = 5 * 60 * 1000;
const llmsCache = new Map();

function normalizeText(value) {
    return String(value == null ? "" : value)
        .replace(/\u00A0/g, " ")
        .replace(/[\uFEFF\u200B\u200C\u200D\u2060]/g, "")
        .replace(/\s+/g, " ")
        .trim();
}

// ── Entity decoding (regex fallback only; DOMParser decodes natively) ─────
const ENTITIES = {
    amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
    ndash: "–", mdash: "—", hellip: "…", copy: "©", reg: "®",
    trade: "™", laquo: "«", raquo: "»", middot: "·", bull: "•",
    rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“",
};

export function decodeEntities(value) {
    return String(value == null ? "" : value).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (match, body) => {
        if (body[0] === "#") {
            const code = body[1] === "x" || body[1] === "X"
                ? Number.parseInt(body.slice(2), 16)
                : Number.parseInt(body.slice(1), 10);
            if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
                return String.fromCodePoint(code);
            }
            return match;
        }

        return Object.prototype.hasOwnProperty.call(ENTITIES, body) ? ENTITIES[body] : match;
    });
}

// ── HTML -> markdownish ──────────────────────────────────────────────────
function collapseInline(value) {
    return String(value == null ? "" : value)
        .replace(/\u00A0/g, " ")
        .replace(/[\uFEFF\u200B\u200C\u200D\u2060]/g, "")
        .replace(/[ \t\r\f\v]+/g, " ");
}

function absoluteUrl(href, baseUrl) {
    if (!href) return "";
    try {
        return new URL(href, baseUrl || undefined).href;
    } catch {
        return href;
    }
}

function escapeMarkdownText(value) {
    return collapseInline(value).replace(/([\\`*_[\]])/g, "\\$1");
}

function renderChildren(node, ctx) {
    let out = "";
    const children = node.childNodes || [];
    for (let i = 0; i < children.length; i++) out += renderNode(children[i], ctx);
    return out;
}

function renderTable(table, ctx) {
    const rows = Array.from(table.querySelectorAll("tr"));
    if (!rows.length) return "";

    const lines = [];

    for (const row of rows) {
        const cells = Array.from(row.children).filter(cell => cell.localName === "td" || cell.localName === "th");
        if (!cells.length) continue;
        const values = cells.map(cell => normalizeText(renderChildren(cell, ctx)));
        lines.push(`| ${values.join(" | ")} |`);
        if (row.parentElement && row.parentElement.localName === "thead" && lines.length === 1) {
            lines.push(`| ${values.map(() => "---").join(" | ")} |`);
        }
    }

    return lines.length ? `\n\n${lines.join("\n")}\n\n` : "";
}

function renderList(list, ctx, depth) {
    const ordered = list.localName === "ol";
    const items = Array.from(list.children).filter(child => child.localName === "li");
    if (!items.length) return "";

    const lines = items.map((item, index) => {
        const marker = ordered ? `${index + 1}. ` : "- ";
        const body = renderChildren(item, { ...ctx, listDepth: depth + 1 })
            .replace(/\n{2,}/g, "\n")
            .trim();

        const indented = body.split("\n").map((line, lineIndex) => {
            if (!line) return "";
            return lineIndex === 0 ? marker + line : `${"  ".repeat(depth + 1)}${line}`;
        }).join("\n");

        return indented;
    });

    return `\n\n${lines.join("\n")}\n\n`;
}

function renderNode(node, ctx = {}) {
    if (!node) return "";

    if (node.nodeType === 3) {
        return ctx.pre ? node.nodeValue : collapseInline(node.nodeValue);
    }

    if (node.nodeType !== 1) return "";

    const tag = node.localName;
    if (!tag || SKIP_TAGS.has(tag)) return "";

    if (tag === "br") return "\n";

    if (tag === "h1" || tag === "h2" || tag === "h3" || tag === "h4" || tag === "h5" || tag === "h6") {
        const level = Number(tag[1]);
        const text = normalizeText(renderChildren(node, ctx));
        return text ? `\n\n${"#".repeat(level)} ${text}\n\n` : "";
    }

    if (tag === "p") {
        const text = normalizeText(renderChildren(node, ctx));
        return text ? `\n\n${text}\n\n` : "";
    }

    if (tag === "pre") {
        const code = (node.textContent || "").replace(/\n+$/g, "");
        const language = (node.querySelector("code") && (node.querySelector("code").className.match(/language-([\w-]+)/) || [])[1]) || "";
        return `\n\n\`\`\`${language}\n${code}\n\`\`\`\n\n`;
    }

    if (tag === "code") {
        const text = node.textContent || "";
        return text.includes("\n") ? `\n\n\`\`\`\n${text}\n\`\`\`\n\n` : `\`${text}\``;
    }

    if (tag === "a") {
        const text = normalizeText(renderChildren(node, ctx));
        const href = node.getAttribute("href");

        if (!href || href.startsWith("javascript:") || href.startsWith("#")) return text;
        if (!text) return href;

        return `[${text}](${absoluteUrl(href, ctx.baseUrl)})`;
    }

    if (tag === "img") {
        const alt = normalizeText(node.getAttribute("alt") || "");
        const src = node.getAttribute("src");
        if (!src) return "";
        return `![${alt}](${absoluteUrl(src, ctx.baseUrl)})`;
    }

    if (tag === "strong" || tag === "b") {
        const text = normalizeText(renderChildren(node, ctx));
        return text ? `**${text}**` : "";
    }

    if (tag === "em" || tag === "i") {
        const text = normalizeText(renderChildren(node, ctx));
        return text ? `*${text}*` : "";
    }

    if (tag === "blockquote") {
        const text = renderChildren(node, ctx).trim();
        if (!text) return "";
        return `\n\n${text.split("\n").map(line => `> ${line}`).join("\n")}\n\n`;
    }

    if (tag === "hr") return "\n\n---\n\n";

    if (tag === "ul" || tag === "ol") {
        return renderList(node, ctx, ctx.listDepth || 0);
    }

    if (tag === "li") {
        const text = normalizeText(renderChildren(node, ctx));
        return text ? `- ${text}\n` : "";
    }

    if (tag === "table") return renderTable(node, ctx);

    if (tag === "dl") {
        const parts = [];
        for (const child of node.children) {
            const text = normalizeText(renderChildren(child, ctx));
            if (!text) continue;
            parts.push(child.localName === "dt" ? `**${text}**` : text);
        }
        return parts.length ? `\n\n${parts.join("\n\n")}\n\n` : "";
    }

    if (tag === "details") {
        const summary = Array.from(node.children).find(child => child.localName === "summary") || null;

        // Skip only this <details>' direct <summary>; rendering the whole
        // subtree with a flag also hid the summaries of nested <details>.
        let body = "";
        for (const child of Array.from(node.childNodes)) {
            if (child === summary) continue;
            body += renderNode(child, ctx);
        }
        body = normalizeText(body);

        return summary ? `\n\n**${normalizeText(summary.textContent)}**\n\n${body}\n\n` : `\n\n${body}\n\n`;
    }

    if (BLOCK_TAGS.has(tag)) {
        const text = renderChildren(node, ctx).trim();
        return text ? `\n\n${text}\n\n` : "";
    }

    return renderChildren(node, ctx);
}

function regexFallback(html) {
    let text = String(html || "")
        .replace(/<!--[\s\S]*?-->/g, "")
        .replace(/<(script|style|noscript|template|svg|head)\b[\s\S]*?<\/\1>/gi, "")
        .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (m, level, body) => `\n\n${"#".repeat(Number(level))} ${body}\n\n`)
        .replace(/<li[^>]*>/gi, "\n- ")
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<\/(p|div|section|article|li|tr|h[1-6])>/gi, "\n\n")
        .replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (m, href, body) => `[${body}](${href})`)
        .replace(/<img\b[^>]*alt=["']([^"']*)["'][^>]*src=["']([^"']+)["'][^>]*>/gi, (m, alt, src) => `![${alt}](${src})`)
        .replace(/<[^>]+>/g, "");

    text = decodeEntities(text);
    return text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function htmlToMarkdownish(html, baseUrl = "") {
    const source = String(html == null ? "" : html);
    if (!source.trim()) return "";

    if (typeof DOMParser === "undefined") return regexFallback(source);

    let doc;
    try {
        doc = new DOMParser().parseFromString(source, "text/html");
    } catch {
        return regexFallback(source);
    }

    if (!doc || !doc.body) return regexFallback(source);

    const markdown = renderChildren(doc.body, { baseUrl, listDepth: 0 });

    return markdown
        .replace(/\u00A0/g, " ")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n[ \t]+\n/g, "\n\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

// ── Markdown helpers ─────────────────────────────────────────────────────
function fenceRun(line) {
    const match = /^\s*(`{3,}|~{3,})/.exec(String(line || ""));
    return match ? match[1] : null;
}

function advanceFence(line, fence) {
    const run = fenceRun(line);
    if (!run) return fence;

    if (!fence) return { char: run[0], length: run.length };
    if (run[0] === fence.char && run.length >= fence.length) return null;
    return fence;
}

export function outlineMarkdown(markdown) {
    const lines = String(markdown || "").split("\n");
    const out = [];
    let fence = null;

    lines.forEach((line, index) => {
        const nextFence = advanceFence(line, fence);
        const wasInFence = fence != null;

        if (wasInFence || nextFence != null) {
            fence = nextFence;
            return;
        }

        const match = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
        if (!match) return;
        const level = match[1].length;
        out.push(`${"  ".repeat(level - 1)}${match[1]} ${match[2]} (line ${index + 1})`);
    });

    return out.join("\n");
}

// Filters are written for humans, but callers (especially LLMs) routinely send
// an unwrapped regex such as "foo|bar".  Treating that as a literal substring
// looked for a pipe character and matched nothing, so accept both spellings.
// Only constructs that are usually intended as regex syntax switch modes;
// ordinary text with dots, parentheses, or question marks stays literal.
const REGEX_INTENT = /[|\\]|^\^|\$$|\(\?[:=!<]|\.\*|\.\+/;

function compileFilterRegex(source, flags) {
    try {
        // `g`/`y` make RegExp.test stateful across calls; a filter is applied
        // to many lines, so always test statelessly.
        const regex = new RegExp(source, String(flags || "").replace(/[gy]/g, ""));
        return value => regex.test(String(value));
    } catch {
        return null;
    }
}

export function filterMatcher(filter) {
    if (filter == null || filter === "") return null;

    if (filter instanceof RegExp) {
        const compiled = compileFilterRegex(filter.source, filter.flags);
        if (compiled) return compiled;
    }

    const text = String(filter);
    const wrapped = /^\/(.+)\/([gimsuy]*)$/s.exec(text);
    // A trailing or leading "|" in an unwrapped pattern is almost always a
    // typo, and as a regex it adds an empty alternative that matches every
    // line.  Strip those edges before compiling.
    const unwrapped = text.replace(/^\|+|\|+$/g, "").trim();
    const source = wrapped ? wrapped[1] : (REGEX_INTENT.test(text) ? unwrapped || text : null);

    if (source != null) {
        // Unwrapped regexes are matched case-insensitively; an explicit
        // /.../ spelling keeps whatever flags it carries.
        const compiled = compileFilterRegex(source, wrapped ? wrapped[2] : "i");
        if (compiled) return compiled;
    }

    const needle = text.toLowerCase();
    return value => String(value).toLowerCase().includes(needle);
}

// Split markdown into blank-line-delimited blocks, without treating blank lines
// inside fenced code as separators.
function splitMarkdownBlocks(markdown) {
    const lines = String(markdown || "").split("\n");
    const blocks = [];
    let current = [];
    let fence = null;

    const flush = () => {
        if (!current.length) return;
        blocks.push(current.join("\n"));
        current = [];
    };

    for (const line of lines) {
        const nextFence = advanceFence(line, fence);
        const wasInFence = fence != null;
        fence = nextFence;

        if (!wasInFence && nextFence == null && !line.trim()) {
            flush();
            continue;
        }

        current.push(line);
    }

    flush();
    return blocks;
}

// No heading matched the filter: keep the blocks (paragraphs, list items,
// product cards) that do.  A very large block - usually a whole results table -
// is filtered line-by-line so one matching row does not drag in the page.
function filterBlocksMarkdown(markdown, matches) {
    const blocks = splitMarkdownBlocks(markdown);
    const kept = [];

    for (const block of blocks) {
        if (!block.trim() || !matches(block)) continue;

        const lines = block.split("\n");
        if (block.length <= 4000 || lines.length <= 20) {
            kept.push(block);
            continue;
        }

        const keep = new Set();
        lines.forEach((line, index) => {
            if (!matches(line)) return;
            const from = Math.max(0, index - 1);
            const to = Math.min(lines.length - 1, index + 1);
            for (let i = from; i <= to; i++) keep.add(i);
        });

        if (!keep.size) {
            // The match spans lines (or is inside a long line); keeping the
            // block is still better than silently returning nothing.
            kept.push(block);
            continue;
        }

        kept.push([...keep].sort((a, b) => a - b).map(index => lines[index]).join("\n"));
    }

    return kept.join("\n\n").trim();
}

export function filterPageSections(markdown, filter) {
    const text = String(markdown || "");
    const matches = filterMatcher(filter);
    if (!matches) return text;

    const lines = text.split("\n");
    const stack = [];
    const kept = [];
    let headingMatched = false;
    let headingCount = 0;
    let fence = null;

    for (const line of lines) {
        const nextFence = advanceFence(line, fence);
        const wasInFence = fence != null;
        fence = nextFence;

        // `#` lines inside fenced code are comments, not document headings.
        const heading = wasInFence || nextFence != null
            ? null
            : /^(#{1,6})\s+(.+?)\s*$/.exec(line);

        if (heading) {
            headingCount += 1;
            const level = heading[1].length;
            while (stack.length && stack[stack.length - 1].level >= level) stack.pop();

            const hit = matches(heading[2]);
            if (hit) headingMatched = true;
            stack.push({ level, hit });
        }

        const keep = stack.some(entry => entry.hit);
        kept.push(keep ? line : "");
    }

    if (headingMatched) {
        return kept
            .join("\n")
            .replace(/\n{3,}/g, "\n\n")
            .trim();
    }

    // No heading matched.  Returning the whole document just because the
    // filter appears somewhere made broad filters useless; returning "" made
    // a filter miss indistinguishable from an empty page.  Keep matching
    // blocks instead and, when nothing matches, say so.
    const blockFiltered = filterBlocksMarkdown(text, matches);
    if (blockFiltered) return blockFiltered;

    if (!text.trim()) return "";

    return [
        `(filter matched no heading, block, or line in this page: ${JSON.stringify(String(filter))})`,
        `The page has ${lines.length} lines${headingCount ? `, ${headingCount} headings` : ""}.`,
        'Try a broader filter (plain text or an unwrapped regex such as "foo|bar"), ' +
            "outline=true, or no filter.",
    ].join("\n");
}

export function filterLlmsIndex(text, filter) {
    const matches = filterMatcher(filter);
    if (!matches) return String(text || "");

    const lines = String(text || "").split("\n");
    const kept = lines.filter(line => {
        if (!line.trim()) return false;
        if (/^#\s/.test(line)) return true;
        return matches(line);
    });

    return kept.join("\n").trim();
}

// ── llms.txt discovery ───────────────────────────────────────────────────
function ancestorDirectories(url) {
    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        return [];
    }

    let segments = parsed.pathname.split("/").filter(Boolean);

    // A path that looks like a file (has an extension) is not a directory.
    const last = segments[segments.length - 1];
    if (last && /\.[a-z0-9]{1,8}$/i.test(last)) segments = segments.slice(0, -1);

    const dirs = [];
    for (let i = segments.length; i >= 0; i--) dirs.push(segments.slice(0, i));
    return dirs;
}

function llmsCandidateUrls(url, name) {
    let origin;
    try {
        origin = new URL(url).origin;
    } catch {
        return [];
    }

    return ancestorDirectories(url).map(dir => {
        const suffix = dir.length ? `${dir.join("/")}/` : "";
        return `${origin}/${suffix}${name}`;
    });
}

export function parseLlmsLinks(text, baseUrl) {
    const links = [];
    const pattern = /^\s*[-*]\s+\[([^\]]+)\]\(([^)\s]+)\)/gm;
    let match;

    while ((match = pattern.exec(String(text || "")))) {
        try {
            links.push({ title: match[1].trim(), url: new URL(match[2], baseUrl || undefined).href });
        } catch {
            links.push({ title: match[1].trim(), url: match[2] });
        }
    }

    return links;
}

function isMarkdownContent(contentType, text) {
    const type = String(contentType || "").toLowerCase();
    if (type.includes("text/markdown") || type.includes("text/x-markdown")) return true;
    if (!type.includes("html")) {
        const head = String(text || "").trimStart().slice(0, 100).toLowerCase();
        if (head.startsWith("<!doctype") || head.startsWith("<html")) return false;
        if (text && text.trim()) return true;
    }
    return false;
}

function normalizeDocPath(value) {
    try {
        const url = new URL(value);
        return decodeURIComponent(url.pathname)
            .replace(/\/+$/g, "")
            .replace(/\.md$/i, "")
            .replace(/\/index$/i, "")
            .toLowerCase();
    } catch {
        return String(value || "").toLowerCase();
    }
}

function documentLinkFor(targetUrl, links) {
    const target = normalizeDocPath(targetUrl);
    const targetBase = target.split("/").filter(Boolean).pop() || "";

    for (const link of links) {
        if (normalizeDocPath(link.url) === target) return link;

        const linkBase = normalizeDocPath(link.url).split("/").filter(Boolean).pop() || "";
        if (targetBase && linkBase && targetBase === linkBase) return link;
    }

    return null;
}

async function fetchText(url, options = {}) {
    const timeoutMs = Number(options.timeoutMs) || 10000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const headers = {
        Accept: options.accept || READ_ACCEPT,
        "Accept-Language": "en-US,en;q=0.9",
        ...(options.headers || {}),
    };

    try {
        const response = await fetch(url, {
            method: options.method || "GET",
            headers,
            redirect: "follow",
            credentials: "include",
            signal: controller.signal,
        });

        const length = Number(response.headers.get("content-length") || 0);
        if (length > MAX_BYTES) {
            throw new Error(`Response too large (${length} bytes) for ${url}`);
        }

        const text = await response.text();

        return {
            url: response.url || url,
            requestedUrl: url,
            status: response.status,
            ok: response.ok,
            contentType: response.headers.get("content-type") || "",
            text: text.length > MAX_BYTES ? text.slice(0, MAX_BYTES) : text,
            truncated: text.length > MAX_BYTES,
        };
    } catch (error) {
        if (error.name === "AbortError") {
            throw new Error(`Fetch timed out after ${timeoutMs}ms: ${url}`);
        }
        throw error;
    } finally {
        clearTimeout(timer);
    }
}

async function fetchLlmsDocument(baseUrl, name, options) {
    for (const candidate of llmsCandidateUrls(baseUrl, name)) {
        const cached = llmsCache.get(candidate);
        if (cached && Date.now() - cached.at < LLMS_CACHE_TTL) {
            return { ...cached.document, cached: true };
        }

        try {
            const response = await fetchText(candidate, {
                ...options,
                accept: "text/plain, text/markdown;q=0.9, */*;q=0.1",
                timeoutMs: Math.min(Number(options.timeoutMs) || 10000, 5000),
            });

            if (!response.ok || !response.text.trim()) continue;

            const head = response.text.trimStart().slice(0, 200).toLowerCase();
            if (head.startsWith("<!doctype") || head.startsWith("<html")) continue;

            const document = {
                url: response.url,
                finalUrl: response.url,
                text: response.text,
                contentType: response.contentType,
            };

            llmsCache.set(candidate, { at: Date.now(), document });
            return document;
        } catch {
            // Try the next ancestor.
        }
    }

    return null;
}

function markdownSiblingUrls(url) {
    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        return [];
    }

    const out = [];
    const path = parsed.pathname;

    // "/" already ends with "/", so this covers the root without adding
    // /index.md twice (which fetched the same document twice per read).
    if (path.endsWith("/")) out.push(`${parsed.origin}${path}index.md`);
    else if (!/\.(md|markdown|txt)$/i.test(path)) out.push(`${parsed.origin}${path}.md`);

    return [...new Set(out)];
}

// ── Active tab ───────────────────────────────────────────────────────────
const HARNESS_READ_TIMEOUT_MS = 20000;

// Runs in the isolated content-script world only when the MAIN-world harness
// is unavailable.  It mirrors harness.js serializeReadDom(): expand open
// shadow roots and same-origin frames into plain wrappers, drop invisible
// subtrees, and cap the result.
const READ_FALLBACK_CODE = `
(function () {
    var SKIP = { script: 1, style: 1, noscript: 1, template: 1, head: 1, meta: 1, link: 1, title: 1, base: 1, param: 1, source: 1, track: 1, wbr: 1, object: 1, embed: 1, svg: 1, canvas: 1, "orange-palette": 1 };
    var MAX = 6000000;
    var chars = 0;
    var truncated = false;

    function escText(value) {
        return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    }
    function escAttr(value) {
        return escText(value).replace(/"/g, "&quot;");
    }
    function isHidden(el) {
        if (el.hasAttribute("hidden")) return true;
        if (el.getAttribute("aria-hidden") === "true") return true;
        if (el.id && /^onetrust/i.test(el.id)) return true;
        if (el.classList) {
            for (var i = 0; i < el.classList.length; i++) {
                if (/onetrust/i.test(el.classList[i])) return true;
            }
        }
        var style = null;
        try { style = getComputedStyle(el); } catch (e) { return false; }
        return !!style && (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse");
    }
    function children(root) {
        var html = "";
        if (!root) return html;
        for (var i = 0; i < root.childNodes.length; i++) {
            html += node(root.childNodes[i]);
            if (truncated) break;
        }
        return html;
    }
    function node(el) {
        if (chars > MAX) { truncated = true; return ""; }
        if (el.nodeType === 3) {
            var text = el.nodeValue || "";
            chars += text.length;
            return escText(text);
        }
        if (el.nodeType !== 1) return "";
        var tag = el.localName;
        if (!tag || SKIP[tag]) return "";
        if (isHidden(el)) return "";
        if (el.shadowRoot) {
            return '<div data-agent-shadow="' + escAttr(tag) + '">' + children(el.shadowRoot) + '</div>';
        }
        if (tag === "iframe" || tag === "frame") {
            var inner = "";
            try {
                if (el.contentDocument && el.contentDocument.body) inner = children(el.contentDocument.body);
            } catch (e) {}
            if (!inner) return "";
            var label = el.getAttribute("title") || el.getAttribute("src") || "";
            return '<div data-agent-frame="' + escAttr(label.slice(0, 200)) + '">' + inner + '</div>';
        }
        if (tag === "slot" && typeof el.assignedNodes === "function") {
            var assigned = el.assignedNodes({ flatten: true });
            if (assigned.length) {
                var out = "";
                for (var j = 0; j < assigned.length; j++) out += node(assigned[j]);
                return out;
            }
        }
        var html = "<" + tag;
        for (var k = 0; k < el.attributes.length; k++) {
            var attr = el.attributes[k];
            html += " " + attr.name + '="' + escAttr(attr.value) + '"';
        }
        html += ">";
        chars += html.length;
        html += children(el);
        html += "</" + tag + ">";
        return html;
    }
    var root = document.documentElement;
    return { html: root ? node(root) : "", title: document.title, url: location.href, truncated: truncated };
})()
`;

async function executeScript(tabId, code) {
    if (typeof browser === "undefined" || !browser.tabs || !browser.tabs.executeScript) {
        throw new Error("tabs.executeScript is unavailable in this context");
    }

    const results = await browser.tabs.executeScript(tabId, { code, runAt: "document_idle", frameId: 0 });
    return results && results.length ? results[0] : null;
}

// The page harness runs in the MAIN world, where same-origin frame documents
// and page globals are visible exactly as the site sees them.  The isolated
// world can differ around frame access and is blocked outright on some hosts.
const READ_SETTLE_BUDGET_MS = 2500;
const READ_SETTLE_INTERVAL_MS = 100;

function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, Math.max(0, ms)));
}

async function requestPage(tabId, frameId, expires) {
    const timeout = expires - Date.now();
    if (timeout <= 0) return null;
    try {
        return await sendFrame(Number(tabId), frameId, "read_dom", {}, timeout);
    } catch {
        // Harness missing, blocked, still loading, or the action is unknown.
        return null;
    }
}

// Shell pages (MyChart's FdiRedirection is one) finish navigating while their
// iframe is still empty.  read_dom waits for the frames it can see; this loop
// double-checks the reported frame state and re-reads until nothing is
// pending, so a frame that populates during serialization is not missed.
async function readFrame(tabId, frameId, deadline, expires) {
    let result = await requestPage(tabId, frameId, expires);
    if (!result) return null;

    while (Number(result.pendingFrames || 0) > 0 && Date.now() < deadline) {
        await delay(READ_SETTLE_INTERVAL_MS);

        const next = await requestPage(tabId, frameId, expires);
        if (!next) break;
        result = next;
    }

    return typeof result.html === "string" && result.html.trim() ? result : null;
}

// Resolve only placeholders emitted for visible DOM nodes. Each ref belongs
// to its parent document, so identical ref numbers in siblings cannot alias.
// Apply one budget to the complete tree, including nested child documents.
async function readTabViaHarness(tabId) {
    const deadline = Date.now() + READ_SETTLE_BUDGET_MS;
    const expires = Date.now() + HARNESS_READ_TIMEOUT_MS;
    const root = await readFrame(tabId, 0, deadline, expires);
    if (!root?.html.includes("<!--agent-frame:")) return root;

    const frames = await discoverFrames(Number(tabId));
    const children = new Map(frames.map(f => [`${f.parentFrameId}:${f.ref}`, f.frameId]));
    let remaining = 6_000_000;
    const chunks = [];
    function append(text) {
        if (text.length > remaining) root.truncated = true;
        chunks.push(text.slice(0, remaining));
        remaining -= Math.min(text.length, remaining);
    }
    async function expand(frameId, html) {
        let start = 0;
        for (const match of html.matchAll(/<!--agent-frame:(e\d+)-->/g)) {
            append(html.slice(start, match.index));
            start = match.index + match[0].length;
            if (!remaining) {
                root.truncated = true;
                return;
            }
            const key = `${frameId}:${match[1]}`;
            const childId = children.get(key);
            if (!childId) continue;
            children.delete(key);
            const child = await readFrame(tabId, childId, deadline, expires);
            if (Date.now() >= expires) root.truncated = true;
            if (!child) continue;
            if (child.truncated) root.truncated = true;
            append('<div data-agent-frame="">');
            await expand(childId, child.html);
            append("</div>");
        }
        append(html.slice(start));
    }
    await expand(0, root.html);
    return { ...root, html: chunks.join("") };
}

async function readTab(tabId, options) {
    if (tabId == null) throw new Error("read: an active tabId is required when no URL is given");

    let rawHtml = "";
    let title = "";
    let url = "";
    let truncated = false;

    const viaHarness = await readTabViaHarness(tabId);

    if (viaHarness) {
        rawHtml = viaHarness.html;
        title = viaHarness.title || "";
        url = viaHarness.url || "";
        truncated = !!viaHarness.truncated;
    } else {
        const [fallback, tabTitle, tabUrl] = await Promise.all([
            executeScript(tabId, READ_FALLBACK_CODE),
            executeScript(tabId, "document.title").catch(() => ""),
            executeScript(tabId, "location.href").catch(() => ""),
        ]);

        // READ_FALLBACK_CODE returns { html, title, url, truncated }; older
        // builds returned a bare string, so accept both shapes.
        if (fallback && typeof fallback === "object" && typeof fallback.html === "string") {
            rawHtml = fallback.html;
            title = fallback.title || tabTitle || "";
            url = fallback.url || tabUrl || "";
            truncated = !!fallback.truncated;
        } else {
            rawHtml = String(fallback || "");
            title = tabTitle || "";
            url = tabUrl || "";
        }
    }

    const source = options.raw ? rawHtml : htmlToMarkdownish(rawHtml, url || undefined);

    return {
        source: options.raw ? "tab-raw" : "tab",
        url: url || "",
        finalUrl: url || "",
        title: title || "",
        contentType: "text/html",
        markdown: source,
        content: source,
        truncated,
    };
}

// ── Public API ───────────────────────────────────────────────────────────
export async function readUrl(urlOrNull, tabId, options = {}) {
    const opts = {
        raw: !!options.raw,
        requireMd: !!options.requireMd,
        llms: options.llms || null,
        outline: !!options.outline,
        filter: options.filter == null ? null : options.filter,
        timeoutMs: Number(options.timeoutMs) || 10000,
        headers: options.headers || {},
    };

    const finalize = result => {
        let markdown = result.markdown || "";

        if (opts.filter != null) {
            markdown = opts.llms === "index"
                ? filterLlmsIndex(markdown, opts.filter)
                : filterPageSections(markdown, opts.filter);
            result.filtered = true;
        }

        result.markdown = markdown;
        result.content = markdown;

        if (opts.outline) {
            result.outline = outlineMarkdown(markdown);
        }

        return { ok: true, ...result };
    };

    // 1. Active tab.
    if (!urlOrNull && !opts.llms && !opts.requireMd) {
        return finalize(await readTab(tabId, opts));
    }

    let baseUrl = urlOrNull;
    if (!baseUrl && tabId != null) {
        try {
            const tab = await browser.tabs.get(tabId);
            baseUrl = tab && tab.url;
        } catch {
            baseUrl = null;
        }
    }

    if (!baseUrl) throw new Error("read: a url is required");

    // 2. llms.txt index / full.
    if (opts.llms) {
        const name = opts.llms === "full" ? "llms-full.txt" : "llms.txt";
        let document = await fetchLlmsDocument(baseUrl, name, opts);

        if (!document && opts.llms === "full") {
            document = await fetchLlmsDocument(baseUrl, "llms.txt", opts);
        }

        if (!document) {
            throw new Error(`No ${name} (or llms.txt) found above ${baseUrl}`);
        }

        return finalize({
            source: opts.llms === "full" ? "llms-full" : "llms-index",
            url: document.url,
            finalUrl: document.url,
            title: document.url,
            contentType: document.contentType || "text/plain",
            markdown: document.text,
            llmsUrl: document.url,
            cached: !!document.cached,
        });
    }

    // 3. Direct URL.  Markdown negotiation first.
    const first = await fetchText(baseUrl, opts);

    if (!first.ok) {
        throw new Error(`HTTP ${first.status} while reading ${first.url}`);
    }

    if (opts.raw) {
        return finalize({
            source: "raw",
            url: first.url,
            finalUrl: first.url,
            title: first.url,
            contentType: first.contentType,
            markdown: first.text,
            raw: true,
            truncated: first.truncated,
        });
    }

    if (isMarkdownContent(first.contentType, first.text)) {
        return finalize({
            source: "markdown",
            url: first.url,
            finalUrl: first.url,
            title: first.url,
            contentType: first.contentType,
            markdown: first.text,
            truncated: first.truncated,
        });
    }

    // 3a. `.md` sibling.
    for (const candidate of markdownSiblingUrls(baseUrl)) {
        try {
            const response = await fetchText(candidate, {
                ...opts,
                accept: "text/markdown, text/plain;q=0.9, */*;q=0.1",
                timeoutMs: Math.min(opts.timeoutMs, 5000),
            });

            if (response.ok && isMarkdownContent(response.contentType, response.text)) {
                return finalize({
                    source: "markdown-sibling",
                    url: first.url,
                    finalUrl: response.url,
                    title: first.url,
                    contentType: response.contentType,
                    markdown: response.text,
                });
            }
        } catch {
            // Try the next candidate.
        }
    }

    // 3b. llms.txt lookup for this documentation page.
    try {
        const llms = await fetchLlmsDocument(baseUrl, "llms.txt", opts);
        if (llms) {
            const links = parseLlmsLinks(llms.text, llms.url);
            const match = documentLinkFor(baseUrl, links);

            if (match) {
                const response = await fetchText(match.url, {
                    ...opts,
                    accept: "text/markdown, text/plain;q=0.9, */*;q=0.1",
                });

                if (response.ok && isMarkdownContent(response.contentType, response.text)) {
                    return finalize({
                        source: "llms.txt",
                        url: first.url,
                        finalUrl: response.url,
                        title: match.title || first.url,
                        contentType: response.contentType,
                        markdown: response.text,
                        llmsUrl: llms.url,
                    });
                }
            }
        }
    } catch {
        // llms.txt is opportunistic.
    }

    if (opts.requireMd) {
        throw new Error(`No markdown representation found for ${first.url} (requireMd=true)`);
    }

    // 3c. Convert HTML.
    const markdown = htmlToMarkdownish(first.text, first.url);

    return finalize({
        source: "html",
        url: first.url,
        finalUrl: first.url,
        title: extractTitle(first.text),
        contentType: first.contentType,
        markdown,
        truncated: first.truncated,
    });
}

function extractTitle(html) {
    const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(String(html || ""));
    return match ? normalizeText(decodeEntities(match[1])) : "";
}
