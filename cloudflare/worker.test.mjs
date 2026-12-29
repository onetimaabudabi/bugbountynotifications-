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
  assert.match(await requestRefresh(kv,now+5000),/Недавно уже была проверка/);
  assert.deepEqual(await claimRefresh(kv,false,now+5000),{run:false,manual:false});
  assert.match(await requestRefresh(kv,now+REFRESH_GAP+3000),/Запрос принят/);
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
