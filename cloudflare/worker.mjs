// Personal Telegram planner. Durable storage is authoritative; old KV tasks remain readable.
export const TIME_ZONE = "Asia/Yekaterinburg";
export const DAILY_CRON = "0 4 * * *";
export const SETUP_CRON = "*/5 * * * *";
const PREFIX = "planner:v1:";
const DAY_NAMES = ["Воскресенье","Понедельник","Вторник","Среда","Четверг","Пятница","Суббота"];
const DAY_WORDS = {воскресенье:0,вс:0,понедельник:1,пн:1,вторник:2,вт:2,среда:3,ср:3,четверг:4,чт:4,пятница:5,пт:5,суббота:6,сб:6};
const SHORT_DAYS=["Вс","Пн","Вт","Ср","Чт","Пт","Сб"];
const button=(text,callback_data)=>({text,callback_data});
const MENU=[[button("📅 Сегодня","pl:nav:today"),button("➡️ Завтра","pl:nav:tomorrow")],[button("🗓 Эта неделя","pl:nav:week"),button("📆 Другая дата","pl:outside:v")],[button("➕ Добавить дело","pl:nav:add"),button("✏️ Изменить расписание","pl:nav:edit")],[button("🔁 Повторения","pl:nav:recurring"),button("ℹ️ Помощь","pl:nav:help")]];
const BACK=[button("⬅️ Главное меню","pl:nav:start")];
const ADD_HELP="Выбери дату или «Другая дата», затем напиши дела, каждое с новой строки. Время не нужно. Можно писать сразу: сегодня покушать; завтра позаниматься; послезавтра купить продукты; 05.01.2027 сходить в банк; понедельник учёба (еженедельно).";
const HELP="📋 Личный планировщик\n\nКаждый день в 9:00 (Екатеринбург) пришлю задачи на сегодня.\n\n"+ADD_HELP+"\n\n«Изменить расписание» — выбрать дату и отредактировать или удалить дело. /day ДД.ММ.ГГГГ — просмотр даты. /start — меню.";
const SESSION_KEY=PREFIX+"ui-session";
const DAY_PAGE_SIZE=8;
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
export function weekDates(date) { const start=addDays(date,-((weekday(date)+6)%7)); return Array.from({length:7},(_,i)=>addDays(start,i)); }
function dayLabel(date) { return DAY_NAMES[weekday(date)]+", "+date.split("-").reverse().join("."); }
function exactDate(word,now=Date.now()) {
  const today=localDate(now), w=word.toLowerCase();
  if(w==="сегодня") return today;
  if(w==="завтра") return addDays(today,1);
  if(w==="послезавтра") return addDays(today,2);
  if(w==="вчера") return addDays(today,-1);
  if(validDate(w)) return w;
  const m=w.match(/^(\d{1,2})\.(\d{1,2})(?:\.(\d{4}))?$/);
  if(!m) return null;
  const month=m[2].padStart(2,"0"), day=m[1].padStart(2,"0");
  let year=m[3] || today.slice(0,4);
  let date=`${year}-${month}-${day}`;
  if(!m[3] && date<weekDates(today)[0]) date=`${Number(year)+1}-${month}-${day}`;
  return validDate(date)?date:null;
}
export function parseTask(line,now=Date.now()) {
  const parts=line.trim().match(/^(\S+)\s+(.+)$/u);
  if(!parts) return null;
  const word=parts[1].toLowerCase(), date=exactDate(word,now);
  let scope;
  if(date) { scope="d"+date.replaceAll("-",""); }
  else if(Object.hasOwn(DAY_WORDS,word)) scope="w"+DAY_WORDS[word];
  else return null;
  const title=cleanTitle(parts[2]);
  return title?{scope,time:null,title}:null;
}
function cleanTitle(value) {const title=value.trim();return title&&title.length<=MAX_TITLE&&!/[\x00-\x1f]/.test(title)?title:null;}
function sortTasks(a,b) {return (a.createdAt||0)-(b.createdAt||0)||a.id.localeCompare(b.id);}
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
  return out.sort(sortTasks);
}
export async function agenda(kv,date) {
  const [specific,repeating]=await Promise.all([listScope(kv,"d"+date.replaceAll("-","")),listScope(kv,"w"+weekday(date))]);
  return [...specific,...repeating].sort(sortTasks);
}
function lineFor(task,controls=true) {
  return "• "+task.title+(task.scope[0]==="w"?" 🔁":"")+(controls?"\n  /edit_"+task.scope+"_"+task.id+" · /del_"+task.scope+"_"+task.id:"");
}
export async function dayText(kv,date,controls=true) {
  const tasks=await agenda(kv,date);
  return "📅 "+dayLabel(date)+"\n\n"+(tasks.length?tasks.map(t=>lineFor(t,controls)).join("\n") : "Дел пока нет.");
}
async function weekText(kv,date) {
  const days=weekDates(date);
  const text=await Promise.all(days.map(d=>dayText(kv,d)));
  return "🗓 Расписание этой недели (понедельник — воскресенье)\n\n"+text.join("\n\n");
}
async function recurringText(kv) {
  const groups=await Promise.all([1,2,3,4,5,6,0].map(async n=>({day:n,tasks:await listScope(kv,"w"+n)})));
  return "🔁 Еженедельные дела\n\n"+(groups.some(g=>g.tasks.length)?groups.filter(g=>g.tasks.length).map(g=>DAY_NAMES[g.day]+"\n"+g.tasks.map(t=>lineFor(t)).join("\n")).join("\n\n"):"Пока нет повторяющихся дел. Например, напиши: понедельник Учёба.");
}
async function saveTasks(kv,raw,now,requestId,scopeOverride) {
  const lines=raw.split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
  if(!lines.length || lines.length>MAX_BATCH) return "В одном сообщении можно добавить от 1 до 10 дел.\n\n"+ADD_HELP;
  const parsed=lines.map(line=>scopeOverride?(cleanTitle(line)?{scope:scopeOverride,time:null,title:cleanTitle(line)}:null):parseTask(line,now));
  if(parsed.some(x=>x===null)) return "Не удалось разобрать строку №"+(parsed.findIndex(x=>!x)+1)+". Проверь дату и текст (до 250 символов). Ничего не добавлено.\n\n"+ADD_HELP;
  const tasks=await Promise.all(parsed.map(async (task,i)=>({...task,id:await idFor(requestId,i),createdAt:now+i})));
  for(const scope of new Set(tasks.map(t=>t.scope))) {
    const current=await listScope(kv,scope), ids=new Set(current.map(t=>t.id));
    const added=tasks.filter(t=>t.scope===scope && !ids.has(t.id)).length;
    if(current.length+added>MAX_TASKS_PER_SCOPE) return "Для "+scopeLabel(scope)+" достигнут лимит в 50 дел. Удали лишние записи; ничего не добавлено.";
  }
  for(const task of tasks) await kv.put(taskKey(task.scope,task.id),JSON.stringify(task),{metadata:task});
  return "✅ Добавлено: "+tasks.length+"\n\n"+tasks.map(t=>scopeLabel(t.scope)+"\n"+lineFor(t,false)).join("\n\n");
}
function result(text,keyboard=MENU) {return {text,keyboard};}
async function clearSession(kv) {if(await kv.get(SESSION_KEY)) await kv.delete(SESSION_KEY);}
async function setSession(kv,session) {await kv.put(SESSION_KEY,JSON.stringify(session),{expirationTtl:900});}
function calendarCard(today,mode) {
  const dates=weekDates(today),rows=[];
  const buttons=dates.map(d=>button(SHORT_DAYS[weekday(d)]+" "+d.slice(5).split("-").reverse().join(".")+(d===today?" • сегодня":""),"pl:date:"+mode+":"+d));
  for(let i=0;i<buttons.length;i+=2) rows.push(buttons.slice(i,i+2));
  if(mode==="v")rows.push([button("📋 Все дела этой недели","pl:nav:weeklist")]);
  rows.push([button("📆 Другая дата","pl:outside:"+mode)],BACK);
  return result((mode==="a"?"➕ Добавить дело":mode==="e"?"✏️ Изменить расписание":"📆 Выбрать дату")+"\n\nЭта неделя: "+dayLabel(dates[0])+" — "+dayLabel(dates[6])+"\nВыбери нужный день.",rows);
}
async function dayCard(kv,date,page=1) {
  const tasks=await agenda(kv,date),pages=Math.max(1,Math.ceil(tasks.length/DAY_PAGE_SIZE));page=Math.min(Math.max(1,page),pages);
  const visible=tasks.slice((page-1)*DAY_PAGE_SIZE,page*DAY_PAGE_SIZE),rows=[];
  const lines=visible.map((t,i)=>{const n=(page-1)*DAY_PAGE_SIZE+i+1;rows.push([button("✏️ "+n,"pl:edit:"+t.scope+":"+t.id),button("🗑 "+n,"pl:del:"+t.scope+":"+t.id)]);return n+". "+t.title+(t.scope[0]==="w"?" 🔁":"");});
  if(pages>1){const nav=[];if(page>1)nav.push(button("⬅️ Назад","pl:day:"+date+":"+(page-1)));if(page<pages)nav.push(button("Далее ➡️","pl:day:"+date+":"+(page+1)));rows.push(nav);}
  rows.push([button("➕ Добавить на этот день","pl:date:a:"+date)],[button("📆 Выбрать другой день","pl:nav:edit")],BACK);
  return result("📅 "+dayLabel(date)+"\n\n"+(lines.length?lines.join("\n"):"Дел пока нет.")+(pages>1?"\n\nСтраница "+page+"/"+pages:""),rows);
}
async function chooseDate(kv,date,mode){
  if(!validDate(date))return result("Некорректная дата.");
  if(mode==="a"){await setSession(kv,{type:"add",date});return result("➕ "+dayLabel(date)+"\n\nНапиши дела на этот день. Можно несколько строк — каждое дело отдельно. Время не нужно.",[BACK]);}
  await clearSession(kv);return dayCard(kv,date);
}
async function outsideDate(kv,mode){await setSession(kv,{type:"date",mode});return result("📆 Введи нужную дату в формате ДД.ММ.ГГГГ, например 05.01.2027.",[BACK]);}
function validScope(scope){return typeof scope==="string"&&(/^w[0-6]$/.test(scope)||(/^d\d{8}$/.test(scope)&&validDate(scopeDate(scope))));}
async function editTask(kv,scope,id){
  if(!validScope(scope)||!(/^[a-f0-9]{12}$/.test(id)))return result("Некорректная запись.");
  const task=await kv.get(taskKey(scope,id),"json");if(!task)return result("Дело не найдено. Открой расписание заново.");
  await setSession(kv,{type:"edit",scope,id});return result("✏️ Изменить дело: "+task.title+"\n"+scopeLabel(scope)+"\n\nНапиши новый текст дела."+(scope[0]==="w"?" Изменение относится ко всем еженедельным повторениям.":""),[BACK]);
}
async function deleteTask(kv,scope,id){
  if(!validScope(scope)||!(/^[a-f0-9]{12}$/.test(id)))return result("Некорректная запись.");
  await clearSession(kv);await kv.delete(taskKey(scope,id));return result("🗑 Дело удалено (если было сохранено)."+(scope[0]==="w"?" Еженедельное повторение отключено.":""),[[button("📅 Открыть расписание",scope[0]==="d"?"pl:day:"+scopeDate(scope)+":1":"pl:nav:recurring")],BACK]);
}
export async function command(kv,raw,now=Date.now(),requestId){
  const text=raw.trim(),[first]=text.split(/\s+/),cmd=first?.split("@")[0].toLowerCase(),arg=text.slice(first?.length||0).trim(),today=localDate(now);
  if(cmd==="/start"||cmd==="/help"||text==="ℹ️ Помощь"||text==="⬅️ Главное меню"){await clearSession(kv);return result(HELP);}
  if(cmd==="/add"&&arg){await clearSession(kv);return result(await saveTasks(kv,arg,now,requestId));}
  if(cmd==="/add"||text==="➕ Добавить дело"){await clearSession(kv);return calendarCard(today,"a");}
  if(cmd==="/edit"||text==="✏️ Изменить расписание"){await clearSession(kv);return calendarCard(today,"e");}
  if(cmd==="/today"||text==="📅 Сегодня"){await clearSession(kv);return dayCard(kv,today);}
  if(cmd==="/tomorrow"||text==="➡️ Завтра"){await clearSession(kv);return dayCard(kv,addDays(today,1));}
  if(cmd==="/week"||text==="🗓 Неделя"||text==="🗓 Эта неделя"){await clearSession(kv);return calendarCard(today,"v");}
  if(cmd==="/weeklist"){await clearSession(kv);return result(await weekText(kv,today));}
  if(cmd==="/recurring"||text==="🔁 Повторения"){await clearSession(kv);return result(await recurringText(kv));}
  if(cmd==="/day"||text==="📆 Выбрать дату"){await clearSession(kv);const date=arg?exactDate(arg,now):null;return date?dayCard(kv,date):calendarCard(today,"v");}
  const deletion=cmd?.match(/^\/del_(d\d{8}|w[0-6])_([a-f0-9]{12})$/);if(deletion)return deleteTask(kv,deletion[1],deletion[2]);
  const edit=cmd?.match(/^\/edit_(d\d{8}|w[0-6])_([a-f0-9]{12})$/);if(edit)return editTask(kv,edit[1],edit[2]);
  if(text&&!text.startsWith("/")){
    const session=await kv.get(SESSION_KEY,"json");
    if(session?.type==="date"){const date=exactDate(text,now);return date?chooseDate(kv,date,session.mode):result("Неверная дата. Введи ДД.ММ.ГГГГ.",[BACK]);}
    if(session?.type==="add"&&validDate(session.date)){
      const message=await saveTasks(kv,text,now,requestId,"d"+session.date.replaceAll("-",""));
      if(message.startsWith("✅")){await clearSession(kv);return result(message,[[button("📅 Посмотреть день","pl:day:"+session.date+":1"),button("➕ Ещё дело","pl:date:a:"+session.date)],BACK]);}return result(message,[BACK]);
    }
    if(session?.type==="edit"&&validScope(session.scope)&&/^[a-f0-9]{12}$/.test(session.id)){
      const title=cleanTitle(text);if(!title)return result("Введи одно дело (до 250 символов).",[BACK]);
      const key=taskKey(session.scope,session.id),old=await kv.get(key,"json");if(!old){await clearSession(kv);return result("Дело уже удалено.");}
      const updated={...old,time:null,title};await kv.put(key,JSON.stringify(updated),{metadata:updated});await clearSession(kv);return result("✅ Дело изменено: "+title,[[button("📅 Открыть расписание",session.scope[0]==="d"?"pl:day:"+scopeDate(session.scope)+":1":"pl:nav:recurring")],BACK]);
    }
    const date=exactDate(text,now);if(date)return dayCard(kv,date);return result(await saveTasks(kv,text,now,requestId));
  }
  return result(HELP);
}
export async function callback(kv,data,now=Date.now(),requestId){
  const nav=data.match(/^pl:nav:(start|today|tomorrow|week|weeklist|add|edit|recurring|help)$/);if(nav)return command(kv,"/"+nav[1],now,requestId);
  const date=data.match(/^pl:date:([aev]):(\d{4}-\d{2}-\d{2})$/);if(date)return chooseDate(kv,date[2],date[1]);
  const outside=data.match(/^pl:outside:([aev])$/);if(outside)return outsideDate(kv,outside[1]);
  const day=data.match(/^pl:day:(\d{4}-\d{2}-\d{2}):(\d{1,3})$/);if(day&&validDate(day[1])){await clearSession(kv);return dayCard(kv,day[1],Number(day[2]));}
  const task=data.match(/^pl:(edit|del):(d\d{8}|w[0-6]):([a-f0-9]{12})$/);if(task)return task[1]==="edit"?editTask(kv,task[2],task[3]):deleteTask(kv,task[2],task[3]);
  return result("Кнопка устарела. Открой меню заново.");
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
  for(let i=0;i<chunks.length;i++) await telegram(env,"sendMessage",{chat_id:env.TELEGRAM_CHAT_ID,text:chunks[i],link_preview_options:{is_disabled:true},...(i===chunks.length-1?{reply_markup:{inline_keyboard:keyboard}}:{})});
}
async function registerWebhook(env,force=false) {
  const cfg=webhookConfig(env); if(!cfg) throw new Error("Webhook configuration unavailable");
  const bytes=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(cfg.url+"|"+cfg.secret+"|"+env.TELEGRAM_BOT_TOKEN));
  const hash=Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,"0")).join("");
  const key=PREFIX+"webhook:inline:v2";
  if(!force && await env.NEWS_STATE.get(key)===hash) return;
  await telegram(env,"setWebhook",{url:cfg.url,secret_token:cfg.secret,allowed_updates:["message","callback_query"],max_connections:1});
  await env.NEWS_STATE.put(key,hash);
}
export function acceptsMessage(update,chatID) {
  const m=update?.message;
  return Number.isSafeInteger(update?.update_id) && m?.chat?.type==="private" && String(m.chat.id)===String(chatID) && String(m.from?.id)===String(chatID) && typeof m.text==="string";
}
export function acceptsCallback(update,chatID){const q=update?.callback_query;return Number.isSafeInteger(update?.update_id)&&q?.message?.chat?.type==="private"&&String(q.message.chat.id)===String(chatID)&&String(q.from?.id)===String(chatID)&&typeof q.id==="string"&&typeof q.data==="string"&&q.data.startsWith("pl:")&&q.data.length<=64;}

async function webhook(request,env) {
  const cfg=webhookConfig(env);
  if(!cfg||request.method!=="POST"||new URL(request.url).pathname!=="/telegram"||request.headers.get("X-Telegram-Bot-Api-Secret-Token")!==cfg.secret||!env.NEWS_STATE||!env.TELEGRAM_CHAT_ID) return new Response("Not found",{status:404});
  if(Number(request.headers.get("content-length"))>65536) return new Response("Too large",{status:413});
  let update;
  try { const raw=await request.text(); if(raw.length>65536) return new Response("Too large",{status:413}); update=JSON.parse(raw); } catch { return new Response("Bad request",{status:400}); }
  const isCallback=acceptsCallback(update,env.TELEGRAM_CHAT_ID);
  if(!isCallback&&!acceptsMessage(update,env.TELEGRAM_CHAT_ID)) return new Response("OK");
  const key=PREFIX+"update:"+update.update_id;
  if(await env.NEWS_STATE.get(key)) return new Response("OK");
  try {
    let reply;
    if(isCallback){try{await telegram(env,"answerCallbackQuery",{callback_query_id:update.callback_query.id});}catch{console.warn("Planner callback acknowledgement failed");}reply=await callback(env.NEWS_STATE,update.callback_query.data,Date.now(),update.update_id);}
    else{if(/^\/start(?:@\w+)?(?:\s|$)/i.test(update.message.text)){try{await registerWebhook(env,true);}catch{console.warn("Planner webhook registration refresh failed");}await telegram(env,"sendMessage",{chat_id:env.TELEGRAM_CHAT_ID,text:"Клавиатура обновлена. Кнопки будут под сообщениями.",reply_markup:{remove_keyboard:true}});}reply=await command(env.NEWS_STATE,update.message.text,Date.now(),update.update_id);}
    await sendMessage(env,reply.text,reply.keyboard);
    await env.NEWS_STATE.put(key,"1",{expirationTtl:86400});
    return new Response("OK");
  } catch { console.warn("Planner message processing failed"); return new Response("Unavailable",{status:503}); }
}
export async function sendDaily(env,now=Date.now()) {
  const date=localDate(now), key=PREFIX+"daily:"+date;
  if(await env.NEWS_STATE.get(key)) return false;
  const tasks=await agenda(env.NEWS_STATE,date);
  const text="🌅 Доброе утро!\nСегодня: "+dayLabel(date)+"\n\n"+(tasks.length?"Твои дела на сегодня ("+tasks.length+"):\n"+tasks.map(t=>lineFor(t,false)).join("\n"):"На сегодня дела не запланированы. Хорошего дня!")+"\n\n📅 Открой расписание кнопкой ниже.";
  await sendMessage(env,text,[[button("📅 Сегодня","pl:nav:today"),button("➕ Добавить дело","pl:nav:add")],BACK]);
  await env.NEWS_STATE.put(key,"1",{expirationTtl:259200});
  return true;
}
// Keep existing KV tasks readable, but never rely on its eventually consistent
// list index for new writes. Durable storage entries (including tombstones)
// always override old KV entries.
const TASK_PREFIX=PREFIX+"task:";
export class PlannerStorage {
  constructor(storage,legacy){this.storage=storage;this.legacy=legacy;}
  async get(key,type){
    const row=await this.storage.get(key);
    if(row!==undefined){
      if(row.deleted||(row.expiresAt&&row.expiresAt<=Date.now()))return null;
      return type==="json"?JSON.parse(row.value):row.value;
    }
    if(this.legacy&&(key.startsWith(TASK_PREFIX)||key.startsWith(PREFIX+"daily:")))return this.legacy.get(key,type);
    return null;
  }
  async put(key,value,options={}){
    await this.storage.put(key,{value,metadata:options.metadata??null,expiresAt:options.expirationTtl?Date.now()+options.expirationTtl*1000:0,deleted:false});
  }
  async delete(key){
    if(key.startsWith(TASK_PREFIX))await this.storage.put(key,{deleted:true});
    else await this.storage.delete(key);
  }
  async list({prefix}){
    const entries=new Map();
    if(this.legacy&&prefix.startsWith(TASK_PREFIX)){
      let cursor;
      do{
        const page=await this.legacy.list({prefix,limit:100,...(cursor?{cursor}:{})});
        for(const entry of page.keys)entries.set(entry.name,entry);
        cursor=page.list_complete?undefined:page.cursor;
      }while(cursor);
    }
    for(const [name,row] of await this.storage.list({prefix})){
      if(row.deleted||(row.expiresAt&&row.expiresAt<=Date.now()))entries.delete(name);
      else entries.set(name,{name,metadata:row.metadata});
    }
    return {keys:[...entries.values()],list_complete:true};
  }
  async pruneExpired(){
    for(const prefix of [PREFIX+"update:",PREFIX+"daily:"]){
      const expired=[];
      for(const [key,row] of await this.storage.list({prefix}))if(row.expiresAt&&row.expiresAt<=Date.now())expired.push(key);
      // Durable storage supports at most 128 keys in one delete.
      for(let i=0;i<expired.length;i+=100)await this.storage.delete(expired.slice(i,i+100));
    }
  }
}

async function runScheduled(event,env){
  if(!env.NEWS_STATE||!env.TELEGRAM_BOT_TOKEN||!env.TELEGRAM_CHAT_ID){console.warn("Configure Telegram and planner storage");return;}
  if(event.cron===DAILY_CRON){await sendDaily(env,Number.isFinite(event.scheduledTime)?event.scheduledTime:Date.now());return;}
  if(event.cron===SETUP_CRON)await registerWebhook(env);
}

export class PlannerState {
  constructor(ctx,env){
    this.state=new PlannerStorage(ctx.storage,env.NEWS_STATE);
    this.env={...env,NEWS_STATE:this.state};
    // Serialize full Telegram operations, not just individual database writes.
    this.pending=Promise.resolve();
  }
  fetch(request){
    const operation=this.pending.then(async()=>{
      if(new URL(request.url).pathname==="/cron"&&request.method==="POST"){
        const event=await request.json();
        await runScheduled(event,this.env);
        if(event.cron===DAILY_CRON)await this.state.pruneExpired();
        return new Response("OK");
      }
      return webhook(request,this.env);
    });
    this.pending=operation.catch(()=>{});
    return operation;
  }
}
function plannerStub(env){return env.PLANNER_STATE.get(env.PLANNER_STATE.idFromName("personal-planner-v1"));}
export default {
  async scheduled(event,env){
    if(!env.PLANNER_STATE)throw new Error("Missing PLANNER_STATE binding");
    const response=await plannerStub(env).fetch(new Request("https://planner.internal/cron",{method:"POST",body:JSON.stringify({cron:event.cron,scheduledTime:event.scheduledTime})}));
    if(!response.ok)throw new Error("Planner scheduled request failed");
  },
  fetch(request,env){
    const cfg=webhookConfig(env);
    if(!cfg||request.method!=="POST"||new URL(request.url).pathname!=="/telegram"||request.headers.get("X-Telegram-Bot-Api-Secret-Token")!==cfg.secret)return new Response("Not found",{status:404});
    if(!env.PLANNER_STATE)return new Response("Planner storage unavailable",{status:503});
    return plannerStub(env).fetch(request);
  }
};
