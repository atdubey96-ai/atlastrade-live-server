import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
test('history arriving during startup awaits the shared broker login and can retry a failed login',async()=>{
 const src=fs.readFileSync(new URL('./index.js',import.meta.url),'utf8');
 const block=src.slice(src.indexOf('let ensureLoginPromise = null;'),src.indexOf('// Login on startup.'));
 let finish,calls=0,connected=0;
 const ctx={aoToken:null,lastLoginAt:0,Date,Promise,symbolToToken:new Map(),connectWebSocket:()=>connected++,primeSnapshots:async()=>{},loginAngelOne:()=>{calls++;return new Promise(r=>finish=r);},tokenExpired:({hasToken})=>!hasToken,sessionStatus:{nextLoginAllowedAt:()=>0},wsConn:null,wsFeedToken:null,aoFeedToken:null};
 vm.createContext(ctx);vm.runInContext(block+'\nglobalThis.login=ensureLoggedIn;',ctx);
 const first=ctx.login(),second=ctx.login();assert.equal(first,second);assert.equal(calls,1);
 let done=false;second.then(()=>done=true);await Promise.resolve();assert.equal(done,false);
 finish(false);await first;
 const retry=ctx.login();assert.equal(calls,2);ctx.aoToken='test';finish(true);await retry;assert.equal(connected,1);
});

test('after failed logins the shared login waits out the back-off; a new feed token replaces the old socket',async()=>{
 const src=fs.readFileSync(new URL('./index.js',import.meta.url),'utf8');
 const block=src.slice(src.indexOf('let ensureLoginPromise = null;'),src.indexOf('// Login on startup.'));
 let calls=0,allowedAt=Infinity,terminated=0,connected=0;
 const ctx={aoToken:null,lastLoginAt:0,Date,Promise,symbolToToken:new Map(),primeSnapshots:async()=>{},clearInterval:()=>{},wsHeartbeatTimer:null,
  loginAngelOne:async()=>{calls++;ctx.aoToken='jwt2';ctx.aoFeedToken='feed2';return true;},tokenExpired:({hasToken})=>!hasToken,
  sessionStatus:{nextLoginAllowedAt:()=>allowedAt},wsConn:{terminate:()=>terminated++},wsFeedToken:'feed1',aoFeedToken:'feed1',connectWebSocket:()=>connected++};
 vm.createContext(ctx);vm.runInContext(block+'\nglobalThis.login=ensureLoggedIn;',ctx);
 assert.equal(await ctx.login(true),false);assert.equal(calls,0,'no login during back-off, even when forced');
 allowedAt=0;assert.equal(await ctx.login(true),true);assert.equal(calls,1);
 assert.equal(terminated,1,'socket made with the old feed token is closed');assert.equal(ctx.wsConn,null);assert.equal(connected,1);
 assert.equal(await ctx.login(),true);assert.equal(calls,1,'a valid token is not replaced');
});
test('index wiring: watchdog and socket closes go through the shared repair, stale socket events are ignored',()=>{
 const src=fs.readFileSync(new URL('./index.js',import.meta.url),'utf8');
 assert.equal(/aoToken = null;/.test(src.slice(src.indexOf('function connectWebSocket'))),false,'no code path drops the token to force a login');
 assert.match(src,/socket\.on\("close", \(code\) => \{\n    if \(wsConn !== socket\) return;/);
 assert.match(src,/await repairBrokerSession\(`feed silent/);
 assert.match(src,/setInterval\(\(\) => ensureLoggedIn\(\), 60 \* 1000\)/);
 assert.match(src,/session: sessionStatus\.snapshot\(\)/);
});
