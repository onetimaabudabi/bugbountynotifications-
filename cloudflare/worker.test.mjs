import test from "node:test";
import assert from "node:assert/strict";
import worker,{PlannerStorage,PlannerState,agenda,command,callback,localDate,weekDates,parseTask,sendDaily,acceptsMessage,acceptsCallback,splitText,DAILY_CRON,SETUP_CRON} from "./worker.mjs";
const NOW=Date.parse("2026-12-30T04:00:00Z"), owner="123";
function fakeKV(){const map=new Map();return {get:async(k,type)=>map.has(k)?type==="json"?JSON.parse(map.get(k).value):map.get(k).value:null,put:async(k,value,options={})=>map.set(k,{value,metadata:options.metadata}),delete:async k=>map.delete(k),list:async({prefix})=>({keys:[...map].filter(([k])=>k.startsWith(prefix)).map(([name,v])=>({name,metadata:v.metadata})),list_complete:true})};}
function fakeStorage(){const map=new Map();return {get:async k=>map.get(k),put:async(k,v)=>map.set(k,v),delete:async keys=>{for(const k of Array.isArray(keys)?keys:[keys])map.delete(k);},list:async({prefix})=>new Map([...map].filter(([k])=>k.startsWith(prefix)))};}
const envFor=()=>{const env={NEWS_STATE:fakeKV(),TELEGRAM_CHAT_ID:owner,TELEGRAM_BOT_TOKEN:"123:test",TELEGRAM_WEBHOOK_URL:"https://bugbountynotifications.demo.workers.dev/telegram",TELEGRAM_WEBHOOK_SECRET:"a".repeat(32)};const state=new PlannerState({storage:fakeStorage()},env);env.PLANNER_STATE={idFromName:name=>name,get:()=>state};return env;};
const mockTelegram=(t,calls)=>t.mock.method(globalThis,"fetch",async(url,params)=>{calls.push({url,params:JSON.parse(params.body)});return new Response(JSON.stringify({ok:true,result:true}),{status:200});});
test("calendar correctly uses Yekaterinburg midnight and 9am",()=>{assert.equal(localDate(Date.parse("2026-12-29T19:00:00Z")),"2026-12-30");assert.equal(localDate(Date.parse("2026-12-29T18:59:59Z")),"2026-12-29");assert.equal(DAILY_CRON,"0 4 * * *");});
test("Monday-Sunday week includes past dates and year rollover",()=>{assert.deepEqual(weekDates("2026-12-30"),["2026-12-28","2026-12-29","2026-12-30","2026-12-31","2027-01-01","2027-01-02","2027-01-03"]);assert.equal(weekDates("2027-01-03")[0],"2026-12-28");assert.equal(weekDates("2027-01-04")[0],"2027-01-04");});
test("tasks need no time, support tomorrow and day after tomorrow",()=>{assert.deepEqual(parseTask("сегодня Покушать",NOW),{scope:"d20261230",time:null,title:"Покушать"});assert.deepEqual(parseTask("завтра Позаниматься",NOW),{scope:"d20261231",time:null,title:"Позаниматься"});assert.deepEqual(parseTask("послезавтра Купить продукты",NOW),{scope:"d20270101",time:null,title:"Купить продукты"});assert.deepEqual(parseTask("понедельник Учёба",NOW),{scope:"w1",time:null,title:"Учёба"});assert.equal(parseTask("31.02.2027 Ошибка",NOW),null);});
test("inline week date picker and add several untimed tasks on past date",async()=>{const kv=fakeKV();const menu=await command(kv,"/add",NOW);assert.equal(menu.keyboard.flat().filter(x=>x.callback_data.startsWith("pl:date:a:")).length,7);assert.ok(menu.keyboard.flat().some(x=>x.callback_data==="pl:date:a:2026-12-28"));assert.ok(menu.keyboard.flat().some(x=>x.text.includes("сегодня")));await callback(kv,"pl:date:a:2026-12-29",NOW);assert.match((await command(kv,"Покушать\nПочитать",NOW,1)).text,/Добавлено: 2/);assert.equal((await agenda(kv,"2026-12-29")).length,2);assert.equal((await agenda(kv,"2026-12-30")).length,0);});
test("outside current week allows typed date then typed tasks",async()=>{const kv=fakeKV();await callback(kv,"pl:outside:a",NOW);assert.match((await command(kv,"05.01.2027",NOW)).text,/05\.01\.2027/);await command(kv,"Позаниматься",NOW,2);assert.equal((await agenda(kv,"2027-01-05"))[0].title,"Позаниматься");});
test("edit and delete from inline day card",async()=>{const kv=fakeKV();await command(kv,"сегодня Встреча\nсегодня Покупки",NOW,3);const editMenu=await command(kv,"/edit",NOW);assert.ok(editMenu.keyboard.flat().some(x=>x.callback_data==="pl:date:e:2026-12-30"));const card=await callback(kv,"pl:date:e:2026-12-30",NOW);assert.match(card.text,/Встреча/);const edit=card.keyboard.flat().find(x=>x.callback_data.startsWith("pl:edit:"));await callback(kv,edit.callback_data,NOW);assert.match((await command(kv,"Новая встреча",NOW,4)).text,/изменено/);assert.ok((await agenda(kv,"2026-12-30")).some(t=>t.title==="Новая встреча"));const card2=await command(kv,"/today",NOW);await callback(kv,card2.keyboard.flat().find(x=>x.callback_data.startsWith("pl:del:")).callback_data,NOW);assert.equal((await agenda(kv,"2026-12-30")).length,1);});
test("weekly repeating tasks remain and no time prefix in display",async()=>{const kv=fakeKV();await command(kv,"среда Спорт\nсегодня Встреча",NOW,5);const text=(await command(kv,"/today",NOW)).text;assert.match(text,/Спорт/);assert.doesNotMatch(text,/Весь день|09:00/);assert.match((await command(kv,"/recurring",NOW)).text,/Спорт/);assert.equal((await agenda(kv,"2027-01-06")).length,1);});
test("replayed request id does not duplicate tasks; invalid batch does not save",async()=>{const kv=fakeKV();await command(kv,"сегодня Дело",NOW,9);await command(kv,"сегодня Дело",NOW,9);assert.equal((await agenda(kv,"2026-12-30")).length,1);assert.match((await command(kv,"сегодня Второе\nневерно",NOW,10)).text,/Ничего не добавлено/);assert.equal((await agenda(kv,"2026-12-30")).length,1);});
test("daily 9am reminder sends today's untimed tasks and inline buttons once",async t=>{const env=envFor(),calls=[];mockTelegram(t,calls);await command(env.NEWS_STATE,"сегодня Встреча\nзавтра Поездка\nсреда Спорт",NOW,1);await worker.scheduled({cron:DAILY_CRON,scheduledTime:NOW},env);await worker.scheduled({cron:DAILY_CRON,scheduledTime:NOW},env);assert.equal(calls.length,1);assert.match(calls[0].params.text,/Среда, 30\.12\.2026/);assert.match(calls[0].params.text,/Встреча/);assert.match(calls[0].params.text,/Спорт/);assert.doesNotMatch(calls[0].params.text,/Поездка|Весь день/);assert.ok(calls[0].params.reply_markup.inline_keyboard);});
test("empty daily reminder is still sent",async t=>{const env=envFor(),calls=[];mockTelegram(t,calls);assert.equal(await sendDaily(env,NOW),true);assert.match(calls[0].params.text,/дела не запланированы/);});
test("setup registers callback queries; old news cron does nothing",async t=>{const env=envFor(),calls=[];mockTelegram(t,calls);await worker.scheduled({cron:"17 * * * *",scheduledTime:NOW},env);assert.equal(calls.length,0);await worker.scheduled({cron:SETUP_CRON},env);await worker.scheduled({cron:SETUP_CRON},env);assert.equal(calls.length,1);assert.match(calls[0].url,/setWebhook$/);assert.deepEqual(calls[0].params.allowed_updates,["message","callback_query"]);});
test("owner-only webhooks and inline callback handling",async t=>{const env=envFor(),calls=[];mockTelegram(t,calls);const update={update_id:1,callback_query:{id:"cb",from:{id:123},message:{chat:{id:123,type:"private"}},data:"pl:nav:add"}};assert.equal(acceptsCallback(update,owner),true);assert.equal(acceptsCallback({...update,callback_query:{...update.callback_query,from:{id:999}}},owner),false);const req=()=>new Request(env.TELEGRAM_WEBHOOK_URL,{method:"POST",body:JSON.stringify(update),headers:{"X-Telegram-Bot-Api-Secret-Token":env.TELEGRAM_WEBHOOK_SECRET}});assert.equal((await worker.fetch(req(),env)).status,200);assert.equal((await worker.fetch(req(),env)).status,200);assert.equal(calls.length,2);assert.match(calls[0].url,/answerCallbackQuery$/);assert.ok(calls[1].params.reply_markup.inline_keyboard);assert.equal((await worker.fetch(new Request(env.TELEGRAM_WEBHOOK_URL,{method:"POST",body:"{}"}),env)).status,404);});
test("start removes persistent keyboard and provides inline menu",async t=>{const env=envFor(),calls=[];mockTelegram(t,calls);const update={update_id:2,message:{chat:{id:123,type:"private"},from:{id:123},text:"/start"}};assert.equal(acceptsMessage(update,owner),true);const req=()=>new Request(env.TELEGRAM_WEBHOOK_URL,{method:"POST",body:JSON.stringify(update),headers:{"X-Telegram-Bot-Api-Secret-Token":env.TELEGRAM_WEBHOOK_SECRET}});assert.equal((await worker.fetch(req(),env)).status,200);assert.equal(calls.length,3);assert.equal(calls[1].params.reply_markup.remove_keyboard,true);assert.ok(calls[2].params.reply_markup.inline_keyboard);});
test("large messages split below Telegram limit",()=>{const chunks=splitText(Array.from({length:100},()=>"a".repeat(250)).join("\n"));assert.ok(chunks.length>1);assert.ok(chunks.every(x=>x.length<=3800));});


test("new task immediately visible with stale KV index even after object restart",async()=>{
  const legacy=fakeKV(),storage=fakeStorage();
  legacy.list=async()=>({keys:[],list_complete:true});
  const kv=new PlannerStorage(storage,legacy);
  await callback(kv,"pl:date:a:2027-01-03",NOW);
  const added=await command(kv,"Почитать — https://example.com",NOW,101);
  assert.match(added.text,/Добавлено: 1/);
  const reloaded=new PlannerStorage(storage,legacy);
  const view=await callback(reloaded,added.keyboard[0][0].callback_data,NOW);
  assert.match(view.text,/Почитать — https:\/\/example.com/);
  assert.doesNotMatch(view.text,/Дел пока нет/);
});
test("legacy tasks remain visible; edit and delete override legacy without deleting it",async()=>{
  const legacy=fakeKV(),storage=fakeStorage();
  await command(legacy,"03.01.2027 Старое дело",NOW,102);
  const original=(await agenda(legacy,"2027-01-03"))[0];
  const kv=new PlannerStorage(storage,legacy);
  let card=await command(kv,"/day 03.01.2027",NOW);
  assert.match(card.text,/Старое дело/);
  await callback(kv,card.keyboard.flat().find(x=>x.callback_data.startsWith("pl:edit:")).callback_data,NOW);
  await command(kv,"Новое название",NOW,103);
  card=await command(kv,"/day 03.01.2027",NOW);
  assert.match(card.text,/Новое название/);
  assert.doesNotMatch(card.text,/Старое дело/);
  await callback(kv,card.keyboard.flat().find(x=>x.callback_data.startsWith("pl:del:")).callback_data,NOW);
  assert.equal((await agenda(new PlannerStorage(storage,legacy),"2027-01-03")).length,0);
  assert.equal((await agenda(legacy,"2027-01-03"))[0].id,original.id);
});
test("webhook date selection, save and immediate view through Durable Object",async t=>{
  const env=envFor(),calls=[];mockTelegram(t,calls);
  env.NEWS_STATE.list=async()=>({keys:[],list_complete:true});
  const send=async update=>worker.fetch(new Request(env.TELEGRAM_WEBHOOK_URL,{method:"POST",body:JSON.stringify(update),headers:{"X-Telegram-Bot-Api-Secret-Token":env.TELEGRAM_WEBHOOK_SECRET}}),env);
  const cb=(id,data)=>({update_id:id,callback_query:{id:"cb"+id,from:{id:123},message:{chat:{id:123,type:"private"}},data}});
  assert.equal((await send(cb(201,"pl:date:a:2027-01-03"))).status,200);
  assert.equal((await send({update_id:202,message:{chat:{id:123,type:"private"},from:{id:123},text:"Прочитать книгу"}})).status,200);
  assert.match(calls.at(-1).params.text,/Добавлено: 1/);
  const view=calls.at(-1).params.reply_markup.inline_keyboard[0][0].callback_data;
  assert.equal((await send(cb(203,view))).status,200);
  assert.match(calls.at(-1).params.text,/Прочитать книгу/);
  assert.equal((await worker.fetch(new Request("https://bugbountynotifications.demo.workers.dev/cron",{method:"POST"}),env)).status,404);
});
