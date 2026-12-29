import test from "node:test";
import assert from "node:assert/strict";
import {parseRSS,matches,processSource} from "./worker.mjs";

const source={name:"Demo",keywords:["announc","launch"],required_topics:["bug bounty"],excluded:["roundup"]};
const item=(id,title)=>({id,title,link:"https://example.org/news/"+id});
const fakeKV=()=>{
  const map=new Map();
  return {get:async(k,type)=>map.has(k)?(type==="json"?JSON.parse(map.get(k)):map.get(k)):null,put:async(k,v)=>map.set(k,v),delete:async k=>map.delete(k)};
};
test("RSS and Atom parsing",()=>{
  assert.equal(parseRSS('<rss><channel><item><title>Hello &amp; welcome</title><link>https://example.org/news/a/</link></item></channel></rss>')[0].id,"https://example.org/news/a");
  assert.equal(parseRSS('<feed><entry><title>News</title><link rel="alternate" href="https://example.org/news/b"/></entry></feed>')[0].title,"News");
  assert.throws(()=>parseRSS("<html>not a feed</html>"));
});
test("editorial topic filter",()=>{
  assert.equal(matches("Announcing a bug bounty initiative",source),true);
  assert.equal(matches("Announcing a product",source),false);
  assert.equal(matches("Bug bounty launch roundup",source),false);
});
test("first run, dedup and filter",async()=>{
  const kv=fakeKV(), sent=[], notify=async x=>sent.push(x);
  assert.equal(await processSource(source,kv,async()=>[item("old","Announcing bug bounty")],notify),0);
  const latest=[item("new","Bug bounty launch"),item("noise","Other news"),item("old","Announcing bug bounty")];
  assert.equal(await processSource(source,kv,async()=>latest,notify),1);
  assert.equal(await processSource(source,kv,async()=>latest,notify),0);
  assert.equal(sent.length,1);
});
test("failed delivery is retried",async()=>{
  const kv=fakeKV();
  await processSource(source,kv,async()=>[item("old","Old news")],async()=>{});
  const read=async()=>[item("new","Announcing bug bounty"),item("old","Old news")];
  await assert.rejects(processSource(source,kv,read,async()=>{throw new Error("unavailable")}));
  assert.equal(await processSource(source,kv,read,async()=>{}),1);
});

import {preferences,command,recordHistory,acceptsMessage} from "./worker.mjs";
import worker from "./worker.mjs";
test("owner can toggle notifications and return to menu",async()=>{
  const kv=fakeKV();
  assert.equal((await preferences(kv)).HackerOne,true);
  assert.match((await command(kv,"🔕 HackerOne")).text,/⏸ HackerOne/);
  assert.equal((await preferences(kv)).HackerOne,false);
  await command(kv,"🔕 HackerOne");
  assert.equal((await preferences(kv)).HackerOne,false);
  assert.match((await command(kv,"🔔 HackerOne")).text,/✅ HackerOne/);
  assert.match((await command(kv,"/start")).text,/меню/);
});
test("history contains only matching public articles and no duplicates",async()=>{
  const kv=fakeKV();
  const feed={name:"HackerOne News",keywords:["launch"],required_topics:["bug bounty"]};
  const entries=[item("new","Bug bounty launch"),item("noise","Other news")];
  await recordHistory(kv,feed,entries,"2026-12-29T05:00:00Z");
  await recordHistory(kv,feed,entries,"2026-12-29T06:00:00Z");
  const history=await command(kv,"/history");
  assert.equal((history.text.match(/Bug bounty launch/g)||[]).length,1);
  assert.doesNotMatch(history.text,/Other news/);
});
test("muted sources do not send notifications",async()=>{
  const kv=fakeKV(), sent=[];
  await processSource(source,kv,async()=>[item("old","Old news")],async x=>sent.push(x),false);
  assert.equal(await processSource(source,kv,async()=>[item("new","Bug bounty launch"),item("old","Old news")],async x=>sent.push(x),false),0);
  assert.equal(sent.length,0);
});
test("matches only the configured private chat and user",()=>{
  assert.equal(acceptsMessage({message:{chat:{id:123,type:"private"},from:{id:123},text:"/start"}},"123"),true);
  assert.equal(acceptsMessage({message:{chat:{id:123,type:"group"},from:{id:123},text:"/start"}},"123"),false);
  assert.equal(acceptsMessage({message:{chat:{id:124,type:"private"},from:{id:124},text:"/start"}},"123"),false);
});
test("unauthenticated webhook is rejected",async()=>{
  const env={TELEGRAM_WEBHOOK_URL:"https://bugbountynotifications.demo.workers.dev/telegram",TELEGRAM_WEBHOOK_SECRET:"a".repeat(32),TELEGRAM_CHAT_ID:"123",NEWS_STATE:fakeKV()};
  assert.equal((await worker.fetch(new Request(env.TELEGRAM_WEBHOOK_URL,{method:"POST",body:"{}"}),env)).status,404);
});

test("setup-only event registers Telegram without checking news sources",async(t)=>{
  const calls=[];
  t.mock.method(globalThis,"fetch",async(url,params)=>{
    calls.push({url,params:JSON.parse(params.body)});
    return new Response(JSON.stringify({ok:true,result:true}),{status:200});
  });
  const env={TELEGRAM_WEBHOOK_URL:"https://bugbountynotifications.demo.workers.dev/telegram",TELEGRAM_WEBHOOK_SECRET:"a".repeat(32),TELEGRAM_CHAT_ID:"123",TELEGRAM_BOT_TOKEN:"123:test",NEWS_STATE:fakeKV()};
  await worker.scheduled({cron:"*/5 * * * *"},env);
  assert.equal(calls.length,2);
  assert.match(calls[0].url,/setWebhook$/);
  assert.match(calls[1].url,/sendMessage$/);
  await worker.scheduled({cron:"*/5 * * * *"},env);
  assert.equal(calls.length,2);
});

import {requestRefresh,claimRefresh,REFRESH_GAP} from "./worker.mjs";
test("manual refresh queues once, consumes request and respects cooldown",async()=>{
  const kv=fakeKV(),now=Date.now();
  assert.match(await requestRefresh(kv,now),/Запрос принят/);
  assert.match(await requestRefresh(kv,now+1000),/уже поставлен/);
  assert.deepEqual(await claimRefresh(kv,true,now+2000),{run:true,manual:true});
  assert.deepEqual(await claimRefresh(kv,true,now+3000),{run:false,manual:false});
  assert.match(await requestRefresh(kv,now+5000),/Запрос принят/);
  assert.deepEqual(await claimRefresh(kv,false,now+5000),{run:false,manual:false});
  assert.match(await requestRefresh(kv,now+REFRESH_GAP+3000),/уже поставлен/);
  assert.deepEqual(await claimRefresh(kv,true,now+REFRESH_GAP+3000),{run:true,manual:true});
});
test("menu refresh command queues owner-requested public review",async()=>{
  const kv=fakeKV();
  const result=await command(kv,"/refresh");
  assert.match(result.text,/Запрос принят/);
  assert.equal(result.keyboard[0][0],"🔄 Обновить");
  assert.deepEqual(await claimRefresh(kv,true),{run:true,manual:true});
});

import {publicationDate,filterHistory} from "./worker.mjs";
test("publication date uses actual RSS/Atom published metadata, not updated",()=>{
  const rss='<rss><channel><item><title>News</title><link>https://example.org/news/1</link><pubDate>Tue, 29 Dec 2026 10:00:00 GMT</pubDate></item></channel></rss>';
  assert.equal(parseRSS(rss)[0].published,"2026-12-29T10:00:00.000Z");
  const atom='<feed><entry><title>News</title><link href="https://example.org/news/1"/><updated>2026-12-29T10:00:00Z</updated></entry></feed>';
  assert.equal(parseRSS(atom)[0].published,null);
  assert.equal(publicationDate("yesterday"),null);
  assert.equal(publicationDate("2026-02-31"),null);
});
test("date range excludes unknown and old dates even when discovered today",()=>{
  const now=Date.parse("2026-12-29T12:00:00Z");
  const entries=[{id:"today",published:"2026-12-29T09:00:00Z"},{id:"week",published:"2026-12-22T09:00:00Z"},{id:"old",published:"2026-12-10",observed:"2026-12-29"},{id:"unknown",observed:"2026-12-29"}];
  assert.deepEqual(filterHistory(entries,5,now).map(i=>i.id),["today"]);
  assert.deepEqual(filterHistory(entries,10,now).map(i=>i.id),["today","week"]);
});
test("archive backfills publication date for previously observed article",async()=>{
  const kv=fakeKV(), source={name:"HackerOne News",keywords:["launch"]};
  await recordHistory(kv,source,[item("test","Bug bounty launch")],"2026-12-29T01:00:00Z");
  await recordHistory(kv,source,[{...item("test","Bug bounty launch"),published:"2026-12-25"}],"2026-12-29T02:00:00Z");
  const archive=await kv.get("archive:HackerOne News","json");
  assert.equal(archive.items.length,1);
  assert.equal(archive.items[0].published,"2026-12-25T00:00:00.000Z");
  assert.equal(archive.items[0].observed,"2026-12-29T01:00:00Z");
});
test("history menu includes Russian sources and date filters",async()=>{
  const kv=fakeKV();
  const result=await command(kv,"/history");
  assert.deepEqual(result.keyboard[0],["📅 5 дней","📅 10 дней"]);
  assert.match((await command(kv,"/history5")).text,/5 дней/);
  assert.match((await command(kv,"/history10")).text,/10 дней/);
  assert.match((await command(kv,"/historyru")).text,/русскоязычные/);
  assert.equal((await preferences(kv))["BI.ZONE"],true);
});

test("favorites persist independently of archive, deduplicate and remove",async()=>{
  const kv=fakeKV(), source={name:"HackerOne News"};
  await recordHistory(kv,source,[item("editorial","Editorial conference update")]);
  const history=await command(kv,"/history");
  const save=history.text.match(/\/save_[a-f0-9]{16}/)[0];
  assert.match((await command(kv,save)).text,/Добавлено/);
  assert.match((await command(kv,save)).text,/Уже в избранном/);
  await kv.delete("archive:HackerOne News");
  const saved=await command(kv,"⭐ Избранное");
  assert.match(saved.text,/Избранное: 1/);
  assert.match(saved.text,/Editorial conference update/);
  await command(kv,saved.text.match(/\/remove_[a-f0-9]{16}/)[0]);
  assert.match((await command(kv,"/favorites")).text,/Избранное: 0/);
});
test("search reads only the stored archive, matches case and words",async()=>{
  const kv=fakeKV();
  await recordHistory(kv,{name:"BI.ZONE editorial"},[item("a","Итоги конференции"),item("b","Другая статья")]);
  assert.match((await command(kv,"🔎 Поиск")).text,/локальном архиве/);
  const results=await command(kv,"/search ИТОГИ конференции");
  assert.match(results.text,/Итоги конференции/);
  assert.doesNotMatch(results.text,/Другая статья/);
  assert.match((await command(kv,"несуществующее слово")).text,/Ничего не найдено/);
});
test("translation is on demand, title only, cached and fails gracefully",async()=>{
  const kv=fakeKV();
  await recordHistory(kv,{name:"HackerOne News"},[item("a","Editorial update")]);
  const history=await command(kv,"/history");
  const cmd=history.text.match(/\/translate_[a-f0-9]{16}/)[0];
  assert.match((await command(kv,cmd)).text,/пока недоступен/);
  let calls=0;
  const ai={run:async(model,params)=>{
    calls++;
    assert.equal(model,"@cf/meta/m2m100-1.2b");
    assert.deepEqual(params,{text:"Editorial update",source_lang:"en",target_lang:"ru"});
    return {translated_text:"Редакционное обновление"};
  }};
  assert.match((await command(kv,cmd,ai)).text,/Редакционное обновление/);
  assert.match((await command(kv,cmd,ai)).text,/Редакционное обновление/);
  assert.equal(calls,1);
  assert.match((await command(kv,"/translate_0000000000000000",ai)).text,/не доступна/);
});

test("search pagination and messages remain within Telegram limit",async()=>{
  const kv=fakeKV();
  await recordHistory(kv,{name:"Positive Technologies editorial"},Array.from({length:8},(_,i)=>({id:String(i),title:"Conference "+i+" x".repeat(100),link:"https://example.org/"+"a".repeat(300)})));
  const first=await command(kv,"/search conference");
  assert.match(first.text,/страница 1\/2/);
  assert.ok(first.text.length<=4096);
  assert.match((await command(kv,"/search conference | 2")).text,/страница 2\/2/);
});
test("translation daily limit does not invoke AI and Russian titles do not request translation",async()=>{
  const kv=fakeKV();
  await recordHistory(kv,{name:"HackerOne News"},[item("a","Editorial update")]);
  await recordHistory(kv,{name:"BI.ZONE editorial"},[item("b","Новости конференции")]);
  assert.doesNotMatch((await command(kv,"/historyru")).text,/\/translate_/);
  const cmd=(await command(kv,"/history")).text.match(/\/translate_[a-f0-9]{16}/)[0];
  await kv.put("menu:translation-count:"+new Date().toISOString().slice(0,10),"30");
  let calls=0;
  assert.match((await command(kv,cmd,{run:async()=>{calls++;}})).text,/Дневной лимит/);
  assert.equal(calls,0);
});

import {reviewDecision,acceptsReviewCallback} from "./worker.mjs";
test("editorial review allows approve and reject once, with separate saved collection",async()=>{
  const kv=fakeKV();
  await recordHistory(kv,{name:"HackerOne News"},[item("a","Conference announcement"),item("b","Editorial update")]);
  const pending=await command(kv,"🕓 На проверке");
  assert.match(pending.text,/На проверке: 2/);
  assert.equal(pending.inlineKeyboard[0][0].text,"✅ Подтвердить");
  const ref=pending.inlineKeyboard[0][0].callback_data.split(":")[2];
  const next=await reviewDecision(kv,"approve",ref);
  assert.match(next.text,/Сохранено в/);
  assert.match(next.text,/На проверке: 1/);
  assert.match((await reviewDecision(kv,"reject",ref)).text,/уже сохранено/);
  const rejectRef=next.inlineKeyboard[0][1].callback_data.split(":")[2];
  assert.match((await reviewDecision(kv,"reject",rejectRef)).text,/На проверке: 0/);
  assert.match((await command(kv,"/approved")).text,/Подтверждённые публикации: 1/);
  await kv.delete("archive:HackerOne News");
  assert.match((await command(kv,"/approved")).text,/Conference announcement/);
});
test("review callback requires exact owner's private chat and known action format",()=>{
  const base={id:"c",from:{id:123},message:{chat:{id:123,type:"private"}},data:"review:approve:"+"a".repeat(16)};
  assert.equal(acceptsReviewCallback({callback_query:base},"123"),true);
  assert.equal(acceptsReviewCallback({callback_query:{...base,from:{id:42}}},"123"),false);
  assert.equal(acceptsReviewCallback({callback_query:{...base,message:{chat:{id:123,type:"group"}}}},"123"),false);
  assert.equal(acceptsReviewCallback({callback_query:{...base,data:"other:approve:"+"a".repeat(16)}},"123"),false);
});
test("authorized review webhook answers callback, sends next card and ignores replay",async(t)=>{
  const kv=fakeKV(),calls=[];
  await recordHistory(kv,{name:"HackerOne News"},[item("a","Conference announcement")]);
  const card=await command(kv,"/review");
  const env={TELEGRAM_WEBHOOK_URL:"https://bugbountynotifications.demo.workers.dev/telegram",TELEGRAM_WEBHOOK_SECRET:"a".repeat(32),TELEGRAM_CHAT_ID:"123",TELEGRAM_BOT_TOKEN:"123:test",NEWS_STATE:kv};
  t.mock.method(globalThis,"fetch",async(url,params)=>{
    calls.push({url,params:JSON.parse(params.body)});
    return new Response(JSON.stringify({ok:true,result:true}),{status:200});
  });
  const update={update_id:99,callback_query:{id:"abc",from:{id:123},message:{chat:{id:123,type:"private"}},data:card.inlineKeyboard[0][0].callback_data}};
  const req=()=>new Request(env.TELEGRAM_WEBHOOK_URL,{method:"POST",headers:{"X-Telegram-Bot-Api-Secret-Token":env.TELEGRAM_WEBHOOK_SECRET},body:JSON.stringify(update)});
  assert.equal((await worker.fetch(req(),env)).status,200);
  assert.match(calls[0].url,/answerCallbackQuery$/);
  assert.match(calls[1].params.text,/На проверке: 0/);
  assert.equal((await worker.fetch(req(),env)).status,200);
  assert.equal(calls.length,2);
});

test("review card has text command fallback with same decision",async()=>{
  const kv=fakeKV();
  await recordHistory(kv,{name:"HackerOne News"},[item("a","Conference announcement")]);
  const card=await command(kv,"/review");
  const approve=card.text.match(/\/approve_[a-f0-9]{16}/)[0];
  assert.match((await command(kv,approve)).text,/Сохранено в/);
  assert.match((await command(kv,"/approved")).text,/Подтверждённые публикации: 1/);
});
test("expired callback acknowledgement still saves decision and sends result",async(t)=>{
  const kv=fakeKV(),calls=[];
  await recordHistory(kv,{name:"HackerOne News"},[item("a","Conference announcement")]);
  const card=await command(kv,"/review");
  const env={TELEGRAM_WEBHOOK_URL:"https://bugbountynotifications.demo.workers.dev/telegram",TELEGRAM_WEBHOOK_SECRET:"a".repeat(32),TELEGRAM_CHAT_ID:"123",TELEGRAM_BOT_TOKEN:"123:test",NEWS_STATE:kv};
  t.mock.method(globalThis,"fetch",async(url,params)=>{
    calls.push({url,params:JSON.parse(params.body)});
    if(url.endsWith("answerCallbackQuery")) return new Response(JSON.stringify({ok:false}),{status:400});
    return new Response(JSON.stringify({ok:true,result:true}),{status:200});
  });
  const update={update_id:100,callback_query:{id:"expired",from:{id:123},message:{chat:{id:123,type:"private"}},data:card.inlineKeyboard[0][1].callback_data}};
  const req=new Request(env.TELEGRAM_WEBHOOK_URL,{method:"POST",headers:{"X-Telegram-Bot-Api-Secret-Token":env.TELEGRAM_WEBHOOK_SECRET},body:JSON.stringify(update)});
  assert.equal((await worker.fetch(req,env)).status,200);
  assert.match(calls[0].url,/answerCallbackQuery$/);
  assert.match(calls[1].params.text,/На проверке: 0/);
});
test("start repairs webhook subscription to callback queries",async(t)=>{
  const kv=fakeKV(),calls=[];
  const env={TELEGRAM_WEBHOOK_URL:"https://bugbountynotifications.demo.workers.dev/telegram",TELEGRAM_WEBHOOK_SECRET:"a".repeat(32),TELEGRAM_CHAT_ID:"123",TELEGRAM_BOT_TOKEN:"123:test",NEWS_STATE:kv};
  t.mock.method(globalThis,"fetch",async(url,params)=>{
    calls.push({url,params:JSON.parse(params.body)});
    return new Response(JSON.stringify({ok:true,result:true}),{status:200});
  });
  const update={update_id:101,message:{chat:{id:123,type:"private"},from:{id:123},text:"/start"}};
  const req=new Request(env.TELEGRAM_WEBHOOK_URL,{method:"POST",headers:{"X-Telegram-Bot-Api-Secret-Token":env.TELEGRAM_WEBHOOK_SECRET},body:JSON.stringify(update)});
  assert.equal((await worker.fetch(req,env)).status,200);
  assert.match(calls[0].url,/setWebhook$/);
  assert.deepEqual(calls[0].params.allowed_updates,["message","callback_query"]);
  assert.match(calls[1].params.text,/Кнопки обновлены/);
});

import {digestText,DIGEST_CRON} from "./worker.mjs";
test("Russian archive search is a language filter, not an external query",async()=>{
  const kv=fakeKV();
  await recordHistory(kv,{name:"BI.ZONE editorial"},[item("ru","Conference news RU")]);
  await recordHistory(kv,{name:"HackerOne News"},[item("en","Conference news EN")]);
  const russian=await command(kv,"/searchru conference");
  assert.match(russian.text,/Conference news RU/);
  assert.doesNotMatch(russian.text,/Conference news EN/);
  assert.match((await command(kv,"/search conference")).text,/Conference news EN/);
});
test("digest counts only publication dates within last 24 hours",async()=>{
  const kv=fakeKV(), now=Date.parse("2026-12-29T13:00:00Z");
  await recordHistory(kv,{name:"BI.ZONE editorial"},[{...item("a","News"),published:"2026-12-29T10:00:00Z"},item("b","Undated")]);
  await recordHistory(kv,{name:"HackerOne News"},[{...item("c","Yesterday"),published:"2026-12-28T10:00:00Z"}]);
  const text=await digestText(kv,now);
  assert.match(text,/Всего с указанной датой публикации: 1/);
  assert.match(text,/Русскоязычные: 1/);
  assert.match(text,/Другие языки: 0/);
});
test("scheduled digest only sends Telegram summary and does not fetch sources",async(t)=>{
  const kv=fakeKV(),calls=[];
  const env={TELEGRAM_CHAT_ID:"123",TELEGRAM_BOT_TOKEN:"123:test",NEWS_STATE:kv};
  t.mock.method(globalThis,"fetch",async(url,params)=>{
    calls.push({url,params:JSON.parse(params.body)});
    return new Response(JSON.stringify({ok:true,result:true}),{status:200});
  });
  const event={cron:DIGEST_CRON,scheduledTime:Date.parse("2026-12-29T06:00:00Z")};
  await worker.scheduled(event,env);
  await worker.scheduled(event,env);
  assert.equal(calls.length,1);
  assert.match(calls[0].url,/sendMessage$/);
  assert.match(calls[0].params.text,/Сводка сохранённых публичных новостей/);
});
test("new editorial sources are clearly labeled and enabled in settings",async()=>{
  const prefs=await preferences(fakeKV());
  assert.equal(prefs.Kaspersky,true);
  assert.equal(prefs["Инфосистемы Джет"],true);
  assert.equal(prefs.Selectel,true);
});

import feedConfig from "../feeds.json" with {type:"json"};
import {sourcesForCheck} from "./worker.mjs";
test("twenty unique public editorial sources with sixteen Russian-language feeds",async()=>{
  assert.equal(feedConfig.length,20);
  assert.equal(new Set(feedConfig.map(s=>s.name)).size,20);
  assert.equal(feedConfig.filter(s=>s.language==="ru").length,16);
  assert.equal(Object.keys(await preferences(fakeKV())).length,20);
  for(const entry of feedConfig.filter(s=>Number.isInteger(s.rotation_group))) {
    assert.match(entry.news_page,/^https:\/\/habr\.com\/ru\/companies\/[A-Za-z0-9_-]+\/articles\/$/);
    assert.equal(matches("Кибергигиена и защита данных в компании",entry),true);
    assert.equal(matches("Кибербезопасность: запуск программы bug bounty",entry),false);
  }
});
test("hourly rotation covers all twenty sources across three hours",()=>{
  const start=Date.parse("2026-12-29T06:17:00Z");
  const batches=[0,1,2].map(n=>sourcesForCheck(start+n*3600000));
  assert.equal(new Set(batches.flat().map(s=>s.name)).size,20);
  assert.deepEqual(batches.map(batch=>batch.length),[13,13,12]);
  for(const batch of batches) assert.equal(batch.filter(s=>!Number.isInteger(s.rotation_group)).length,9);
  assert.deepEqual(sourcesForCheck(start+3*3600000),batches[0]);
});

import {refreshReport} from "./worker.mjs";
test("first archive save can have zero notifications and a nonempty review queue",async()=>{
  const kv=fakeKV(), source={name:"Positive Technologies editorial"};
  const articles=[{...item("a","Новость о конференции"),published:"2026-12-15T00:00:00Z"}];
  let stats;
  const delivered=await processSource(source,kv,async()=>{
    stats=await recordHistory(kv,source,articles);
    return articles;
  },()=>assert.fail("first refresh should not send historical notifications"));
  assert.equal(delivered,0);
  assert.equal(stats.newSaved,1);
  const text=await refreshReport(kv,[],stats.newSaved,delivered,new Map([[source.name,stats.items]]));
  assert.match(text,/Новых записей в архиве за эту проверку: 1/);
  assert.match(text,/Отправлено уведомлений: 0/);
  assert.match(text,/На проверке \(весь архив\): 1/);
  const again=await recordHistory(kv,source,articles);
  assert.equal(again.newSaved,0);
  assert.equal(again.total,1);
  assert.match(await refreshReport(kv,[],0,0),/На проверке \(весь архив\): 1/);
});
test("report uses newly written archive snapshot even if KV read is stale",async()=>{
  const kv=fakeKV(), source={name:"HackerOne News"};
  const stats=await recordHistory(kv,source,[item("a","Editorial article")]);
  await kv.delete("archive:HackerOne News");
  assert.match(await refreshReport(kv,[],1,0,new Map([[source.name,stats.items]])),/Всего записей в архиве: 1/);
  assert.match(await refreshReport(kv,[],1,0,new Map([[source.name,stats.items]])),/На проверке \(весь архив\): 1/);
});
test("search normalizes Bug Bounty spelling in saved editorial headlines",async()=>{
  const kv=fakeKV();
  await recordHistory(kv,{name:"Positive Technologies editorial"},[item("ru","ИИ-агенты в багбаунти")]);
  await recordHistory(kv,{name:"HackerOne News"},[item("en","Bug Bounty editorial conference")]);
  for(const query of ["bug bounty","bug-bounty","bugbounty","багбаунти","баг баунти"]) {
    const result=await command(kv,"/search "+query);
    assert.match(result.text,/Результаты поиска: 2/);
    assert.match(result.text,/ИИ-агенты в багбаунти/);
  }
  assert.match((await command(kv,"/searchru bug bounty")).text,/Результаты поиска: 1/);
});

test("refresh does not display old data and retains one job until allowed",async()=>{
  const kv=fakeKV(),now=Date.now();
  await recordHistory(kv,{name:"HackerOne News"},[item("a","Editorial news")]);
  assert.match(await requestRefresh(kv,now),/Запрос принят/);
  const queued=await requestRefresh(kv,now+1000);
  assert.match(queued,/уже поставлен/);
  assert.doesNotMatch(queued,/Сейчас в сохранённом архиве/);
  assert.deepEqual(await claimRefresh(kv,true,now+2000),{run:true,manual:true});
  const current=await requestRefresh(kv,now+3000);
  assert.match(current,/сохранён до следующей разрешённой проверки/);
  assert.doesNotMatch(current,/Сейчас в сохранённом архиве/);
  assert.deepEqual(await claimRefresh(kv,true,now+4000),{run:false,manual:false});
  assert.match(await requestRefresh(kv,now+5000),/уже поставлен/);
  assert.deepEqual(await claimRefresh(kv,true,now+2000+REFRESH_GAP),{run:true,manual:true});
  assert.deepEqual(await claimRefresh(kv,true,now+2001+REFRESH_GAP),{run:false,manual:false});
});
