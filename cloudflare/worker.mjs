import sources from "../feeds.json" with { type: "json" };

const MAX_BYTES = 2_000_000;
const LIMIT = 2000;
const TIMEOUT = 15_000;

function publicLink(value, base) {
  try {
    const url = new URL(value, base);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    return url;
  } catch { return null; }
}

function articleKey(url) {
  return url.origin + (url.pathname.replace(/\/+$/, "") || "/");
}

function textOnly(s) {
  return s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]*>/g, "")
    .replace(/&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, entity => {
      const names = {"&amp;":"&", "&lt;":"<", "&gt;":">", "&quot;":'"', "&apos;":"'"};
      if (entity in names) return names[entity];
      try {
        return String.fromCodePoint(entity.startsWith("&#x") ? parseInt(entity.slice(3,-1),16) : parseInt(entity.slice(2,-1),10));
      } catch { return entity; }
    }).replace(/\s+/g," ").trim();
}

function element(xml, name) {
  const pattern = new RegExp("<(?:[\\w.-]+:)?" + name + "\\b[^>]*>([\\s\\S]*?)<\\/(?:[\\w.-]+:)?" + name + "\\s*>","i");
  return textOnly(xml.match(pattern)?.[1] || "");
}

export function parseRSS(xml) {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml) || !/<(?:rss|(?:\w+:)?feed|(?:\w+:)?RDF)\b/i.test(xml)) throw new Error("Unsupported RSS/Atom");
  const entries = new Map();
  for (const match of xml.matchAll(/<((?:[\w.-]+:)?(?:item|entry))\b[^>]*>([\s\S]*?)<\/\1\s*>/gi)) {
    const content = match[2], title = element(content,"title");
    let link = publicLink(element(content, "link"));
    if (!link) {
      for (const tag of content.matchAll(/<(?:[\w.-]+:)?link\b([^>]*)\/?\s*>/gi)) {
        const attrs = tag[1], rel = attrs.match(/\brel\s*=\s*["']([^"']+)["']/i)?.[1];
        const href = attrs.match(/\bhref\s*=\s*["']([^"']+)["']/i)?.[1];
        if (href && (!rel || rel === "alternate")) { link = publicLink(textOnly(href)); if(link) break; }
      }
    }
    if (title && link) entries.set(articleKey(link), {id: articleKey(link), title, link:link.href});
  }
  if (!entries.size) throw new Error("No readable feed entries");
  return [...entries.values()];
}

export async function parsePublicNews(html, source) {
  const entries = new Map();
  const base = new URL(source.news_page);
  let current = null;
  const handler = {
    element(el) {
      const link = publicLink(el.getAttribute("href") || "", base);
      if (!link || link.origin !== base.origin || !(source.article_prefixes || []).some(p => link.pathname.startsWith(p) && link.pathname.slice(p.length).replaceAll("/",""))) return;
      const item = {id:articleKey(link), title:el.getAttribute("aria-label") || el.getAttribute("title") || "", link:articleKey(link)};
      current = item;
      el.onEndTag(() => {
        if (current === item) current = null;
        item.title = item.title.replace(/\s+/g, " ").replace(/\s*(read more|continue reading|read the post|learn more)\s*[→>–-]*$/i,"").trim();
        if (item.title.length >= 12 && (!entries.has(item.id) || entries.get(item.id).title.length < item.title.length)) entries.set(item.id,item);
      });
    },
    text(chunk) { if (current) current.title += chunk.text; }
  };
  await new HTMLRewriter().on("a",handler).transform(new Response(html)).arrayBuffer();
  if (!entries.size) throw new Error("No readable editorial links");
  return [...entries.values()];
}

export function matches(title, source) {
  const text = title.toLowerCase();
  const any = words => (words || []).some(word => text.includes(word.toLowerCase()));
  return (!(source.keywords || []).length || any(source.keywords)) &&
    (!(source.required_topics || []).length || any(source.required_topics)) &&
    !any(source.excluded);
}

async function fetchText(url) {
  const response = await fetch(url, {headers: {"User-Agent":"PublicNewsDigest/1.0", "Accept":"application/rss+xml, application/atom+xml, application/xml, text/xml, text/html"}, signal:AbortSignal.timeout(TIMEOUT)});
  if (!response.ok || !response.body) throw new Error("Source unavailable");
  if (Number(response.headers.get("content-length")) > MAX_BYTES) throw new Error("Source too large");
  const reader = response.body.getReader(), chunks = [], decoder = new TextDecoder();
  let length = 0;
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_BYTES) { await reader.cancel(); throw new Error("Source too large"); }
      chunks.push(decoder.decode(value,{stream:true}));
    }
    chunks.push(decoder.decode());
  } finally { reader.releaseLock(); }
  return chunks.join("");
}

async function readSource(source) {
  if (source.url) {
    try { return parseRSS(await fetchText(source.url)); }
    catch {
      if (!source.news_page) throw new Error("RSS unavailable");
      console.warn(source.name + ": RSS unavailable, checking public editorial page");
    }
  }
  return parsePublicNews(await fetchText(source.news_page),source);
}

async function sendMessage(env, text) {
  try {
    const token = env.TELEGRAM_BOT_TOKEN;
    if (!/^\d+:[A-Za-z0-9_-]+$/.test(token)) throw new Error();
    const response = await fetch("https://api.telegram.org/bot" + token + "/sendMessage",{
      method:"POST", headers:{"Content-Type":"application/json"},
      body:JSON.stringify({chat_id:env.TELEGRAM_CHAT_ID,text,link_preview_options:{is_disabled:true}}),
      signal:AbortSignal.timeout(TIMEOUT)
    });
    const data = await response.json();
    if (!response.ok || !data.ok) throw new Error();
  } catch { throw new Error("Telegram delivery failed"); }
}

export async function processSource(source, kv, read, notify) {
  const entries = await read(source);
  const key = "news:" + source.name;
  const previous = await kv.get(key,"json");
  if (previous === null) {
    await kv.put(key,JSON.stringify(entries.map(e=>e.id).slice(0,LIMIT)));
    return 0;
  }
  if (!Array.isArray(previous)) throw new Error("Invalid news cache");
  const known = new Set(previous);
  let count = 0, changed = false;
  try {
    for (const item of [...entries].reverse()) {
      if (known.has(item.id)) continue;
      if (matches(item.title,source)) {
        await notify("📰 " + source.name + "\n" + item.title.slice(0,700) + "\n" + item.link.slice(0,2000) + "\n\nПубличная новость. Проверь условия программы в официальном источнике.");
        count++;
      }
      known.add(item.id); changed = true;
    }
  } finally {
    if (changed) await kv.put(key,JSON.stringify([...known].slice(-LIMIT)));
  }
  return count;
}

export default {
  async scheduled(_event, env) {
    if (!env.NEWS_STATE || !env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
      console.warn("Configure NEWS_STATE and Telegram secrets before starting"); return;
    }
    let failed = false;
    for (const source of sources) {
      try {
        const count = await processSource(source,env.NEWS_STATE,readSource,text=>sendMessage(env,text));
        console.log(source.name + ": " + count + " new messages");
      } catch {
        failed = true; console.warn(source.name + ": source or delivery error");
      }
    }
    if (failed) throw new Error("One or more sources failed; see source log");
  },
  fetch() { return new Response("Not found", {status:404}); }
};
