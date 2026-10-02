'use strict';

// 内存参考模型用于解释和验证合同语义。不是可上线 Sync/Core 服务，也不替代数据库隔离验证。
const { createHash } = require('node:crypto');
const copy = value => structuredClone(value);
const editable = new Set(['word', 'notebook', 'tag', 'studyPlan']);
const knownTypes = new Set(['word','notebook','tag','studyPlan','encounter','review','practice','retraction']);
function fail(code) { const error = new Error(code); error.code = code; throw error; }
function validUnicode(value) {
  for (let i = 0; i < value.length; i++) {
    const n = value.charCodeAt(i);
    if (n >= 0xd800 && n <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) fail('INVALID_UNICODE');
    } else if (n >= 0xdc00 && n <= 0xdfff) fail('INVALID_UNICODE');
  }
}
function canonical(value) {
  if (typeof value === 'string') { validUnicode(value); return JSON.stringify(value); }
  if (typeof value === 'number' && !Number.isFinite(value)) fail('INVALID_NUMBER');
  if (value === null || ['number','boolean'].includes(typeof value)) return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(k => canonical(k) + ':' + canonical(value[k])).join(',') + '}';
  fail('INVALID_JSON_VALUE');
}
const hash = value => createHash('sha256').update(canonical(value), 'utf8').digest('hex');
function wordKey(word) {
  if (word.kind === 'dictionary') return 'dict:' + word.entryId;
  if (word.kind === 'custom') return 'custom:' + word.customId;
  fail('UNKNOWN_WORD_KIND');
}
// 以下 completion/activeReviews 仅用于 legacy-scheduler 历史，不用于 v2 今日统计。
function completion(policy, rating) {
  const choices = {lenient:['hard','good','easy'], normal:['good','easy'], strict:['easy']};
  if (!choices[policy]) fail('INVALID_COMPLETION_POLICY');
  return choices[policy].includes(rating);
}
function studyDay(at, timeZone) {
  if (timeZone !== 'UTC' && !timeZone.includes('/')) fail('INVALID_TIME_ZONE');
  const parts = new Intl.DateTimeFormat('en-CA', {timeZone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(at));
  const get = key => parts.find(x => x.type === key).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}
function validateRanges(text, ranges, surface) {
  validUnicode(text);
  const boundary = i => i > 0 && i < text.length && text.charCodeAt(i-1) >= 0xd800 && text.charCodeAt(i-1) <= 0xdbff && text.charCodeAt(i) >= 0xdc00 && text.charCodeAt(i) <= 0xdfff;
  for (const {start,end} of ranges) {
    if (start < 0 || end <= start || end > text.length || boundary(start) || boundary(end) || text.slice(start,end) !== surface) fail('INVALID_OCCURRENCE_RANGE');
  }
}
function validateFact(type, data) {
  if (type === 'review') {
    if (data.algorithmProfileId !== 'leximeet.fsrs6/1') fail('UNSUPPORTED_ALGORITHM');
    if (data.completionPolicy !== undefined && data.completed !== undefined && completion(data.completionPolicy,data.rating) !== data.completed) fail('INVALID_COMPLETION');
    if (data.timeZone !== undefined && data.studyDay !== undefined && studyDay(data.occurredAt,data.timeZone) !== data.studyDay) fail('INVALID_STUDY_DAY');
  }
  if (type === 'encounter') {
    validateRanges(data.originalSentence,data.occurrenceRanges,data.surface);
    validateRanges(data.savedExcerpt,data.excerptRanges,data.surface);
    if (data.source.kind === 'web') {
      const url = new URL(data.source.url);
      if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.hash) fail('INVALID_SOURCE_URL');
    } else if (data.source.url !== null) fail('INVALID_SOURCE_URL');
    studyDay(data.occurredAt,data.timeZone);
  }
  if (type === 'word' && data.word && wordKey(data.word) === '') fail('INVALID_WORD_KEY');
}
function activeReviews(records) {
  const retracted = new Set(records.filter(x => x.entityType === 'retraction' && x.data.targetType === 'review').map(x => x.data.targetId));
  return records.filter(x => x.entityType === 'review' && !retracted.has(x.entityId)).sort((a,b) => a.data.occurredAt.localeCompare(b.data.occurredAt) || a.entityId.localeCompare(b.entityId));
}
function completionCount(records) {
  return completionSummary(records).completed;
}
function completionSummary(records) {
  // 同词同日只有一个完成名额；有有效 new 完成时优先归 new，不能再计入 review。
  const groups=new Map();
  for (const fact of activeReviews(records).filter(x=>x.data.completed)) {
    const key=fact.data.studyDay+'/'+wordKey(fact.data.word);
    groups.set(key,groups.get(key)==='new' || fact.data.kind==='new' ? 'new':'review');
  }
  const fresh=[...groups.values()].filter(x=>x==='new').length;
  return {completed:groups.size,new:fresh,review:groups.size-fresh};
}

class Store {
  constructor() { this.records = {}; this.receipts = {}; this.head = '0'; this.log = []; this.generation = 'generation-1'; }
  commit(actor, mutation, failBeforeCommit = false) {
    // 身份和世代先于幂等查询，即使历史回执存在也不能跨账号读取。
    if (actor.account !== 'account-a' || actor.workspace !== 'workspace-a') fail('FORBIDDEN');
    if (actor.generation !== this.generation) fail('GENERATION_MISMATCH');
    const key = [actor.account,actor.workspace,actor.generation,actor.device,mutation.mutationId].join('/');
    const fingerprint = hash(mutation);
    const original = this.receipts[key];
    if (original) {
      if (original.fingerprint !== fingerprint) return {mutationId:mutation.mutationId,status:'rejected',entity:null,error:{code:'IDEMPOTENCY_KEY_REUSED'},commitSeq:null};
      return {...copy(original.receipt),status:original.receipt.status === 'applied' ? 'duplicate' : original.receipt.status};
    }
    const entityKey = mutation.entityType + '/' + mutation.entityId;
    const current = this.records[entityKey];
    let status = 'applied', error = null, next = null;
    if (!knownTypes.has(mutation.entityType)) { status='rejected'; error={code:'UNKNOWN_ENTITY_TYPE'}; }
    else if (mutation.entityType === 'studyPlan' && ['delete','restore'].includes(mutation.operation)) { status='rejected'; error={code:'PLAN_DELETE_FORBIDDEN'}; }
    else if (mutation.operation === 'append') {
      if (current) {
        status = hash(current.data) === hash(mutation.data) ? 'duplicate' : 'rejected';
        error = status === 'rejected' ? {code:'EVENT_ID_REUSED'} : null;
      } else next = {entityType:mutation.entityType,entityId:mutation.entityId,revision:'1',deletedAt:null,data:copy(mutation.data)};
    } else if (mutation.operation === 'create') {
      if (current) { status='conflict'; error={code:current.deletedAt ? 'ENTITY_DELETED':'REVISION_CONFLICT'}; }
      else next={entityType:mutation.entityType,entityId:mutation.entityId,revision:'1',deletedAt:null,data:copy(mutation.data)};
    } else if (!current) { status='rejected'; error={code:'ENTITY_NOT_FOUND'}; }
    else if (current.revision !== mutation.baseRevision) { status='conflict'; error={code:'REVISION_CONFLICT'}; }
    else if (current.deletedAt && mutation.operation === 'patch') { status='conflict'; error={code:'ENTITY_DELETED'}; }
    else {
      next=copy(current); next.revision=(BigInt(current.revision)+1n).toString();
      if (mutation.operation === 'patch') next.data={...next.data,...copy(mutation.data)};
      if (mutation.operation === 'delete') next.deletedAt='2026-10-01T00:00:00.000Z';
      if (mutation.operation === 'restore') next.deletedAt=null;
    }
    const commitSeq = next ? (BigInt(this.head)+1n).toString() : status === 'duplicate' ? current.commitSeq : null;
    const visible=copy(next || current || null);
    if (visible) delete visible.commitSeq;
    const receipt={mutationId:mutation.mutationId,status,entity:visible,error,commitSeq};
    if (next) next.commitSeq=commitSeq; // 参考存储内部元数据，不放共享 Record 中。
    if (failBeforeCommit) fail('SIMULATED_TRANSACTION_ABORT');
    if (next) { this.records[entityKey]=next; this.head=commitSeq; this.log.push({seq:commitSeq,record:copy(receipt.entity)}); }
    this.receipts[key]={fingerprint,receipt:copy(receipt)};
    return receipt;
  }
  prepare(actor, mutation) { return () => this.commit(actor,mutation); }
  snapshot() { return {head:this.head,records:copy(this.records)}; }
}

function applyPage(state, page, failAt=-1, supported=knownTypes) {
  const next=copy(state);
  for (let i=0;i<page.changes.length;i++) {
    const record=page.changes[i].record;
    if (!supported.has(record.entityType)) fail('UNKNOWN_ENTITY_TYPE');
    if (i===failAt) fail('SIMULATED_PAGE_ABORT');
    next.shadow[record.entityType+'/'+record.entityId]=copy(record);
  }
  next.cursor=page.nextCursor;
  Object.assign(state,next);
}
function effectiveData(state,key) {
  let data=copy(state.shadow[key]?.data || {});
  for (const mutation of state.outbox.filter(x => x.entityType+'/'+x.entityId===key)) if (mutation.operation==='patch') data={...data,...mutation.data};
  return data;
}
class Attachment {
  constructor(archiveId,pageCount) { this.archiveId=archiveId; this.pageCount=pageCount; this.pages={}; this.state='staging'; }
  append(index,records,sha256) {
    if (this.state!=='staging' || hash(records)!==sha256 || index>=this.pageCount) fail('INVALID_ATTACHMENT_PAGE');
    if (this.pages[index] && hash(this.pages[index])!==sha256) fail('ATTACHMENT_PAGE_REUSED');
    this.pages[index]=copy(records);
  }
  preview(revision,resolved) {
    if (Object.keys(this.pages).length!==this.pageCount || !resolved) fail('ATTACHMENT_CONFLICT');
    this.revision=revision; this.digest=hash({revision,pages:this.pages}); this.state='ready'; return this.digest;
  }
  commit(revision,digest) {
    if (this.state==='committed') return this.archiveId;
    if (this.state!=='ready' || revision!==this.revision || digest!==this.digest) fail('ATTACHMENT_CONFLICT');
    this.state='committed'; return this.archiveId;
  }
  cancel() { if (this.state==='committed') fail('ALREADY_COMMITTED'); this.state='cancelled'; return this.archiveId; }
}
function detach(pending,disposition) {
  if (pending.length && disposition==='require-empty') fail('PENDING_OPERATIONS');
  return {retained:copy(pending),autoReplay:false};
}
module.exports={canonical,hash,wordKey,completion,studyDay,validateRanges,validateFact,activeReviews,completionCount,completionSummary,Store,applyPage,effectiveData,Attachment,detach};
