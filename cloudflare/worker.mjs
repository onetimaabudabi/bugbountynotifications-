import sources from "../feeds.json" with { type: "json" };

const MAX_BYTES = 2_000_000;
const LIMIT = 2000;
const TIMEOUT = 15_000;
export const SETUP_CRON = "*/5 * * * *";
export const DIGEST_CRON = "0 6,13 * * *";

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

// A discovery timestamp is never treated as a publication timestamp.
export function publicationDate(value) {
  if (typeof value !== "string") return null;
  const raw=value.trim();
  if (!/^\d{4}-\d{2}-\d{2}(?:T.+)?$/.test(raw) &&
      !/\b\d{1,2}\s+[A-Za-z]{3}\s+\d{4}\b/.test(raw)) return null;
  const stamp=Date.parse(raw);
  if (!Number.isFinite(stamp)) return null;
  const iso=new Date(stamp).toISOString();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw) && iso.slice(0,10)!==raw) return null;
  return iso;
}

function publicationLabel(value) {
  const valid=publicationDate(value);
  return valid ? valid.slice(0,10).split("-").reverse().join(".") : "не указана";
}

export function filterHistory(items,days,now=Date.now()) {
  const cutoff=now-days*86400000;
  return items.filter(item=>{
    const published=publicationDate(item.published);
    if (!days) return true;
    if (!published) return false;
    const time=Date.parse(published);
    return time>=cutoff && time<=now;
  }).sort((a,b)=>{
    const aDate=publicationDate(a.published),bDate=publicationDate(b.published);
    if (aDate && bDate) return bDate.localeCompare(aDate);
    if (aDate || bDate) return bDate ? 1 : -1;
    return String(b.observed||"").localeCompare(String(a.observed||""));
  });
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
    const published=publicationDate(element(content,"pubDate") || element(content,"published"));
    if (title && link) entries.set(articleKey(link), {id: articleKey(link), title, link:link.href,published});
  }
  if (!entries.size) throw new Error("No readable feed entries");
  return [...entries.values()];
}

export async function parsePublicNews(html, source) {
  const entries = new Map(), base = new URL(source.news_page);
  let current = null, article = null;
  const handler = {
    element(el) {
      const link = publicLink(el.getAttribute("href") || "", base);
      if (!link || link.origin !== base.origin || !(source.article_prefixes || []).some(p => link.pathname.startsWith(p) && link.pathname.slice(p.length).replaceAll("/",""))) return;
      const item = {id:articleKey(link), title:el.getAttribute("aria-label") || el.getAttribute("title") || "", link:articleKey(link),
        published:publicationDate(el.getAttribute("data-published")),article};
      current = item;
      el.onEndTag(() => {
        if (current === item) current = null;
        item.title = item.title.replace(/\s+/g," ").replace(/^read more about\s+/i,"")
          .replace(/\s*(read more|continue reading|read the post|learn more)\s*[→>–-]*$/i,"").trim();
        if (item.title.length < 12) return;
        const old=entries.get(item.id);
        if (!old || old.title.length < item.title.length) {
          if (!item.published && old?.published) item.published=old.published;
          entries.set(item.id,item);
        }
      });
    },
    text(chunk) { if (current) current.title += chunk.text; }
  };
  const articleHandler={element(el) {
    const context={published:publicationDate(el.getAttribute("data-published"))};
    article=context;
    el.onEndTag(()=>{if(article===context) article=null;});
  }};
  const timeHandler={element(el) {
    const prop=el.getAttribute("itemprop") || "";
    const explicit=prop.split(/\s+/).includes("datePublished");
    if (!explicit && (!source.publication_time_tag || !article || prop.includes("dateModified"))) return;
    const published=publicationDate(el.getAttribute("datetime") || el.getAttribute("content"));
    if (published) {
      if (current) current.published=published;
      if (article) article.published=published;
    }
  }};
  await new HTMLRewriter().on("article",articleHandler).on("a",handler).on("time",timeHandler).on("meta[itemprop=datePublished]",timeHandler)
    .transform(new Response(html)).arrayBuffer();
  if (!entries.size) throw new Error("No readable editorial links");
  return [...entries.values()].map(({article,...item})=>({...item,published:item.published||article?.published||null}));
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

async function telegram(env, method, params) {
  try {
    const token = env.TELEGRAM_BOT_TOKEN;
    if (!/^\d+:[A-Za-z0-9_-]+$/.test(token)) throw new Error();
    const response = await fetch("https://api.telegram.org/bot" + token + "/" + method,{
      method:"POST", headers:{"Content-Type":"application/json"},
      body:JSON.stringify(params), signal:AbortSignal.timeout(TIMEOUT)
    });
    const data = await response.json();
    if (!response.ok || !data.ok) throw new Error();
    return data.result;
  } catch { throw new Error("Telegram API request failed"); }
}

async function sendMessage(env, text, keyboard, inlineKeyboard) {
  return telegram(env,"sendMessage",{
    chat_id:env.TELEGRAM_CHAT_ID,text,link_preview_options:{is_disabled:true},
    ...(inlineKeyboard ? {reply_markup:{inline_keyboard:inlineKeyboard}} : keyboard ? {reply_markup:{keyboard,resize_keyboard:true}} : {})
  });
}

const PLATFORM = {
  "Intigriti Blog": "Intigriti",
  "HackerOne News": "HackerOne",
  "Bugcrowd News": "Bugcrowd",
  "YesWeHack News": "YesWeHack",
  "BI.ZONE editorial": "BI.ZONE",
  "Positive Technologies editorial": "Positive Technologies",
  "Kaspersky editorial": "Kaspersky",
  "Jet editorial": "Инфосистемы Джет",
  "Selectel editorial": "Selectel",
  "UserGate editorial": "UserGate",
  "InfoWatch editorial": "InfoWatch",
  "Solar editorial": "Солар",
  "K2Tech editorial": "К2Тех",
  "Softline editorial": "Softline",
  "MWS editorial": "MWS Cloud",
  "Yandex editorial": "Яндекс",
  "T1 editorial": "ИТ-холдинг Т1",
  "Flant editorial": "Флант",
  "Rostelecom editorial": "Ростелеком",
  "Sber editorial": "Сбер"
};
const LABELS = Object.values(PLATFORM);
const MAIN_MENU = [["🔄 Обновить"],["📚 История","⭐ Избранное"],["🕓 На проверке","✅ Подтверждённые"],["🔎 Поиск","🌐 Перевод"],["⚙️ Настройки","📊 Статус"],["ℹ️ Помощь"]];
function settingsMenu(prefs) {
  const button=label=>(prefs[label] ? "🔕 " : "🔔 ")+label;
  const rows=[]; for (let i=0;i<LABELS.length;i+=2) rows.push(LABELS.slice(i,i+2).map(button));
  return [...rows,["🔙 Меню"]];
}
const HISTORY_MENU = [["📅 5 дней","📅 10 дней"],["🇷🇺 Русские новости","📚 Вся история"],["🔙 Меню"]];
const PREFS_KEY = "menu:prefs:v1";
const REFRESH_REQUEST = "menu:refresh-request:v1";
const LAST_CHECK_START = "news:last-check-start:v1";
export const REFRESH_GAP = 30 * 60 * 1000;

async function refreshSnapshot(kv,message) {
  const all=await archiveItems(kv);
  const pending=await reviewQueue(kv,await reviewState(kv),all);
  return message+"\n\n📚 Сейчас в сохранённом архиве: "+all.length+"\n🕓 На проверке: "+pending.length+"\n\n/history — открыть историю\n/review — открыть очередь";
}

export async function requestRefresh(kv, now=Date.now()) {
  const pending=await kv.get(REFRESH_REQUEST,"json");
  if (Number.isFinite(pending) && now-pending < REFRESH_GAP)
    return refreshSnapshot(kv,"🔄 Запрос уже поставлен в очередь. Показываю сохранённые данные прямо сейчас, новый отчёт придёт после проверки.");
  const last=await kv.get(LAST_CHECK_START,"json");
  if (Number.isFinite(last) && now-last < REFRESH_GAP) {
    return refreshSnapshot(kv,"ℹ️ Недавно уже была проверка. Показываю текущий архив сразу, без повторного запроса к сайтам.");
  }
  await kv.put(REFRESH_REQUEST,JSON.stringify(now),{expirationTtl:3600});
  return refreshSnapshot(kv,"🔄 Запрос принят. Публичные новостные источники будут проверены при ближайшем запуске служебной задачи (обычно в течение 5 минут). Затем пришлю результат. Пока доступны сохранённые данные:");
}

export async function claimRefresh(kv,setupOnly,now=Date.now()) {
  const pending=await kv.get(REFRESH_REQUEST,"json");
  const manual=Number.isFinite(pending) && now-pending < REFRESH_GAP;
  if (setupOnly && !manual) return {run:false,manual:false};
  const last=await kv.get(LAST_CHECK_START,"json");
  if (Number.isFinite(last) && now-last < REFRESH_GAP) {
    if (manual) await kv.delete(REFRESH_REQUEST);
    return {run:false,manual};
  }
  await kv.put(LAST_CHECK_START,JSON.stringify(now));
  if (manual) await kv.delete(REFRESH_REQUEST);
  return {run:true,manual};
}

export async function preferences(kv) {
  const saved = await kv.get(PREFS_KEY,"json");
  return Object.fromEntries(LABELS.map(label=>[label,saved?.[label] !== false]));
}

export async function recordHistory(kv,source,entries,now=new Date().toISOString()) {
  const key = "archive:" + source.name;
  const previous = await kv.get(key,"json") || {items:[]};
  const known = new Map((previous.items || []).map(item=>[item.id,item]));
  const fresh=[];
  for(const item of entries){
    if (!matches(item.title,source)) continue;
    const old=known.get(item.id), published=publicationDate(item.published);
    if (old) {
      if (published) old.published=published;
      if (!old.ref && PLATFORM[source.name]) old.ref=await articleRef({...old,source:PLATFORM[source.name]});
      continue;
    }
    const entry={id:item.id,title:item.title.slice(0,200),link:item.link,observed:now,published};
    if(PLATFORM[source.name]) entry.ref=await articleRef({...entry,source:PLATFORM[source.name]});
    fresh.push(entry); known.set(item.id,entry);
  }
  const items=[...fresh,...(previous.items || [])].slice(0,24);
  await kv.put(key,JSON.stringify({checked:now,items}));
  return {newSaved:Math.min(fresh.length,items.length),total:items.length,items};
}

function renderSettings(prefs) {
  return "⚙️ Уведомления\n\n" + LABELS.map(label=>(prefs[label] ? "✅ " : "⏸ ") + label).join("\n") +
    "\n\n🔕 выключить, 🔔 включить. История продолжает обновляться.";
}

const FAVORITES_KEY="menu:favorites:v1";
const FAVORITES_LIMIT=50;
const PAGE_SIZE=6;
const TRANSLATE_LIMIT=30;

async function articleRef(item) {
  const bytes=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(item.source+"\n"+item.id));
  return Array.from(new Uint8Array(bytes).slice(0,8),n=>n.toString(16).padStart(2,"0")).join("");
}

async function archiveItems(kv, {platform,language,overrides}={}) {
  const selected=sources.filter(source=>(!platform || PLATFORM[source.name]===platform) && (!language || source.language===language));
  const archives=await Promise.all(selected.map(async source=>({source,archive:overrides?.has(source.name)?{items:overrides.get(source.name)}:await kv.get("archive:"+source.name,"json")})));
  return archives.flatMap(({source,archive})=>(archive?.items || []).map(item=>({...item,source:PLATFORM[source.name],language:source.language})));
}

async function favorites(kv) {
  const saved=await kv.get(FAVORITES_KEY,"json");
  return Array.isArray(saved)?saved:[];
}

async function findArticle(kv,ref) {
  const list=[...await favorites(kv),...(await reviewState(kv)).approved,...await archiveItems(kv)];
  for(const item of list) if((item.ref || await articleRef(item))===ref) return {...item,ref};
  return null;
}

async function renderArticles(items,saved) {
  const refs=new Set(saved.map(i=>i.ref));
  return (await Promise.all(items.map(async item=>{
    const ref=item.ref || await articleRef(item);
    const action=refs.has(ref)?"✅ В избранном · /remove_"+ref:"⭐ /save_"+ref;
    return item.source+" · "+item.title+"\nДата публикации: "+publicationLabel(item.published)+"\n"+item.link.slice(0,240)+"\n"+action+(item.language!=="ru"?" · 🌐 /translate_"+ref:"");
  }))).join("\n\n");
}

async function historyText(kv,{platform,days,language}={}) {
  const items=filterHistory(await archiveItems(kv,{platform,language}),days).slice(0,PAGE_SIZE);
  const title="📚 Публичные новости"+(days ? " за "+days+" дней" : "")+(language==="ru" ? " · русскоязычные" : "");
  if (!items.length) return title+"\n\nПодходящих сохранённых публикаций пока нет."+
    (days?" Фильтр включает только записи с подтверждённой датой публикации.":" После первой успешной проверки история заполнится доступными публикациями.");
  return title+"\n\n"+await renderArticles(items,await favorites(kv))+
    "\n\nАрхив публичных новостей. Даты обнаружения не подменяют даты публикации.";
}

function normalizeSearch(value) {
  return value.normalize("NFKC").toLocaleLowerCase("ru").replaceAll("ё","е").replace(/(?:\bbug[\s_\-–—]*bounty\b|баг[\s_\-–—]*баунти)/gu,"bugbounty");
}

async function searchText(kv,query,page=1,language) {
  const terms=normalizeSearch(query.trim().slice(0,120)).split(/\s+/).filter(Boolean);
  if(!terms.length) return "🔎 Поиск по сохранённым новостям. Введи слово или фразу, например /search конференция. Для русскоязычных публикаций: /searchru конференция. Поиск только в локальном архиве.";
  const found=filterHistory(await archiveItems(kv,{language})).filter(item=>terms.every(term=>normalizeSearch(item.title+" "+item.source).includes(term)));
  const pages=Math.max(1,Math.ceil(found.length/PAGE_SIZE));
  page=Math.min(Math.max(1,page),pages);
  const list=found.slice((page-1)*PAGE_SIZE,page*PAGE_SIZE);
  return "🔎 Результаты поиска: "+found.length+(language==="ru"?" · русскоязычные":"")+" · страница "+page+"/"+pages+"\n\n"+(list.length?await renderArticles(list,await favorites(kv)):"Ничего не найдено в сохранённых публикациях.")+
    (pages>1?"\n\nДругие страницы: "+(language==="ru"?"/searchru ":"/search ")+query.slice(0,120)+" | "+(page<pages?page+1:1):"");
}

async function favoritesText(kv,page=1) {
  const saved=await favorites(kv);
  const pages=Math.max(1,Math.ceil(saved.length/PAGE_SIZE));
  page=Math.min(Math.max(1,page),pages);
  return "⭐ Избранное: "+saved.length+" · страница "+page+"/"+pages+"\n\n"+(saved.length?await renderArticles(saved.slice((page-1)*PAGE_SIZE,page*PAGE_SIZE),saved):"Пока пусто. Открой историю и нажми команду /save_ рядом с публикацией.")+
    (pages>1?"\n\nДругие страницы: /favorites "+(page<pages?page+1:1):"");
}

const REVIEW_KEY="menu:editorial-review:v1";
const REVIEW_APPROVED_LIMIT=100;
const REVIEW_REJECTED_LIMIT=2000;

async function reviewState(kv) {
  const state=await kv.get(REVIEW_KEY,"json");
  return {approved:Array.isArray(state?.approved)?state.approved:[],rejected:Array.isArray(state?.rejected)?state.rejected:[]};
}

async function reviewQueue(kv,state,archive) {
  const reviewed=new Set([...state.approved.map(item=>item.ref),...state.rejected]);
  const items=filterHistory(archive || await archiveItems(kv));
  const tagged=await Promise.all(items.map(async item=>({...item,ref:item.ref || await articleRef(item)})));
  return tagged.filter(item=>!reviewed.has(item.ref));
}

async function reviewCard(kv,note="",savedState,remaining) {
  const state=savedState || await reviewState(kv);
  const items=remaining || await reviewQueue(kv,state), item=items[0];
  const start=note?note+"\n\n":"";
  if(!item) return {text:start+"🕓 На проверке: 0\nВсе доступные редакционные публикации просмотрены.",keyboard:MAIN_MENU};
  return {text:start+"🕓 На проверке: "+items.length+"\n\n"+item.source+" · "+item.title+"\nДата публикации: "+publicationLabel(item.published)+"\n"+item.link.slice(0,1000)+"\n\nПодтверждение сохраняет публикацию, а не проверяет достоверность её содержания.\nЕсли кнопки не работают, нажми: /approve_"+item.ref+" или /reject_"+item.ref,inlineKeyboard:[[{text:"✅ Подтвердить",callback_data:"review:approve:"+item.ref},{text:"❌ Отклонить",callback_data:"review:reject:"+item.ref}]]};
}

async function approvedText(kv,page=1) {
  const {approved}=await reviewState(kv);
  const pages=Math.max(1,Math.ceil(approved.length/PAGE_SIZE));
  page=Math.min(Math.max(1,page),pages);
  return "✅ Подтверждённые публикации: "+approved.length+" · страница "+page+"/"+pages+"\n\n"+(approved.length?await renderArticles(approved.slice((page-1)*PAGE_SIZE,page*PAGE_SIZE),await favorites(kv)):"Пока нет сохранённых решений. Открой «На проверке».")+(pages>1?"\n\nДругие страницы: /approved "+(page<pages?page+1:1):"");
}

export async function reviewDecision(kv,action,ref) {
  if(!["approve","reject"].includes(action) || !/^[a-f0-9]{16}$/.test(ref)) return {text:"Недействительное действие.",keyboard:MAIN_MENU};
  const state=await reviewState(kv);
  if(state.approved.some(item=>item.ref===ref) || state.rejected.includes(ref)) return reviewCard(kv,"ℹ️ Решение по этой публикации уже сохранено.");
  const queue=await reviewQueue(kv,state);
  const item=queue.find(item=>item.ref===ref);
  if(!item) return reviewCard(kv,"ℹ️ Публикация больше не доступна в архиве.");
  if(action==="approve") {
    if(state.approved.length>=REVIEW_APPROVED_LIMIT) return {text:"Достигнут лимит подтверждённых публикаций (100). Новая запись не сохранена.",keyboard:MAIN_MENU};
    state.approved.unshift(item);
  } else {
    state.rejected=[ref,...state.rejected].slice(0,REVIEW_REJECTED_LIMIT);
  }
  await kv.put(REVIEW_KEY,JSON.stringify(state));
  return reviewCard(kv,action==="approve"?"✅ Сохранено в «Подтверждённые».":"❌ Убрано из очереди проверки.",state,queue.filter(i=>i.ref!==ref));
}

async function translateTitle(kv,item,ai) {
  if(item.language==="ru") return "🌐 Заголовок уже на русском:\n"+item.title;
  const key="menu:translated:v1:"+item.ref;
  const cached=await kv.get(key,"json");
  if(cached?.title===item.title && typeof cached.text==="string") return "🌐 Перевод заголовка:\n"+cached.text+"\n\nОригинал: "+item.title;
  if(!ai?.run) return "🌐 Перевод пока недоступен. Проверь привязку Workers AI (AI) в Cloudflare.";
  const day=new Date().toISOString().slice(0,10), countKey="menu:translation-count:"+day;
  const count=Number(await kv.get(countKey))||0;
  if(count>=TRANSLATE_LIMIT) return "🌐 Дневной лимит переводов достигнут. Уже сохранённые переводы остаются доступны.";
  await kv.put(countKey,String(count+1),{expirationTtl:172800});
  try {
    const result=await ai.run("@cf/meta/m2m100-1.2b",{text:item.title.slice(0,200),source_lang:"en",target_lang:"ru"});
    const translated=typeof result?.translated_text==="string"?result.translated_text.trim().slice(0,500):"";
    if(!translated) throw new Error("Empty translation");
    await kv.put(key,JSON.stringify({title:item.title,text:translated}),{expirationTtl:2592000});
    return "🌐 Перевод заголовка:\n"+translated+"\n\nОригинал: "+item.title;
  } catch { return "🌐 Не удалось перевести заголовок. Попробуй позже; оригинал сохранён."; }
}

async function statusText(kv) {
  const prefs=await preferences(kv);
  const rows=await Promise.all(sources.map(async source=>{
    const row=await kv.get("archive:"+source.name,"json"), label=PLATFORM[source.name];
    return (prefs[label]?"🔔 ":"⏸ ")+label+": "+(row?.checked?row.checked.slice(0,16).replace("T"," ")+" UTC":"проверка ещё не подтверждена");
  }));
  return "📊 Последняя успешная проверка каждого источника\n\n"+rows.join("\n")+"\n\nОсновные источники: каждый час. Дополнительные блоги: по очереди, раз в 3 часа. Сводка архива: 11:00 и 18:00 (Екатеринбург).";
}

export async function command(kv,raw,ai) {
  const text=raw.trim();
  const cmd=text.split(/\s+/)[0].split("@")[0].toLowerCase();
  const reviewAction=cmd.match(/^\/(approve|reject)_([a-f0-9]{16})$/);
  if(reviewAction) return reviewDecision(kv,reviewAction[1],reviewAction[2]);
  const articleAction=cmd.match(/^\/(save|remove|translate)_([a-f0-9]{16})$/);
  if(articleAction) {
    const [,action,ref]=articleAction;
    const saved=await favorites(kv);
    if(action==="remove") {
      if(saved.some(i=>i.ref===ref)) await kv.put(FAVORITES_KEY,JSON.stringify(saved.filter(i=>i.ref!==ref)));
      return {text:"⭐ Публикация удалена из избранного (если была сохранена).",keyboard:MAIN_MENU};
    }
    const item=await findArticle(kv,ref);
    if(!item) return {text:"Публикация больше не доступна в архиве. Открой «История».",keyboard:MAIN_MENU};
    if(action==="translate") return {text:await translateTitle(kv,item,ai),keyboard:MAIN_MENU};
    if(saved.some(i=>i.ref===ref)) return {text:"⭐ Уже в избранном.",keyboard:MAIN_MENU};
    if(saved.length>=FAVORITES_LIMIT) return {text:"⭐ Избранное заполнено (50 публикаций). Удали одну, чтобы сохранить новую.",keyboard:MAIN_MENU};
    await kv.put(FAVORITES_KEY,JSON.stringify([item,...saved]));
    return {text:"⭐ Добавлено в избранное:\n"+item.title,keyboard:MAIN_MENU};
  }
  if(text==="🕓 На проверке" || cmd==="/review") return reviewCard(kv);
  if(text==="✅ Подтверждённые" || cmd==="/approved") return {text:await approvedText(kv,parseInt(text.split(/\s+/)[1],10)||1),keyboard:MAIN_MENU};
  if(text==="⭐ Избранное" || cmd==="/favorites") return {text:await favoritesText(kv,parseInt(text.split(/\s+/)[1],10)||1),keyboard:MAIN_MENU};
  if(text==="🌐 Перевод" || cmd==="/translate") return {text:"🌐 Открой «История», «Поиск» или «Избранное» и нажми /translate_ рядом с английской публикацией. Переводится только заголовок.",keyboard:MAIN_MENU};
  if(text==="🔎 Поиск" || cmd==="/search" || cmd==="/searchru") {
    const value=["/search","/searchru"].includes(cmd)?text.replace(/^\S+\s*/,""):"";
    const parts=value.match(/^(.*?)\s*\|\s*(\d+)$/);
    return {text:await searchText(kv,parts?parts[1]:value,parts?Number(parts[2]):1,cmd==="/searchru"?"ru":undefined),keyboard:MAIN_MENU};
  }
  if (text==="🔄 Обновить" || cmd==="/refresh") return {text:await requestRefresh(kv),keyboard:MAIN_MENU};
  if (text==="⚙️ Настройки" || cmd==="/settings") {
    const prefs=await preferences(kv);
    return {text:renderSettings(prefs),keyboard:settingsMenu(prefs)};
  }
  const action=text.match(/^(🔕|🔔) (.+)$/u);
  if (action && LABELS.includes(action[2])) {
    const prefs=await preferences(kv);
    const enabled=action[1]==="🔔";
    if (prefs[action[2]]!==enabled) {
      prefs[action[2]]=enabled;
      await kv.put(PREFS_KEY,JSON.stringify(prefs));
    }
    return {text:renderSettings(prefs),keyboard:settingsMenu(prefs)};
  }
  if (["📚 История","📚 Вся история","📅 5 дней","📅 10 дней","🇷🇺 Русские новости"].includes(text) || ["/history","/history5","/history10","/historyru"].includes(cmd)) {
    const requested=text.split(/\s+/).slice(1).join(" "), platform=LABELS.find(v=>v.toLowerCase()===requested.toLowerCase());
    const days=(text==="📅 5 дней" || cmd==="/history5")?5:(text==="📅 10 дней" || cmd==="/history10")?10:undefined;
    const language=(text==="🇷🇺 Русские новости" || cmd==="/historyru" || requested==="ru")?"ru":undefined;
    return {text:await historyText(kv,{platform,days,language}),keyboard:HISTORY_MENU};
  }
  if (text==="📊 Статус" || cmd==="/status") return {text:await statusText(kv),keyboard:MAIN_MENU};
  if (text==="ℹ️ Помощь" || cmd==="/help") return {text:"Меню публичных новостей: /refresh — запросить обновление; /history — архив; /history5 и /history10 — фильтр по дате публикации; /historyru — русскоязычные новости; /favorites — избранное; /review — очередь проверки новостей; /approved — подтверждённые публикации; /search слово — поиск по архиву; /searchru слово — поиск только по русскоязычным новостям; /translate — перевод заголовков; /settings — уведомления; /status — время последней проверки; /start — меню. История ограничена доступными публикациями.",keyboard:MAIN_MENU};
  if(text && !text.startsWith("/") && text!=="🔙 Меню") return {text:await searchText(kv,text),keyboard:MAIN_MENU};
  return {text:"👋 Бот публичных новостей. Выбери раздел меню.",keyboard:MAIN_MENU};
}

function webhookConfig(env) {
  try {
    const url=new URL(env.TELEGRAM_WEBHOOK_URL);
    const secret=env.TELEGRAM_WEBHOOK_SECRET;
    if (url.protocol!=="https:" || !/^bugbountynotifications\.[a-z0-9-]+\.workers\.dev$/.test(url.hostname) ||
      url.username || url.password || url.port || url.search || url.hash || url.pathname!=="/telegram" ||
      !/^[A-Za-z0-9_-]{32,128}$/.test(secret || "")) return null;
    return {url:url.href,secret};
  } catch { return null; }
}

async function registerWebhook(env,{force=false,announce=true}={}) {
  const config=webhookConfig(env);
  if (!config) { console.warn("Telegram webhook URL or secret missing or invalid"); return; }
  const fingerprint=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(config.url+"|"+config.secret+"|"+env.TELEGRAM_BOT_TOKEN)))).map(n=>n.toString(16).padStart(2,"0")).join("");
  if (!force && await env.NEWS_STATE.get("menu:webhook:v3")===fingerprint) { console.log("Telegram menu already registered"); return; }
  await telegram(env,"setWebhook",{url:config.url,secret_token:config.secret,allowed_updates:["message","callback_query"],max_connections:1});
  await env.NEWS_STATE.put("menu:webhook:v3",fingerprint);
  if(announce) await sendMessage(env,"✅ Интерактивное меню подключено. Нажми /start.",MAIN_MENU);
  console.log("Telegram menu connected");
}

export function acceptsMessage(update,chatID) {
  const message=update?.message;
  return message?.chat?.type==="private" && String(message.chat.id)===String(chatID) &&
    String(message.from?.id)===String(chatID) && typeof message.text==="string";
}

export function acceptsReviewCallback(update,chatID) {
  const query=update?.callback_query;
  return query?.message?.chat?.type==="private" && String(query.message.chat.id)===String(chatID) &&
    String(query.from?.id)===String(chatID) && typeof query.id==="string" && typeof query.data==="string" && /^review:(approve|reject):[a-f0-9]{16}$/.test(query.data);
}

async function webhook(request,env) {
  const config=webhookConfig(env);
  if (!config || request.method!=="POST" || new URL(request.url).pathname!=="/telegram" ||
    request.headers.get("X-Telegram-Bot-Api-Secret-Token")!==config.secret ||
    !env.NEWS_STATE || !env.TELEGRAM_CHAT_ID) return new Response("Not found",{status:404});
  if (Number(request.headers.get("content-length"))>65536) return new Response("Too large",{status:413});
  let update;
  try {
    const raw=await request.text(); if(raw.length>65536) return new Response("Too large",{status:413});
    update=JSON.parse(raw);
  } catch { return new Response("Bad request",{status:400}); }
  const isReview=acceptsReviewCallback(update,env.TELEGRAM_CHAT_ID);
  if (!isReview && !acceptsMessage(update,env.TELEGRAM_CHAT_ID)) return new Response("OK");
  // Telegram may retry deliveries. Keep a marker per recent update.
  const key="menu:update:"+String(update.update_id);
  if (await env.NEWS_STATE.get(key)) return new Response("OK");
  try {
    let result;
    if(isReview) {
      const [,action,ref]=update.callback_query.data.split(":");
      try { await telegram(env,"answerCallbackQuery",{callback_query_id:update.callback_query.id}); }
      catch { console.warn("Telegram review acknowledgement failed; continuing with decision"); }
      console.log("Authorized editorial review callback received");
      result=await reviewDecision(env.NEWS_STATE,action,ref);
    } else {
      const cmd=update.message.text.trim().split(/\s+/)[0].split("@")[0].toLowerCase();
      if(cmd==="/start" || cmd==="/repair_menu") {
        let repaired=false;
        try { await registerWebhook(env,{force:true,announce:false}); repaired=true; }
        catch { console.warn("Telegram button registration repair failed"); }
        result={text:repaired?"✅ Меню подключено. Кнопки обновлены. Выбери раздел.":"Меню доступно. Не удалось обновить регистрацию кнопок; используй текстовые команды под карточкой.",keyboard:MAIN_MENU};
      } else result=await command(env.NEWS_STATE,update.message.text,env.AI);
    }
    await sendMessage(env,result.text,result.keyboard,result.inlineKeyboard);
    await env.NEWS_STATE.put(key,"1",{expirationTtl:86400});
    return new Response("OK");
  } catch {
    console.warn("Telegram menu request failed");
    return new Response("Unavailable",{status:503});
  }
}

export async function processSource(source, kv, read, notify, enabled=true) {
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
      if (enabled && matches(item.title,source)) {
        await notify("📰 " + source.name + "\n" + item.title.slice(0,700) + "\nДата публикации: " + publicationLabel(item.published) + "\n" + item.link.slice(0,2000) + "\n\nПубличная редакционная новость. Подробности — в оригинальной публикации.");
        count++;
      }
      known.add(item.id); changed = true;
    }
  } finally {
    if (changed) await kv.put(key,JSON.stringify([...known].slice(-LIMIT)));
  }
  return count;
}

export async function digestText(kv,now=Date.now()) {
  const all=await archiveItems(kv);
  const recent=filterHistory(all,1,now);
  const russian=recent.filter(item=>item.language==="ru").length;
  const counts=LABELS.map(label=>"• "+label+": "+recent.filter(item=>item.source===label).length);
  return "📰 Сводка сохранённых публичных новостей за 24 часа\n\nВсего с указанной датой публикации: "+recent.length+"\nРусскоязычные: "+russian+"\nДругие языки: "+(recent.length-russian)+"\n\n"+counts.join("\n")+"\n\nОткрыть архив: /history\nРусскоязычные: /historyru\nОчередь просмотра: /review\n\nСводка основана только на сохранённом архиве; публикации без даты не учитываются.";
}

export async function sendDigest(env,scheduledTime) {
  const now=Number.isFinite(scheduledTime)?scheduledTime:Date.now();
  const slot=new Date(now).toISOString().slice(0,13);
  const key="menu:editorial-digest:"+slot;
  if(await env.NEWS_STATE.get(key)) return;
  await sendMessage(env,await digestText(env.NEWS_STATE,now),MAIN_MENU);
  await env.NEWS_STATE.put(key,"1",{expirationTtl:172800});
}

// Rotate additional editorial pages to keep request volume bounded, without changing
// the existing hourly sources or either archive digest slot.
export function sourcesForCheck(now=Date.now()) {
  const hour=new Date(now).getUTCHours();
  const group=hour%3;
  return sources.filter(source=>!Number.isInteger(source.rotation_group) || source.rotation_group===group);
}

export async function refreshReport(kv,rows,newSaved,sent,snapshots) {
  const all=await archiveItems(kv,{overrides:snapshots});
  const pending=await reviewQueue(kv,await reviewState(kv),all);
  return "🔄 Проверка публичных новостей завершена\n\n"+rows.join("\n")+
    "\n\n🗂 Новых записей в архиве за эту проверку: "+newSaved+
    "\n🔔 Отправлено уведомлений: "+sent+
    "\n📚 Всего записей в архиве: "+all.length+
    "\n🕓 На проверке (весь архив): "+pending.length+
    "\n\nНоль уведомлений не означает пустой архив. Очередь может содержать статьи, сохранённые раньше и не рассмотренные тобой. /review — просмотр; /history5 и /history10 — фильтр по фактической дате публикации. Дополнительные блоги проверяются по очереди.";
}

export default {
  async scheduled(_event, env) {
    if (!env.NEWS_STATE || !env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
      console.warn("Configure NEWS_STATE and Telegram secrets before starting"); return;
    }
    if(_event.cron===DIGEST_CRON) { await sendDigest(env,_event.scheduledTime); return; }
    let failed = false;
    try { await registerWebhook(env); } catch { console.warn("Telegram menu setup failed"); }
    // The setup event reads news only for an explicitly queued owner request.
    const job=await claimRefresh(env.NEWS_STATE,_event.cron===SETUP_CRON);
    if (!job.run) {
      if(job.manual) await sendMessage(env,"ℹ️ Новости уже проверялись недавно. Смотри «История» и «Статус».",MAIN_MENU);
      return;
    }
    const report=[], snapshots=new Map();
    let newSaved=0,sent=0;
    const prefs=await preferences(env.NEWS_STATE);
    const selected=sourcesForCheck(Number.isFinite(_event.scheduledTime)?_event.scheduledTime:Date.now());
    for (const source of selected) {
      let stats,delivered=0;
      try {
        await processSource(source,env.NEWS_STATE,async current=>{
          const entries=await readSource(current);
          stats=await recordHistory(env.NEWS_STATE,current,entries);
          newSaved+=stats.newSaved;
          if(job.manual) snapshots.set(current.name,stats.items);
          return entries;
        },async text=>{await sendMessage(env,text); delivered++; sent++;},prefs[PLATFORM[source.name]]);
        console.log(source.name + ": " + delivered + " new messages");
        report.push("✅ "+PLATFORM[source.name]+": новых в архиве "+stats.newSaved+"; уведомлений "+delivered);
      } catch {
        failed = true; console.warn(source.name + ": source or delivery error");
        report.push("⚠️ "+PLATFORM[source.name]+": ошибка источника или доставки"+(stats?"; новых в архиве "+stats.newSaved+"; уведомлений "+delivered:""));
      }
    }
    if (job.manual) await sendMessage(env,await refreshReport(env.NEWS_STATE,report,newSaved,sent,snapshots),MAIN_MENU);
    if (failed) throw new Error("One or more sources failed; see source log");
  },
  fetch(request,env) { return webhook(request,env); }
};
