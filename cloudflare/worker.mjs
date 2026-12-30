// Personal Telegram planner. All task data stays in the existing Cloudflare KV binding.
export const TIME_ZONE = "Asia/Yekaterinburg";
export const DAILY_CRON = "0 4 * * *";
export const SETUP_CRON = "*/5 * * * *";
const PREFIX = "planner:v1:";
const DAY_NAMES = ["Воскресенье","Понедельник","Вторник","Среда","Четверг","Пятница","Суббота"];
const DAY_WORDS = {воскресенье:0,вс:0,понедельник:1,пн:1,вторник:2,вт:2,среда:3,ср:3,четверг:4,чт:4,пятница:5,пт:5,суббота:6,сб:6};
const MENU = [["📅 Сегодня","➡️ Завтра"],["🗓 Неделя","📆 Выбрать дату"],["➕ Добавить дело","🔁 Повторения"],["ℹ️ Помощь"]];
const ADD_HELP = "➕ Добавление дела\n\nНапиши день, время (необязательно) и дело. Например:\nсегодня 14:00 Позвонить врачу\nзавтра 08:30 Тренировка\n05.01.2027 19:00 Купить продукты\nпонедельник 09:00 Учёба\n\nНазвание дня недели означает еженедельное повторение. Можно добавить несколько дел одним сообщением, каждое с новой строки и своей датой. Без времени — дело на весь день.";
const HELP = "📋 Личный планировщик\n\nКаждый день в 9:00 (Екатеринбург) пришлю расписание на сегодня.\n\n"+ADD_HELP+"\n\n/day 05.01.2027 — дела на дату. /today, /tomorrow, /week — просмотр. /recurring — повторения. Чтобы удалить дело, нажми /del_… под ним. /start — меню.";
const MAX_TITLE = 250;
const MAX_TASKS_PER_SCOPE = 50;
const MAX_BATCH = 10;
const dateFormatter = new Intl.DateTimeFormat("en-CA",{timeZone:TIME_ZONE,year:"numeric",month:"2-digit",day:"2-digit"});
export function localDate(now=Date.now()) {
  const parts=Object.fromEntries(dateFormatter.formatToParts(new Date(now)).map(p=>[p.type,p.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}
function validDate(s) {
  if(!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const t=Date.parse(s+"T00:00:00Z");
  return Number.isFinite(t) && new Date(t).toISOString().slice(0,10)===s;
}
export function addDays(date,n) { return new Date(Date.parse(date+"T00:00:00Z")+n*86400000).toISOString().slice(0,10); }
export function weekday(date) { return new Date(date+"T00:00:00Z").getUTCDay(); }
function dayLabel(date) { return DAY_NAMES[weekday(date)]+", "+date.split("-").reverse().join("."); }
function exactDate(word,now=Date.now()) {
  const today=localDate(now), w=word.toLowerCase();
  if(w==="сегодня") return today;
  if(w==="завтра") return addDays(today,1);
  if(validDate(w)) return w;
  const m=w.match(/^(\d{1,2})\.(\d{1,2})(?:\.(\d{4}))?$/);
  if(!m) return null;
  const month=m[2].padStart(2,"0"), day=m[1].padStart(2,"0");
  let year=m[3] || today.slice(0,4);
  let date=`${year}-${month}-${day}`;
  if(!m[3] && date<today) date=`${Number(year)+1}-${month}-${day}`;
  return validDate(date)?date:null;
}
export function parseTask(line,now=Date.now()) {
  const parts=line.trim().match(/^(\S+)\s+(.+)$/u);
  if(!parts) return null;
  const word=parts[1].toLowerCase(), date=exactDate(word,now);
  let scope;
  if(date) { if(date<localDate(now)) return null; scope="d"+date.replaceAll("-",""); }
  else if(Object.hasOwn(DAY_WORDS,word)) scope="w"+DAY_WORDS[word];
  else return null;
  let title=parts[2].trim(), time=null;
  const timed=title.match(/^(\d{1,2}):(\d{2})(?:\s+|$)(.*)$/);
  if(timed) {
    if(+timed[1]>23 || +timed[2]>59) return null;
    time=timed[1].padStart(2,"0")+":"+timed[2]; title=timed[3].trim();
  }
  if(!title || title.length>MAX_TITLE || /[\x00-\x1f]/.test(title)) return null;
  return {scope,time,title};
}
function taskKey(scope,id) { return PREFIX+"task:"+scope+":"+id; }
function scopeDate(scope) { return scope.slice(1,5)+"-"+scope.slice(5,7)+"-"+scope.slice(7,9); }
function scopeLabel(scope) { return scope[0]==="w"?DAY_NAMES[+scope[1]]+" (каждую неделю)":dayLabel(scopeDate(scope)); }
async function idFor(requestId,i) {
  if(requestId===undefined) return crypto.randomUUID().replaceAll("-","").slice(0,12);
  const bytes=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(String(requestId)+":"+i));
  return Array.from(new Uint8Array(bytes).slice(0,6),b=>b.toString(16).padStart(2,"0")).join("");
}
async function listScope(kv,scope) {
  let cursor, out=[];
  do {
    const result=await kv.list({prefix:PREFIX+"task:"+scope+":",limit:100,...(cursor?{cursor}:{})});
    for(const entry of result.keys) {
      const task=entry.metadata || await kv.get(entry.name,"json");
      if(task?.scope===scope && typeof task.title==="string" && /^[a-f0-9]{12}$/.test(task.id)) out.push(task);
    }
    cursor=result.list_complete?undefined:result.cursor;
  } while(cursor);
  return out.sort((a,b)=>(a.time||"00:00").localeCompare(b.time||"00:00") || a.id.localeCompare(b.id));
}
export async function agenda(kv,date) {
  const [specific,repeating]=await Promise.all([listScope(kv,"d"+date.replaceAll("-","")),listScope(kv,"w"+weekday(date))]);
  return [...specific,...repeating].sort((a,b)=>(a.time||"00:00").localeCompare(b.time||"00:00") || a.id.localeCompare(b.id));
}
function lineFor(task,controls=true) {
  return "• "+(task.time||"Весь день")+" — "+task.title+(task.scope[0]==="w"?" 🔁":"")+(controls?"\n  /del_"+task.scope+"_"+task.id:"");
}
export async function dayText(kv,date,controls=true) {
  const tasks=await agenda(kv,date);
  return "📅 "+dayLabel(date)+"\n\n"+(tasks.length?tasks.map(t=>lineFor(t,controls)).join("\n") : "Дел пока нет.");
}
async function weekText(kv,date) {
  const days=Array.from({length:7},(_,i)=>addDays(date,i));
  const text=await Promise.all(days.map(d=>dayText(kv,d)));
  return "🗓 Расписание на следующие 7 дней\n\n"+text.join("\n\n");
}
async function recurringText(kv) {
  const groups=await Promise.all([1,2,3,4,5,6,0].map(async n=>({day:n,tasks:await listScope(kv,"w"+n)})));
  return "🔁 Еженедельные дела\n\n"+(groups.some(g=>g.tasks.length)?groups.filter(g=>g.tasks.length).map(g=>DAY_NAMES[g.day]+"\n"+g.tasks.map(t=>lineFor(t)).join("\n")).join("\n\n"):"Пока нет повторяющихся дел. Например, напиши: понедельник 09:00 Учёба.");
}
async function saveTasks(kv,raw,now,requestId) {
  const lines=raw.split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
  if(!lines.length || lines.length>MAX_BATCH) return "В одном сообщении можно добавить от 1 до 10 дел.\n\n"+ADD_HELP;
  const parsed=lines.map(line=>parseTask(line,now));
  if(parsed.some(x=>x===null)) return "Не удалось разобрать строку №"+(parsed.findIndex(x=>!x)+1)+". Проверь дату, время и текст (до 250 символов). Ничего не добавлено.\n\n"+ADD_HELP;
  const tasks=await Promise.all(parsed.map(async (task,i)=>({...task,id:await idFor(requestId,i)})));
  for(const scope of new Set(tasks.map(t=>t.scope))) {
    const current=await listScope(kv,scope), ids=new Set(current.map(t=>t.id));
    const added=tasks.filter(t=>t.scope===scope && !ids.has(t.id)).length;
    if(current.length+added>MAX_TASKS_PER_SCOPE) return "Для "+scopeLabel(scope)+" достигнут лимит в 50 дел. Удали лишние записи; ничего не добавлено.";
  }
  for(const task of tasks) await kv.put(taskKey(task.scope,task.id),JSON.stringify(task),{metadata:task});
  return "✅ Добавлено: "+tasks.length+"\n\n"+tasks.map(t=>scopeLabel(t.scope)+"\n"+lineFor(t)).join("\n\n");
}
export async function command(kv,raw,now=Date.now(),requestId) {
  const text=raw.trim(); const [first]=text.split(/\s+/); const cmd=first?.split("@")[0].toLowerCase();
  const arg=text.slice(first?.length||0).trim(); const today=localDate(now);
  const result=text=>({text,keyboard:MENU});
  if(cmd==="/start" || cmd==="/help" || text==="ℹ️ Помощь") return result(HELP);
  if(cmd==="/add" && arg) return result(await saveTasks(kv,arg,now,requestId));
  if(cmd==="/add" || text==="➕ Добавить дело") return result(ADD_HELP);
  if(cmd==="/today" || text==="📅 Сегодня") return result(await dayText(kv,today));
  if(cmd==="/tomorrow" || text==="➡️ Завтра") return result(await dayText(kv,addDays(today,1)));
  if(cmd==="/week" || text==="🗓 Неделя") return result(await weekText(kv,today));
  if(cmd==="/recurring" || text==="🔁 Повторения") return result(await recurringText(kv));
  if(cmd==="/day" || text==="📆 Выбрать дату") {
    const date=arg?exactDate(arg,now):null;
    return result(date?await dayText(kv,date):"📆 Напиши дату, например /day 05.01.2027. Чтобы добавить дело на эту дату, напиши: 05.01.2027 10:00 Встреча.");
  }
  const deletion=cmd?.match(/^\/del_(d\d{8}|w[0-6])_([a-f0-9]{12})$/);
  if(deletion) {
    const [,scope,id]=deletion;
    if(scope[0]==="d"&&!validDate(scopeDate(scope))) return result("Некорректная дата.");
    await kv.delete(taskKey(scope,id));
    return result("🗑 Дело удалено (если было сохранено)."+(scope[0]==="w"?" Еженедельное повторение отключено.":""));
  }
  const date=exactDate(text,now);
  if(date) return result(await dayText(kv,date));
  if(text && !text.startsWith("/")) return result(await saveTasks(kv,text,now,requestId));
  return result(HELP);
}

function webhookConfig(env) {
  try {
    const url=new URL(env.TELEGRAM_WEBHOOK_URL), secret=env.TELEGRAM_WEBHOOK_SECRET;
    if(url.protocol!=="https:"||url.username||url.password||url.port||url.search||url.hash||url.pathname!=="/telegram"||!/^bugbountynotifications\.[a-z0-9-]+\.workers\.dev$/.test(url.hostname)||!(/^[A-Za-z0-9_-]{32,128}$/.test(secret||""))) return null;
    return {url:url.href,secret};
  } catch { return null; }
}
async function telegram(env,method,params) {
  const token=env.TELEGRAM_BOT_TOKEN;
  if(!/^\d+:[A-Za-z0-9_-]+$/.test(token||"")) throw new Error("Telegram configuration unavailable");
  try {
    const response=await fetch("https://api.telegram.org/bot"+token+"/"+method,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(params),signal:AbortSignal.timeout(15000)});
    const data=await response.json();
    if(!response.ok||!data.ok) throw new Error();
    return data.result;
  } catch { throw new Error("Telegram request failed"); }
}
export function splitText(text,limit=3800) {
  const chunks=[]; let current="";
  for(const line of text.split("\n")) {
    if(current && current.length+line.length+1>limit) { chunks.push(current); current=""; }
    if(line.length>limit) { for(let i=0;i<line.length;i+=limit) chunks.push(line.slice(i,i+limit)); }
    else current+=(current?"\n":"")+line;
  }
  if(current) chunks.push(current);
  return chunks;
}
async function sendMessage(env,text,keyboard=MENU) {
  const chunks=splitText(text);
  for(let i=0;i<chunks.length;i++) await telegram(env,"sendMessage",{chat_id:env.TELEGRAM_CHAT_ID,text:chunks[i],link_preview_options:{is_disabled:true},...(i===chunks.length-1?{reply_markup:{keyboard,resize_keyboard:true}}:{})});
}
async function registerWebhook(env) {
  const cfg=webhookConfig(env); if(!cfg) throw new Error("Webhook configuration unavailable");
  const bytes=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(cfg.url+"|"+cfg.secret+"|"+env.TELEGRAM_BOT_TOKEN));
  const hash=Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,"0")).join("");
  const key=PREFIX+"webhook";
  if(await env.NEWS_STATE.get(key)===hash) return;
  await telegram(env,"setWebhook",{url:cfg.url,secret_token:cfg.secret,allowed_updates:["message"],max_connections:1});
  await env.NEWS_STATE.put(key,hash);
}
export function acceptsMessage(update,chatID) {
  const m=update?.message;
  return Number.isSafeInteger(update?.update_id) && m?.chat?.type==="private" && String(m.chat.id)===String(chatID) && String(m.from?.id)===String(chatID) && typeof m.text==="string";
}
async function webhook(request,env) {
  const cfg=webhookConfig(env);
  if(!cfg||request.method!=="POST"||new URL(request.url).pathname!=="/telegram"||request.headers.get("X-Telegram-Bot-Api-Secret-Token")!==cfg.secret||!env.NEWS_STATE||!env.TELEGRAM_CHAT_ID) return new Response("Not found",{status:404});
  if(Number(request.headers.get("content-length"))>65536) return new Response("Too large",{status:413});
  let update;
  try { const raw=await request.text(); if(raw.length>65536) return new Response("Too large",{status:413}); update=JSON.parse(raw); } catch { return new Response("Bad request",{status:400}); }
  if(!acceptsMessage(update,env.TELEGRAM_CHAT_ID)) return new Response("OK");
  const key=PREFIX+"update:"+update.update_id;
  if(await env.NEWS_STATE.get(key)) return new Response("OK");
  try {
    const reply=await command(env.NEWS_STATE,update.message.text,Date.now(),update.update_id);
    await sendMessage(env,reply.text,reply.keyboard);
    await env.NEWS_STATE.put(key,"1",{expirationTtl:86400});
    return new Response("OK");
  } catch { console.warn("Planner message processing failed"); return new Response("Unavailable",{status:503}); }
}
export async function sendDaily(env,now=Date.now()) {
  const date=localDate(now), key=PREFIX+"daily:"+date;
  if(await env.NEWS_STATE.get(key)) return false;
  const tasks=await agenda(env.NEWS_STATE,date);
  const text="🌅 Доброе утро!\nСегодня: "+dayLabel(date)+"\n\n"+(tasks.length?"Твои дела на сегодня ("+tasks.length+"):\n"+tasks.map(t=>lineFor(t,false)).join("\n"):"На сегодня дела не запланированы. Хорошего дня!")+"\n\n📅 /today — открыть расписание";
  await sendMessage(env,text);
  await env.NEWS_STATE.put(key,"1",{expirationTtl:259200});
  return true;
}
export default {
  async scheduled(event,env) {
    if(!env.NEWS_STATE||!env.TELEGRAM_BOT_TOKEN||!env.TELEGRAM_CHAT_ID) { console.warn("Configure Telegram and KV"); return; }
    if(event.cron===DAILY_CRON) { await sendDaily(env,Number.isFinite(event.scheduledTime)?event.scheduledTime:Date.now()); return; }
    if(event.cron===SETUP_CRON) await registerWebhook(env);
  },
  fetch(request,env) { return webhook(request,env); }
};
