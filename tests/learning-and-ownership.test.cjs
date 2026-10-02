'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const L=require('../tools/learning-reference.cjs');
const {studyDay}=require('../tools/reference.cjs');
const read=name=>JSON.parse(fs.readFileSync(path.join(__dirname,'../fixtures',name),'utf8'));
const semantic=read('semantics.json');
const at='2026-10-02T00:00:00.000Z';
const event=(i,patch={})=>({entityId:'e'+i,data:{...structuredClone(semantic.practice),attemptId:'a'+i,questionId:'q'+i,
  mode:'recall',signal:'answer',correct:true,assisted:false,occurredAt:at,initialDueAt:at,studyDay:'2026-10-02',deviceSeq:String(i+1),logicalClock:String(i+1),...patch}});
for (const c of read('learning-rule-v2-vectors.json').cases) test('共享业务向量：'+c.name,()=>{
  const events=c.events.map((e,i)=>event(i,{attemptId:e.attempt_id,mode:e.mode,signal:e.signal,correct:e.correct,assisted:e.assisted,
    occurredAt:new Date(e.created_at).toISOString(),studyDay:studyDay(e.created_at,e.zone),timeZone:e.zone}));
  const retracted=c.events.flatMap((e,i)=>e.undone_at?['e'+i]:[]);
  const actual=L.project(events,c.asOf,{retracted});
  const mapping={graduated_at:'graduatedAt',graduated_day:'graduatedDay',review_eligible_at:'reviewEligibleAt',first_recall_due_at:'firstRecallDueAt',
    mastery_cycle_at:'masteryCycleAt',next_decay_at:'nextDecayAt',needs_reinforcement:'needsReinforcement',unfamiliar_word:'unfamiliarWord',last_effective:'lastEffective',last_delta:'lastDelta'};
  for (const [key,value] of Object.entries(c.expected)) {
    const got=actual[mapping[key]||key];
    if (typeof value==='string' && /T.*Z$/.test(value)) assert.equal(Date.parse(got),Date.parse(value),key);
    else assert.deepEqual(got,value,key);
  }
});
test('乱序和重复投递在同一 asOf 收敛，超过安全整数的顺序不丢精度',()=>{
  const events=[event(0,{logicalClock:'9007199254740993'}),event(1,{logicalClock:'9007199254740992'})];
  const a=L.project(events,at), b=L.project([...events].reverse().concat(events),at);
  assert.deepEqual(a,b);assert.equal(a.timeline[0].eventId,'e1');assert.equal(a.score,14);
});
test('同 ID 不同事实、同设备序号复用、同题换词均拒绝',()=>{
  const a=event(0);
  assert.throws(()=>L.ordered([a,{...a,data:{...a.data,correct:false}}]),/EVENT_ID_REUSED/);
  assert.throws(()=>L.ordered([a,event(1,{deviceSeq:'1'})]),/DEVICE_SEQUENCE_REUSED/);
  assert.throws(()=>L.ordered([a,event(1,{attemptId:'a0',mode:'copy'})]),/ATTEMPT_BINDING_MISMATCH/);
});
test('接管前后写入设备变化，同一个冻结 attempt 仍只结算一次',()=>{
  const a=event(0),b=event(1,{attemptId:'a0',origin:{deviceId:'99999999-9999-4999-8999-999999999999',clientKind:'desktop'}});
  assert.equal(L.project([a,b],at).score,12);
});
test('逻辑因果与墙钟相反时有效时间不倒退，原事件不改写',()=>{
  const a=event(0,{occurredAt:'2026-10-02T02:00:00.000Z'}),b=event(1,{occurredAt:'2026-10-02T01:00:00.000Z'});
  const result=L.project([a,b],'2026-10-02T03:00:00.000Z');
  assert.equal(result.timeline[1].effectiveAt,a.data.occurredAt);assert.equal(b.data.occurredAt,'2026-10-02T01:00:00.000Z');
});
test('DST 与非整小时时区的毕业次日不使用固定加24小时',()=>{
  assert.equal(L.nextDay('2026-03-08T06:30:00Z','America/New_York'),'2026-03-09T04:00:00.000Z');
  assert.equal(L.nextDay(at,'Asia/Kathmandu'),'2026-10-02T18:15:00.000Z');
});
// 调度替身只验证是否、何时调用；数值精度由独立 FSRS golden 验证，不能混称。
const scheduler=(memory,rating,time)=>({lastReviewAt:time,dueAt:new Date(Date.parse(time)+86400000).toISOString(),rating});
test('提前正确仅积分，提前独立错误仍安排 Again',()=>{
  const seed={lastReviewAt:at,dueAt:'2026-10-03T00:00:00.000Z'};
  const p=L.project([event(0),event(1,{correct:false})],at,{seed,scheduler});
  assert.equal(p.score,11);assert.deepEqual(p.scheduling.map(x=>x.rating),['again']);
});
test('临摹可以毕业但不制造 FSRS，保留首次回忆兜底',()=>{
  const p=L.project(Array.from({length:10},(_,i)=>event(i,{mode:'copy'})),at,{scheduler});
  assert.equal(p.score,20);assert.equal(p.memory,null);assert.equal(p.scheduling.length,0);assert.equal(p.firstRecallDueAt,'2026-10-02T16:00:00.000Z');
});
test('早于 FSRS 到期的独立正确不能消耗复习额度',()=>{
  const events=Array.from({length:5},(_,i)=>event(i));
  events.push(event(5,{occurredAt:'2026-10-02T17:00:00.000Z',studyDay:'2026-10-03'}));
  const p=L.project(events,'2026-10-02T18:00:00.000Z',{seed:{lastReviewAt:at,dueAt:'2026-10-05T00:00:00.000Z'},scheduler});
  assert.deepEqual(p.newDays,['2026-10-02']);assert.deepEqual(p.reviewDays,[]);
});
test('两设备到期成功按词与日去重，当天毕业不双计',()=>{
  const events=Array.from({length:5},(_,i)=>event(i,{mode:'copy'}));
  for(let i=5;i<10;i++)events.push(event(i,{mode:'copy'}));
  events.push(event(10,{occurredAt:'2026-10-03T00:00:00.000Z',studyDay:'2026-10-03'}));
  events.push(event(11,{occurredAt:'2026-10-03T00:00:00.000Z',studyDay:'2026-10-03'}));
  const p=L.project(events,'2026-10-03T01:00:00.000Z',{scheduler});
  assert.deepEqual(p.newDays,['2026-10-02']);assert.deepEqual(p.reviewDays,['2026-10-03']);
});
test('撤销满分事件重建周期，重复撤销只生效一次',()=>{
  const events=Array.from({length:10},(_,i)=>event(i));
  const p=L.project(events,at,{retracted:['e9','e9']});
  assert.equal(p.score,28);assert.equal(p.masteryCycleAt,null);
});
test('未来事件不计入当前投影，未知 profile 不冒算',()=>{
  assert.equal(L.project([event(0,{occurredAt:'2026-10-04T00:00:00.000Z'})],at).score,10);
  assert.throws(()=>L.project([event(0,{ruleVersion:'future'})],at),/UNSUPPORTED_PROFILE/);
});
test('网页 手动 剪贴板使用各自来源与收藏意图',()=>{
  L.validSource({kind:'web',url:'https://example.invalid'},'collect');
  L.validSource({kind:'manual',url:null},'collect');L.validSource({kind:'clipboard',url:null},'context-only');
  assert.throws(()=>L.validSource({kind:'clipboard',url:'https://example.invalid'},'collect'),/INVALID_SOURCE/);
  assert.throws(()=>L.validSource({kind:'web',url:'file:///private'},'collect'),/INVALID_SOURCE/);
});
test('旧 Provider 迟到响应只能进恢复日志，不能写新独立库',()=>{
  const r=new L.OwnerRouter();r.switch('desktop');const request=r.send('m1',{answer:'apple'});r.switch('independent');
  assert.deepEqual(r.receive(request,{score:20}),{applied:false,recoveryOwner:'desktop'});assert.equal(r.business.length,0);assert.equal(r.cloudPaused,true);
});
test('通道断开仍归桌面，不能默默改为独立写入',()=>{
  const r=new L.OwnerRouter();r.switch('desktop');r.disconnect();assert.equal(r.owner,'reconnecting');
  assert.throws(()=>r.send('m2',{}),/OWNER_NOT_WRITABLE/);
});
test('反向调用隔离旧连接 工作区及页面代次',()=>{
  const grant={connectionId:'c1',id:'g1',token:'secret',workspace:{workspaceId:'w1',generation:'v1'},capabilities:['browser.highlight/1'],expiresAt:'2026-10-02T00:10:00.000Z'};
  const request={method:'browser.highlight',connectionId:'c1',grantId:'g1',grantToken:'secret',workspace:grant.workspace,deadlineAt:'2026-10-02T00:00:15.000Z',params:{pageHandle:'p1',documentRevision:'d1'}};
  L.hostGuard(request,grant,{handle:'p1',revision:'d1'},at);
  assert.throws(()=>L.hostGuard({...request,connectionId:'c0'},grant,null,at),/STALE_GRANT/);
  assert.throws(()=>L.hostGuard({...request,workspace:{workspaceId:'w2',generation:'v1'}},grant,null,at),/STALE_GRANT/);
  assert.throws(()=>L.hostGuard(request,grant,{handle:'p1',revision:'d2'},at),/PAGE_STALE/);
  assert.throws(()=>L.hostGuard(request,{...grant,capabilities:[]},null,at),/CAPABILITY_UNAVAILABLE/);
  assert.throws(()=>L.hostGuard(request,grant,null,'2026-10-02T00:00:20.000Z'),/DEADLINE_EXCEEDED/);
  assert.throws(()=>L.hostGuard(request,grant,null,'2026-10-02T00:11:00.000Z'),/STALE_GRANT/);
});
