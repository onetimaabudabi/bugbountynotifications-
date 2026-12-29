import test from "node:test";
import assert from "node:assert/strict";
import {parseRSS,matches,processSource} from "./worker.mjs";

const source={name:"Demo",keywords:["announc","launch"],required_topics:["bug bounty"],excluded:["roundup"]};
const item=(id,title)=>({id,title,link:"https://example.org/news/"+id});
const fakeKV=()=>{
  const map=new Map();
  return {get:async k=>map.has(k)?JSON.parse(map.get(k)):null,put:async(k,v)=>map.set(k,v)};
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
