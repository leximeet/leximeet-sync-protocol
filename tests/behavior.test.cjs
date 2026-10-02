'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const R = require('../tools/reference.cjs');
// 参考测试只描述边界行为；符号 ID 用于让事务场景易读。真实消息还必须先通过 JSON Schema。
const actor = {account:'account-a',workspace:'workspace-a',generation:'generation-1',device:'device-a'};
const mutation = (id,entityId,operation='create',baseRevision='0',data={name:'默认组',color:'#000000'}) =>
  ({mutationId:id,entityType:'tag',entityId,operation,baseRevision,...(['create','patch','append'].includes(operation) ? {data} : {})});
const key = id => 'tag/'+id;
const fail = code => error => error.code === code;

test('公共词身份取 entryId，不因归一化查词折叠大小写身份', () => {
  const a={kind:'dictionary',entryId:'id-A',release:'0.0.3'};
  const b={kind:'dictionary',entryId:'id-a',release:'0.0.3'};
  assert.notEqual(R.wordKey(a),R.wordKey(b));
  assert.equal(R.wordKey({...a,release:'0.0.4'}),R.wordKey(a));
});
test('自定义词不因 headword 相同而自动成为同一词', () => {
  assert.notEqual(R.wordKey({kind:'custom',customId:'1',headword:'example'}),R.wordKey({kind:'custom',customId:'2',headword:'example'}));
});
test('旧调度历史：完成规则来自事实当时的 policy，again 从不完成', () => {
  assert.equal(R.completion('normal','hard'),false);
  assert.equal(R.completion('lenient','hard'),true);
  assert.equal(R.completion('strict','good'),false);
  assert.equal(R.completion('strict','easy'),true);
  for (const policy of ['normal','lenient','strict']) assert.equal(R.completion(policy,'again'),false);
});
test('发生时间和事实时区决定原学习日，不使用导入时 now', () => {
  const at='2026-09-30T16:30:00.000Z';
  assert.equal(R.studyDay(at,'Asia/Shanghai'),'2026-10-01');
  assert.equal(R.studyDay(at,'UTC'),'2026-09-30');
  assert.throws(() => R.studyDay(at,'CST'),fail('INVALID_TIME_ZONE'));
});
test('遇词范围按 UTF-16 定位且拒绝拆 emoji 代理对', () => {
  R.validateRanges('😀 word', [{start:3,end:7}], 'word');
  assert.throws(() => R.validateRanges('😀 word',[{start:1,end:2}],'\ude00'),fail('INVALID_OCCURRENCE_RANGE'));
  assert.throws(() => R.validateRanges('word',[{start:0,end:5}],'word'),fail('INVALID_OCCURRENCE_RANGE'));
});
test('JCS 摘要独立于对象字段顺序，拒绝无效 Unicode 与非有限数值', () => {
  assert.equal(R.canonical({z:1,a:['中',true]}),'{"a":["中",true],"z":1}');
  assert.equal(R.hash({b:2,a:1}),R.hash({a:1,b:2}));
  assert.notEqual(R.hash([1,2]),R.hash([2,1]));
  assert.throws(() => R.canonical('\ud800'),fail('INVALID_UNICODE'));
  assert.throws(() => R.canonical(NaN),fail('INVALID_NUMBER'));
});
test('旧调度历史：同次评价按日和词去重，撤销后从有效事实重新统计', () => {
  const word={kind:'dictionary',entryId:'word-a',release:'0.0.3'};
  const make=(id,day) => ({entityType:'review',entityId:id,data:{word,studyDay:day,completed:true,occurredAt:'2026-10-01T00:00:00.000Z'}});
  const records=[make('a','2026-10-01'),make('b','2026-10-01'),make('c','2026-10-02')];
  assert.equal(R.completionCount(records),2);
  records.push({entityType:'retraction',entityId:'undo-c',data:{targetType:'review',targetId:'c'}});
  assert.equal(R.completionCount(records),1);
});
test('相同毫秒的事实以 eventId 决定重放顺序，撤销保留原始时间', () => {
  const records=['b','a'].map(id => ({entityType:'review',entityId:id,data:{occurredAt:'2026-10-01T00:00:00.000Z'}}));
  assert.deepEqual(R.activeReviews(records).map(x=>x.entityId),['a','b']);
  records.push({entityType:'retraction',entityId:'undo-a',data:{targetType:'review',targetId:'a'}});
  assert.equal(R.activeReviews(records)[0].data.occurredAt,'2026-10-01T00:00:00.000Z');
});
test('旧调度历史：同词同日 new/review 合流，不重复消耗两个完成名额', () => {
  const make=(id,word,kind) => ({entityType:'review',entityId:id,data:{word:{kind:'dictionary',entryId:word},kind,studyDay:'2026-10-01',completed:true,occurredAt:'2026-10-01T00:00:00.000Z'}});
  const records=[make('a','one','new'),make('b','one','review'),make('c','two','review')];
  assert.deepEqual(R.completionSummary(records),{completed:2,new:1,review:1});
});
test('ACK 丢失后重试同 mutation 返回原版本，不增加日志', () => {
  const store=new R.Store(), command=mutation('m1','x');
  const first=store.commit(actor,command), retried=store.commit(actor,command);
  assert.equal(first.status,'applied'); assert.equal(retried.status,'duplicate');
  assert.equal(retried.entity.revision,'1'); assert.equal(retried.commitSeq,'1');
  assert.equal(store.head,'1'); assert.equal(store.log.length,1);
});
test('复用 mutationId 携带不同内容被拒绝且不覆盖原回执', () => {
  const store=new R.Store(), command=mutation('m1','x');
  store.commit(actor,command);
  const invalid=store.commit(actor,{...command,data:{name:'另一个名字'}});
  assert.equal(invalid.error.code,'IDEMPOTENCY_KEY_REUSED');
  assert.equal(store.commit(actor,command).status,'duplicate');
  assert.equal(store.records[key('x')].data.name,'默认组');
});
test('鉴权和世代校验先于历史回执查询', () => {
  const store=new R.Store(), command=mutation('m1','x'); store.commit(actor,command);
  assert.throws(() => store.commit({...actor,account:'account-b'},command),fail('FORBIDDEN'));
  assert.throws(() => store.commit({...actor,generation:'old'},command),fail('GENERATION_MISMATCH'));
});
test('不同设备的相同 mutationId 属于不同幂等空间', () => {
  const store=new R.Store(); store.commit(actor,mutation('m1','x'));
  assert.equal(store.commit({...actor,device:'device-b'},mutation('m1','y')).status,'applied');
  assert.equal(store.head,'2');
});
test('两设备基于同一 revision 修改，第二个明确冲突而非按设备时间覆盖', () => {
  const store=new R.Store(); store.commit(actor,mutation('seed','x'));
  store.commit(actor,mutation('a','x','patch','1',{name:'先提交'}));
  const conflict=store.commit({...actor,device:'device-b'},mutation('b','x','patch','1',{name:'设备时钟更晚'}));
  assert.equal(conflict.status,'conflict'); assert.equal(conflict.error.code,'REVISION_CONFLICT');
  assert.equal(store.records[key('x')].data.name,'先提交'); assert.equal(store.head,'2');
});
test('冲突回执是终态，基线后来变化也不重新执行旧意图', () => {
  const store=new R.Store(); store.commit(actor,mutation('seed','x'));
  const stale=mutation('stale','x','patch','0',{name:'旧意图'});
  assert.equal(store.commit(actor,stale).status,'conflict');
  store.commit(actor,mutation('later','x','patch','1',{name:'当前'}));
  assert.equal(store.commit(actor,stale).status,'conflict'); assert.equal(store.records[key('x')].data.name,'当前');
});
test('业务记录、回执和变更日志在事务失败时全部不提交', () => {
  const store=new R.Store();
  assert.throws(() => store.commit(actor,mutation('m1','x'),true),fail('SIMULATED_TRANSACTION_ABORT'));
  assert.equal(store.head,'0'); assert.deepEqual(store.records,{}); assert.deepEqual(store.receipts,{}); assert.deepEqual(store.log,[]);
  assert.equal(store.commit(actor,mutation('m1','x')).status,'applied');
});
test('部分批次失败不会回滚前项，也不会把失败项当成功', () => {
  const store=new R.Store();
  const receipts=[mutation('create','x'),mutation('stale','x','patch','0',{name:'冲突'})].map(m=>store.commit(actor,m));
  assert.deepEqual(receipts.map(x=>x.status),['applied','conflict']); assert.equal(store.head,'1');
});
test('晚开始提交的事务不会因提前分配序号而漏读', () => {
  const store=new R.Store();
  const earlyPrepared=store.prepare(actor,mutation('a','a'));
  const laterPrepared=store.prepare(actor,mutation('b','b'));
  assert.equal(laterPrepared().commitSeq,'1'); assert.equal(earlyPrepared().commitSeq,'2');
  assert.deepEqual(store.log.map(x=>x.record.entityId),['b','a']);
});
test('snapshot 捕获固定水位，不混入随后提交的记录', () => {
  const store=new R.Store(); store.commit(actor,mutation('a','a')); const snapshot=store.snapshot();
  store.commit(actor,mutation('b','b'));
  assert.equal(snapshot.head,'1'); assert.equal(Object.keys(snapshot.records).length,1);
  assert.equal(store.head,'2'); assert.equal(store.log.filter(x=>BigInt(x.seq)>BigInt(snapshot.head)).length,1);
});
test('回收墓碑阻止旧更新和 create，恢复必须明确且核对版本', () => {
  const store=new R.Store(); store.commit(actor,mutation('create','x'));
  store.commit(actor,mutation('delete','x','delete','1'));
  assert.equal(store.commit(actor,mutation('patch','x','patch','2',{name:'复活'})).error.code,'ENTITY_DELETED');
  assert.equal(store.commit(actor,mutation('recreate','x')).error.code,'ENTITY_DELETED');
  assert.equal(store.commit(actor,mutation('restore','x','restore','2')).status,'applied');
  assert.equal(store.records[key('x')].deletedAt,null);
});
test('唯一计划不能通过通用删除动作消失', () => {
  const store=new R.Store();
  const receipt=store.commit(actor,{mutationId:'delete-plan',entityType:'studyPlan',entityId:'workspace-a',operation:'delete',baseRevision:'1'});
  assert.equal(receipt.status,'rejected'); assert.equal(receipt.error.code,'PLAN_DELETE_FORBIDDEN'); assert.equal(store.head,'0');
});
test('事实 eventId 去重跨 mutationId，改变评级不能覆写旧事实', () => {
  const store=new R.Store(); const m={mutationId:'one',entityType:'review',entityId:'event',operation:'append',baseRevision:'0',data:{rating:'good'}};
  store.commit(actor,m);
  assert.equal(store.commit(actor,{...m,mutationId:'two'}).status,'duplicate');
  assert.equal(store.commit(actor,{...m,mutationId:'three',data:{rating:'easy'}}).error.code,'EVENT_ID_REUSED');
  assert.equal(store.head,'1');
});
test('pull 页面与 cursor 原子安装，崩溃后整页可重试', () => {
  const state={shadow:{},outbox:[],cursor:'old'};
  const page={changes:[{record:{entityType:'tag',entityId:'a',data:{name:'A'}}},{record:{entityType:'tag',entityId:'b',data:{name:'B'}}}],nextCursor:'new'};
  assert.throws(() => R.applyPage(state,page,1),fail('SIMULATED_PAGE_ABORT'));
  assert.deepEqual(state,{shadow:{},outbox:[],cursor:'old'});
  R.applyPage(state,page); R.applyPage(state,page);
  assert.equal(state.cursor,'new'); assert.equal(Object.keys(state.shadow).length,2);
});
test('未知实体不能跳过后推进 cursor', () => {
  const state={shadow:{},outbox:[],cursor:'old'};
  assert.throws(() => R.applyPage(state,{changes:[{record:{entityType:'future',entityId:'x'}}],nextCursor:'new'}),fail('UNKNOWN_ENTITY_TYPE'));
  assert.equal(state.cursor,'old'); assert.deepEqual(state.shadow,{});
});
test('pull 保留本地待提交字段并保留未知响应字段', () => {
  const state={shadow:{},outbox:[mutation('local','x','patch','1',{name:'本地正在改'})],cursor:'old'};
  R.applyPage(state,{changes:[{record:{entityType:'tag',entityId:'x',revision:'2',data:{name:'远端',color:'#ffffff',futureIcon:'book'}}}],nextCursor:'new'});
  assert.equal(R.effectiveData(state,key('x')).name,'本地正在改');
  assert.equal(R.effectiveData(state,key('x')).futureIcon,'book'); assert.equal(state.outbox.length,1);
});
test('接管页重试有界，变更同页内容和缺页提交都拒绝', () => {
  const attach=new R.Attachment('archive',2), records=[{entityType:'tag',entityId:'a'}];
  attach.append(0,records,R.hash(records)); attach.append(0,records,R.hash(records));
  const altered=[{entityType:'tag',entityId:'b'}];
  assert.throws(() => attach.append(0,altered,R.hash(altered)),fail('ATTACHMENT_PAGE_REUSED'));
  assert.throws(() => attach.preview('1',true),fail('ATTACHMENT_CONFLICT')); assert.equal(attach.state,'staging');
});
test('接管未解决冲突或目标 revision 变化不能切换写入者', () => {
  const attach=new R.Attachment('archive',1), records=[{entityType:'tag',entityId:'a'}]; attach.append(0,records,R.hash(records));
  assert.throws(() => attach.preview('1',false),fail('ATTACHMENT_CONFLICT'));
  const digest=attach.preview('1',true);
  assert.throws(() => attach.commit('2',digest),fail('ATTACHMENT_CONFLICT')); assert.equal(attach.state,'ready');
});
test('接管提交 ACK 丢失后查询或重试得到同一归档，不能取消已提交', () => {
  const attach=new R.Attachment('archive',1), records=[{entityType:'tag',entityId:'a'}]; attach.append(0,records,R.hash(records));
  const digest=attach.preview('1',true); assert.equal(attach.commit('1',digest),'archive');
  assert.equal(attach.state,'committed'); assert.equal(attach.commit('1',digest),'archive');
  assert.throws(() => attach.cancel(),fail('ALREADY_COMMITTED'));
});
test('脱离默认阻止未知操作，明确保留时不自动向新活动库重放', () => {
  assert.throws(() => R.detach(['unknown'],'require-empty'),fail('PENDING_OPERATIONS'));
  assert.deepEqual(R.detach(['unknown'],'retain-for-manual-recovery'),{retained:['unknown'],autoReplay:false});
});
test('旧调度历史：同一评价的 completed、学习日与算法 profile 都需要语义验证', () => {
  const fixture=JSON.parse(fs.readFileSync(path.join(__dirname,'../fixtures/semantics.json'),'utf8')).review;
  R.validateFact('review',fixture);
  assert.throws(() => R.validateFact('review',{...fixture,completed:false}),fail('INVALID_COMPLETION'));
  assert.throws(() => R.validateFact('review',{...fixture,studyDay:'2026-09-30'}),fail('INVALID_STUDY_DAY'));
  assert.throws(() => R.validateFact('review',{...fixture,algorithmProfileId:'unverified'}),fail('UNSUPPORTED_ALGORITHM'));
});
test('语境的文字范围与 URL 安全语义都验证', () => {
  const fixture=JSON.parse(fs.readFileSync(path.join(__dirname,'../fixtures/semantics.json'),'utf8')).encounter;
  R.validateFact('encounter',fixture);
  assert.throws(() => R.validateFact('encounter',{...fixture,source:{...fixture.source,url:'file:///private.txt'}}),fail('INVALID_SOURCE_URL'));
  assert.throws(() => R.validateFact('encounter',{...fixture,source:{...fixture.source,url:'https://user:password@example.invalid/'}}),fail('INVALID_SOURCE_URL'));
});
test('调度 golden 含四评级和固定独立参考轨迹，未把当前浏览器视为已验收', () => {
  const golden=JSON.parse(fs.readFileSync(path.join(__dirname,'../fixtures/fsrs-golden.json'),'utf8'));
  assert.equal(golden.vectors.find(x=>x.name==='initial-hard').events[0].expected.dueAt,'2022-11-29T12:35:30.000Z');
  assert.deepEqual(golden.vectors.find(x=>x.name==='due-interval-sequence').events.map(x=>x.intervalDays),[0,4,14,45,135,372,0,0,2,5,10,20,40]);
  const memo=golden.vectors.find(x=>x.name==='memo-same-time').events.at(-1).expected;
  assert(Math.abs(memo.stability-49.4472)<0.0001); assert(Math.abs(memo.difficulty-6.8271)<0.0001);
});
