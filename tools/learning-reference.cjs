'use strict';

// 合同参考模型：验证顺序、积分、首次反馈、到期门槛与切换隔离。不是生产排程器。
const { hash, studyDay } = require('./reference.cjs');
const DAY = 86400000;
const instant = value => new Date(value).toISOString();
const compare = (a,b) => a < b ? -1 : a > b ? 1 : 0;
function reject(code) { throw Object.assign(new Error(code), {code}); }
function nextDay(at, zone) {
  let low = Date.parse(at), high = low + 3 * DAY;
  const day = studyDay(at, zone);
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (studyDay(instant(mid), zone) === day) low = mid; else high = mid;
  }
  return instant(high);
}
function ordered(events) {
  const ids = new Map(), seqs = new Map(), attempts = new Map();
  for (const e of events) {
    if (ids.has(e.entityId) && hash(ids.get(e.entityId)) !== hash(e)) reject('EVENT_ID_REUSED');
    ids.set(e.entityId,e);
    const sequence = e.data.origin.deviceId + '/' + e.data.deviceSeq;
    if (seqs.has(sequence) && seqs.get(sequence) !== e.entityId) reject('DEVICE_SEQUENCE_REUSED');
    seqs.set(sequence,e.entityId);
    const binding = hash({word:e.data.word,mode:e.data.mode});
    if (attempts.has(e.data.attemptId) && attempts.get(e.data.attemptId) !== binding) reject('ATTEMPT_BINDING_MISMATCH');
    attempts.set(e.data.attemptId,binding);
  }
  return [...ids.values()].sort((a,b) => compare(BigInt(a.data.logicalClock),BigInt(b.data.logicalClock)) ||
    compare(a.data.origin.deviceId,b.data.origin.deviceId) || compare(BigInt(a.data.deviceSeq),BigInt(b.data.deviceSeq)) || compare(a.entityId,b.entityId));
}
function validatePractice(data) {
  if (data.ruleVersion !== 'leximeet.learning/2' || data.mergeProfileId !== 'leximeet.learning-sync/1') reject('UNSUPPORTED_PROFILE');
  if (data.algorithmProfileId !== 'leximeet.fsrs6/1') reject('UNSUPPORTED_PROFILE');
  if (BigInt(data.deviceSeq) < 1n || BigInt(data.logicalClock) < 1n) reject('INVALID_EVENT_ORDER');
  if (studyDay(data.occurredAt,data.timeZone) !== data.studyDay) reject('INVALID_STUDY_DAY');
  if (data.mode === 'word-list' ? !['familiar','unfamiliar','reveal'].includes(data.signal) : !['answer','reveal'].includes(data.signal)) reject('INVALID_SIGNAL');
  if (data.signal === 'familiar' && !data.correct || ['unfamiliar','reveal'].includes(data.signal) && data.correct) reject('INVALID_VERDICT');
}

/** 只接收一个词的完整 practice 集合；传入 scheduler 才验证 FSRS 调用和完成数。 */
function project(events, asOf, {retracted = [], scheduler = null, seed = null} = {}) {
  const all = ordered(events), removed = new Set(retracted), closed = new Set();
  let score=10, startedAt=null, graduatedAt=null, graduatedDay=null, reviewEligibleAt=null;
  let firstRecallDueAt=null, masteryCycleAt=null, decayed=0, previousEffective=-Infinity;
  let lastDelta=0,lastEffective=false, memory=seed, samples=0;
  const newDays=new Set(),reviewDays=new Set(),scheduling=[],timeline=[];
  const initialDueAt=all.map(e=>e.data.initialDueAt).sort()[0] || instant(asOf);
  const decay = time => {
    if (!masteryCycleAt) return;
    const count=Math.max(0,Math.floor((time-Date.parse(masteryCycleAt)-3*DAY)/(2*DAY)));
    const lost=Math.min(Math.max(0,count-decayed),Math.max(0,score-20));
    score-=lost;
    if (lost && score<=20) {reviewEligibleAt=instant(Date.parse(masteryCycleAt)+3*DAY+(decayed+lost)*2*DAY);masteryCycleAt=null;}
    decayed=count;
  };
  for (const e of all) {
    const d=e.data;
    if (removed.has(e.entityId) || Date.parse(d.occurredAt)>Date.parse(asOf)) continue;
    validatePractice(d);
    const ms=Math.max(Date.parse(d.occurredAt),previousEffective),at=instant(ms);
    previousEffective=ms;decay(ms);lastDelta=0;lastEffective=false;
    if (closed.has(d.attemptId)) continue;
    closed.add(d.attemptId);samples++;
    const day=studyDay(at,d.timeZone), correct=d.signal==='familiar' || d.signal==='answer' && d.correct;
    const independent=!d.assisted && d.mode!=='copy' && d.signal!=='reveal';
    const due=reviewEligibleAt && ms>=Math.max(Date.parse(reviewEligibleAt),Date.parse(memory?.dueAt || firstRecallDueAt));
    const completedReview=!!graduatedAt && !masteryCycleAt && graduatedDay!==day && due && correct && independent;
    startedAt ??= at;
    const delta=d.signal==='reveal' || !correct ? -1 : d.assisted ? 0 : ['recall','cloze'].includes(d.mode) ? 2 : 1;
    const before=score;score=Math.min(30,Math.max(0,score+delta));lastDelta=score-before;lastEffective=independent;
    if (!graduatedAt && score>=20) {graduatedAt=at;graduatedDay=day;reviewEligibleAt=nextDay(at,d.timeZone);firstRecallDueAt=reviewEligibleAt;newDays.add(day);}
    if (before<30 && score===30) {masteryCycleAt=at;decayed=0;}
    else if (masteryCycleAt && score<=20) {masteryCycleAt=null;reviewEligibleAt=at;}
    if (completedReview) reviewDays.add(day);
    if (independent && (!correct || !memory?.lastReviewAt || ms>=Date.parse(memory.dueAt))) {
      const step={eventId:e.entityId,rating:correct?'good':'again',effectiveAt:at};scheduling.push(step);
      if (scheduler) memory=scheduler(memory,step.rating,at,initialDueAt);
    }
    timeline.push({eventId:e.entityId,effectiveAt:at,score});
  }
  decay(Date.parse(asOf));
  for (const day of newDays) reviewDays.delete(day);
  const status=masteryCycleAt?'mastered':graduatedAt?'review':startedAt?'learning':'new';
  return {score,status,samples,startedAt,graduatedAt,graduatedDay,reviewEligibleAt,firstRecallDueAt,masteryCycleAt,
    nextDecayAt:masteryCycleAt?instant(Date.parse(masteryCycleAt)+3*DAY+(decayed+1)*2*DAY):null,
    needsReinforcement:score<10,unfamiliarWord:score===0,lastDelta,lastEffective,asOf:instant(asOf),
    newDays:[...newDays].sort(),reviewDays:[...reviewDays].sort(),memory,scheduling,timeline};
}

class OwnerRouter {
  constructor() {this.owner='independent';this.epoch=1;this.pending=new Map();this.business=[];this.cloudPaused=true;}
  send(id,payload) {
    if (this.owner==='preparing' || this.owner==='reconnecting') reject('OWNER_NOT_WRITABLE');
    const context={owner:this.owner,epoch:this.epoch,id,payload:structuredClone(payload)};
    this.pending.set(id,context);return context;
  }
  switch(owner) {this.owner=owner;this.epoch++;this.cloudPaused=true;}
  receive(context,result) {
    this.pending.delete(context.id);
    if (context.owner!==this.owner || context.epoch!==this.epoch) return {applied:false,recoveryOwner:context.owner};
    this.business.push(result);return {applied:true};
  }
  disconnect() {if (this.owner==='desktop') this.owner='reconnecting';}
}
function hostGuard(request, grant, page, now) {
  if (request.connectionId!==grant.connectionId || request.grantId!==grant.id || request.grantToken!==grant.token ||
      hash(request.workspace)!==hash(grant.workspace) || grant.revoked) reject('STALE_GRANT');
  if (Date.parse(grant.expiresAt)<=Date.parse(now)) reject('STALE_GRANT');
  if (Date.parse(request.deadlineAt)<=Date.parse(now)) reject('DEADLINE_EXCEEDED');
  const capability={'browser.getContext':'browser.context/1','browser.readSelection':'browser.selection/1',
    'browser.highlight':'browser.highlight/1','browser.openSource':'browser.open-source/1','browser.requestSidePanel':'browser.side-panel/1'}[request.method];
  if (capability && !grant.capabilities.includes(capability)) reject('CAPABILITY_UNAVAILABLE');
  if (request.params.documentRevision && (request.params.pageHandle!==page?.handle || request.params.documentRevision!==page?.revision)) reject('PAGE_STALE');
}
function validSource(source, collectionIntent) {
  if (source.kind==='web') {
    const url=new URL(source.url);
    if (!['https:','http:'].includes(url.protocol) || url.username || url.password || url.hash || collectionIntent!=='collect') reject('INVALID_SOURCE');
  } else if (!['manual','clipboard'].includes(source.kind) || source.url!==null || collectionIntent!==(source.kind==='clipboard'?'context-only':'collect')) reject('INVALID_SOURCE');
}
module.exports={ordered,nextDay,validatePractice,project,OwnerRouter,hostGuard,validSource};
