#!/usr/bin/env node
// Finite, offline, read-only verifier for the docs site.
// Uses only Node builtins (fs/path/process/url); writes nothing, starts no processes, touches no network.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const SELF = fileURLToPath(import.meta.url);
const BASELINE_COMMIT = "7bee025";
const STALE_VERSION_RE = /\b0\.(?:40\.0|41\.x|41\.\d+)\b|bd8c965|e835db5/g;
const PAGES = [
  "index.html",
  "reference.html",
  "settings.html",
  "workflow.html",
  "cli.html",
  "cli-ops.html",
  "tools.html",
  "protocol.html",
  "dashboard.html",
  "lifecycle.html",
];
const REFERENCE_PAGES = [
  "settings.html", "workflow.html", "cli.html", "cli-ops.html",
  "tools.html", "protocol.html", "dashboard.html", "lifecycle.html",
];
const SITE_ASSETS = ["assets/site.css", "assets/site.js", "assets/reference.js", "assets/demos.css", "assets/demos.js"];
const SITE_SCRIPTS = ["assets/site.js", "assets/demos.js", "assets/reference.js"];
const SCREENSHOTS = ["kanvas-board.jpg", "flow-stages.jpg", "coordinator-dialog.jpg"];
const PROMPT_FIELD_MODULES = {
  definitionOfDone: "lib/prompts.ts",
  goalPlannerPrompt: "lib/prompts.ts",
  goalWorkerPrompt: "lib/prompts.ts",
  goalRetryPrompt: "lib/prompts.ts",
  kanvasCardPrompt: "lib/prompts.ts",
  coordinatorPrompt: "lib/prompts.ts",
  resumePrompt: "lib/config.ts",
  shapePrompt: "lib/config.ts",
  planPrompt: "lib/config.ts",
  planCritiquePrompt: "lib/config.ts",
  litePlanPrompt: "lib/config.ts",
  planReviewPrompt: "lib/config.ts",
  interfaceProposalPrompt: "lib/config.ts",
  interfaceHybridPrompt: "lib/config.ts",
  interfaceContrastPrompt: "lib/config.ts",
  reviewCorrectnessPrompt: "lib/config.ts",
  reviewStandardsPrompt: "lib/config.ts",
  reviewUiPrompt: "lib/config.ts",
  reviewVerifyPrompt: "lib/config.ts",
  reviewAcceptancePrompt: "lib/config.ts",
};
const PROMPT_SOURCE_RANGES = { "lib/prompts.ts": [4, 110], "lib/config.ts": [18, 177] };
const VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta",
  "param", "source", "track", "wbr",
]);
const RAW_TAGS = new Set(["script", "style"]);
const INLINE_TAGS = new Set(["a", "abbr", "b", "code", "em", "i", "kbd", "small", "span", "strong", "sub", "sup", "time", "u"]);

function readText(relPath, base = HERE) {
  return readFileSync(join(base, relPath), "utf8");
}

function rootText(relPath) {
  return readFileSync(join(ROOT, relPath), "utf8");
}

function readPackageVersion() {
  try {
    const pkg = JSON.parse(readText("../package.json", HERE));
    const version = typeof pkg.version === "string" ? pkg.version.trim() : "";
    if (!/^\d+\.\d+\.\d+/.test(version)) return null;
    return version;
  } catch {
    return null;
  }
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function linkTargetsPage(href, name) {
  const clean = String(href).trim().split(/[?#]/)[0].replace(/^\.\//, "");
  return clean === name;
}

function rootLines(relPath) {
  return rootText(relPath).split(/\r?\n/);
}

function sliceLines(relPath, start, end) {
  return rootLines(relPath).slice(start - 1, end).join("\n");
}

function sliceAroundMarker(relPath, marker, before, after) {
  const lines = rootLines(relPath);
  const index = lines.findIndex((line) => line.includes(marker));
  if (index === -1) return "";
  return lines.slice(Math.max(0, index - before), index + after).join("\n");
}

function blockBetween(relPath, startMarker, endMarker) {
  const text = rootText(relPath);
  const start = text.indexOf(startMarker);
  if (start === -1) return "";
  const from = start + startMarker.length;
  const end = text.indexOf(endMarker, from);
  return end === -1 ? text.slice(from) : text.slice(from, end);
}

function normalize(value) {
  return String(value).replace(/\s+/g, " ").trim();
}

function decodeEntities(text) {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&nbsp;/gi, " ")
    .replace(/&mdash;/gi, "\u2014")
    .replace(/&ndash;/gi, "\u2013")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

function unescapeSourceString(raw) {
  return raw
    .replace(/\\`/g, "`")
    .replace(/\\\$/g, "$")
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .replace(/\\\\/g, "\\");
}

function scanQuoted(text, startIndex) {
  const quote = text[startIndex];
  let i = startIndex + 1;
  let out = "";
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      out += ch + (text[i + 1] ?? "");
      i += 2;
      continue;
    }
    if (ch === quote) return { raw: out, end: i + 1, kind: quote };
    out += ch;
    i += 1;
  }
  return null;
}

// ---------- HTML parser (void elements + raw script/style + strict nesting) ----------

function parseHtml(html, file) {
  const issues = [];
  const ids = new Map();
  const idList = [];
  const refs = [];
  const srcsets = [];
  const images = [];
  const buttons = [];
  const links = [];
  const tags = [];
  const stack = [];
  const textParts = [];
  let i = 0;
  let doctype = "";
  const n = html.length;

  const pushText = (value) => {
    if (value) textParts.push(decodeEntities(value));
  };
  const tagSeparator = (tag) => {
    if (!INLINE_TAGS.has(tag)) textParts.push(" ");
  };

  if (/^\s*<!doctype\s+html\s*>/i.test(html)) {
    const m = html.match(/^\s*(<!doctype[^>]*>)/i);
    doctype = m ? m[1] : "";
    i = html.indexOf(">", html.indexOf("<!doctype", 0)) + 1;
  }

  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      pushText(html.slice(i));
      break;
    }
    pushText(html.slice(i, lt));
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      if (end === -1) {
        issues.push(`${file}: unclosed comment`);
        break;
      }
      i = end + 3;
      continue;
    }
    if (html.startsWith("<!", lt) || html.startsWith("<?", lt)) {
      const end = html.indexOf(">", lt + 2);
      if (end === -1) {
        issues.push(`${file}: unclosed declaration`);
        break;
      }
      i = end + 1;
      continue;
    }
    if (html[lt + 1] === "/") {
      const m = html.slice(lt + 2).match(/^\s*([A-Za-z][A-Za-z0-9:-]*)/);
      if (!m) {
        issues.push(`${file}: malformed closing tag at offset ${lt}`);
        i = lt + 2;
        continue;
      }
      const name = m[1].toLowerCase();
      const end = html.indexOf(">", lt);
      if (end === -1) {
        issues.push(`${file}: unclosed closing tag </${name}>`);
        break;
      }
      if (stack.length === 0) {
        issues.push(`${file}: stray closing tag </${name}>`);
      } else if (stack[stack.length - 1].name !== name) {
        issues.push(`${file}: mismatched closing tag </${name}>; expected </${stack[stack.length - 1].name}>`);
        const found = stack.map((entry) => entry.name).lastIndexOf(name);
        if (found >= 0) stack.length = found;
      } else {
        stack.pop();
      }
      tagSeparator(name);
      i = end + 1;
      continue;
    }
    const m = html.slice(lt + 1).match(/^([A-Za-z][A-Za-z0-9:-]*)/);
    if (!m) {
      pushText("<");
      i = lt + 1;
      continue;
    }
    const name = m[1].toLowerCase();
    let pos = lt + 1 + m[1].length;
    const attrs = new Map();
    let selfClosing = false;
    let closed = false;
    while (pos < n) {
      while (pos < n && /\s/.test(html[pos])) pos += 1;
      if (html.startsWith("/>", pos)) {
        selfClosing = true;
        pos += 2;
        closed = true;
        break;
      }
      if (html[pos] === ">") {
        pos += 1;
        closed = true;
        break;
      }
      const am = html.slice(pos).match(/^([^\s=/>]+)(?:\s*=\s*)?/);
      if (!am) {
        issues.push(`${file}: malformed attribute in <${name}>`);
        pos += 1;
        continue;
      }
      const attrName = am[1].toLowerCase();
      pos += am[0].length;
      let attrValue = "";
      if (html[pos] === '"' || html[pos] === "'") {
        const scanned = scanQuoted(html, pos);
        if (!scanned) {
          issues.push(`${file}: unclosed quoted attribute in <${name}>`);
          pos = n;
          break;
        }
        attrValue = scanned.raw;
        pos = scanned.end;
      } else {
        const vm = html.slice(pos).match(/^[^\s>]*/);
        attrValue = vm ? vm[0] : "";
        pos += attrValue.length;
      }
      if (!attrs.has(attrName)) attrs.set(attrName, decodeEntities(attrValue));
    }
    if (!closed) {
      issues.push(`${file}: unclosed tag <${name}>`);
      break;
    }
    tags.push({ name, attrs });
    tagSeparator(name);

    if (attrs.has("id")) {
      const id = attrs.get("id").trim();
      if (id === "") issues.push(`${file}: empty id attribute on <${name}>`);
      else if (ids.has(id)) issues.push(`${file}: duplicate id "${id}"`);
      else {
        ids.set(id, { tag: name, attrs });
        idList.push(id);
      }
    }
    for (const attr of ["href", "src", "action"]) {
      if (attrs.has(attr)) {
        const value = attrs.get(attr).trim();
        refs.push({ tag: name, attr, url: value });
        if (name === "a" && attr === "href") links.push(value);
      }
    }
    if (attrs.has("srcset")) {
      srcsets.push({ tag: name, value: attrs.get("srcset") });
    }
    if (name === "img") {
      images.push({
        src: (attrs.get("src") ?? "").trim(),
        alt: attrs.get("alt"),
        srcset: attrs.get("srcset"),
        width: attrs.get("width") ?? "",
        height: attrs.get("height") ?? "",
      });
    }
    if (name === "button") {
      buttons.push({ attrs, textStart: textParts.length });
    }
    for (const labelAttr of ["alt", "aria-label", "title", "placeholder"]) {
      if (attrs.has(labelAttr)) pushText(` ${attrs.get(labelAttr)} `);
    }

    if (RAW_TAGS.has(name)) {
      if (selfClosing) {
        i = pos;
        continue;
      }
      const closeRe = new RegExp(`</\\s*${name}\\s*>`, "i");
      const rest = html.slice(pos);
      const cm = closeRe.exec(rest);
      if (!cm) {
        issues.push(`${file}: unclosed raw element <${name}>`);
        i = n;
        break;
      }
      const rawContent = rest.slice(0, cm.index);
      if (name === "script" && attrs.has("src")) {
        // external script tag: raw content stays unparsed
      }
      i = pos + cm.index + cm[0].length;
      const prev = stack[stack.length - 1];
      if (prev !== undefined) {
        // raw element content is not parsed; nothing on stack
      }
      continue;
    }

    if (VOID_TAGS.has(name) || selfClosing) {
      i = pos;
      continue;
    }
    stack.push({ name });
    i = pos;
  }

  if (stack.length > 0) {
    for (const entry of stack) issues.push(`${file}: unclosed tag <${entry.name}>`);
  }

  // Button accessible name: non-empty text or aria-label
  for (const button of buttons) {
    const label = button.attrs.get("aria-label") ?? button.attrs.get("title") ?? "";
    if (label.trim() === "") {
      // approximate: check whether any text follows this button; parser text is concatenated, handled in a11y case
    }
  }

  return {
    file,
    issues,
    ids,
    idList,
    refs,
    srcsets,
    images,
    tags,
    links,
    doctype,
    text: textParts.join(""),
  };
}

let htmlCache = null;
function htmlPages() {
  if (htmlCache !== null) return htmlCache;
  const pages = [];
  if (!existsSync(HERE)) return (htmlCache = pages);
  for (const name of readdirSync(HERE).sort()) {
    if (!name.endsWith(".html")) continue;
    const file = join(HERE, name);
    const source = readFileSync(file, "utf8");
    const parsed = parseHtml(source, name);
    pages.push({ ...parsed, source });
  }
  htmlCache = pages;
  return pages;
}

function page(name) {
  return htmlPages().find((entry) => entry.file === name) ?? null;
}

function pageTextOrEmpty(name) {
  const entry = page(name);
  return entry ? normalize(entry.text) : "";
}

function requirePages(problems, names) {
  for (const name of names) {
    if (!existsSync(join(HERE, name))) problems.push(`missing docs page: ${name}`);
  }
}

function expectIn(problems, haystack, needle, where) {
  const target = normalize(needle);
  if (target === "") return;
  if (!normalize(haystack).includes(target)) {
    problems.push(`${where}: missing "${target.length > 120 ? `${target.slice(0, 117)}...` : target}"`);
  }
}

function decodeJsString(value) {
  return value.replace(/\\(["'\\bfnrt])/g, (_, ch) => {
    if (ch === "n") return "\n";
    if (ch === "t") return "\t";
    if (ch === "r") return "\r";
    if (ch === "f") return "\f";
    if (ch === "b") return "\b";
    return ch;
  });
}

function extractQuotedValues(text) {
  const out = [];
  const re = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    out.push(decodeJsString(m[1] ?? m[2]));
  }
  return out;
}

// ---------- case: static-paths ----------

function checkCssRefs(problems, cssRel) {
  const cssPath = join(HERE, cssRel);
  if (!existsSync(cssPath)) return;
  const css = readFileSync(cssPath, "utf8");
  const urls = [];
  const re = /url\(\s*["']?([^"')]+)["']?\s*\)|@import\s+["']([^"']+)["']/gi;
  let m;
  while ((m = re.exec(css)) !== null) urls.push((m[1] ?? m[2]).trim());
  for (const url of urls) {
    if (url === "" || url.startsWith("#") || /^data:/i.test(url)) continue;
    if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("//")) {
      problems.push(`${cssRel}: remote/external asset URL "${url}"`);
      continue;
    }
    let decoded = url.split(/[?#]/)[0];
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      problems.push(`${cssRel}: malformed URL encoding in "${url}"`);
      continue;
    }
    const target = resolve(HERE, dirname(cssRel), decoded);
    const rel = relative(HERE, target);
    if (rel.startsWith("..") || !existsSync(target)) problems.push(`${cssRel}: asset "${url}" missing or escapes docs/`);
  }
}

function caseStaticPaths() {
  const problems = [];
  requirePages(problems, PAGES);
  for (const rel of SITE_ASSETS) {
    if (!existsSync(join(HERE, rel))) problems.push(`missing static asset: ${rel}`);
  }
  for (const shot of SCREENSHOTS) {
    const local = join(HERE, "assets", shot);
    const source = join(ROOT, "screenshots", shot);
    if (!existsSync(local)) problems.push(`missing screenshot copy docs/assets/${shot}`);
    else if (!existsSync(source)) problems.push(`missing source screenshot screenshots/${shot}`);
    else if (!readFileSync(local).equals(readFileSync(source))) {
      problems.push(`docs/assets/${shot} is not byte-identical to screenshots/${shot}`);
    }
  }
  const pages = htmlPages();
  for (const entry of pages) {
    for (const ref of entry.refs) {
      const url = ref.url;
      if (url === "") {
        problems.push(`${entry.file}: empty ${ref.attr} on <${ref.tag}>`);
        continue;
      }
      if (url.startsWith("#")) {
        const hash = url.slice(1);
        if (hash === "" || !entry.ids.has(hash)) problems.push(`${entry.file}: fragment #${hash} has no target id`);
        continue;
      }
      if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("//")) {
        problems.push(`${entry.file}: remote/external ${ref.attr} "${url}"`);
        continue;
      }
      if (url.startsWith("/")) {
        problems.push(`${entry.file}: absolute ${ref.attr} "${url}" must be relative or fragment`);
        continue;
      }
      const [beforeHash, hash] = url.split("#");
      const clean = beforeHash.split("?")[0];
      if (clean === "") {
        if (hash && !entry.ids.has(hash)) problems.push(`${entry.file}: fragment #${hash} has no target id`);
        continue;
      }
      let decoded = clean;
      try {
        decoded = decodeURIComponent(clean);
      } catch {
        problems.push(`${entry.file}: malformed URL encoding in "${url}"`);
        continue;
      }
      const target = resolve(HERE, dirname(entry.file), decoded);
      const rel = relative(HERE, target);
      if (rel.startsWith("..") || rel.split(sep)[0] === "..") {
        problems.push(`${entry.file}: ${ref.attr} "${url}" escapes docs/`);
        continue;
      }
      if (!existsSync(target)) {
        problems.push(`${entry.file}: ${ref.attr} "${url}" points to missing file`);
        continue;
      }
      if (decoded.endsWith(".html") && hash) {
        const base = decoded.split("/").pop();
        const targetPage = page(base);
        if (targetPage && !targetPage.ids.has(hash)) {
          problems.push(`${entry.file}: fragment ${url} has no target id in ${base}`);
        }
      }
    }
    for (const ss of entry.srcsets) {
      for (const candidate of ss.value.split(",")) {
        const url = candidate.trim().split(/\s+/)[0] ?? "";
        if (url === "") continue;
        if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("//")) {
          problems.push(`${entry.file}: remote srcset candidate "${url}"`);
          continue;
        }
        const target = resolve(HERE, dirname(entry.file), decodeURIComponent(url.split(/[?#]/)[0]));
        if (!existsSync(target)) problems.push(`${entry.file}: srcset candidate "${url}" missing`);
      }
    }
    for (const issue of entry.issues) problems.push(issue);
  }
  for (const cssRel of ["assets/site.css", "assets/demos.css"]) checkCssRefs(problems, cssRel);
  const index = page("index.html");
  if (!index) problems.push("missing docs/index.html hub");
  else {
    for (const shot of SCREENSHOTS) {
      const matches = index.images.filter((img) => img.src.split(/[?#]/)[0].split("/").pop() === shot);
      if (matches.length === 0) {
        problems.push(`index.html: missing screenshot figure for ${shot}`);
        continue;
      }
      const good = matches.some((img) =>
        (img.alt ?? "").trim() !== "" &&
        Number(img.width) > 0 && Number(img.height) > 0);
      if (!good) problems.push(`index.html: screenshot ${shot} needs non-empty alt and numeric width/height`);
      const figures = [...index.source.matchAll(/<figure\b[\s\S]*?<\/figure>/gi)].map((m) => m[0]);
      const figure = figures.find((block) => block.includes(shot));
      if (!figure) problems.push(`index.html: screenshot ${shot} must be shown in a <figure>`);
      else {
        const caption = figure.match(/<figcaption\b[^>]*>([\s\S]*?)<\/figcaption>/i);
        if (!caption || normalize(decodeEntities(caption[1].replace(/<[^>]*>/g, " "))).trim() === "") {
          problems.push(`index.html: screenshot figure ${shot} needs a non-empty <figcaption>`);
        }
      }
    }
  }
  return problems;
}

// ---------- case: html-shell ----------

function sectionSource(source, tag) {
  const m = source.match(new RegExp(`<${tag}\\b[\\s\\S]*?</${tag}>`, "i"));
  return m ? m[0] : "";
}

function hasStylesheet(entry, suffix) {
  return entry.tags.some((tag) => tag.name === "link" &&
    (tag.attrs.get("rel") ?? "").toLowerCase().split(/\s+/).includes("stylesheet") &&
    (tag.attrs.get("href") ?? "").split(/[?#]/)[0].replace(/^\.\//, "").endsWith(suffix));
}

function hasScript(entry, suffix) {
  return entry.tags.some((tag) => tag.name === "script" &&
    (tag.attrs.get("src") ?? "").split(/[?#]/)[0].replace(/^\.\//, "").endsWith(suffix));
}

function caseHtmlShell() {
  const problems = [];
  requirePages(problems, PAGES);
  const expectedVersion = readPackageVersion();
  if (!expectedVersion) problems.push("cannot read package.json version for shell");
  const pages = htmlPages();
  if (pages.length === 0) return problems;
  for (const entry of pages) {
    for (const issue of entry.issues) problems.push(issue);
    const source = entry.source;
    if (!/^<!doctype html>/i.test(entry.doctype || "")) problems.push(`${entry.file}: missing <!doctype html>`);
    const htmlTag = entry.tags.find((tag) => tag.name === "html");
    if (!htmlTag) problems.push(`${entry.file}: missing <html>`);
    else if ((htmlTag.attrs.get("lang") ?? "").toLowerCase() !== "en") {
      problems.push(`${entry.file}: <html> language must be "en" (got "${htmlTag.attrs.get("lang") ?? ""}")`);
    }
    const headTags = entry.tags.filter((tag) => tag.name === "head");
    const metaTags = entry.tags.filter((tag) => tag.name === "meta");
    if (headTags.length !== 1) problems.push(`${entry.file}: expected exactly one <head>`);
    const charset = metaTags.some((tag) => (tag.attrs.get("charset") ?? "").toLowerCase() === "utf-8");
    if (!charset) problems.push(`${entry.file}: missing <meta charset="utf-8">`);
    const viewport = metaTags.some((tag) => (tag.attrs.get("name") ?? "").toLowerCase() === "viewport" && /width=device-width/.test(tag.attrs.get("content") ?? ""));
    if (!viewport) problems.push(`${entry.file}: missing responsive viewport meta`);
    const description = metaTags.some((tag) => (tag.attrs.get("name") ?? "").toLowerCase() === "description" && (tag.attrs.get("content") ?? "").trim() !== "");
    if (!description) problems.push(`${entry.file}: missing non-empty meta description`);
    const title = entry.tags.find((tag) => tag.name === "title");
    if (!title) problems.push(`${entry.file}: missing <title>`);
    const titleMatch = source.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (!titleMatch || normalize(decodeEntities(titleMatch[1])) === "") problems.push(`${entry.file}: empty <title>`);
    const h1Count = entry.tags.filter((tag) => tag.name === "h1").length;
    if (h1Count !== 1) problems.push(`${entry.file}: expected exactly one <h1> (found ${h1Count})`);
    for (const landmark of ["header", "nav", "main", "footer"]) {
      if (!entry.tags.some((tag) => tag.name === landmark)) problems.push(`${entry.file}: missing <${landmark}> landmark`);
    }
    if (!hasStylesheet(entry, "assets/site.css")) problems.push(`${entry.file}: missing stylesheet link to assets/site.css`);
    if (!hasScript(entry, "assets/site.js")) problems.push(`${entry.file}: missing site.js script`);
    if (entry.file === "index.html" && !hasStylesheet(entry, "assets/demos.css")) {
      problems.push(`${entry.file}: missing demos.css stylesheet`);
    }
    if (entry.file === "index.html" && !hasScript(entry, "assets/demos.js")) {
      problems.push(`${entry.file}: missing demos.js script`);
    }
    if (entry.file === "reference.html" && !hasScript(entry, "assets/reference.js")) {
      problems.push(`${entry.file}: missing reference.js script`);
    }
    const nav = entry.tags.find((tag) => tag.name === "nav");
    if (!nav) problems.push(`${entry.file}: missing <nav>`);
    else {
      for (const name of PAGES) {
        if (!entry.links.some((href) => linkTargetsPage(href, name))) {
          problems.push(`${entry.file}: nav lacks link to ${name}`);
        }
      }
    }
    if (!entry.tags.some((tag) => tag.name === "a" && (tag.attrs.get("href") ?? "") === "#main")) {
      problems.push(`${entry.file}: missing skip link to #main`);
    }
    if (!entry.ids.has("main")) problems.push(`${entry.file}: missing id="main" target`);
    const header = sectionSource(source, "header");
    const footer = sectionSource(source, "footer");
    const chrome = `${header}\n${footer}`;
    if (expectedVersion && !chrome.includes(expectedVersion)) {
      problems.push(`${entry.file}: shared header/footer does not show package version ${expectedVersion}`);
    }
    if (!chrome.includes(BASELINE_COMMIT)) {
      problems.push(`${entry.file}: shared header/footer does not show baseline commit ${BASELINE_COMMIT}`);
    }
  }
  return problems;
}

// ---------- case: theme-screenshots ----------

function caseThemeScreenshots() {
  const problems = [];
  const cssPath = join(HERE, "assets/site.css");
  if (!existsSync(cssPath)) return ["missing assets/site.css"];
  const css = readFileSync(cssPath, "utf8");
  if (/prefers-color-scheme\s*:\s*dark/i.test(css)) problems.push("assets/site.css: dark prefers-color-scheme is forbidden; fixed light theme only");
  if (/\[data-theme\s*=\s*["']?dark["']?\]/i.test(css)) problems.push("assets/site.css: dark theme selector is forbidden; fixed light theme only");
  if (/color-scheme\s*:\s*dark/i.test(css)) problems.push("assets/site.css: color-scheme dark is forbidden; fixed light theme only");
  if (/(?:^|[},])\s*\.dark\b/.test(css)) problems.push("assets/site.css: .dark theme selector is forbidden; fixed light theme only");
  const rootMatch = css.match(/:root\s*\{([^}]*)\}/);
  if (!rootMatch) problems.push("assets/site.css: missing :root light-theme token block");
  const tokens = [];
  if (rootMatch) {
    const tokenRe = /--([a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{3,8}|rgba?\([^)]*\)|hsla?\([^)]*\))/gi;
    let tm;
    while ((tm = tokenRe.exec(rootMatch[1])) !== null) tokens.push({ name: tm[1], raw: tm[2] });
  }
  if (tokens.length < 4) problems.push(`assets/site.css: expected light-theme color tokens in :root (found ${tokens.length})`);
  const lightBackgrounds = [];
  for (const token of tokens) {
    if (/(bg|background|surface|page|canvas)/i.test(token.name) && !/(text|fg|ink|border)/i.test(token.name)) {
      const rgb = parseColor(token.raw);
      if (rgb && luminance(rgb) >= 0.8) lightBackgrounds.push(token);
    }
  }
  if (tokens.length > 0 && lightBackgrounds.length === 0) {
    problems.push("assets/site.css: needs a light background color token (luminance >= 0.8)");
  }
  const accent = tokens.find((token) => /(accent|violet|indigo|primary|brand)/i.test(token.name) && isVioletIndigo(parseColor(token.raw)));
  if (tokens.length > 0 && !accent) {
    problems.push("assets/site.css: needs a violet/indigo accent color token");
  }
  const hasGrid = /radial-gradient\([\s\S]{0,300}?\)/i.test(css) && /(kanvas|dot|grid)/i.test(css);
  if (!hasGrid) problems.push("assets/site.css: missing dotted-grid Kanvas background pattern (radial-gradient + dot/grid/kanvas token)");
  if (/https?:\/\/|fonts\.googleapis\.com|fonts\.gstatic\.com|@import\s+(?:url\()?["']?\/\//i.test(css)) {
    problems.push("assets/site.css: remote font/CDN reference is forbidden");
  }
  const index = page("index.html");
  if (!index) {
    problems.push("missing docs/index.html for landing screenshots");
  } else {
    if (!/(?:class|id|data-[a-z-]+)="[^"]*(?:dot|grid|kanvas)/i.test(index.source)) {
      problems.push("index.html: Kanvas dotted-grid surface hook missing");
    }
    for (const shot of SCREENSHOTS) {
      const matches = index.images.filter((img) => img.src.split(/[?#]/)[0].split("/").pop() === shot);
      if (matches.length === 0) {
        problems.push(`index.html: missing figure for screenshot ${shot}`);
        continue;
      }
      const good = matches.some((img) =>
        (img.alt ?? "").trim() !== "" && Number(img.width) > 0 && Number(img.height) > 0);
      if (!good) problems.push(`index.html: screenshot ${shot} needs non-empty alt and width/height`);
    }
    if (/fonts\.googleapis\.com|fonts\.gstatic\.com|cdnjs|unpkg|jsdelivr/i.test(index.source)) {
      problems.push("index.html: remote font/CDN reference is forbidden");
    }
  }
  for (const entry of htmlPages()) {
    for (const img of entry.images) {
      if (img.alt === undefined || img.alt.trim() === "") problems.push(`${entry.file}: <img> without alt text (${img.src})`);
    }
  }
  return problems;
}

// ---------- case: version-current ----------

function caseVersionCurrent() {
  const problems = [];
  const expectedVersion = readPackageVersion();
  if (!expectedVersion) return ["cannot read a usable version from ../package.json relative to docs/site-check.mjs"];
  const selfSource = readFileSync(SELF, "utf8");
  if (new RegExp(escapeRegExp(expectedVersion)).test(selfSource)) {
    problems.push(`site-check.mjs embeds the expected version literal ${expectedVersion}; derive it from package.json only`);
  }
  const pages = htmlPages();
  if (pages.length === 0) return ["no docs HTML pages found"];
  for (const entry of pages) {
    if (!entry.source.includes(expectedVersion)) {
      problems.push(`${entry.file}: does not display package version ${expectedVersion}`);
    }
    if (!entry.source.includes(BASELINE_COMMIT)) {
      problems.push(`${entry.file}: missing baseline commit marker ${BASELINE_COMMIT}`);
    }
    const stale = new Set(entry.source.match(STALE_VERSION_RE) ?? []);
    if (stale.size > 0) problems.push(`${entry.file}: stale version/commit marker(s): ${[...stale].join(", ")}`);
  }
  return problems;
}

// ---------- source evaluation helpers ----------

function findConstValue(filePath, name, seen = new Set()) {
  if (seen.has(name)) return null;
  seen.add(name);
  const source = rootText(filePath);
  const re = new RegExp(`(?:^|\\n)\\s*(?:export\\s+)?const\\s+${name}(?:\\s*:\\s*[^=]+)?\\s*=`, "m");
  const m = re.exec(source);
  if (!m) return null;
  let pos = m.index + m[0].length;
  while (pos < source.length && /\s/.test(source[pos])) pos += 1;
  const ch = source[pos];
  if (ch === "`") {
    let i = pos + 1;
    let raw = "";
    while (i < source.length) {
      const c = source[i];
      if (c === "\\") {
        raw += c + (source[i + 1] ?? "");
        i += 2;
        continue;
      }
      if (c === "`") break;
      raw += c;
      i += 1;
    }
    const unescaped = unescapeSourceString(raw);
    return unescaped.replace(/\$\{([^}]*)\}/g, (_, expr) => {
      const trimmed = expr.trim();
      const ident = trimmed.match(/^[A-Za-z_$][A-Za-z0-9_$]*$/);
      if (ident) {
        const resolved = findConstValue(filePath, trimmed, seen);
        return resolved ?? "";
      }
      return " ";
    });
  }
  if (ch === '"' || ch === "'") {
    const scanned = scanQuoted(source, pos);
    return scanned ? decodeJsString(scanned.raw) : null;
  }
  const lm = source.slice(pos).match(/^[^;\n]+/);
  return lm ? lm[0].trim() : null;
}

function firstAnchor(value) {
  if (!value) return "";
  const line = value.split(/\r?\n/).map((item) => item.trim()).find((item) => item !== "");
  return normalize(line ?? "");
}

function configData() {
  const defaults = new Map();
  const defaultsRegion = sliceLines("lib/config.ts", 276, 345);
  for (const line of defaultsRegion.split("\n")) {
    const m = line.match(/^\s*([A-Za-z0-9_]+):\s*(.+?),\s*$/);
    if (!m) continue;
    defaults.set(m[1], m[2].trim());
  }
  const planning = new Map();
  const planningSource = rootText("lib/config.ts");
  for (const name of ["DEFAULT_RUN_PLANNING_MODE", "DEFAULT_GOAL_PLANNING_MODE"]) {
    const m = planningSource.match(new RegExp(`const\\s+${name}\\s*:\\s*PlanningMode\\s*=\\s*"([^"]+)"`));
    if (m) planning.set(name, m[1]);
  }
  const fields = [];
  const fieldsRegion = sliceLines("lib/config.ts", 367, 394);
  for (const line of fieldsRegion.split("\n")) {
    const m = line.match(/\{\s*key:\s*"([^"]+)",\s*label:\s*"((?:[^"\\]|\\.)*)",\s*group:\s*"([^"]+)",\s*description:\s*"((?:[^"\\]|\\.)*)"/);
    if (!m) continue;
    fields.push({
      key: m[1],
      label: decodeJsString(m[2]),
      group: m[3],
      description: decodeJsString(m[4]),
    });
  }
  return { defaults, planning, fields };
}

function defaultDisplay(raw) {
  if (raw === undefined) return "";
  if (/^"(.*)"$/.test(raw)) return raw.slice(1, -1);
  if (/^-?\d+(\.\d+)?$/.test(raw)) return raw;
  if (raw === "true" || raw === "false") return raw;
  if (raw === "[]" || raw === "{}") return raw;
  if (/^DEFAULT_[A-Z0-9_]+$/.test(raw)) {
    const resolved = findConstValue("lib/config.ts", raw);
    if (typeof resolved === "string" && resolved !== raw) return resolved;
  }
  return raw;
}

// ---------- case: reference-settings ----------

function caseReferenceSettings() {
  const problems = [];
  if (!existsSync(join(HERE, "settings.html"))) return ["missing docs/settings.html"];
  const entry = page("settings.html");
  const text = entry ? normalize(entry.text) : "";
  const rawText = entry ? entry.text : "";
  const { defaults, fields } = configData();
  if (defaults.size === 0) problems.push("lib/config.ts: could not extract CONFIG_DEFAULTS");
  const keysLine = sliceLines("lib/config.ts", 346, 347);
  if (!/CONFIG_KEYS\s*=\s*Object\.keys\(CONFIG_DEFAULTS\)/.test(keysLine)) {
    problems.push("lib/config.ts CONFIG_KEYS no longer derives from CONFIG_DEFAULTS");
  }
  const configKeys = [...defaults.keys()];
  if (configKeys.length !== defaults.size) problems.push("lib/config.ts: CONFIG_KEYS extraction mismatch");
  if (fields.length !== 21) problems.push(`lib/config.ts: expected 21 PROMPT_FIELDS entries, parsed ${fields.length}`);
  const fieldKeys = fields.map((field) => field.key);
  if (new Set(fieldKeys).size !== fields.length) problems.push("lib/config.ts: duplicate PROMPT_FIELDS keys");
  const promptModules = Object.values(PROMPT_FIELD_MODULES);
  if (promptModules.filter((mod) => mod === "lib/prompts.ts").length !== 6) {
    problems.push("prompt module map: expected 6 constants from lib/prompts.ts");
  }
  if (promptModules.filter((mod) => mod === "lib/config.ts").length !== 14) {
    problems.push("prompt module map: expected 14 constants from lib/config.ts");
  }
  if (!fieldKeys.includes("decisionInstructions")) problems.push("lib/config.ts: PROMPT_FIELDS missing decisionInstructions");

  const findWindow = (needle, required) => {
    const positions = [];
    let from = 0;
    while (from <= text.length) {
      const idx = text.indexOf(needle, from);
      if (idx === -1) break;
      positions.push(idx);
      from = idx + needle.length;
    }
    if (positions.length === 0) return false;
    if (!required) return true;
    return positions.some((idx) => text.slice(Math.max(0, idx - 500), idx + 700).includes(required));
  };

  for (const [key, raw] of defaults.entries()) {
    expectIn(problems, text, key, `settings.html CONFIG_KEYS`);
    if (fields.some((field) => field.key === key)) continue; // prompt fields checked below
    const shown = defaultDisplay(raw);
    if (shown === "") {
      if (!findWindow(key, '""') && !findWindow(key, "empty")) {
        problems.push(`settings.html: key ${key} must show its empty-string default`);
      }
    } else if (typeof raw === "string" && raw.startsWith("DEFAULT_")) {
      // prompt-like constant outside PROMPT_FIELDS: require constant name or resolved text nearby
      if (!findWindow(key, raw) && !findWindow(key, shown)) {
        problems.push(`settings.html: key ${key} missing default (${raw})`);
      }
    } else if (!findWindow(key, shown)) {
      problems.push(`settings.html: key ${key} missing resolved default "${shown}"`);
    }
  }
  if (!text.includes("https://api.typesafe.ai/v1")) {
    problems.push("settings.html: decisionBaseUrl default https://api.typesafe.ai/v1 not documented");
  }
  const planningSource = sliceLines("lib/config.ts", 184, 185);
  if (!/DEFAULT_RUN_PLANNING_MODE[^\n]*"structured"/.test(planningSource)) {
    problems.push("lib/config.ts:184-185 DEFAULT_RUN_PLANNING_MODE no longer \"structured\"");
  }
  if (!/DEFAULT_GOAL_PLANNING_MODE[^\n]*"one-shot"/.test(planningSource)) {
    problems.push("lib/config.ts:184-185 DEFAULT_GOAL_PLANNING_MODE no longer \"one-shot\"");
  }
  for (const [key, mode] of [["runPlanningMode", "structured"], ["goalPlanningMode", "one-shot"]]) {
    if (!findWindow(key, mode)) problems.push(`settings.html: ${key} must show planning-mode default "${mode}"`);
  }

  for (const field of fields) {
    expectIn(problems, text, field.key, "settings.html PROMPT_FIELDS key");
    expectIn(problems, text, field.label, `settings.html PROMPT_FIELDS label ${field.key}`);
    expectIn(problems, text, field.group, `settings.html PROMPT_FIELDS group ${field.key}`);
    expectIn(problems, text, field.description, `settings.html PROMPT_FIELDS description ${field.key}`);
    const raw = defaults.get(field.key);
    if (field.key === "decisionInstructions" || raw === '""') {
      if (raw !== '""') problems.push(`lib/config.ts: ${field.key} default is no longer ""`);
      if (field.key === "decisionInstructions") {
        const decisionSource = sliceLines("lib/config.ts", 306, 310);
        if (!/decisionInstructions\s*:\s*""/.test(decisionSource)) {
          problems.push("lib/config.ts:307 decisionInstructions default is no longer the empty string");
        }
      }
      const idx = text.indexOf(field.key);
      const window = idx === -1 ? "" : text.slice(Math.max(0, idx - 500), idx + 900);
      if (!/empty/i.test(window) || !/(?:no default|no built-in|no prompt text|without a default|without default)/i.test(window)) {
        problems.push(`settings.html: ${field.key} must state explicit empty default / no default prompt text`);
      }
      continue;
    }
    if (typeof raw !== "string" || !raw.startsWith("DEFAULT_")) {
      problems.push(`lib/config.ts: prompt field ${field.key} has no defining constant`);
      continue;
    }
    const constantName = raw;
    const definingFile = PROMPT_FIELD_MODULES[field.key];
    if (!definingFile) {
      problems.push(`prompt field ${field.key} has no declared defining module`);
      continue;
    }
    const range = PROMPT_SOURCE_RANGES[definingFile];
    const moduleSource = sliceLines(definingFile, range[0], range[1]);
    if (!new RegExp(`(?:export\\s+)?const\\s+${constantName}\\b`).test(moduleSource)) {
      problems.push(`${definingFile}: expected ${constantName} in lines ${range[0]}-${range[1]} for ${field.key}`);
      continue;
    }
    const value = findConstValue(definingFile, constantName);
    if (value === null) {
      problems.push(`cannot resolve defining constant ${constantName} for ${field.key} from ${definingFile}`);
      continue;
    }
    const anchor = firstAnchor(value);
    if (anchor === "") {
      problems.push(`constant ${constantName} has no opening anchor line`);
      continue;
    }
    if (!text.includes(anchor)) {
      problems.push(`settings.html: ${field.key} panel missing opening anchor from ${constantName} (${anchor.slice(0, 90)})`);
    }
  }

  // configWithDefaults narrowing literals (lib/config.ts:396-462)
  const narrowing = sliceLines("lib/config.ts", 396, 462);
  const literals = new Set();
  const litRe = /(?:!==|===)\s*"([^"]+)"/g;
  let lm;
  while ((lm = litRe.exec(narrowing)) !== null) literals.add(lm[1]);
  if (literals.size === 0) problems.push("lib/config.ts: could not extract configWithDefaults narrowing literals");
  for (const literal of literals) expectIn(problems, text, literal, "settings.html configWithDefaults literal");
  if (!/goalGitBranch\s*!==\s*"goal"\)\s*out\.goalGitPush\s*=\s*"off"/.test(narrowing)) {
    problems.push("lib/config.ts configWithDefaults goalGitBranch -> goalGitPush narrowing changed");
  }
  if (!/goalGitPush\s*===\s*"pr"\s*&&\s*out\.goalGitCommit\s*===\s*"off"\)\s*out\.goalGitPush\s*=\s*"off"/.test(narrowing)) {
    problems.push("lib/config.ts configWithDefaults PR-without-commits narrowing changed");
  }
  const hasGate1 = /goalGitBranch/.test(text) && /goalGitPush/.test(text);
  const hasGate2 = /goalGitCommit/.test(text);
  if (!hasGate1 || !hasGate2) problems.push("settings.html: goalGitBranch/goalGitPush/goalGitCommit implication not documented");
  else if (!/goalGitBranch[\s\S]{0,500}goalGitPush|goalGitPush[\s\S]{0,500}goalGitBranch/.test(text)) {
    problems.push("settings.html: goalGitBranch -> goalGitPush implication must be explained together");
  }
  if (!/goalGitPush[\s\S]{0,500}(?:off|pr)|(?:off|pr)[\s\S]{0,500}goalGitPush/i.test(text)) {
    problems.push("settings.html: goalGitPush forced-off / PR narrowing implication missing");
  }

  // reset / clearApiKey semantics (server.ts:1691-1710, 3271-3311)
  const resetContract = sliceAroundMarker("server.ts", "config_reset: {", 0, 12);
  for (const token of ["config_reset", "keys", "clearApiKey", "apiKeySet"]) {
    if (!resetContract.includes(token)) problems.push(`server.ts config_reset contract no longer contains ${token}`);
    expectIn(problems, text, token, "settings.html reset semantics");
  }
  const resetImpl = sliceAroundMarker("server.ts", "async function saveConfig(", 0, 50);
  if (!/CONFIG_DEFAULTS/.test(resetImpl) || !/clearApiKey/.test(resetImpl) || !/writeStoredSecret/.test(resetImpl) || !/apiKey\s*===\s*null/.test(resetImpl) || !/clearApiKey\s*===\s*true/.test(resetImpl)) {
    problems.push("server.ts resetConfig/saveConfig changed; re-check reset/clearApiKey semantics");
  }
  if (!/reset/i.test(text) || !/api key|apiKey/i.test(text)) {
    problems.push("settings.html: reset and clearApiKey behavior not documented");
  }
  if (!/(?:clearApiKey\s*:?\s*true|clearApiKey)/.test(text)) {
    problems.push("settings.html: clearApiKey reset flag not documented");
  }
  if (!/(?:apiKey\s*[:=]\s*null|null[^.]{0,120}(?:clear|remove)|(?:clear|remove)[^.]{0,120}null)/i.test(text)) {
    problems.push("settings.html: clearing the API key with apiKey: null / clearApiKey: true not explained");
  }
  return problems;
}

// ---------- case: reference-workflow ----------

function sourceRegionStrings(file, start, end) {
  return extractQuotedValues(sliceLines(file, start, end));
}

function assertInventory(problems, pageName, items, label) {
  const text = pageTextOrEmpty(pageName);
  for (const item of [...new Set(items)]) expectIn(problems, text, item, `${pageName} ${label}`);
}

function caseReferenceWorkflow() {
  const problems = [];
  if (!existsSync(join(HERE, "workflow.html"))) return ["missing docs/workflow.html"];
  const text = pageTextOrEmpty("workflow.html");
  const stages = extractQuotedValues(blockBetween("server.ts", "export const DEFAULT_STAGES = [", "] as const;"));
  if (stages.length !== 10) problems.push(`server.ts DEFAULT_STAGES expected 10 stages, got ${stages.length}`);
  assertInventory(problems, "workflow.html", stages, "stage");
  const laneLine = sliceAroundMarker("server.ts", "const topologyLaneSchema = z.enum(", 0, 1);
  const lanes = extractQuotedValues(laneLine);
  if (lanes.length !== 3 || lanes.join(",") !== "direct,lite,full") {
    problems.push(`server.ts:1492 topology lanes expected direct,lite,full, got ${lanes.join(",")}`);
  }
  assertInventory(problems, "workflow.html", lanes, "topology lane");
  const runLane = sourceRegionStrings("lib/run.ts", 8, 8);
  if (runLane.length !== 2 || runLane.join(",") !== "lite,full") {
    problems.push(`lib/run.ts:8 RunLane expected lite,full, got ${runLane.join(",")}`);
  }
  assertInventory(problems, "workflow.html", runLane, "RunLane");
  const autonomy = sourceRegionStrings("lib/run.ts", 9, 9);
  if (autonomy.length !== 2) problems.push(`lib/run.ts:9 RunAutonomy expected 2 values, got ${autonomy.length}`);
  assertInventory(problems, "workflow.html", autonomy, "RunAutonomy");
  if (!/autonomy/i.test(text)) problems.push("workflow.html: autonomy overview missing");
  const planning = extractQuotedValues(sliceLines("lib/planning.ts", 17, 28)
    .replace(/^export type PlanningStageName =/, "")
    .replace(/^export type PlanningSessionStatus =/, ""));
  for (const required of ["one-shot", "shape", "plan", "critique", "lite-plan", "lint", "plan-review", "done", "running", "waiting", "complete", "failed", "cancelled"]) {
    if (!planning.includes(required)) problems.push(`lib/planning.ts:17-28 planning inventory missing ${required}`);
  }
  assertInventory(problems, "workflow.html", planning, "planning stage/status");
  if (!/PlanningStageName/.test(text) || !/PlanningSessionStatus/.test(text)) {
    problems.push("workflow.html: planning stage/status type names missing");
  }
  // stage bindings and configurable extra stages (server.ts:493-497, 5354-5367)
  const bindingSource = blockBetween("server.ts", "const stageBindingSchema = z.object({", "});");
  for (const field of ["stage", "role", "reasoningLevel"]) {
    if (!bindingSource.includes(field)) problems.push(`server.ts stageBindingSchema missing ${field}`);
    expectIn(problems, text, field, "workflow.html stage binding field");
  }
  const stageRules = sliceAroundMarker("server.ts", "function listStageBindings()", 0, 20);
  if (!/DEFAULT_STAGES/.test(stageRules) || !/extra/.test(stageRules)) {
    problems.push("server.ts listStageBindings no longer adds configurable extra stages");
  }
  if (!/stage binding|StageBinding/i.test(text) || !/(extra|custom|configurable)/i.test(text)) {
    problems.push("workflow.html: stage bindings and configurable extra stages missing");
  }
  // plan-lint gates from lib/run.ts and lib/planning.ts
  if (!/lintRunPlan/.test(rootText("lib/run.ts")) || !/lintPlanWithDowngrade/.test(rootText("lib/planning.ts"))) {
    problems.push("lib/run.ts/lib/planning.ts plan-lint functions changed");
  }
  if (!/plan[- ]lint|deterministic lint/i.test(text)) problems.push("workflow.html: plan-lint gate missing");
  if (!/lintRunPlan|deterministic lint/i.test(text) || !/lintPlanWithDowngrade|downgrade/i.test(text)) {
    problems.push("workflow.html: plan-lint downgrade gate names missing");
  }
  if (!/lite|full/i.test(text) || !/topology/i.test(text)) problems.push("workflow.html: topology/lane overview missing");
  return problems;
}

// ---------- case: reference-cli ----------

function caseReferenceCli() {
  const problems = [];
  for (const name of ["cli.html", "cli-ops.html"]) {
    if (!existsSync(join(HERE, name))) problems.push(`missing docs/${name}`);
  }
  const cliEntry = page("cli.html");
  const opsEntry = page("cli-ops.html");
  const cliText = normalize(cliEntry ? cliEntry.text : "");
  const opsText = normalize(opsEntry ? opsEntry.text : "");
  const text = `${cliText}\n${opsText}`;
  const region = rootText("server.ts");
  const keys = [];
  const re = /^\s{8,10}(?:"([a-z0-9-]+)"|([a-zA-Z0-9]+)):\s*cliCommand\(\{/gm;
  let m;
  while ((m = re.exec(region)) !== null) keys.push(m[1] ?? m[2]);
  const unique = [...new Set(keys)];
  if (unique.length !== 64) problems.push(`server.ts: expected 64 defineCli command keys, found ${unique.length}`);
  for (const key of unique) {
    if (!text.includes(key)) problems.push(`cli.html/cli-ops.html: missing CLI command ${key}`);
  }
  if (!/bb orchestrate/.test(text)) problems.push("cli.html/cli-ops.html: missing `bb orchestrate` usage");
  if (!/usage/i.test(text)) problems.push("cli.html/cli-ops.html: missing usage descriptions");
  if (!/flags?|--[a-z]/i.test(text)) problems.push("cli.html/cli-ops.html: missing command flags");
  if (!/examples?/i.test(text)) problems.push("cli.html/cli-ops.html: missing command examples");
  if (cliEntry && !cliEntry.links.some((href) => linkTargetsPage(href, "cli-ops.html"))) {
    problems.push("cli.html: missing cross-link to cli-ops.html");
  }
  if (opsEntry && !opsEntry.links.some((href) => linkTargetsPage(href, "cli.html"))) {
    problems.push("cli-ops.html: missing cross-link to cli.html");
  }
  return problems;
}

// ---------- case: reference-tools ----------

function unquoteJs(raw) {
  if (!raw || raw.length < 2) return "";
  const q = raw[0];
  return raw.slice(1, -1)
    .replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\"/g, '"')
    .replace(/\\'/g, "'").replace(/\\\\/g, "\\");
}

function significantWords(value) {
  const stop = new Set(["the", "and", "for", "with", "that", "this", "from", "into", "when", "then", "than", "only", "must", "does", "your", "you", "are", "not", "all", "any", "its", "it's", "using", "used", "use", "via", "per", "are", "will", "should", "have", "has", "but", "can", "the", "one", "two"]);
  return [...new Set((value.toLowerCase().match(/[a-z][a-z0-9_-]{3,}/g) ?? []).filter((word) => !stop.has(word)))];
}

function caseReferenceTools() {
  const problems = [];
  if (!existsSync(join(HERE, "tools.html"))) return ["missing docs/tools.html"];
  const region = rootText("server.ts");
  const text = pageTextOrEmpty("tools.html");
  const blocks = region.split(/bb\.agents\.registerTool\(\{/).slice(1);
  if (blocks.length !== 32) problems.push(`server.ts: expected 32 registerTool blocks, found ${blocks.length}`);
  const names = [];
  for (const block of blocks) {
    const name = block.match(/name:\s*"(orchestrate_[a-z0-9_]+)"/)?.[1];
    if (!name) continue;
    names.push(name);
    const descRaw = block.match(/description:\s*(?:\n\s*)?("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)/)?.[1];
    if (!descRaw) {
      problems.push(`server.ts tool ${name}: description not found in region`);
      continue;
    }
    const description = unquoteJs(descRaw);
    if (description.trim() === "") {
      problems.push(`server.ts tool ${name}: empty description`);
      continue;
    }
    let found = -1;
    let from = 0;
    const windows = [];
    while ((from = text.indexOf(name, from)) !== -1) {
      windows.push(text.slice(Math.max(0, from - 500), from + 900));
      from += name.length;
    }
    if (windows.length === 0) {
      problems.push(`tools.html: missing tool ${name}`);
      continue;
    }
    found = windows.findIndex((window) => {
      const words = significantWords(description).slice(0, 12);
      const hits = words.filter((word) => window.toLowerCase().includes(word)).length;
      return hits >= 2 || words.length <= 1;
    });
    if (found === -1) problems.push(`tools.html: tool ${name} missing a purpose summary from its source description`);
  }
  const unique = [...new Set(names)];
  if (unique.length !== 32 || names.length !== 32) problems.push(`server.ts: expected 32 unique orchestrate_* tools, found ${unique.length}`);
  for (const name of unique) expectIn(problems, text, name, "tools.html tool");
  if (!/inputs?/i.test(text) || !/outputs?/i.test(text)) {
    problems.push("tools.html: key input/output fields missing");
  }
  if (!/bb_search_tools|deferred/i.test(text)) {
    problems.push("tools.html: deferred tool activation note (bb_search_tools) missing");
  }
  return problems;
}

// ---------- case: reference-protocol ----------

function caseReferenceProtocol() {
  const problems = [];
  if (!existsSync(join(HERE, "protocol.html"))) return ["missing docs/protocol.html"];
  const region = blockBetween("server.ts", "export const rpcContract = defineRpcContract({", "\n});");
  const rpcKeys = [];
  const re = /^ {2}([a-z][a-z0-9_]*):\s*\{/gm;
  let m;
  while ((m = re.exec(region)) !== null) rpcKeys.push(m[1]);
  const uniqueRpc = [...new Set(rpcKeys)];
  if (uniqueRpc.length !== 98) problems.push(`server.ts rpcContract: expected 98 keys, found ${uniqueRpc.length}`);
  assertInventory(problems, "protocol.html", uniqueRpc, "RPC method");
  const routeRegion = rootText("server.ts");
  const routes = [];
  const routeRe = /bb\.http\.route\("([A-Z]+)",\s*"([^"]+)"/g;
  while ((m = routeRe.exec(routeRegion)) !== null) routes.push({ method: m[1], path: m[2] });
  if (routes.length !== 9) problems.push(`server.ts HTTP routes: expected 9, found ${routes.length}`);
  const text = pageTextOrEmpty("protocol.html");
  for (const route of routes) {
    expectIn(problems, text, route.method, `protocol.html route ${route.method} ${route.path}`);
    expectIn(problems, text, route.path, `protocol.html route ${route.method} ${route.path}`);
    const pair = new RegExp(`${route.method}[\\s\\S]{0,240}${escapeRegExp(route.path)}|${escapeRegExp(route.path)}[\\s\\S]{0,240}${route.method}`, "i");
    if (!pair.test(text)) problems.push(`protocol.html: HTTP route ${route.method} ${route.path} not documented as a method/path pair`);
  }
  return problems;
}

// ---------- case: reference-dashboard ----------

function caseReferenceDashboard() {
  const problems = [];
  if (!existsSync(join(HERE, "dashboard.html"))) return ["missing docs/dashboard.html"];
  const text = pageTextOrEmpty("dashboard.html");
  const statusLabels = [];
  const labelRe = /case\s+"[^"]+":\s*\n?\s*return\s+"([^"]+)"/g;
  const surface = sliceLines("lib/run-surface.ts", 17, 44);
  let m;
  while ((m = labelRe.exec(surface)) !== null) statusLabels.push(m[1]);
  const expectedStatuses = ["queued", "planning", "awaiting_approval", "running", "paused", "awaiting_review", "awaiting_acceptance", "blocked", "complete", "failed", "cancelled"];
  if (statusLabels.length !== expectedStatuses.length) problems.push(`lib/run-surface.ts statusLabel: expected ${expectedStatuses.length} labels, found ${statusLabels.length}`);
  for (const label of statusLabels) expectIn(problems, text, label, "dashboard.html run status label");

  // Kanvas labels verified against assets/kanvas.py (the real file)
  const kanvasPy = rootText("assets/kanvas.py");
  const statesMatch = kanvasPy.match(/^STATES\s*=\s*\(([^)]*)\)/m);
  const states = statesMatch ? extractQuotedValues(statesMatch[1]) : [];
  if (states.length === 0) problems.push("assets/kanvas.py: STATES not found");
  for (const state of states) expectIn(problems, text, state, "dashboard.html Kanvas state");
  const hintBlock = kanvasPy.match(/STATE_HINTS\s*=\s*\{([\s\S]*?)\n\}/);
  const hints = hintBlock ? extractQuotedValues(hintBlock[1]) : [];
  for (const hint of hints) expectIn(problems, text, hint, "dashboard.html Kanvas state hint");
  const sectionBlock = sliceLines("assets/kanvas.py", 1100, 1125);
  const sectionRe = /\("([a-z]+)",\s*"([^"]+)"\)/g;
  let sectionCount = 0;
  while ((m = sectionRe.exec(sectionBlock)) !== null) {
    sectionCount += 1;
    expectIn(problems, text, m[2], `dashboard.html Kanvas section label ${m[1]}`);
  }
  if (sectionCount < 5) problems.push("assets/kanvas.py: Kanvas section labels not found (expected 5)");

  const verifiedLabels = [
    ["components/run-surface.tsx", ["Details", "Hide details", "History"]],
    ["components/coordinator-dialogs.tsx", ["Turn feedback into cards", "Blocked work"]],
    ["components/planning-panel.tsx", ["Planning progress", "Your first reaction", "Your answer"]],
    ["components/orchestrate-config.tsx", ["Goal & Kanban", "Workflow", "Review"]],
    ["assets/kanvas.html", ["Kanvas", "Board", "Graph", "Save"]],
  ];
  for (const [file, labels] of verifiedLabels) {
    const source = rootText(file);
    for (const label of labels) {
      if (!source.includes(label)) problems.push(`${file}: expected dashboard label "${label}" not found in source`);
      expectIn(problems, text, label, `dashboard.html label from ${file}`);
    }
  }
  const kanvasHtml = rootText("assets/kanvas.html");
  if (!/id="kanvas-snapshot"/.test(kanvasHtml)) problems.push("assets/kanvas.html: kanvas-snapshot hook missing");
  if (!/id="graph"/.test(kanvasHtml) && !/kanvas\.py/.test(text)) {
    problems.push("dashboard.html: Kanvas health endpoint / snapshot not documented");
  }
  for (const route of ["/kanvas", "/board", "/feed", "/running"]) {
    expectIn(problems, text, route, "dashboard.html page route");
  }
  // Coordinator dialog has exactly two tabs; Proposals is not a tab.
  const coordTabs = sliceLines("components/coordinator-dialogs.tsx", 650, 696);
  for (const label of ["Coordinator", "Check-ins"]) {
    if (!coordTabs.includes(label)) problems.push(`components/coordinator-dialogs.tsx: tab label ${label} missing near 650-696`);
    expectIn(problems, text, label, "dashboard.html coordinator tab");
  }
  if (!/tablist/.test(coordTabs) || !/Coordinator sections/.test(coordTabs)) {
    problems.push("components/coordinator-dialogs.tsx: Coordinator sections tablist missing");
  }
  if (/\bProposals\s*(?:tab|section)\b|\btab\b[^.]{0,60}\bProposals\b/i.test(text)) {
    problems.push("dashboard.html: Proposals must not be documented as a tab");
  }
  return problems;
}

// ---------- case: reference-lifecycle ----------

function unionStringsFromLine(file, line) {
  return extractQuotedValues(sliceLines(file, line, line));
}

function caseReferenceLifecycle() {
  const problems = [];
  if (!existsSync(join(HERE, "lifecycle.html"))) return ["missing docs/lifecycle.html"];
  const text = pageTextOrEmpty("lifecycle.html");

  // run-surface lifecycle statuses / terminal / queue (lib/run-surface.ts:17-44, 71-76)
  const surface = sliceLines("lib/run-surface.ts", 17, 44);
  const statuses = [];
  const statusRe = /case\s+"([^"]+)":/g;
  let m;
  while ((m = statusRe.exec(surface)) !== null) statuses.push(m[1]);
  const expectedLifecycle = ["queued", "planning", "awaiting_approval", "running", "paused", "awaiting_review", "awaiting_acceptance", "blocked", "complete", "failed", "cancelled"];
  if (statuses.length !== expectedLifecycle.length) problems.push(`lib/run-surface.ts: expected ${expectedLifecycle.length} lifecycle statuses, found ${statuses.length}`);
  for (const status of expectedLifecycle) if (!statuses.includes(status)) problems.push(`lib/run-surface.ts: lifecycle status ${status} missing`);
  for (const status of statuses) expectIn(problems, text, status, "lifecycle.html status");
  const terminal = extractQuotedValues(sliceLines("lib/run-surface.ts", 71, 76));
  for (const status of terminal) expectIn(problems, text, status, "lifecycle.html terminal status");
  if (!/isTerminalStatus/.test(text) || !/holdsQueue/.test(text)) {
    problems.push("lifecycle.html: isTerminalStatus / holdsQueue semantics missing");
  }

  // typed unions from lib/run.ts:8-11
  const runRegion = sliceLines("lib/run.ts", 8, 11);
  const runStrings = extractQuotedValues(runRegion);
  for (const value of runStrings) expectIn(problems, text, value, "lifecycle.html lib/run.ts union");
  for (const typeName of ["RunLane", "RunAutonomy", "RunOrigin", "RunCardStatus"]) {
    expectIn(problems, text, typeName, "lifecycle.html lib/run.ts type");
  }

  // lib/goal.ts:96-109
  const goalRegion = sliceLines("lib/goal.ts", 96, 109);
  for (const value of extractQuotedValues(goalRegion)) expectIn(problems, text, value, "lifecycle.html GoalStatus/GoalCardStatus");
  expectIn(problems, text, "GoalStatus", "lifecycle.html goal type");
  expectIn(problems, text, "GoalCardStatus", "lifecycle.html goal type");

  // lib/planning.ts:17-28
  for (const value of extractQuotedValues(sliceLines("lib/planning.ts", 17, 28))) {
    expectIn(problems, text, value, "lifecycle.html planning status/stage");
  }
  expectIn(problems, text, "PlanningStageName", "lifecycle.html planning type");

  // lib/coordinator.ts:12 and lib/digest.ts:6
  const coordRegion = sliceLines("lib/coordinator.ts", 10, 16);
  for (const value of extractQuotedValues(coordRegion)) expectIn(problems, text, value, "lifecycle.html coordinator union");
  if (!/CoordinatorProposalKind/.test(sliceLines("lib/coordinator.ts", 10, 14))) {
    problems.push("lib/coordinator.ts: CoordinatorProposalKind missing near line 12");
  }
  const digestLine = sliceLines("lib/digest.ts", 6, 6);
  if (!/DigestStatus/.test(digestLine)) problems.push("lib/digest.ts:6 DigestStatus missing");
  for (const value of extractQuotedValues(digestLine)) expectIn(problems, text, value, "lifecycle.html DigestStatus");

  // lib/team.ts verified real content only (never a lifecycle status source): TaskRoute, UiLensPolicy, ReviewLensDef, stage routing
  const team = rootText("lib/team.ts");
  for (const token of [
    "export type TaskRoute", "export type UiLensPolicy", "export type ReviewLensDef",
    "escalateStage", "reviewStage", "verifyStage", "acceptanceStage", "BUILTIN_REVIEW_LENSES",
  ]) {
    if (!team.includes(token)) problems.push(`lib/team.ts: expected real content ${token} missing`);
  }
  for (const token of [
    "TaskRoute", "UiLensPolicy", "ReviewLensDef", "escalateStage", "reviewStage",
    "verifyStage", "acceptanceStage", "auto", "always", "never", "correctness", "standards", "ui",
  ]) {
    expectIn(problems, text, token, "lifecycle.html team routing");
  }
  return problems;
}

// ---------- case: reference-hub ----------

function caseReferenceHub() {
  const problems = [];
  if (!existsSync(join(HERE, "reference.html"))) return ["missing docs/reference.html"];
  const entry = page("reference.html");
  if (!entry) return ["cannot parse docs/reference.html"];
  const text = normalize(entry.text);
  for (const name of REFERENCE_PAGES) {
    if (!entry.links.some((href) => linkTargetsPage(href, name))) {
      problems.push(`reference.html: missing hub href to ${name}`);
    }
  }
  const input = entry.tags.find((tag) => tag.name === "input");
  if (!input) problems.push("reference.html: missing reference search/filter input");
  else {
    const attrs = input.attrs;
    const roleSearch = (attrs.get("type") ?? "").toLowerCase() === "search" || (attrs.get("role") ?? "") === "searchbox";
    const named = /search|filter/i.test((attrs.get("aria-label") ?? "") + " " + (attrs.get("placeholder") ?? "") + " " + (attrs.get("id") ?? ""));
    if (!roleSearch && !named) problems.push("reference.html: reference filter input must be search/filter labelled");
    const labelled = (attrs.get("aria-label") ?? "").trim() !== "" || (attrs.get("aria-labelledby") ?? "").trim() !== ""
      || (attrs.get("title") ?? "").trim() !== ""
      || (attrs.get("id") && new RegExp(`<label[^>]*for\\s*=\\s*["']${escapeRegExp(attrs.get("id"))}["']`, "i").test(entry.source));
    if (!labelled) problems.push("reference.html: reference filter input lacks accessible label");
  }
  const hasCountHook = /(?:id|class|data-[a-z-]+)\s*=\s*"[^"]*(?:result-count|results-count|ref-count|count)/i.test(entry.source);
  const hasEmptyHook = /(?:id|class|data-[a-z-]+)\s*=\s*"[^"]*(?:empty|no-results|no results)/i.test(entry.source);
  if (!hasCountHook && !/\bcount\b|\bresults\b/i.test(text)) problems.push("reference.html: missing search result count display");
  if (!hasEmptyHook) problems.push("reference.html: missing visible empty-state element");
  if (!/aria-live/.test(entry.source)) problems.push("reference.html: search/empty state needs aria-live region");
  const refScript = join(HERE, "assets", "reference.js");
  if (!existsSync(refScript)) problems.push("missing assets/reference.js");
  else {
    const js = readFileSync(refScript, "utf8");
    for (const hit of forbiddenInJs(js)) problems.push(`assets/reference.js: forbidden network/storage API "${hit}"`);
    if (/while\s*\(\s*(?:true|1)\s*\)|for\s*\(\s*;\s*;\s*\)|setInterval\s*\(/.test(js)) {
      problems.push("assets/reference.js: unbounded loop/interval is not finite");
    }
    if (!/(?:addEventListener\s*\(\s*["'](?:input|keydown|keyup|change)["'])|\.(?:oninput|onkeydown)\s*=/.test(js)) {
      problems.push("assets/reference.js: no keyboard/filter event wiring");
    }
    if (!/(?:filter|search)/i.test(js)) problems.push("assets/reference.js: no client-side search/filter logic");
    if (!/empty/i.test(js)) problems.push("assets/reference.js: no empty-state handling");
    if (!/(?:textContent|innerHTML|innerText|replaceChildren)/.test(js)) {
      problems.push("assets/reference.js: result count/empty state not rendered into DOM");
    }
    if (!/(?:hidden|style\.display|classList)/.test(js)) {
      problems.push("assets/reference.js: empty state visibility not toggled");
    }
    if (!/(?:count|result)/i.test(js)) problems.push("assets/reference.js: result count not updated");
  }
  for (const topic of ["Settings", "Workflow", "CLI", "Tools", "Protocol", "Dashboard", "Lifecycle"]) {
    if (!new RegExp(topic, "i").test(text)) problems.push(`reference.html: missing hub topic "${topic}"`);
  }
  if (!/offline|no network|static/i.test(text)) problems.push("reference.html: missing offline/static behavior statement");
  if (!/reference/i.test(text)) problems.push("reference.html: missing reference summary");
  return problems;
}

// ---------- case: live-demos ----------

const FORBIDDEN_JS = [
  ["fetch", "("],
  ["XMLHttp", "Request"],
  ["Web", "Socket"],
  ["Event", "Source"],
  ["send", "Beacon"],
  ["local", "Storage"],
  ["session", "Storage"],
  ["indexed", "DB"],
  ["document", ".cookie"],
  ["service", "Worker"],
  ["import", "Scripts"],
  ["ht", "tp://"],
  ["ht", "tps://"],
].map(([a, b]) => a + b);

function forbiddenInJs(source) {
  const hits = [];
  for (const token of FORBIDDEN_JS) {
    if (source.includes(token)) hits.push(token);
  }
  return hits;
}

function caseLiveDemos() {
  const problems = [];
  for (const rel of ["assets/demos.js", "assets/demos.css", "index.html"]) {
    if (!existsSync(join(HERE, rel))) problems.push(`missing docs/${rel}`);
  }
  const demosPath = join(HERE, "assets", "demos.js");
  if (!existsSync(demosPath)) return problems;
  const demos = readFileSync(demosPath, "utf8");
  const cssPath = join(HERE, "assets", "demos.css");
  const demosCss = existsSync(cssPath) ? readFileSync(cssPath, "utf8") : "";
  const indexEntry = page("index.html");
  if (!indexEntry) return problems;
  const source = indexEntry.source;
  const text = normalize(indexEntry.text);
  for (const hit of forbiddenInJs(demos)) problems.push(`assets/demos.js: forbidden network/storage API "${hit}"`);
  if (/while\s*\(\s*(?:true|1)\s*\)|for\s*\(\s*;\s*;\s*\)|setInterval\s*\(/.test(demos)) {
    problems.push("assets/demos.js: unbounded loop/interval is not finite");
  }
  if (!/addEventListener\s*\(/.test(demos)) problems.push("assets/demos.js: no event listeners wiring demos");
  if (!/addEventListener\s*\(\s*["']click["']|onclick|addEventListener\s*\(\s*["']pointer/i.test(demos)) {
    problems.push("assets/demos.js: no click/pointer handlers");
  }
  if (!/(?:keydown|keyup|keypress)/.test(demos)) problems.push("assets/demos.js: no keyboard handlers");
  if (!/reset/i.test(demos)) problems.push("assets/demos.js: reset behavior missing");
  if (!/reset/i.test(text) && !/<button[^>]*>[^<]*reset/i.test(source)) {
    problems.push("index.html: reset control missing for demos");
  }
  const hooks = new Set();
  for (const m of source.matchAll(/data-demo\s*=\s*"([^"]+)"/g)) {
    if (m[1] !== "") hooks.add(m[1]);
  }
  if (hooks.size < 3) problems.push(`index.html: expected data-demo hooks for 3 demos (found ${hooks.size})`);
  for (const hook of hooks) {
    if (!demos.includes(hook)) problems.push(`assets/demos.js: data-demo "${hook}" is not wired`);
  }
  const hasHook = (re) => [...hooks].some((hook) => re.test(hook)) ||
    new RegExp(`(?:id|class)\\s*=\\s*"[^"]*(?:${re.source})`, "i").test(source);
  if (!hasHook(/kanvas|board/i)) problems.push("index.html: missing Kanvas board live demo container");
  if (!hasHook(/pipeline|stage/i)) problems.push("index.html: missing animated stage pipeline live demo container");
  if (!hasHook(/review|gate/i)) problems.push("index.html: missing plan-review gate live demo container");
  if (!/Local simulation \u2014 no live BB connection/.test(text)) {
    problems.push("index.html: demos must be labelled 'Local simulation \u2014 no live BB connection'");
  }
  if (!/(?:<button|<input|<select)/i.test(source)) problems.push("index.html: demo interactive controls missing");
  if (!/aria-live/.test(source)) problems.push("index.html: demos need aria-live announcements");
  if (!/transition|animation|@keyframes/i.test(demosCss + demos)) {
    problems.push("assets/demos.css/demos.js: demo animation/transitions missing");
  }
  const reduced = /prefers-reduced-motion/i.test(demosCss + demos);
  if (!reduced) problems.push("assets/demos.css/demos.js: prefers-reduced-motion handling missing");
  if (!/(?:empty|blocked)/i.test(text + demos)) problems.push("index.html: demo empty/blocked view missing");
  if (!/(?:error|invalid|reject|request changes)/i.test(text + demos)) {
    problems.push("index.html: demo invalid/error state missing");
  }
  return problems;
}

// ---------- case: a11y-responsive ----------

function parseColor(raw) {
  const value = String(raw).trim();
  if (/^#[0-9a-f]{3,8}$/i.test(value)) {
    let h = value.slice(1);
    if (h.length === 3) h = h.split("").map((c) => c + c).join("");
    if (h.length === 8) h = h.slice(0, 6);
    if (h.length !== 6) return null;
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  const rgb = value.match(/^rgba?\(\s*(\d+(?:\.\d+)?)[\s,]+(\d+(?:\.\d+)?)[\s,]+(\d+(?:\.\d+)?)(?:[\s,/]+[\d.]+%?)?\s*\)$/i);
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  const hsl = value.match(/^hsla?\(\s*(\d+(?:\.\d+)?)(?:deg)?[\s,]+(\d+(?:\.\d+)?)%[\s,]+(\d+(?:\.\d+)?)%(?:[\s,/]+[\d.]+%?)?\s*\)$/i);
  if (hsl) {
    const h = Number(hsl[1]) / 360;
    const s = Number(hsl[2]) / 100;
    const l = Number(hsl[3]) / 100;
    const hue2rgb = (p, q, t) => {
      if (t < 0) t += 1;
      if (t > 1) t -= 1;
      if (t < 1 / 6) return p + (q - p) * 6 * t;
      if (t < 1 / 2) return q;
      if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
      return p;
    };
    if (s === 0) {
      const v = Math.round(l * 255);
      return [v, v, v];
    }
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    return [Math.round(hue2rgb(p, q, h + 1 / 3) * 255), Math.round(hue2rgb(p, q, h) * 255), Math.round(hue2rgb(p, q, h - 1 / 3) * 255)];
  }
  return null;
}

function parseHexColor(hex) {
  return parseColor(hex);
}

function luminance([r, g, b]) {
  const channel = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrast(a, b) {
  const l1 = luminance(a);
  const l2 = luminance(b);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

function rgbHueSat([r, g, b]) {
  const rr = r / 255;
  const gg = g / 255;
  const bb = b / 255;
  const max = Math.max(rr, gg, bb);
  const min = Math.min(rr, gg, bb);
  const delta = max - min;
  if (delta === 0) return { h: 0, s: 0, l: max };
  let h = 0;
  if (max === rr) h = ((gg - bb) / delta) % 6;
  else if (max === gg) h = (bb - rr) / delta + 2;
  else h = (rr - gg) / delta + 4;
  h = (h * 60 + 360) % 360;
  const l = (max + min) / 2;
  const s = delta / (1 - Math.abs(2 * l - 1));
  return { h, s, l };
}

function isVioletIndigo(rgb) {
  if (!rgb) return false;
  const { h, s, l } = rgbHueSat(rgb);
  return h >= 220 && h <= 310 && s >= 0.22 && l > 0.12 && l < 0.82;
}

function cssRootTokens(css) {
  const tokens = new Map();
  const rootRe = /:root\s*\{([^}]*)\}/g;
  let m;
  while ((m = rootRe.exec(css)) !== null) {
    const tokenRe = /--([a-z0-9-]+)\s*:\s*([^;]+);/gi;
    let tm;
    while ((tm = tokenRe.exec(m[1])) !== null) {
      const color = parseColor(tm[2].trim());
      if (color) tokens.set(tm[1], color);
    }
  }
  return tokens;
}

function caseA11yResponsive() {
  const problems = [];
  const cssPath = join(HERE, "assets/site.css");
  if (!existsSync(cssPath)) return ["missing assets/site.css"];
  const css = readFileSync(cssPath, "utf8");
  const demosCssPath = join(HERE, "assets", "demos.css");
  const demosCss = existsSync(demosCssPath) ? readFileSync(demosCssPath, "utf8") : "";
  for (const [name, source] of [["assets/site.css", css], ["assets/demos.css", demosCss]]) {
    if (/prefers-color-scheme\s*:\s*dark/i.test(source)) problems.push(`${name}: dark prefers-color-scheme is forbidden`);
    if (/\[data-theme\s*=\s*["']?dark["']?\]/i.test(source)) problems.push(`${name}: dark theme selector is forbidden`);
  }
  if (!/@media[^{]*max-width/.test(css)) problems.push("assets/site.css: no responsive max-width media query");
  if (!/:focus-visible|:focus\b/.test(css + demosCss)) problems.push("assets/site.css: no focus styles");
  if (!/prefers-reduced-motion/.test(css)) problems.push("assets/site.css: no prefers-reduced-motion rule");
  if (!/prefers-reduced-motion/.test(demosCss + css)) problems.push("assets/demos.css: no prefers-reduced-motion handling");
  if (/outline\s*:\s*(?:none|0)\s*;/.test(css) && !/:focus-visible/.test(css)) {
    problems.push("assets/site.css: removes outlines without focus-visible replacement");
  }
  const tokenMap = cssRootTokens(css);
  const entries = [...tokenMap.entries()];
  const bgs = entries.filter(([name]) => /(bg|background|surface|card|page|canvas|panel)/.test(name) && !/text|fg|ink|border/.test(name));
  const texts = entries.filter(([name]) => /(text|ink|fg|foreground|muted)/.test(name) && !/(bg|background|surface|canvas|panel)/.test(name) && !/(on-|contrast|inverse)/.test(name));
  const uis = entries.filter(([name]) => /(border|accent|ring|control|focus|link|ui)/.test(name) && !/(text|fg|ink|on-|contrast)/.test(name));
  if (entries.length === 0) problems.push("assets/site.css: no literal color tokens found in :root");
  if (bgs.length === 0) problems.push("assets/site.css: no background color token");
  if (texts.length === 0) problems.push("assets/site.css: no text color token");
  let checkedPairs = 0;
  for (const [textName, textRgb] of texts) {
    for (const [bgName, bgRgb] of bgs) {
      checkedPairs += 1;
      const ratio = contrast(textRgb, bgRgb);
      if (ratio < 4.5) {
        problems.push(`contrast: --${textName} on --${bgName} = ${ratio.toFixed(2)}:1 < 4.5:1`);
      }
    }
  }
  for (const [uiName, uiRgb] of uis) {
    for (const [bgName, bgRgb] of bgs) {
      checkedPairs += 1;
      const ratio = contrast(uiRgb, bgRgb);
      if (ratio < 3) {
        problems.push(`contrast: UI --${uiName} on --${bgName} = ${ratio.toFixed(2)}:1 < 3:1`);
      }
    }
  }
  if (entries.length > 0 && checkedPairs === 0) {
    problems.push("assets/site.css: color tokens could not be paired for contrast checks");
  }

  for (const entry of htmlPages()) {
    for (const img of entry.images) {
      if (img.alt === undefined || img.alt.trim() === "") problems.push(`${entry.file}: img missing alt (${img.src})`);
    }
    const source = entry.source;
    const labelIds = new Set();
    for (const m of source.matchAll(/<label[^>]*\bfor\s*=\s*"([^"]+)"/gi)) labelIds.add(m[1]);
    if (!entry.tags.some((tag) => tag.name === "main") || !entry.tags.some((tag) => tag.name === "nav")) {
      problems.push(`${entry.file}: main/nav landmark missing`);
    }
    if (!entry.tags.some((tag) => tag.name === "a" && (tag.attrs.get("href") ?? "") === "#main")) {
      problems.push(`${entry.file}: skip link #main missing`);
    }
    const buttonRe = /<button\b([^>]*)>([\s\S]*?)<\/button>/gi;
    let bm;
    while ((bm = buttonRe.exec(source)) !== null) {
      const attrs = bm[1];
      const inner = normalize(decodeEntities(bm[2].replace(/<[^>]*>/g, " ")));
      const labelled = /(?:aria-label|aria-labelledby|title)\s*=\s*"[^"]+"/i.test(attrs) || inner.length > 0;
      if (!labelled) problems.push(`${entry.file}: <button> without accessible name`);
    }
    const inputRe = /<(input|select|textarea)\b([^>]*)>/gi;
    let im;
    while ((im = inputRe.exec(source)) !== null) {
      const attrs = im[2];
      const type = (attrs.match(/\btype\s*=\s*"([^"]+)"/i)?.[1] ?? "text").toLowerCase();
      if (["hidden", "submit", "button", "reset"].includes(type)) continue;
      const id = attrs.match(/\bid\s*=\s*"([^"]+)"/i)?.[1];
      const before = source.slice(0, im.index);
      const wrapped = before.lastIndexOf("<label") > before.lastIndexOf("</label>");
      const hasName = /\b(aria-label|aria-labelledby|title)\s*=\s*"[^"]+"/i.test(attrs) || (id && labelIds.has(id)) || wrapped;
      if (!hasName) problems.push(`${entry.file}: <${im[1]}> without accessible label`);
    }
    const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
    let am;
    while ((am = anchorRe.exec(source)) !== null) {
      const attrs = am[1];
      const inner = am[2];
      const textName = normalize(decodeEntities(inner.replace(/<[^>]*>/g, " ")));
      const imgAlt = /<img\b[^>]*\balt\s*=\s*"([^"]*)"/i.exec(inner);
      const labelled = /(?:aria-label|aria-labelledby|title)\s*=\s*"[^"]+"/i.test(attrs) ||
        textName.length > 0 || (imgAlt && imgAlt[1].trim() !== "");
      if (!labelled) problems.push(`${entry.file}: <a> without accessible name`);
    }
    if (/tabindex\s*=\s*"[1-9]\d*"/i.test(source)) problems.push(`${entry.file}: positive tabindex found`);
  }
  for (const name of ["index.html", "reference.html"]) {
    const entry = page(name);
    if (!entry) continue;
    if (!/aria-live/.test(entry.source)) problems.push(`${name}: interactive status updates need aria-live`);
  }
  const refJsPath = join(HERE, "assets", "reference.js");
  const demosJsPath = join(HERE, "assets", "demos.js");
  const refPage = page("reference.html");
  const indexPage = page("index.html");
  const interactive = [
    existsSync(refJsPath) ? readFileSync(refJsPath, "utf8") : "",
    existsSync(demosJsPath) ? readFileSync(demosJsPath, "utf8") : "",
    refPage ? refPage.source : "",
    indexPage ? indexPage.source : "",
  ].join("\n");
  if (!/empty/i.test(interactive)) problems.push("search/demos need visible empty state markup/JS");
  if (!/(?:error|invalid|reject)/i.test(interactive)) problems.push("search/demos need visible error/invalid state markup/JS");
  if (!/(?:loading|aria-busy)/i.test(interactive)) problems.push("search/demos need visible loading/busy state markup/JS");
  const fixedWidths = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  for (const m of fixedWidths) {
    const decl = m[2];
    const widthMatch = decl.match(/(?:^|;)\s*width\s*:\s*(\d{3,})px\s*;?/i);
    if (!widthMatch) continue;
    const px = Number(widthMatch[1]);
    const guarded = /max-width\s*:\s*(?:100%|100vw|min\(|calc\(100%)/i.test(decl);
    if (px > 420 && !guarded) problems.push(`assets/site.css: fixed width ${px}px without max-width guard may overflow mobile`);
  }
  return problems;
}

// ---------- case: static-offline ----------

function selfAudit(problems) {
  const source = readFileSync(SELF, "utf8");
  const allowedImports = new Set(["node:fs", "node:path", "node:process", "node:url"]);
  const importRe = /^\s*import\s+[^;\n]*?from\s+["']([^"']+)["']/gm;
  let m;
  const imports = [];
  while ((m = importRe.exec(source)) !== null) imports.push(m[1]);
  if (imports.length === 0) problems.push("site-check.mjs: no imports found");
  for (const spec of imports) {
    if (!allowedImports.has(spec)) problems.push(`site-check.mjs: disallowed import "${spec}"`);
  }
  const requireToken = ["requ", "ire", "("].join("");
  if (new RegExp(requireToken.replace("(", "\\(")).test(source)) problems.push(`site-check.mjs: ${["requ", "ire()"].join("")} is forbidden`);
  if (new RegExp("\\b" + ["imp", "ort"].join("") + "\\s*\\(").test(source)) problems.push(`site-check.mjs: dynamic ${["imp", "ort()"].join("")} is forbidden`);
  const forbidden = [
    ["write", "File", "Sync"], ["write", "File"], ["append", "File"], ["create", "WriteStream"],
    ["mkdir", "Sync"], ["rm", "Sync"], ["unlink", "Sync"], ["rename", "Sync"], ["copy", "FileSync"],
    ["write", "Sync"], ["open", "Sync"], ["child", "_process"], ["sp", "awn", "Sync"], ["sp", "awn"],
    ["exec", "Sync"], ["exec", "File"], ["fork", "("], ["node:", "ht" + "tp"], ["node:", "ne" + "t"],
    ["create", "Server"], ["listen", "("], ["fet", "ch("], ["XMLHttp", "Request"], ["Web", "Socket"],
    ["process", ".exit("], ["process", ".kill"], ["send", "Beacon"],
    ["ht" + "tp.get"], ["ht" + "tp.request"], ["ht" + "tps.get"], ["ht" + "tps.request"],
    ["ne" + "t.connect"], ["ne" + "t.create", "Server"],
  ].map((parts) => parts.join(""));
  for (const token of forbidden) {
    if (source.includes(token)) problems.push(`site-check.mjs: forbidden token "${token}" in self-audit`);
  }
  if (!/--case=/.test(source)) problems.push("site-check.mjs: missing --case=<id> dispatch");
  if (!/process\.argv/.test(source)) problems.push("site-check.mjs: does not read process.argv");
  if (!/startsWith\(["']--case=["']\)/.test(source)) problems.push("site-check.mjs: --case parsing missing");
  if (!/process\.exitCode\s*=\s*[12]/.test(source)) problems.push("site-check.mjs: nonzero exit on unknown case/failure missing");
  if (/while\s*\(\s*(?:true|1)\s*\)|for\s*\(\s*;\s*;\s*\)|setInterval\s*\(/.test(source)) {
    problems.push("site-check.mjs: unbounded loop/interval is not finite");
  }
  const expectedVersion = readPackageVersion();
  if (expectedVersion && source.includes(expectedVersion)) {
    problems.push("site-check.mjs: embeds expected package version literal");
  }
  for (const id of CASE_NAMES) {
    if (!source.includes(`"${id}"`)) problems.push(`site-check.mjs: case id "${id}" not registered`);
  }
}

function caseStaticOffline() {
  const problems = [];
  selfAudit(problems);
  for (const rel of SITE_SCRIPTS) {
    if (!existsSync(join(HERE, rel))) {
      problems.push(`missing script docs/${rel}`);
      continue;
    }
    const js = readText(rel, HERE);
    for (const hit of forbiddenInJs(js)) problems.push(`docs/${rel}: forbidden network/storage API "${hit}"`);
    if (/\bimport\s*\(/.test(js) || /\bimportScripts\b/.test(js)) problems.push(`docs/${rel}: dynamic import/importScripts forbidden`);
  }
  for (const rel of SITE_ASSETS.filter((asset) => asset.endsWith(".css"))) {
    const cssPath = join(HERE, rel);
    if (!existsSync(cssPath)) {
      problems.push(`missing stylesheet docs/${rel}`);
      continue;
    }
    const css = readFileSync(cssPath, "utf8");
    if (/@import\s+(?:url\()?["']?(?:https?:)?\/\//i.test(css) || /url\(\s*["']?https?:/i.test(css)) {
      problems.push(`docs/${rel}: remote @import/url() asset`);
    }
    if (/fonts\.googleapis\.com|fonts\.gstatic\.com/.test(css)) problems.push(`docs/${rel}: remote font reference`);
    if (/@import\s+["']?(?!data:)/i.test(css) && !/@import\s+["']?url\(\s*["']?\.\//i.test(css)) {
      const imports = [...css.matchAll(/@import\s+([^;]+);/gi)].map((m) => m[1].trim());
      for (const value of imports) {
        if (/^(?:url\()?["']?(?:[a-z][a-z0-9+.-]*:|\.\.?\/)/i.test(value)) {
          if (/^(?:url\()?["']?(?:[a-z][a-z0-9+.-]*:)/i.test(value)) problems.push(`docs/${rel}: non-local @import ${value}`);
        }
      }
    }
  }
  for (const entry of htmlPages()) {
    for (const ref of entry.refs) {
      const url = ref.url.trim();
      if (/^(?:https?:)?\/\//i.test(url)) problems.push(`${entry.file}: remote resource URL "${url}"`);
      if (/^[a-z][a-z0-9+.-]*:/i.test(url) && !url.startsWith("#") && !/^data:/i.test(url)) {
        problems.push(`${entry.file}: external URL scheme "${url}"`);
      }
    }
    for (const ss of entry.srcsets) {
      for (const candidate of ss.value.split(",")) {
        const url = candidate.trim().split(/\s+/)[0] ?? "";
        if (/^(?:https?:)?\/\//i.test(url) || /^[a-z][a-z0-9+.-]*:/i.test(url)) {
          problems.push(`${entry.file}: remote srcset candidate "${url}"`);
        }
      }
    }
    if (/<link[^>]+href\s*=\s*["'](?:https?:)?\/\//i.test(entry.source)) problems.push(`${entry.file}: remote stylesheet/preload`);
    if (/@font-face/.test(entry.source)) problems.push(`${entry.file}: inline @font-face should live in CSS or be avoided`);
    if (new RegExp("<script[^>]*>[\\s\\S]*?(?:fetch|XMLHttp" + "Request|localStorage|sessionStorage)").test(entry.source)) {
      problems.push(`${entry.file}: inline script uses network/storage API`);
    }
    if (/https?:\/\//i.test(entry.source)) problems.push(`${entry.file}: remote URL literal in HTML`);
  }
  for (const rel of SITE_ASSETS) {
    if (!existsSync(join(HERE, rel))) problems.push(`missing static asset docs/${rel}`);
  }
  return problems;
}

// ---------- runner ----------

const CASE_NAMES = [
  "static-paths", "html-shell", "theme-screenshots", "version-current",
  "reference-settings", "reference-workflow", "reference-cli", "reference-tools",
  "reference-protocol", "reference-dashboard", "reference-lifecycle", "reference-hub",
  "live-demos", "a11y-responsive", "static-offline",
];

const CASES = new Map([
  ["static-paths", caseStaticPaths],
  ["html-shell", caseHtmlShell],
  ["theme-screenshots", caseThemeScreenshots],
  ["version-current", caseVersionCurrent],
  ["reference-settings", caseReferenceSettings],
  ["reference-workflow", caseReferenceWorkflow],
  ["reference-cli", caseReferenceCli],
  ["reference-tools", caseReferenceTools],
  ["reference-protocol", caseReferenceProtocol],
  ["reference-dashboard", caseReferenceDashboard],
  ["reference-lifecycle", caseReferenceLifecycle],
  ["reference-hub", caseReferenceHub],
  ["live-demos", caseLiveDemos],
  ["a11y-responsive", caseA11yResponsive],
  ["static-offline", caseStaticOffline],
]);

function runCase(id) {
  const fn = CASES.get(id);
  if (!fn) return null;
  let problems;
  try {
    problems = fn();
  } catch (error) {
    problems = [`${id}: threw ${error && error.message ? error.message : String(error)}`];
  }
  if (!Array.isArray(problems)) problems = [`${id}: case did not return a problem list`];
  return problems;
}

function main() {
  const args = process.argv.slice(2);
  const caseArg = args.find((arg) => arg.startsWith("--case="));
  if (caseArg) {
    const id = caseArg.slice("--case=".length);
    if (!CASES.has(id)) {
      process.stderr.write(`Unknown case: ${id}\nAvailable cases: ${CASE_NAMES.join(", ")}\n`);
      process.exitCode = 2;
      return;
    }
    const problems = runCase(id);
    if (problems.length > 0) {
      process.stderr.write(`[FAIL] ${id} (${problems.length})\n`);
      for (const problem of problems) process.stderr.write(`- ${problem}\n`);
      process.exitCode = 1;
      return;
    }
    process.stdout.write(`[PASS] ${id}\n`);
    return;
  }
  const unknown = args.filter((arg) => arg !== "--");
  if (unknown.length > 0 && caseArg === undefined) {
    process.stderr.write(`Unknown arguments: ${unknown.join(" ")}\n`);
    process.exitCode = 2;
    return;
  }
  let failures = 0;
  for (const id of CASE_NAMES) {
    const problems = runCase(id);
    if (problems.length > 0) {
      failures += 1;
      process.stderr.write(`[FAIL] ${id} (${problems.length})\n`);
      for (const problem of problems) process.stderr.write(`- ${problem}\n`);
    } else {
      process.stdout.write(`[PASS] ${id}\n`);
    }
  }
  if (failures > 0) {
    process.stderr.write(`${failures} of ${CASE_NAMES.length} cases failed.\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(`All ${CASE_NAMES.length} cases passed.\n`);
  }
}

main();
