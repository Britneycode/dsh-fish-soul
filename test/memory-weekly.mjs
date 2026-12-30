import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const home=mkdtempSync(join(tmpdir(),'fish-weekly-'));process.env.DSH_HOME=home;
const {openDatabase}=await import('../lib/db.js');
const {insertMemory}=await import('../lib/soul-memory.js');
const {WeeklyCompressor,weekStart}=await import('../lib/weekly.js');
const {bulkMemory,filterWhere}=await import('../lib/memory-bulk.js');
const {readFileSync}=await import('node:fs');
const {importMemories}=await import('../lib/importer.js');
const {handleSoulRoute}=await import('../lib/routes-soul.js');
const db=openDatabase();
try {
 const now=Date.parse('2026-11-16T02:00:00Z'), clock={now:()=>now}, start=weekStart(now);
 assert.equal(new Date(start).toISOString(),'2026-11-15T16:00:00.000Z');
 const add=(content,extra={})=>insertMemory(db,null,{ownerId:'user:a',channel:'private',channelId:'private:a',kind:'episode',content,...extra},start-1000);
 const a=add('私密源一',{private:true}), b=add('私密源二',{private:true}), c=add('公开源',{private:false});
 add('本周记录',{private:true}); db.prepare('UPDATE memory SET created_at=? WHERE id=(SELECT max(id) FROM memory)').run(start+1);
 add('临时约定不进入长期周记',{private:true,kind:'fact',expiresAt:now+1000});
 let calls=0, prompts=[], config={};
 const worker={enqueueRealtime(){}};
 const svc=new WeeklyCompressor({db,clock,worker,getConfig:()=>config,callLlm:async p=>{calls++;prompts.push(p);return '本周发生了一些事情';}});
 assert.equal(svc.state().enabled,false);assert.equal(svc.state().pending,3);
 const r=await svc.runOne();assert.equal(r.ok,true);assert.equal(r.count,2);
 const summary=db.prepare('SELECT * FROM memory WHERE id=?').get(r.id);
 const weeklyFilter=filterWhere({source:'weekly'});
 assert.equal(db.prepare(`SELECT COUNT(*) n FROM memory WHERE ${weeklyFilter.sql}`).get(...weeklyFilter.params).n,1,'周记来源筛选只返回周记');
 assert.match(readFileSync(new URL('../lib/client.soul.js',import.meta.url),'utf8'), /\[\"weekly\", \"周记\"\]/, '记忆内容有周记筛选');
 assert.equal(summary.kind,'weekly');assert.equal(summary.visibility,'private');assert(!prompts[0].includes('公开源'));
 assert.equal(db.prepare('SELECT COUNT(*) n FROM weekly_source WHERE summary_id=?').get(r.id).n,2);
 assert.equal(db.prepare("SELECT COUNT(*) n FROM memory WHERE id IN (?,?) AND status='active'").get(a,b).n,2);
 const second=await svc.runOne();assert.equal(second.count,1);assert.equal(db.prepare('SELECT visibility FROM memory WHERE id=?').get(second.id).visibility,'normal');assert.equal((await svc.runOne()).empty,true);
 // Related source changed after summary: mark derived content stale and remove vector.
 db.prepare("INSERT INTO vec(memory_id,model_id,dim,generation_id,blob) VALUES(?, 'test',1,1,x'00')").run(r.id);
 db.prepare("UPDATE memory SET visibility='normal',updated_at=? WHERE id=?").run(now,a);
 assert.equal(db.prepare('SELECT status FROM memory WHERE id=?').get(r.id).status,'outdated');
 assert.equal(db.prepare('SELECT COUNT(*) n FROM vec WHERE memory_id=?').get(r.id).n,0);
 assert.throws(()=>db.prepare("UPDATE memory SET status='active',valid_to=NULL WHERE id=?").run(r.id));
 assert.equal(bulkMemory({db,clock,worker,ids:[r.id],action:'restore'}).changed,0);
 assert.equal((await svc.runOne()).empty,true,'用户删除或源变更后不能自动重建旧摘要');
 assert.equal(bulkMemory({db,clock,worker,ids:[second.id],action:'visibility',value:'private'}).changed,0);
 assert.throws(()=>db.prepare("UPDATE memory SET visibility='private' WHERE id=?").run(second.id));
 const imported=importMemories({db,clock,worker,items:[{ownerId:'user:imported',content:'导入私密',kind:'fact',visibility:'private',about:'user:b'},{ownerId:'user:imported',content:'无来源周记',kind:'weekly'}]});
 assert.equal(imported.inserted,1);assert.equal(imported.skipped,1);const im=db.prepare("SELECT visibility,about FROM memory WHERE content='导入私密'").get();assert.equal(im.visibility,'private');assert.equal(im.about,'user:b');
 const d=add('生成时发生变化');let finish;
 const race=new WeeklyCompressor({db,clock,worker,getConfig:()=>config,callLlm:()=>new Promise(resolve=>{finish=resolve})});
 const running=race.runOne(); assert.equal((await race.runOne()).ok,false);
 db.prepare("UPDATE memory SET content='更改后' WHERE id=?").run(d);finish('旧摘要');
 assert.equal((await running).ok,false);assert.equal(db.prepare('SELECT COUNT(*) n FROM weekly_source WHERE source_id=?').get(d).n,0);
 let blockedCalls=0;const blocked=new WeeklyCompressor({db,clock,worker,getConfig:()=>config,beforeRun:async()=>({ok:false}),callLlm:async()=>{blockedCalls++;return '不应调用'}});assert.equal((await blocked.runOne()).ok,false);assert.equal(blockedCalls,0);
 const failed=new WeeklyCompressor({db,clock,worker,getConfig:()=>config,callLlm:async()=>null});assert.equal((await failed.runOne()).ok,false);assert.equal(db.prepare('SELECT status FROM memory WHERE id=?').get(d).status,'active');
 let sent; const deps={db,clock,worker,weekly:svc,getConfig:()=>({memory:config}),saveConfig:p=>{config={...config,...p.memory}}};
 const route=async(method,path,body={},same=true)=>{sent=null;await handleSoulRoute({method,path,url:new URL('http://localhost'+path),req:{},res:{},send:(status,obj)=>sent={status,...obj},readBody:async()=>JSON.stringify(body),sameOrigin:()=>same,deps});return sent};
 assert.equal((await route('POST','/memory/weekly/config',{enabled:true},false)).status,403);
 assert.equal((await route('POST','/memory/weekly/config',{enabled:'true'})).ok,false);
 assert.equal((await route('POST','/memory/weekly/config',{enabled:true})).enabled,true);
 assert.equal((await route('GET',`/memory/weekly/sources?summaryId=${r.id}`.split('?')[0])).ok,false); // URL parameter handled below
 const sources=await handleSoulRoute({method:'GET',path:'/memory/weekly/sources',url:new URL(`http://localhost/memory/weekly/sources?summaryId=${r.id}`),req:{},res:{},send:(status,obj)=>sent={status,...obj},readBody:async()=>'',sameOrigin:()=>true,deps});
 assert(sources);assert.equal(sent.sources.length,2);
 assert.equal((await route('POST','/inspector/memory-edit',{id:second.id,content:'改'})).ok,false);
 // 搬来源记忆的 owner 不该把周记标废（#126）：owner 变了 ≠ 来源内容变了，周记照样有效
 const src2=add('只搬主人的来源');
 const w2=Number(db.prepare(`INSERT INTO memory (character_id,owner_id,channel,channel_id,kind,content,keywords,importance,emotion,source_session,created_at,updated_at,status)
   VALUES ('feiyu','user:a','private','private:a','weekly','第二篇周记','',2,0,'weekly',?,?,'active')`).run(now,now).lastInsertRowid);
 db.prepare('INSERT INTO weekly_source (summary_id,source_id) VALUES (?,?)').run(w2,src2);
 db.prepare("INSERT INTO vec(memory_id,model_id,dim,generation_id,blob) VALUES(?, 'test',1,1,x'00')").run(w2);
 db.prepare("UPDATE memory SET owner_id='user:z' WHERE id=?").run(src2);
 assert.equal(db.prepare('SELECT status FROM memory WHERE id=?').get(w2).status,'active','搬主人不该把周记标废');
 assert.equal(db.prepare('SELECT COUNT(*) n FROM vec WHERE memory_id=?').get(w2).n,1,'周记的向量不该被删');
 {
  const { mock } = await import('node:test');
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
   let ticks = 0;
   const timed = new WeeklyCompressor({ db, clock, worker, getConfig: () => ({ weeklyAuto: true }), callLlm: async () => '本周发生了一些事情' });
   timed.runOne = async () => { ticks++; return { ok: true, empty: true }; };
   timed.start(30 * 60_000);
   const firstInitial = timed.initial, firstTimer = timed.timer;
   timed.start(30 * 60_000);
   assert.ok(timed.initial && timed.timer, '二次 start 后仍应有定时器');
   assert.notEqual(timed.initial, firstInitial, '二次 start 应换掉旧 initial');
   assert.notEqual(timed.timer, firstTimer, '二次 start 应换掉旧 timer');
   mock.timers.tick(60000);
   await Promise.resolve();
   await Promise.resolve();
   assert.equal(ticks, 1, '二次 start 不能让 initial 定时器打两次');
   timed.stop();
   assert.equal(timed.initial, null, 'stop 后 initial 必须为 null');
   assert.equal(timed.timer, null, 'stop 后 timer 必须为 null');
  } finally { mock.timers.reset(); }
 }
 {
  let rejectLlm;
  const pending = new WeeklyCompressor({
   db, clock, worker, getConfig: () => config,
   callLlm: (_p, opts = {}) => new Promise((_resolve, reject) => {
    rejectLlm = reject;
    opts.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
   })
  });
  add('停止时仍待压缩的来源', { private: true });
  const running = pending.runOne();
  const started = Date.now();
  while (typeof rejectLlm !== 'function') {
   if (Date.now() - started > 2000) throw new Error('callLlm 未进入等待');
   await new Promise((r) => setTimeout(r, 5));
  }
  pending.stop();
  const stopped = await running;
  assert.equal(stopped.ok, false);
  assert.equal(stopped.error, '周记已停止');
  assert.equal(pending.failStreak, 0, '干净 stop 不能增加 failStreak');
  assert.equal(pending.retryAfter, 0, '干净 stop 不能设置 retryAfter');
 }
 console.log('✓ 周记分周分隐私范围、保留原文和来源、失效保护、并发及失败安全、路由权限');
} finally {db.close();rmSync(home,{recursive:true,force:true});}
