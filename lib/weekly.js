/** Weekly derived memories: bounded, scope-preserving and non-destructive. */
import { insertMemory } from './soul-memory.js';
import { renderPrompt } from './prompts.js';
const DAY = 86400000, TZ = 8 * 3600000;
export const weekStart = (ms) => Math.floor((ms + TZ + 3 * DAY) / (7 * DAY)) * 7 * DAY - 3 * DAY - TZ;
const ELIGIBLE = `character_id='feiyu' AND status='active' AND valid_to IS NULL AND expires_at IS NULL AND kind IN ('fact','event','feeling','episode','diary') AND about IS NULL AND created_at < ? AND NOT EXISTS (SELECT 1 FROM weekly_source w WHERE w.source_id=memory.id)`;
const snapshot = (r) => JSON.stringify([r.id,r.content,r.status,r.valid_to,r.expires_at,r.visibility,r.owner_id,r.channel,r.channel_id,r.kind,r.about,r.created_at]);

export class WeeklyCompressor {
 constructor({ db, clock, worker, callLlm, getConfig, log = () => {}, beforeRun = null, personaName = () => '鱼' }) {
  Object.assign(this,{db,clock,worker,callLlm,getConfig,log,beforeRun,personaName}); this.running=false; this.last=null; this.stopped=false; this.failStreak=0; this.retryAfter=0; this.initial=null; this.timer=null;
 }
 state() {
  return {ok:true, enabled:this.getConfig()?.weeklyAuto===true, running:this.running,
   pending:Number(this.db.prepare(`SELECT COUNT(*) n FROM memory WHERE ${ELIGIBLE}`).get(weekStart(this.clock.now())).n), last:this.last};
 }
 start(interval=30*60_000) {
  this.stop();
  this.stopped=false;
  const tick=()=>{ if (!this.stopped && this.getConfig()?.weeklyAuto===true && this.clock.now()>=this.retryAfter) void this.runOne().catch((error) => this.log('warn', `[fish-soul] 周记生成失败：${String(error instanceof Error ? error.message : error)}`)); };
  this.initial=setTimeout(tick,60000); this.timer=setInterval(tick,interval); this.initial.unref?.(); this.timer.unref?.();
 }
 stop() { this.stopped=true; clearTimeout(this.initial); clearInterval(this.timer); this.initial=null; this.timer=null; this.controller?.abort(); }
 async runOne() {
  if(this.stopped) return {ok:false,error:'周记已停止'};
  if(this.running) return {ok:false,error:'周记正在生成'};
  this.running=true; this.controller=new AbortController();
  const markFail=()=>{ this.failStreak++; this.retryAfter=this.clock.now()+Math.min(24*3600_000,60*60_000*2**(this.failStreak-1)); };
  try {
   const cutoff=weekStart(this.clock.now());
   const first=this.db.prepare(`SELECT * FROM memory WHERE ${ELIGIBLE} ORDER BY created_at,id LIMIT 1`).get(cutoff);
   if(!first) return {ok:true,empty:true};
   if(this.beforeRun) { const backup=await this.beforeRun(); if(!backup?.ok) return {ok:false,error:'存档失败，未生成周记'}; if(this.stopped)return {ok:false,error:'周记已停止'}; }
   const start=weekStart(first.created_at);
   const rows=this.db.prepare(`SELECT * FROM memory WHERE ${ELIGIBLE} AND owner_id=? AND channel=? AND channel_id=? AND visibility=? AND created_at>=? AND created_at<? ORDER BY created_at,id LIMIT 20`).all(cutoff,first.owner_id,first.channel,first.channel_id,first.visibility,start,start+7*DAY);
   const fmtDate=(ms)=>{const t=new Date(ms+TZ);return `${t.getFullYear()}-${String(t.getMonth()+1).padStart(2,'0')}-${String(t.getDate()).padStart(2,'0')}`};
   const prior=this.db.prepare(`SELECT content FROM memory WHERE character_id='feiyu' AND kind='weekly' AND status='active' AND valid_to IS NULL AND owner_id=? AND channel=? AND channel_id=? AND visibility=? ORDER BY created_at DESC LIMIT 2`).all(first.owner_id,first.channel,first.channel_id,first.visibility).map(x=>`- ${x.content.replace(/\s+/g,' ').slice(0,200)}`);
   const scope=`${first.channel==='private'?'私聊':first.channel==='group'?'群':'会话'} ${first.channel_id}`;
   const priorBlock=prior.length?`\n历史周记回顾（只用于理解上下文和识别变化，不要复制其中的内容）：\n${prior.join('\n')}\n`:'';
   const rowsText=rows.map(x=>`- ${fmtDate(x.created_at)} ${x.content.replace(/\s+/g,' ').slice(0,500)}`).join('\n');
   const prompt=renderPrompt('weekly',{
    name:this.personaName?.()??'鱼',
    scope,
    range:`${fmtDate(start)} 至 ${fmtDate(start+6*DAY)}`,
    rows:rowsText,
    priorBlock
   },{log:(lvl,msg)=>this.log(lvl,msg)});
   const response=await this.callLlm(prompt,{maxTokens:1500,signal:this.controller.signal});
   if(this.stopped) return {ok:false,error:'周记已停止'};
   const text=typeof response==='string'?response.trim().slice(0,600):'';
   if(!text) { markFail(); return {ok:false,error:'模型没有返回周记，原记忆未改变'}; }
   this.db.exec('BEGIN IMMEDIATE'); let id;
   try {
    const get=this.db.prepare('SELECT * FROM memory WHERE id=?');
    const used=this.db.prepare('SELECT 1 FROM weekly_source WHERE source_id=?');
    if(rows.some(r=>{const x=get.get(r.id); return !x || snapshot(x)!==snapshot(r) || used.get(r.id)})) { this.db.exec('ROLLBACK'); return {ok:false,error:'原记忆已变化，请重试'}; }
    const now=this.clock.now();
    id=insertMemory(this.db,null,{ownerId:first.owner_id,channel:first.channel,channelId:first.channel_id,kind:'weekly',content:text,importance:2,private:first.visibility==='private',evidence:'周记，来源见记忆检视'},now);
    this.db.prepare("UPDATE memory SET source_session='weekly', created_at=? WHERE id=?").run(start+7*DAY-1,id);
    const link=this.db.prepare('INSERT INTO weekly_source(summary_id,source_id) VALUES (?,?)');
    for(const r of rows) link.run(id,r.id);
    this.db.exec('COMMIT');
   } catch(e) { this.db.exec('ROLLBACK'); throw e; }
   try { this.worker?.enqueueRealtime?.(id,text); } catch { this.log('warn','[fish-soul] 周记向量入队失败，稍后可重建索引'); }
   this.failStreak=0; this.retryAfter=0;
   this.last={id,count:rows.length,at:this.clock.now()}; return {ok:true,...this.last};
  } catch(e) {
   if (this.stopped) return {ok:false,error:'周记已停止'};
   markFail();
   this.log('warn','[fish-soul] 周记生成失败'); return {ok:false,error:'周记生成失败，原记忆未改变'};
  } finally {this.running=false; this.controller=null;}
 }
}
