import { isIP } from "node:net";
import { AppError, ERROR_CODES } from "../core/errors.ts";

/**
 * Read-only website source (#56): parse an RSS/Atom feed and fetch it with
 * polite limits. No credentials, no Meta, no agent token - a public website.
 * Media URLs are references only; images still enter the archive through the
 * normal ingest/upload policy pipeline.
 */

export interface WebsitePost {
  /** Stable key: canonical URL when present, else the feed guid. */
  externalId: string;
  guid: string | null;
  canonicalUrl: string | null;
  title: string;
  text: string;
  mediaUrls: string[];
  publishedAt: string | null;
  updatedAt: string | null;
}

export interface WebsiteFeed {
  title: string | null;
  posts: WebsitePost[];
}

export interface FetchWebsiteFeedOptions {
  url: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
  userAgent?: string;
  /** Check robots.txt before fetching (default true; tests can disable). */
  checkRobots?: boolean;
}

export const WEBSITE_LIMITS = {
  timeoutMs: 10_000,
  maxBytes: 2_000_000,
  robotsBytes: 64_000,
  textChars: 4_000,
} as const;

const DEFAULT_USER_AGENT = "igplan/0.1 (+local instagram planner)";

function codePoint(value: number): string {
  // A hostile entity (&#x110000;) must not throw and lose the whole feed.
  return Number.isInteger(value) && value >= 0 && value <= 0x10ffff ? String.fromCodePoint(value) : "";
}

function decodeEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/giu, (_m, hex: string) => codePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/gu, (_m, dec: string) => codePoint(Number.parseInt(dec, 10)))
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"')
    .replace(/&apos;|&#39;/gu, "'")
    .replace(/&nbsp;/gu, " ")
    .replace(/&amp;/gu, "&");
}

/** Drop script/style blocks in one linear pass (a regex backtracks quadratically). */
function stripScriptsAndStyles(value: string): string {
  const lower = value.toLowerCase();
  let out = "";
  let index = 0;
  for (;;) {
    const script = lower.indexOf("<script", index);
    const style = lower.indexOf("<style", index);
    const start = script === -1 ? style : style === -1 ? script : Math.min(script, style);
    if (start === -1) return out + value.slice(index);
    out += value.slice(index, start);
    const tag = lower.startsWith("<script", start) ? "script" : "style";
    const openEnd = value.indexOf(">", start);
    if (openEnd === -1) return out;
    const close = lower.indexOf(`</${tag}`, openEnd + 1);
    if (close === -1) return out;
    const closeEnd = value.indexOf(">", close);
    if (closeEnd === -1) return out;
    out += " ";
    index = closeEnd + 1;
  }
}

/** Unwrap CDATA in one linear pass; an unclosed marker stays literal text. */
function stripCdata(value: string): string {
  const lower = value.toLowerCase();
  let out = "";
  let index = 0;
  for (;;) {
    const start = lower.indexOf("<![cdata[", index);
    if (start === -1) return out + value.slice(index);
    const end = lower.indexOf("]]>", start + 9);
    if (end === -1) return out + value.slice(index);
    out += value.slice(index, start) + value.slice(start + 9, end);
    index = end + 3;
  }
}

/**
 * Every `<...>` element in one linear pass. A `<` without a following `>` can
 * never start a tag, so the scan stops instead of rescanning to the end for
 * every opener (which is what a regex like /<[^>]+>/ would do).
 */
function* tagsOf(value: string): Generator<string> {
  let index = 0;
  for (;;) {
    const open = value.indexOf("<", index);
    if (open === -1) return;
    const end = value.indexOf(">", open + 1);
    if (end === -1) return;
    yield value.slice(open, end + 1);
    index = end + 1;
  }
}

/** Lower-case tag name of one element, or null. Bounded by the element. */
function tagNameOf(element: string): string | null {
  const match = /^<\s*([a-z][a-z0-9:._-]*)/iu.exec(element);
  return match === null ? null : (match[1] ?? "").toLowerCase();
}

/** Replace every tag with a space in one linear pass. */
function stripTags(value: string): string {
  let out = "";
  let index = 0;
  for (;;) {
    const open = value.indexOf("<", index);
    if (open === -1) return out + value.slice(index);
    const end = value.indexOf(">", open + 1);
    if (end === -1) return out + value.slice(index);
    if (end === open + 1) {
      out += value.slice(index, end + 1);
      index = end + 1;
      continue;
    }
    out += value.slice(index, open) + " ";
    index = end + 1;
  }
}

/**
 * One attribute value inside one element, parsed in a single pass over the
 * element. A regex with `[^>]*` or `[^"]*` backtracks quadratically on hostile
 * attribute soup.
 */
function attributeOf(element: string, attribute: string): string | null {
  const needle = attribute.toLowerCase();
  let index = element.indexOf("<");
  index = index === -1 ? 0 : index + 1;
  while (index < element.length) {
    while (index < element.length && /[\s/]/u.test(element[index] ?? "")) index++;
    const nameStart = index;
    while (index < element.length && !/[\s=/]/u.test(element[index] ?? "")) index++;
    const name = element.slice(nameStart, index).toLowerCase();
    while (index < element.length && /\s/u.test(element[index] ?? "")) index++;
    if (element[index] !== "=") continue;
    index++;
    while (index < element.length && /\s/u.test(element[index] ?? "")) index++;
    const quote = element[index];
    if (quote !== '"' && quote !== "'") continue;
    const end = element.indexOf(quote, index + 1);
    if (end === -1) return null;
    if (name === needle) return decodeEntities(element.slice(index + 1, end));
    index = end + 1;
  }
  return null;
}

function stripMarkup(value: string): string {
  return decodeEntities(
    stripTags(stripScriptsAndStyles(stripCdata(value))),
  )
    // Terminal escapes from an untrusted feed must never reach the CLI output.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
    .replace(/\s+/gu, " ").replace(/\s+([.,;:!?])/gu, "$1").trim();
}

function tagText(block: string, names: readonly string[]): string | null {
  const lower = block.toLowerCase();
  for (const name of names) {
    const lowerName = name.toLowerCase();
    const open = `<${lowerName}`;
    const close = `</${lowerName}>`;
    let index = 0;
    for (;;) {
      const start = lower.indexOf(open, index);
      if (start === -1) break;
      const after = lower[start + open.length] ?? "";
      if (after !== ">" && !/\s/u.test(after)) {
        index = start + open.length;
        continue;
      }
      const openEnd = block.indexOf(">", start);
      if (openEnd === -1) break;
      const end = lower.indexOf(close, openEnd + 1);
      if (end === -1) break;
      return block.slice(openEnd + 1, end);
    }
  }
  return null;
}


/**
 * Canonical form for de-duplication: lower-case scheme/host, no default port,
 * no fragment, no trailing slash (except the root). Query stays significant.
 */
export function normalizeCanonicalUrl(raw: string, base?: string): string | null {
  try {
    const url = new URL(raw.trim(), base);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    // Credentials in a feed URL must never be persisted or printed.
    url.username = "";
    url.password = "";
    url.hash = "";
    url.hostname = url.hostname.toLowerCase();
    if ((url.protocol === "http:" && url.port === "80") || (url.protocol === "https:" && url.port === "443")) {
      url.port = "";
    }
    if (url.pathname.length > 1 && url.pathname.endsWith("/")) url.pathname = url.pathname.replace(/\/+$/u, "");
    return url.toString();
  } catch {
    return null;
  }
}

function mediaFromBlock(block: string, base: string | undefined): string[] {
  const found: string[] = [];
  const mediaTags = new Set(["enclosure", "media:content", "media:thumbnail"]);
  // CDATA markers are unwrapped first: otherwise tagsOf pairs the "<!" opener
  // with the first ">" and swallows the real tag behind it.
  for (const element of tagsOf(stripCdata(block))) {
    const name = tagNameOf(element);
    if (name === null) continue;
    if (mediaTags.has(name)) {
      const url = attributeOf(element, "url");
      if (url) found.push(url);
    } else if (name === "link") {
      const rel = attributeOf(element, "rel");
      const href = attributeOf(element, "href");
      if (href && (rel === "enclosure" || rel === "image")) found.push(href);
    }
  }
  // Images actually referenced in the HTML body.
  const body = stripCdata(tagText(block, ["content:encoded", "content", "description", "summary"]) ?? "");
  for (const element of tagsOf(body)) {
    if (tagNameOf(element) !== "img") continue;
    const src = attributeOf(element, "src");
    if (src) found.push(src);
  }
  const resolved = found
    .map((url) => normalizeCanonicalUrl(url, base))
    .filter((url): url is string => url !== null);
  return [...new Set(resolved)];
}

function parseDate(value: string | null): string | null {
  if (value === null || value.trim() === "") return null;
  const parsed = new Date(value.trim());
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function parseBlock(block: string, base: string | undefined): WebsitePost | null {
  const title = (stripMarkup(tagText(block, ["title"]) ?? "") || "Untitled").slice(0, 300);
  const guid = stripMarkup(tagText(block, ["guid", "id"]) ?? "") || null;
  let link: string | null = null;
  const rssLink = tagText(block, ["link"]);
  if (rssLink !== null) link = stripMarkup(rssLink);
  if (!link) {
    for (const element of tagsOf(stripCdata(block))) {
      if (tagNameOf(element) !== "link") continue;
      const rel = attributeOf(element, "rel");
      const href = attributeOf(element, "href");
      if (href && (rel === null || rel === "alternate")) { link = href; break; }
    }
  }
  const canonicalUrl = link === null ? null : normalizeCanonicalUrl(link, base);
  const externalId = canonicalUrl ?? guid;
  if (externalId === null) return null;
  const rawText = tagText(block, ["content:encoded", "content", "description", "summary"]) ?? "";
  const text = stripMarkup(rawText).slice(0, WEBSITE_LIMITS.textChars);
  return {
    externalId,
    guid,
    canonicalUrl,
    title,
    text,
    mediaUrls: mediaFromBlock(block, canonicalUrl ?? base),
    publishedAt: parseDate(tagText(block, ["pubDate", "published"])),
    updatedAt: parseDate(tagText(block, ["updated", "dc:date"])),
  };
}

/** Item/entry blocks in one linear pass (a lazy regex rescans on unclosed tags). */
function blocksOf(xml: string, tag: string): string[] {
  const lower = xml.toLowerCase();
  const open = `<${tag}`;
  const close = `</${tag}>`;
  const blocks: string[] = [];
  let index = 0;
  for (;;) {
    const start = lower.indexOf(open, index);
    if (start === -1) return blocks;
    const after = lower[start + open.length] ?? "";
    if (after !== "" && after !== ">" && !/\s/u.test(after)) {
      index = start + open.length;
      continue;
    }
    const openEnd = xml.indexOf(">", start);
    if (openEnd === -1) return blocks;
    const end = lower.indexOf(close, openEnd + 1);
    if (end === -1) return blocks;
    const closeEnd = end + close.length;
    blocks.push(xml.slice(start, closeEnd));
    index = closeEnd;
  }
}

/** First `tag` text inside the first `container` block, scanned linearly. */
function containerTagText(xml: string, container: string, tag: string): string | null {
  const lower = xml.toLowerCase();
  const open = `<${container}`;
  let start = lower.indexOf(open);
  // The old regex required `\b`: `<channels>` or `<feedburner:…>` is not the
  // real container and must not shadow it.
  while (start !== -1) {
    const after = lower[start + open.length] ?? "";
    if (after === ">" || /\s/u.test(after)) break;
    start = lower.indexOf(open, start + open.length);
  }
  if (start === -1) return null;
  const openEnd = xml.indexOf(">", start);
  if (openEnd === -1) return null;
  const end = lower.indexOf(`</${container}>`, openEnd + 1);
  const block = end === -1 ? xml.slice(openEnd + 1) : xml.slice(openEnd + 1, end);
  return tagText(block, [tag]);
}

/** Parse RSS 2.0 / RSS 1.0 / Atom. Unknown markup yields an empty feed. */
export function parseWebsiteFeed(xml: string, baseUrl?: string): WebsiteFeed {
  const rawTitle = containerTagText(xml, "channel", "title") ?? containerTagText(xml, "feed", "title");
  const title = rawTitle === null ? null : stripMarkup(rawTitle) || null;
  const blocks = [...blocksOf(xml, "item"), ...blocksOf(xml, "entry")];
  const posts: WebsitePost[] = [];
  const seen = new Set<string>();
  for (const block of blocks) {
    const post = parseBlock(block, baseUrl);
    if (post === null || seen.has(post.externalId)) continue;
    seen.add(post.externalId);
    posts.push(post);
  }
  return { title, posts };
}

/** Minimal robots.txt evaluation: longest matching rule wins, Allow wins ties. */
export function isAllowedByRobots(robots: string, path: string, userAgent: string): boolean {
  const groups: { agents: string[]; rules: { allow: boolean; pattern: string }[] }[] = [];
  let current: { agents: string[]; rules: { allow: boolean; pattern: string }[] } | null = null;
  for (const rawLine of robots.split(/\r?\n/u)) {
    const line = rawLine.replace(/#.*$/u, "").trim();
    if (line === "") continue;
    const [rawKey, ...rest] = line.split(":");
    const key = (rawKey ?? "").trim().toLowerCase();
    const value = rest.join(":").trim();
    if (key === "user-agent") {
      if (current === null || current.rules.length > 0) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
    } else if ((key === "allow" || key === "disallow") && current !== null) {
      current.rules.push({ allow: key === "allow", pattern: value });
    }
  }
  const agent = userAgent.toLowerCase();
  const specific = groups.filter((group) =>
    group.agents.some((entry) => entry !== "*" && (agent.includes(entry) || entry.includes(agent.split("/")[0] ?? agent))));
  const matching = specific.length > 0 ? specific : groups.filter((group) => group.agents.includes("*"));
  const rules = matching.flatMap((group) => group.rules)
    .filter((rule) => rule.pattern !== "" && path.startsWith(rule.pattern.replace(/\*.*$/u, "")));
  if (rules.length === 0) return true;
  rules.sort((a, b) => b.pattern.length - a.pattern.length || Number(b.allow) - Number(a.allow));
  return rules[0]?.allow ?? true;
}

async function readCapped(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new AppError(ERROR_CODES.validation, "website response exceeds the size cap");
  }
  if (response.body === null) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) throw new AppError(ERROR_CODES.validation, "website response exceeds the size cap");
    return new TextDecoder().decode(bytes);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new AppError(ERROR_CODES.validation, "website response exceeds the size cap");
      }
      chunks.push(value);
    }
  }
  const merged = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(merged);
}

function isPrivateV4(address: string): boolean {
  const [a = 0, b = 0] = address.split(".").map(Number);
  return a === 0 || a === 10 || a === 127
    || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

/** IPv6 as eight hextets, so mapped/NAT64/6to4 forms cannot hide an IPv4. */
function ipv6Hextets(host: string): number[] {
  const [head = "", tail] = host.split("::");
  const headParts = head === "" ? [] : head.split(":");
  const tailParts = tail === undefined || tail === "" ? [] : tail.split(":");
  const missing = Math.max(0, 8 - headParts.length - tailParts.length);
  const parts = [...headParts, ...Array<string>(missing).fill("0"), ...tailParts];
  return parts.slice(0, 8).map((part) => Number.parseInt(part === "" ? "0" : part, 16) || 0);
}

function isPrivateV6(host: string): boolean {
  const [p0 = 0, p1 = 0, p2 = 0, p3 = 0, p4 = 0, p5 = 0, p6 = 0, p7 = 0] = ipv6Hextets(host);
  const embeddedV4 = `${p6 >> 8}.${p6 & 0xff}.${p7 >> 8}.${p7 & 0xff}`;
  if (p0 === 0 && p1 === 0 && p2 === 0 && p3 === 0 && p4 === 0 && p5 === 0 && p6 === 0 && p7 <= 1) return true;
  if ((p0 & 0xffc0) === 0xfe80) return true; // link-local
  if ((p0 & 0xfe00) === 0xfc00) return true; // unique local
  if ((p0 & 0xff00) === 0xff00) return true; // multicast
  if (p0 === 0 && p1 === 0 && p2 === 0 && p3 === 0 && p4 === 0 && p5 === 0xffff) return isPrivateV4(embeddedV4);
  if (p0 === 0x64 && p1 === 0xff9b) return isPrivateV4(embeddedV4); // NAT64
  if (p0 === 0x2002) return isPrivateV4(`${p1 >> 8}.${p1 & 0xff}.${p2 >> 8}.${p2 & 0xff}`); // 6to4
  return false;
}

/** Reject loopback/private/link-local targets and embedded credentials. */
export function assertPublicTarget(url: URL): void {
  if (url.username !== "" || url.password !== "") {
    throw new AppError(ERROR_CODES.validation, "website URL must not contain credentials");
  }
  const host = url.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new AppError(ERROR_CODES.policy, "website URL points to a non-public host");
  }
  const version = isIP(host);
  if ((version === 4 && isPrivateV4(host)) || (version === 6 && isPrivateV6(host))) {
    throw new AppError(ERROR_CODES.policy, "website URL points to a non-public address");
  }
}

/**
 * Fetch with redirects checked hop by hop: a public feed must not redirect the
 * app into the local network. DNS rebinding (a public name resolving to a
 * private address) stays a documented residual risk.
 */
async function fetchPublic(
  fetchFn: typeof fetch,
  url: URL,
  init: RequestInit,
  maxRedirects = 3,
): Promise<Response> {
  let current = url;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    assertPublicTarget(current);
    const response = await fetchFn(current, { ...init, redirect: "manual" });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) return response;
      current = new URL(location, current);
      if (current.protocol !== "http:" && current.protocol !== "https:") {
        throw new AppError(ERROR_CODES.validation, "website redirect is not http(s)");
      }
      continue;
    }
    return response;
  }
  throw new AppError(ERROR_CODES.validation, "website URL redirects too often");
}

export async function fetchWebsiteFeed(options: FetchWebsiteFeedOptions): Promise<WebsiteFeed> {
  let url: URL;
  try {
    url = new URL(options.url);
  } catch {
    throw new AppError(ERROR_CODES.validation, "website feed URL is invalid");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new AppError(ERROR_CODES.validation, "website feed URL must be http(s)");
  }
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? WEBSITE_LIMITS.timeoutMs;
  const maxBytes = options.maxBytes ?? WEBSITE_LIMITS.maxBytes;
  const userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
  const headers = { "user-agent": userAgent, accept: "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9" };

  if (options.checkRobots !== false) {
    const robotsUrl = new URL("/robots.txt", url);
    try {
      const robotsResponse = await fetchPublic(fetchFn, robotsUrl, {
        headers: { "user-agent": userAgent }, signal: AbortSignal.timeout(timeoutMs),
      });
      if (robotsResponse.ok) {
        const robots = await readCapped(robotsResponse, WEBSITE_LIMITS.robotsBytes);
        if (!isAllowedByRobots(robots, url.pathname, userAgent)) {
          throw new AppError(ERROR_CODES.policy, "website robots.txt does not allow this feed");
        }
      }
    } catch (error) {
      if (error instanceof AppError) throw error;
      // A missing or unreachable robots.txt is not a policy decision.
    }
  }

  let response: Response;
  try {
    response = await fetchPublic(fetchFn, url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(ERROR_CODES.unavailable, "website feed is not reachable");
  }
  if (!response.ok) {
    throw new AppError(ERROR_CODES.unavailable, `website feed answered HTTP ${response.status}`);
  }
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (contentType !== "" && !/(xml|rss|atom)/u.test(contentType)) {
    throw new AppError(ERROR_CODES.validation, "website feed is not XML");
  }
  const xml = await readCapped(response, maxBytes);
  // Relative links resolve against the final URL after redirects.
  const feed = parseWebsiteFeed(xml, response.url || url.toString());
  if (feed.posts.length === 0 && !/<(rss|feed|rdf:RDF)\b/iu.test(xml)) {
    throw new AppError(ERROR_CODES.validation, "website response is not a recognizable feed");
  }
  return feed;
}
