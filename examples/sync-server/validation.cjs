'use strict';

// 只使用仓内 Schema 和纯语义函数；不访问网络，不借用内存 Store 的事务行为。
const fs = require('node:fs');
const path = require('node:path');
const Ajv2020 = require('ajv/dist/2020').default;
const addFormats = require('ajv-formats');
const { hash, canonical, wordKey, studyDay, validateFact } = require('../../tools/reference.cjs');
const { validatePractice, validSource } = require('../../tools/learning-reference.cjs');

const root = path.resolve(__dirname, '../..');
const read = file => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
const domain = read('schemas/domain.v1.schema.json');
const sync = read('schemas/sync-api.v1.schema.json');
const contract = read('contract.json');
const ENTITY_TYPES = ['word', 'notebook', 'studyPlan', 'encounter', 'practice', 'retraction'];
const MAX_BYTES = 262144;
const PAGE_TARGET_BYTES = 65536;
const ajv = new Ajv2020({ strict: true, allowUnionTypes: true, allErrors: true });
addFormats(ajv);
ajv.addSchema(domain);
ajv.addSchema(sync);

class SyncError extends Error {
  constructor(code, status = 422, retryable = false) {
    super(code);
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}
const reject = (code, status = 422) => { throw new SyncError(code, status); };
const errorBody = (code, retryable = false) => ({ code, message: code, retryable });
const bytes = value => Buffer.byteLength(JSON.stringify(value), 'utf8');

function validate(name, value, source = sync) {
  const validator = ajv.getSchema(source.$id + '#/$defs/' + name);
  if (!validator || !validator(value)) reject('INVALID_SCHEMA');
  // JCS 不接受未配对代理码点或非有限数。完整请求在任何写事务之前验证。
  try { canonical(value); } catch { reject('INVALID_JSON_VALUE'); }
  return value;
}

function checkClient(client, identity) {
  validate('Client', client);
  if (client.clientKind !== identity.clientKind) reject('CLIENT_IDENTITY_MISMATCH', 403);
  if (client.apiVersion !== '1.0.0' || ENTITY_TYPES.some(type => !client.supportedEntityTypes.includes(type)) ||
      !client.algorithmProfileIds.includes('leximeet.fsrs6/1') ||
      !client.learningRuleVersions.includes('leximeet.learning/2') ||
      !client.mergeProfileIds.includes('leximeet.learning-sync/1')) reject('CAPABILITY_MISMATCH', 409);
  return hash(client);
}

function query(url, required, optional = []) {
  const allowed = new Set([...required, ...optional]);
  for (const key of url.searchParams.keys()) {
    if (!allowed.has(key) || url.searchParams.getAll(key).length !== 1) reject('INVALID_QUERY');
  }
  const result = Object.fromEntries(url.searchParams);
  for (const key of required) if (!result[key]) reject('INVALID_QUERY');
  for (const key of ['generation', 'deviceId']) if (result[key]) validate('Uuid', result[key], domain);
  if (result.cursor) validate('Cursor', result.cursor, domain);
  const raw = result.limit ?? '100';
  if (!/^[1-9][0-9]*$/.test(raw) || Number(raw) > 100) reject('INVALID_LIMIT');
  result.limit = Number(raw);
  return result;
}

function checkData(type, entityId, data, workspaceId, findRecord, now) {
  const names = { word: 'WordData', notebook: 'NotebookData', studyPlan: 'StudyPlanData',
    encounter: 'EncounterData', practice: 'PracticeData', retraction: 'RetractionData' };
  validate(names[type], data, domain);
  try {
    if (type === 'word') {
      if (wordKey(data.word) !== entityId) reject('WORD_IDENTITY_MISMATCH');
      for (const id of data.notebookIds) if (!findRecord('notebook', id)) reject('DEPENDENCY_NOT_FOUND');
    }
    if (type === 'studyPlan') {
      if (entityId !== workspaceId) reject('PLAN_IDENTITY_MISMATCH');
      studyDay(new Date(now).toISOString(), data.timeZone);
      if (data.goal === null ? data.planId !== null || data.startedOn !== null || data.active :
          data.planId === null || data.startedOn === null) reject('INVALID_PLAN');
    }
    if (['encounter', 'practice'].includes(type)) {
      if (data.word.kind === 'custom' && !findRecord('word', wordKey(data.word))) reject('DEPENDENCY_NOT_FOUND');
      validateFact(type, data);
      if (type === 'encounter') validSource(data.source, data.collectionIntent);
      if (type === 'practice') validatePractice(data);
    }
    if (['encounter', 'practice', 'retraction'].includes(type) && Date.parse(data.occurredAt) > now + 300000) {
      reject('EVENT_FROM_FUTURE');
    }
    if (type === 'retraction' && !findRecord(data.targetType, data.targetId)) reject('DEPENDENCY_NOT_FOUND');
  } catch (error) {
    if (error instanceof SyncError) throw error;
    reject(error.code || 'INVALID_SEMANTICS');
  }
}

// JSON.parse 会静默采用重复属性的最后一个值；严格写入在解析后再检查重复属性名。
function parseJson(buffer) {
  let text, value;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    value = JSON.parse(text);
  } catch { reject('INVALID_JSON'); }
  const stack = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '{') stack.push({ object: true, key: true, names: new Set() });
    else if (c === '[') stack.push({ object: false });
    else if (c === '}' || c === ']') stack.pop();
    else if (c === ',' && stack.at(-1)?.object) stack.at(-1).key = true;
    else if (c === '"') {
      const start = i++;
      while (i < text.length && text[i] !== '"') { if (text[i] === '\\') i++; i++; }
      const current = stack.at(-1);
      if (current?.object && current.key) {
        const name = JSON.parse(text.slice(start, i + 1));
        if (current.names.has(name)) reject('DUPLICATE_JSON_PROPERTY');
        current.names.add(name);
        current.key = false;
      }
    }
  }
  return value;
}

module.exports = { ENTITY_TYPES, MAX_BYTES, PAGE_TARGET_BYTES, SyncError, reject, errorBody,
  bytes, validate, query, checkClient, checkData, parseJson, hash, contract };
