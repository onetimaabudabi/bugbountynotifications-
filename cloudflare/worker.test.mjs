import test from "node:test";
import assert from "node:assert/strict";
import worker,{agenda,command,localDate,parseTask,sendDaily,acceptsMessage,splitText,DAILY_CRON,SETUP_CRON} from "./worker.mjs";
const NOW=Date.parse("2026-12-30T04:00:00Z"), owner="123";
function fakeKV(){
  const map=new Map();
  return {get:async(k,type)=>map.has(k)?type==="json"?JSON.parse(map.get(k).value):map.get(k).value:null,
    put:async(k,value,options={})=>map.set(k,{value,metadata:options.metadata}),delete:async k=>map.delete(k),
    list:async({prefix})=>({keys:[...map].filter(([k])=>k.startsWith(prefix)).map(([name,v])=>({name,metadata:v.metadata})),list_complete:true})};
}
const envFor=()=>({NEWS_STATE:fakeKV(),TELEGRAM_CHAT_ID:owner,TELEGRAM_BOT_TOKEN:"123:test",TELEGRAM_WEBHOOK_URL:"https://bugbountynotifications.demo.workers.dev/telegram",TELEGRAM_WEBHOOK_SECRET:"a".repeat(32)});
const mockTelegram=(t,calls)=>t.mock.method(globalThis,"fetch",async(url,params)=>{calls.push({url,params:JSON.parse(params.body)});return new Response(JSON.stringify({ok:true,result:true}),{status:200});});
test("calendar correctly uses Yekaterinburg midnight and 9am",()=>{
  assert.equal(localDate(Date.parse("2026-12-29T19:00:00Z")),"2026-12-30");
  assert.equal(localDate(Date.parse("2026-12-29T18:59:59Z")),"2026-12-29");
  assert.equal(DAILY_CRON,"0 4 * * *");
});
test("parse one-off, recurring, optional time and year rollover",()=>{
  assert.deepEqual(parseTask("сегодня 9:15 Учёба",NOW),{scope:"d20261230",time:"09:15",title:"Учёба"});
  assert.deepEqual(parseTask("завтра Купить продукты",NOW),{scope:"d20261231",time:null,title:"Купить продукты"});
  assert.deepEqual(parseTask("01.01 Тренировка",NOW),{scope:"d20270101",time:null,title:"Тренировка"});
  assert.deepEqual(parseTask("понедельник 10:00 Учёба",NOW),{scope:"w1",time:"10:00",title:"Учёба"});
  assert.equal(parseTask("31.02.2027 10:00 Ошибка",NOW),null);
  assert.equal(parseTask("сегодня 24:00 Ошибка",NOW),null);
  assert.equal(parseTask("2026-12-29 Старое дело",NOW),null);
});
test("menu adds multiple tasks and shows date and weekday",async()=>{
  const kv=fakeKV();
  assert.match((await command(kv,"➕ Добавить дело",NOW)).text,/Напиши день/);
  const added=await command(kv,"сегодня 14:00 Встреча\nсреда 08:00 Спорт\nзавтра Покупки",NOW,1234);
  assert.match(added.text,/Добавлено: 3/);
  const today=(await command(kv,"📅 Сегодня",NOW)).text;
  assert.match(today,/Среда, 30\.12\.2026/);
  assert.ok(today.indexOf("Спорт")<today.indexOf("Встреча"));
  assert.doesNotMatch(today,/Покупки/);
  assert.match((await command(kv,"/tomorrow",NOW)).text,/Покупки/);
  assert.match((await command(kv,"/day 31.12.2026",NOW)).text,/Покупки/);
  assert.match((await command(kv,"/week",NOW)).text,/Покупки/);
  assert.match((await command(kv,"/recurring",NOW)).text,/Спорт/);
});
test("remove recurring and dated tasks with displayed command",async()=>{
  const kv=fakeKV(); await command(kv,"сегодня 09:00 Дело\nсреда 10:00 Повтор",NOW,44);
  const text=(await command(kv,"/today",NOW)).text;
  const del=text.match(/\/del_d\d{8}_[a-f0-9]{12}/)[0];
  assert.match((await command(kv,del,NOW)).text,/удалено/);
  assert.equal((await agenda(kv,"2026-12-30")).length,1);
  const r=text.match(/\/del_w[0-6]_[a-f0-9]{12}/)[0]; await command(kv,r,NOW);
  assert.equal((await agenda(kv,"2027-01-06")).length,0);
});
test("replayed request id does not duplicate tasks; invalid batch does not save",async()=>{
  const kv=fakeKV();
  await command(kv,"сегодня Дело",NOW,9); await command(kv,"сегодня Дело",NOW,9);
  assert.equal((await agenda(kv,"2026-12-30")).length,1);
  assert.match((await command(kv,"сегодня Второе\nневерно",NOW,10)).text,/Ничего не добавлено/);
  assert.equal((await agenda(kv,"2026-12-30")).length,1);
});
test("9am sends today's date and tasks once, not tomorrow's",async t=>{
  const env=envFor(),calls=[]; mockTelegram(t,calls);
  await command(env.NEWS_STATE,"сегодня 09:15 Встреча\nзавтра Поездка\nсреда 11:00 Спорт",NOW,1);
  await worker.scheduled({cron:DAILY_CRON,scheduledTime:NOW},env);
  await worker.scheduled({cron:DAILY_CRON,scheduledTime:NOW},env);
  assert.equal(calls.length,1);
  assert.match(calls[0].params.text,/Среда, 30\.12\.2026/);
  assert.match(calls[0].params.text,/Встреча/); assert.match(calls[0].params.text,/Спорт/); assert.doesNotMatch(calls[0].params.text,/Поездка/);
});
test("empty daily reminder is still sent",async t=>{
  const env=envFor(),calls=[];mockTelegram(t,calls);
  assert.equal(await sendDaily(env,NOW),true); assert.match(calls[0].params.text,/дела не запланированы/);
});
test("old news cron does nothing and setup registers only Telegram once",async t=>{
  const env=envFor(),calls=[];mockTelegram(t,calls);
  await worker.scheduled({cron:"17 * * * *",scheduledTime:NOW},env);assert.equal(calls.length,0);
  await worker.scheduled({cron:SETUP_CRON},env);await worker.scheduled({cron:SETUP_CRON},env);
  assert.equal(calls.length,1);assert.match(calls[0].url,/setWebhook$/);assert.deepEqual(calls[0].params.allowed_updates,["message"]);
});
test("only owner private chat is accepted and invalid webhook rejected",async()=>{
  const env=envFor();
  const update={update_id:1,message:{chat:{id:123,type:"private"},from:{id:123},text:"/start"}};
  assert.equal(acceptsMessage(update,owner),true);
  assert.equal(acceptsMessage({...update,message:{...update.message,from:{id:999}}},owner),false);
  assert.equal((await worker.fetch(new Request(env.TELEGRAM_WEBHOOK_URL,{method:"POST",body:JSON.stringify(update)}),env)).status,404);
});
test("authorized webhook responds with new planner menu and ignores replay",async t=>{
  const env=envFor(),calls=[];mockTelegram(t,calls);
  const update={update_id:2,message:{chat:{id:123,type:"private"},from:{id:123},text:"/start"}};
  const req=()=>new Request(env.TELEGRAM_WEBHOOK_URL,{method:"POST",body:JSON.stringify(update),headers:{"X-Telegram-Bot-Api-Secret-Token":env.TELEGRAM_WEBHOOK_SECRET}});
  assert.equal((await worker.fetch(req(),env)).status,200);assert.equal((await worker.fetch(req(),env)).status,200);
  assert.equal(calls.length,1);assert.match(calls[0].params.text,/Личный планировщик/);assert.equal(calls[0].params.reply_markup.keyboard[0][0],"📅 Сегодня");
});
test("large messages split below Telegram limit",()=>{const chunks=splitText(Array.from({length:100},()=>"a".repeat(250)).join("\n"));assert.ok(chunks.length>1);assert.ok(chunks.every(x=>x.length<=3800));});
