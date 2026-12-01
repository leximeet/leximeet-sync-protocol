'use strict';

// 全部测试访问真正的 loopback HTTP 与独立 SQLite 文件，不连接云端和消费端私人库。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const { startReferenceServer } = require('../examples/sync-server/server.cjs');
const { ENTITY_TYPES, MAX_BYTES, PAGE_TARGET_BYTES, validate, bytes } = require('../examples/sync-server/validation.cjs');
const semantics = require('../fixtures/semantics.json');

const word = semantics.practice.word;
const wordId = 'dict:' + word.entryId;
const newClient = (kind = 'desktop') => ({ deviceId: randomUUID(), clientKind: kind, mode: 'independent',
  apiVersion: '1.0.0', supportedEntityTypes: [...ENTITY_TYPES], algorithmProfileIds: ['leximeet.fsrs6/1'],
  learningRuleVersions: ['leximeet.learning/2'], mergeProfileIds: ['leximeet.learning-sync/1'] });
const mutation = (entityType, entityId, operation, data, baseRevision = '0') => ({
  mutationId: randomUUID(), entityType, entityId, operation, baseRevision, ...(data === undefined ? {} : { data }) });
const createWord = (note = '', ref = word) => mutation('word', ref.kind === 'custom' ? 'custom:' + ref.customId : 'dict:' + ref.entryId,
  'create', { word: ref, note, collected: true, notebookIds: [] });
const notebook = () => mutation('notebook', randomUUID(), 'create', { name: '阅读词本', color: '#5890DD', position: 0 });
const emptyPlan = () => ({ planId: null, goal: null, active: false, dailyNew: 10, dailyReview: 20, startedOn: null, timeZone: 'Asia/Shanghai' });

async function harness(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'leximeet-lmsp-http-test-'));
  const state = { now: Date.parse('2026-10-04T08:00:00.000Z'), failMutation: null, failStage: null };
  const identities = {
    'desktop-a': { accountSubject: 'account-a', sessionId: 'session-desktop-a', clientKind: 'desktop' },
    'browser-a': { accountSubject: 'account-a', sessionId: 'session-browser-a', clientKind: 'browser' },
    'desktop-b': { accountSubject: 'account-b', sessionId: 'session-desktop-b', clientKind: 'desktop' },
    'desktop-a-relogin': { accountSubject: 'account-a', sessionId: 'session-desktop-a-relogin', clientKind: 'desktop' },
  };
  const options = { referenceOnly: true, isolationRoot: directory, databasePath: path.join(directory, 'sync.sqlite'),
    identities, now: () => state.now, fault: (stage, change) => {
      if (change.mutationId === state.failMutation && stage === state.failStage) throw new Error('隔离故障注入');
    } };
  let runtime = await startReferenceServer(options);
  t.after(async () => { await runtime.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const a = newClient(), b = newClient('browser');
  const workspaceId = randomUUID();
  let generation;
  async function request(route, { token = 'desktop-a', method = 'GET', body, raw, headers = {} } = {}) {
    const response = await fetch(runtime.url + route, { method, headers: { Authorization: 'Bearer ' + token,
      ...(body !== undefined || raw !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
    const text = await response.text();
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert(Buffer.byteLength(text, 'utf8') <= MAX_BYTES, '每个 HTTP 响应都遵守硬字节上限');
    return { status: response.status, value: JSON.parse(text), bytes: Buffer.byteLength(text, 'utf8') };
  }
  const created = await request('/sync/workspaces', { method: 'POST', body: {
    requestId: randomUUID(), workspaceId, localGeneration: randomUUID(), name: '隔离测试空间', client: a } });
  assert.equal(created.status, 200);
  generation = created.value.data.generation;
  const route = suffix => `/sync/workspaces/${workspaceId}${suffix}`;
  const push = (mutations, client = a, token = 'desktop-a', extra = {}) => request(route('/push'), {
    method: 'POST', token, body: { generation, client, mutations, ...extra } });
  const snapshot = (client = a, token = 'desktop-a', requestId = randomUUID()) => request(route('/snapshots'), {
    method: 'POST', token, body: { generation, requestId, client } });
  const snapshotPage = (id, client = a, token = 'desktop-a', cursor = null, limit = 100) => request(route('/snapshots/' + id) +
    '?' + new URLSearchParams({ generation, deviceId: client.deviceId, limit: String(limit), ...(cursor ? { cursor } : {}) }), { token });
  const changes = (cursor, client = a, token = 'desktop-a', limit = 100) => request(route('/changes') +
    '?' + new URLSearchParams({ generation, deviceId: client.deviceId, limit: String(limit), cursor }), { token });
  const receipts = (mutationIds, client = a, token = 'desktop-a') => request(route('/receipts/query'), {
    method: 'POST', token, body: { generation, deviceId: client.deviceId, mutationIds } });
  return { directory, state, options, a, b, workspaceId, generation, request, route, push, snapshot, snapshotPage, changes, receipts,
    restart: async () => { await runtime.close(); runtime = await startReferenceServer(options); },
    cursor: async (client = a, token = 'desktop-a') => {
      const snap = await snapshot(client, token);
      assert.equal(snap.status, 200);
      const page = await snapshotPage(snap.value.data.snapshotId, client, token);
      assert.equal(page.status, 200);
      assert.equal(page.value.data.complete, true);
      return page.value.data.nextSyncCursor;
    } };
}

test('HTTP：九个 OpenAPI 操作均有真实响应，双设备推拉收敛', async t => {
  const h = await harness(t);
  const capabilities = await h.request('/sync/capabilities');
  assert.equal(capabilities.status, 200);
  validate('CapabilitiesResponse', capabilities.value);
  assert.deepEqual(capabilities.value.data.entityTypes, ENTITY_TYPES);
  assert.equal(capabilities.value.data.maxResponseBytes, MAX_BYTES);
  const spaces = await h.request('/sync/workspaces');
  validate('WorkspacesResponse', spaces.value);
  assert.equal(spaces.value.data.items.length, 1);
  const own = await h.request(h.route(''));
  validate('WorkspaceResponse', own.value);
  const before = await h.cursor(h.b, 'browser-a');
  const create = createWord('两端共享笔记');
  const pushed = await h.push([create]);
  assert.equal(pushed.status, 200);
  validate('PushResponse', pushed.value);
  assert.deepEqual(pushed.value.data.receipts.map(x => x.status), ['applied']);
  assert.equal(pushed.value.data.receipts[0].entity, null);
  const pulled = await h.changes(before, h.b, 'browser-a');
  validate('ChangesResponse', pulled.value);
  assert.equal(pulled.value.data.changes[0].record.data.note, '两端共享笔记');
  assert.equal(pulled.value.data.complete, true);
  const patch = mutation('word', wordId, 'patch', { note: '独立插件修改' }, '1');
  assert.equal((await h.push([patch], h.b, 'browser-a')).value.data.headSeq, '2');
  const snap = await h.snapshot();
  validate('SnapshotResponse', snap.value);
  const page = await h.snapshotPage(snap.value.data.snapshotId);
  validate('SnapshotPageResponse', page.value);
  assert.equal(page.value.data.records[0].data.note, '独立插件修改');
  const queried = await h.receipts([create.mutationId]);
  validate('ReceiptsResponse', queried.value);
  assert.equal(queried.value.data.receipts[0].status, 'applied');
});

test('HTTP：同进程关闭重开 SQLite/HTTP 保存记录、回执、绑定及 HMAC 游标', async t => {
  const h = await harness(t);
  const cursor = await h.cursor();
  const create = createWord('重启后仍在');
  const first = await h.push([create]);
  await h.restart();
  const retry = await h.push([create]);
  assert.equal(retry.value.data.receipts[0].status, 'duplicate');
  assert.equal(retry.value.data.receipts[0].commitSeq, first.value.data.receipts[0].commitSeq);
  assert.equal(retry.value.data.headSeq, '1');
  const restored = await h.changes(cursor);
  assert.equal(restored.status, 200);
  assert.equal(restored.value.data.changes[0].record.data.note, '重启后仍在');
  assert.equal((await h.receipts([create.mutationId])).value.data.receipts[0].status, 'applied');
});

test('HTTP：幂等键复用不改原回执，事实 ID 在整个工作区去重', async t => {
  const h = await harness(t);
  const create = createWord();
  await h.push([create]);
  const reused = { ...create, data: { ...create.data, note: '不能替换原意图' } };
  assert.equal((await h.push([reused])).value.data.receipts[0].error.code, 'IDEMPOTENCY_KEY_REUSED');
  const retained = await h.receipts([create.mutationId]);
  assert.equal(retained.value.data.receipts[0].status, 'applied');
  const fact = mutation('encounter', randomUUID(), 'append', structuredClone(semantics.encounter));
  const first = await h.push([fact]);
  const anotherTransport = { ...fact, mutationId: randomUUID() };
  const duplicate = await h.push([anotherTransport], h.b, 'browser-a');
  assert.equal(duplicate.value.data.receipts[0].status, 'duplicate');
  assert.equal(duplicate.value.data.receipts[0].commitSeq, first.value.data.receipts[0].commitSeq);
  const changed = { ...anotherTransport, mutationId: randomUUID(), data: { ...fact.data, annotation: { note: '改变事实' } } };
  assert.equal((await h.push([changed], h.b, 'browser-a')).value.data.receipts[0].error.code, 'EVENT_ID_REUSED');
});

test('HTTP：revision 冲突终态持久化，墓碑与恢复不抹掉事实', async t => {
  const h = await harness(t);
  await h.push([createWord()]);
  const stale = mutation('word', wordId, 'patch', { note: '旧版编辑' }, '0');
  assert.equal((await h.push([stale])).value.data.receipts[0].status, 'conflict');
  await h.push([mutation('word', wordId, 'patch', { note: '当前版本' }, '1')]);
  assert.equal((await h.push([stale])).value.data.receipts[0].status, 'conflict');
  assert.equal((await h.push([mutation('word', wordId, 'delete', undefined, '2')])).value.data.receipts[0].commitSeq, '3');
  assert.equal((await h.push([createWord()])).value.data.receipts[0].error.code, 'ENTITY_DELETED');
  assert.equal((await h.push([mutation('word', wordId, 'patch', { note: '回收后编辑' }, '3')])).value.data.receipts[0].error.code, 'ENTITY_DELETED');
  const restored = await h.push([mutation('word', wordId, 'restore', undefined, '3')]);
  assert.equal(restored.value.data.headSeq, '4');
  const snap = await h.snapshot();
  const page = await h.snapshotPage(snap.value.data.snapshotId);
  assert.equal(page.value.data.records[0].revision, '4');
  assert.equal(page.value.data.records[0].deletedAt, null);
  assert.equal(page.value.data.records[0].data.note, '当前版本');
});

for (const stage of ['afterRecord', 'afterLog', 'afterReceipt', 'beforeCommit']) {
  test('HTTP：事务故障 ' + stage + ' 回滚记录、回执、序号和日志，重试只提交一次', async t => {
    const h = await harness(t);
    const cursor = await h.cursor();
    const create = createWord();
    h.state.failMutation = create.mutationId;
    h.state.failStage = stage;
    const aborted = await h.push([create]);
    assert.equal(aborted.status, 500);
    assert.equal(aborted.value.error.code, 'INTERNAL_ERROR');
    assert.deepEqual((await h.receipts([create.mutationId])).value.data.unknownMutationIds, [create.mutationId]);
    assert.equal((await h.request(h.route(''))).value.data.headSeq, '0');
    assert.deepEqual((await h.changes(cursor)).value.data.changes, []);
    h.state.failMutation = null;
    const retried = await h.push([create]);
    assert.equal(retried.value.data.receipts[0].status, 'applied');
    assert.equal(retried.value.data.headSeq, '1');
    assert.equal((await h.changes(cursor)).value.data.changes.length, 1);
  });
}

test('HTTP：批内系统故障允许此前已提交项恢复，不把整个批次当作原子事务', async t => {
  const h = await harness(t);
  const first = notebook(), second = createWord();
  h.state.failMutation = second.mutationId;
  h.state.failStage = 'afterReceipt';
  assert.equal((await h.push([first, second])).status, 500);
  const queried = await h.receipts([first.mutationId, second.mutationId]);
  assert.deepEqual(queried.value.data.receipts.map(x => x.mutationId), [first.mutationId]);
  assert.deepEqual(queried.value.data.unknownMutationIds, [second.mutationId]);
  h.state.failMutation = null;
  const retry = await h.push([first, second]);
  assert.deepEqual(retry.value.data.receipts.map(x => x.status), ['duplicate', 'applied']);
  assert.equal(retry.value.data.headSeq, '2');
});

test('HTTP：同一工作区并发写入按提交顺序分配序号，没有未提交的小序号', async t => {
  const h = await harness(t);
  const cursor = await h.cursor();
  const mutations = Array.from({ length: 20 }, notebook);
  const responses = await Promise.all(mutations.map((change, i) => h.push([change], i % 2 ? h.b : h.a, i % 2 ? 'browser-a' : 'desktop-a')));
  assert(responses.every(x => x.status === 200 && x.value.data.receipts[0].status === 'applied'));
  const seqs = responses.map(x => x.value.data.receipts[0].commitSeq).sort((a, b) => Number(a) - Number(b));
  assert.deepEqual(seqs, Array.from({ length: 20 }, (_, i) => String(i + 1)));
  const page = await h.changes(cursor);
  assert.deepEqual(page.value.data.changes.map(x => x.seq), seqs);
});

test('HTTP：整批结构预校验拒绝旧字段、旧标签实体和未知扩展，不发生局部写入', async t => {
  const h = await harness(t);
  const before = await h.cursor();
  for (const data of [{ ...createWord().data, personalMeaning: '' }, { ...createWord().data, tagIds: [] },
    { ...createWord().data, unknown: '字段' }]) {
    const invalid = mutation('word', wordId, 'create', data);
    assert.equal((await h.push([notebook(), invalid])).status, 422);
  }
  assert.equal((await h.push([mutation('tag', randomUUID(), 'create', { name: '旧标签', color: '#FFFFFF' })])).status, 422);
  const encounter = structuredClone(semantics.encounter);
  encounter.annotation.meaningSupplement = '';
  assert.equal((await h.push([mutation('encounter', randomUUID(), 'append', encounter)])).status, 422);
  assert.equal((await h.push([createWord()], h.a, 'desktop-a', { accountSubject: 'account-b' })).status, 422);
  assert.deepEqual((await h.changes(before)).value.data.changes, []);
  assert.equal((await h.request(h.route(''))).value.data.headSeq, '0');
});

test('HTTP：认证、设备绑定、账号与 generation 在回执和正文读取前校验', async t => {
  const h = await harness(t);
  for (const token of ['unknown-token', '__proto__', 'constructor', 'toString']) {
    assert.equal((await h.request('/sync/capabilities', { token })).status, 401);
  }
  assert.equal((await h.request(h.route(''), { token: 'desktop-b' })).status, 404);
  const stolenIdentity = await h.push([createWord()], h.a, 'desktop-b');
  assert.equal(stolenIdentity.status, 404);
  const changedDevice = { ...h.a, deviceId: randomUUID() };
  assert.equal((await h.push([createWord()], changedDevice)).status, 403);
  assert.equal((await h.receipts([randomUUID()], changedDevice)).status, 403);
  const changedKind = { ...h.a, clientKind: 'browser' };
  assert.equal((await h.push([createWord()], changedKind)).status, 403);
  const wrongGeneration = await h.push([createWord()], h.a, 'desktop-a', { generation: randomUUID() });
  assert.equal(wrongGeneration.status, 409);
  assert.equal(wrongGeneration.value.error.code, 'GENERATION_MISMATCH');
  const crossAccountReceipts = await h.request(h.route('/receipts/query'), { token: 'desktop-b', method: 'POST', body: {
    generation: h.generation, deviceId: h.a.deviceId, mutationIds: [randomUUID()] } });
  assert.equal(crossAccountReceipts.status, 404);
});

test('HTTP：工作区创建幂等，不同载荷复用 requestId 失败；重登可恢复本机设备', async t => {
  const h = await harness(t);
  const request = { requestId: randomUUID(), workspaceId: randomUUID(), localGeneration: randomUUID(), name: '第二空间', client: h.a };
  const created = await h.request('/sync/workspaces', { method: 'POST', body: request });
  assert.equal(created.status, 200);
  const duplicate = await h.request('/sync/workspaces', { method: 'POST', body: request });
  assert.deepEqual(duplicate.value, created.value);
  const reused = await h.request('/sync/workspaces', { method: 'POST', body: { ...request, name: '不能覆盖' } });
  assert.equal(reused.status, 409);
  assert.equal(reused.value.error.code, 'IDEMPOTENCY_KEY_REUSED');
  assert.equal((await h.snapshot(h.a, 'desktop-a-relogin')).status, 200);
});

test('HTTP：六实体语义检查依赖、单例规划、练习序号、attempt 绑定和撤销目标', async t => {
  const h = await harness(t);
  const book = notebook();
  const data = createWord();
  data.data.notebookIds = [book.entityId];
  assert.equal((await h.push([data])).value.data.receipts[0].error.code, 'DEPENDENCY_NOT_FOUND');
  const retries = await h.push([book, { ...data, mutationId: randomUUID() }, mutation('studyPlan', h.workspaceId, 'create', emptyPlan())]);
  assert.deepEqual(retries.value.data.receipts.map(x => x.status), ['applied', 'applied', 'applied']);
  const badPlan = mutation('studyPlan', randomUUID(), 'create', emptyPlan());
  assert.equal((await h.push([badPlan])).value.data.receipts[0].error.code, 'PLAN_IDENTITY_MISMATCH');
  assert.equal((await h.push([mutation('studyPlan', h.workspaceId, 'patch', { active: true }, '1')])).value.data.receipts[0].error.code, 'INVALID_PLAN');
  const practice = structuredClone(semantics.practice);
  practice.origin = { deviceId: h.a.deviceId, clientKind: 'desktop' };
  const event = mutation('practice', randomUUID(), 'append', practice);
  assert.equal((await h.push([event])).value.data.receipts[0].status, 'applied');
  assert.equal((await h.push([{ ...event, mutationId: randomUUID(), entityId: randomUUID() }])).value.data.receipts[0].error.code, 'DEVICE_SEQUENCE_REUSED');
  const mismatch = { ...practice, deviceSeq: '2', logicalClock: '2', mode: 'recall', signal: 'answer' };
  assert.equal((await h.push([mutation('practice', randomUUID(), 'append', mismatch)])).value.data.receipts[0].error.code, 'ATTEMPT_BINDING_MISMATCH');
  const invalidDay = { ...practice, attemptId: randomUUID(), deviceSeq: '3', logicalClock: '3', studyDay: '2026-10-01' };
  assert.equal((await h.push([mutation('practice', randomUUID(), 'append', invalidDay)])).value.data.receipts[0].error.code, 'INVALID_STUDY_DAY');
  const retract = id => mutation('retraction', randomUUID(), 'append', { targetType: 'practice', targetId: id,
    occurredAt: '2026-10-04T08:00:00.000Z', origin: practice.origin });
  assert.equal((await h.push([retract(randomUUID())])).value.data.receipts[0].error.code, 'DEPENDENCY_NOT_FOUND');
  assert.equal((await h.push([retract(event.entityId)], h.b, 'browser-a')).value.data.receipts[0].status, 'applied');
});

test('HTTP：真实语境 UTF-16、来源、时区和未来事件语义均校验', async t => {
  const h = await harness(t);
  for (const [data, code] of [
    [{ ...semantics.encounter, occurrenceRanges: [{ start: 0, end: 1 }] }, 'INVALID_OCCURRENCE_RANGE'],
    [{ ...semantics.encounter, source: { ...semantics.encounter.source, url: 'https://a:b@example.invalid/#fragment' } }, 'INVALID_SOURCE_URL'],
    [{ ...semantics.encounter, timeZone: 'Area/Missing' }, 'INVALID_SEMANTICS'],
    [{ ...semantics.encounter, occurredAt: '2026-10-05T08:00:00.000Z' }, 'EVENT_FROM_FUTURE'],
    [{ ...semantics.encounter, collectionIntent: 'context-only' }, 'INVALID_SOURCE'],
  ]) {
    const response = await h.push([mutation('encounter', randomUUID(), 'append', data)]);
    assert.equal(response.status, 200);
    assert.equal(response.value.data.receipts[0].error.code, code);
  }
});

test('HTTP：快照固定 head 和分页，完成后才发同步游标，追赶新写入', async t => {
  const h = await harness(t);
  const books = [notebook(), notebook(), notebook()];
  await h.push(books);
  const requestId = randomUUID();
  const snap = await h.snapshot(h.b, 'browser-a', requestId);
  assert.deepEqual((await h.snapshot(h.b, 'browser-a', requestId)).value, snap.value);
  const first = await h.snapshotPage(snap.value.data.snapshotId, h.b, 'browser-a', null, 1);
  assert.equal(first.value.data.headSeq, '3');
  assert.equal(first.value.data.complete, false);
  assert.equal(first.value.data.nextSyncCursor, null);
  await h.push([createWord('快照建立后才写入')]);
  const second = await h.snapshotPage(snap.value.data.snapshotId, h.b, 'browser-a', first.value.data.nextPageCursor, 1);
  const last = await h.snapshotPage(snap.value.data.snapshotId, h.b, 'browser-a', second.value.data.nextPageCursor, 1);
  assert.equal(last.value.data.complete, true);
  assert.equal(last.value.data.nextPageCursor, null);
  assert.equal(last.value.data.headSeq, '3');
  const caught = await h.changes(last.value.data.nextSyncCursor, h.b, 'browser-a');
  assert.deepEqual(caught.value.data.changes.map(x => x.seq), ['4']);
  h.state.now += 1800000;
  assert.equal((await h.snapshotPage(snap.value.data.snapshotId, h.b, 'browser-a')).status, 410);
  assert.equal((await h.snapshot(h.b, 'browser-a', requestId)).status, 410);
});

test('HTTP：changes 分页水位固定，新提交在下一轮出现', async t => {
  const h = await harness(t);
  const cursor = await h.cursor();
  await h.push([notebook(), notebook()]);
  const first = await h.changes(cursor, h.a, 'desktop-a', 1);
  assert.equal(first.value.data.headSeq, '2');
  assert.equal(first.value.data.complete, false);
  await h.push([notebook()]);
  const second = await h.changes(first.value.data.nextCursor, h.a, 'desktop-a', 1);
  assert.equal(second.value.data.headSeq, '2');
  assert.equal(second.value.data.complete, true);
  assert.deepEqual(second.value.data.changes.map(x => x.seq), ['2']);
  const third = await h.changes(second.value.data.nextCursor);
  assert.deepEqual(third.value.data.changes.map(x => x.seq), ['3']);
});

test('HTTP：游标 HMAC 防篡改，并绑定账号、设备、能力和保留期', async t => {
  const h = await harness(t);
  const cursor = await h.cursor();
  const payload = cursor.split('.')[0];
  const tampered = (payload[0] === 'e' ? 'd' : 'e') + cursor.slice(1);
  assert.equal((await h.changes(tampered)).value.error.code, 'INVALID_CURSOR');
  await h.cursor(h.b, 'browser-a');
  assert.equal((await h.changes(cursor, h.b, 'browser-a')).value.error.code, 'CURSOR_SCOPE_MISMATCH');
  const updated = { ...h.a, algorithmProfileIds: [...h.a.algorithmProfileIds, 'future-profile'] };
  assert.equal((await h.snapshot(updated)).status, 200);
  assert.equal((await h.changes(cursor)).value.error.code, 'CAPABILITY_MISMATCH');
  const fresh = await h.cursor(updated);
  h.state.now += 31 * 86400000;
  assert.equal((await h.changes(fresh)).value.error.code, 'CURSOR_EXPIRED');
});

test('HTTP：字节与批次预算、媒体类型和重复 JSON 属性拒绝不写入', async t => {
  const h = await harness(t);
  assert.equal((await h.push(Array.from({ length: 101 }, notebook))).status, 422);
  const badType = await h.request(h.route('/push'), { method: 'POST', raw: '{}', headers: { 'Content-Type': 'text/plain' } });
  assert.equal(badType.status, 415);
  const duplicate = '{"generation":"' + h.generation + '","generation":"' + h.generation + '","client":' + JSON.stringify(h.a) + ',"mutations":[' + JSON.stringify(createWord()) + ']}';
  assert.equal((await h.request(h.route('/push'), { method: 'POST', raw: duplicate })).value.error.code, 'DUPLICATE_JSON_PROPERTY');
  assert.equal((await h.request('/sync/capabilities?token=demo')).status, 422);
  assert.equal((await h.request('/sync/capabilities', { headers: { Origin: 'https://example.invalid' } })).status, 403);
  const oversized = JSON.stringify({ generation: h.generation, client: h.a, mutations: [createWord()] }) + ' '.repeat(MAX_BYTES);
  assert.equal((await h.request(h.route('/push'), { method: 'POST', raw: oversized })).status, 413);
  assert.equal((await h.request(h.route(''))).value.data.headSeq, '0');
});

test('HTTP：大记录按响应字节拆页，100 条冲突回执与回执查询仍完整', async t => {
  const h = await harness(t);
  const cursor = await h.cursor();
  const large = createWord('汉'.repeat(20000));
  const secondLarge = createWord('汉'.repeat(20000), { ...word, entryId: randomUUID() });
  await h.push([large, secondLarge]);
  const page = await h.changes(cursor);
  assert.equal(page.value.data.changes.length, 1);
  assert.equal(page.value.data.complete, false);
  assert(page.bytes <= PAGE_TARGET_BYTES);
  const second = await h.changes(page.value.data.nextCursor);
  assert.equal(second.value.data.changes.length, 1);
  const conflicts = Array.from({ length: 100 }, () => mutation('word', wordId, 'patch', { note: '冲突' }, '0'));
  const failed = await h.push(conflicts);
  assert.equal(failed.status, 200);
  assert.equal(failed.value.data.receipts.length, 100);
  assert(failed.value.data.receipts.every(x => x.status === 'conflict' && x.entity === null));
  assert(failed.bytes < PAGE_TARGET_BYTES);
  const queried = await h.receipts(conflicts.map(x => x.mutationId));
  assert.equal(queried.value.data.receipts.length, 100);
  assert.deepEqual(queried.value.data.unknownMutationIds, []);
  assert(queried.bytes < PAGE_TARGET_BYTES);
});

test('HTTP：单条大于64KiB允许有界读取，超预算输入在写前拒绝', async t => {
  const h = await harness(t);
  const encounter = structuredClone(semantics.encounter);
  encounter.originalSentence = 'word ' + '汉'.repeat(19995);
  encounter.savedExcerpt = 'word ' + '汉'.repeat(19995);
  encounter.occurrenceRanges = encounter.excerptRanges = [{ start: 0, end: 4 }];
  const event = mutation('encounter', randomUUID(), 'append', encounter);
  assert.equal((await h.push([event])).value.data.receipts[0].status, 'applied');
  const snap = await h.snapshot();
  const page = await h.snapshotPage(snap.value.data.snapshotId);
  assert(page.bytes > PAGE_TARGET_BYTES && page.bytes < MAX_BYTES);
  assert.equal(page.value.data.records.length, 1);
  const oversized = { ...encounter, originalSentence: 'word ' + '\u0000'.repeat(19995),
    savedExcerpt: 'word ' + '\u0000'.repeat(19995), annotation: { note: '\u0000'.repeat(20000) } };
  const result = await h.push([mutation('encounter', randomUUID(), 'append', oversized)]);
  assert.equal(result.status, 413);
  assert.equal(result.value.error.code, 'REQUEST_TOO_LARGE');
  assert.equal((await h.request(h.route(''))).value.data.headSeq, '1');
});

test('本机隔离：拒绝非参考数据库、隔离目录外路径和 production 模式', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'leximeet-lmsp-isolation-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const databasePath = path.join(directory, 'foreign.sqlite');
  const foreign = new DatabaseSync(databasePath);
  foreign.exec('CREATE TABLE actual_app_data (value TEXT)');
  foreign.close();
  const opts = { referenceOnly: true, isolationRoot: directory, databasePath,
    identities: { demo: { accountSubject: 'demo', sessionId: 'demo', clientKind: 'desktop' } } };
  await assert.rejects(startReferenceServer(opts), /非 LMSP 联调数据库/);
  await assert.rejects(startReferenceServer({ ...opts, databasePath: path.join(os.tmpdir(), 'outside.sqlite') }), /隔离目录内/);
  await assert.rejects(startReferenceServer({ ...opts, referenceOnly: false }), /本机参考模式/);
});

test('HTTP：参考 CLI 独立子进程正常退出后重启，持久记录和回执恢复', { timeout: 15000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'leximeet-lmsp-process-test-'));
  let child;
  t.after(async () => {
    if (child && child.exitCode === null) {
      const finished = once(child, 'exit');
      child.kill('SIGTERM');
      await finished;
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });
  async function boot() {
    child = spawn(process.execPath, [path.join(__dirname, '../examples/sync-server/cli.cjs'), '--isolation-root', directory],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    return new Promise((resolve, rejectBoot) => {
      let stdout = '', stderr = '';
      child.stderr.on('data', part => { stderr += part; });
      child.once('error', rejectBoot);
      child.once('exit', code => rejectBoot(new Error('CLI 在 ready 前退出 ' + code + ': ' + stderr)));
      child.stdout.on('data', part => {
        stdout += part;
        if (stdout.includes('\n')) {
          try { resolve(JSON.parse(stdout.split('\n')[0]).url); } catch (error) { rejectBoot(error); }
        }
      });
    });
  }
  async function stop() {
    const finished = once(child, 'exit');
    child.kill('SIGTERM');
    const [code] = await finished;
    assert.equal(code, 0);
  }
  let base = await boot();
  const client = newClient();
  const workspaceId = randomUUID();
  async function post(route, body) {
    const response = await fetch(base + route, { method: 'POST', headers: {
      Authorization: 'Bearer demo-desktop', 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(response.status, 200);
    return response.json();
  }
  const created = await post('/sync/workspaces', { requestId: randomUUID(), workspaceId,
    localGeneration: randomUUID(), name: '进程重启测试', client });
  const change = createWord('跨进程保留');
  const request = { generation: created.data.generation, client, mutations: [change] };
  await post('/sync/workspaces/' + workspaceId + '/push', request);
  await stop();
  base = await boot();
  const retried = await post('/sync/workspaces/' + workspaceId + '/push', request);
  assert.equal(retried.data.receipts[0].status, 'duplicate');
  assert.equal(retried.data.headSeq, '1');
  const snap = await post('/sync/workspaces/' + workspaceId + '/snapshots', {
    generation: request.generation, requestId: randomUUID(), client });
  const response = await fetch(base + '/sync/workspaces/' + workspaceId + '/snapshots/' + snap.data.snapshotId + '?' +
    new URLSearchParams({ generation: request.generation, deviceId: client.deviceId }), {
    headers: { Authorization: 'Bearer demo-desktop' } });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).data.records[0].data.note, '跨进程保留');
});

test('HTTP：结构合法且请求未超限的超大单条记录保存拒绝回执，不推进 head', async t => {
  const h = await harness(t);
  const encounter = structuredClone(semantics.encounter);
  encounter.originalSentence = encounter.savedExcerpt = 'word ' + '\u0000'.repeat(14000);
  encounter.occurrenceRanges = encounter.excerptRanges = [{ start: 0, end: 4 }];
  encounter.annotation = { note: '' };
  const event = mutation('encounter', randomUUID(), 'append', encounter);
  const record = { entityType: event.entityType, entityId: event.entityId, revision: '1', deletedAt: null, data: encounter };
  // 转义后每个 NUL 占六个 JSON 字节；精确填到记录准入门槛以上、整个请求硬上限以下。
  const length = Math.ceil((MAX_BYTES - 4096 + 1 - bytes(record)) / 6);
  assert(length > 0 && length <= 20000);
  encounter.annotation.note = '\u0000'.repeat(length);
  assert(bytes(record) > MAX_BYTES - 4096);
  assert(bytes({ generation: h.generation, client: h.a, mutations: [event] }) < MAX_BYTES);
  const response = await h.push([event]);
  assert.equal(response.status, 200);
  assert.equal(response.value.data.receipts[0].status, 'rejected');
  assert.equal(response.value.data.receipts[0].error.code, 'RECORD_TOO_LARGE');
  assert.equal((await h.request(h.route(''))).value.data.headSeq, '0');
  assert.equal((await h.receipts([event.mutationId])).value.data.receipts[0].status, 'rejected');
});

test('HTTP：两端同步词库选择题的题源和选择，拒绝跨词与改变题包的重试', async t => {
  const h = await harness(t);
  const before = await h.cursor(h.b, 'browser-a');
  const data = structuredClone(semantics.practice);
  Object.assign(data, {mode:'meaning-choice', signal:'answer', correct:true, assisted:false});
  data.word.release = '0.0.5';
  data.origin.deviceId = h.a.deviceId;
  data.evidence.dictionaryQuestion = {releaseSha256:'c69eb80f44e8d8b00710cce3ac4de26d3eaf79cd2a2f6c92d63d06cc53402505', questionId:data.word.entryId + ':meaning_choice', kind:'meaning_choice', selectedChoiceId:'D'};
  const event = mutation('practice', randomUUID(), 'append', data);
  assert.equal((await h.push([event])).value.data.receipts[0].status, 'applied');
  const changes = await h.changes(before, h.b, 'browser-a');
  validate('ChangesResponse', changes.value);
  assert.deepEqual(changes.value.data.changes[0].record.data.evidence, data.evidence);
  const changed = structuredClone(data);
  changed.deviceSeq = '2'; changed.logicalClock = '2';
  changed.evidence.dictionaryQuestion.releaseSha256 = 'a'.repeat(64);
  assert.equal((await h.push([mutation('practice', randomUUID(), 'append', changed)])).value.data.receipts[0].error.code, 'ATTEMPT_BINDING_MISMATCH');
  changed.evidence.dictionaryQuestion.questionId = randomUUID() + ':meaning_choice';
  assert.equal((await h.push([mutation('practice', randomUUID(), 'append', changed)])).value.data.receipts[0].error.code, 'INVALID_DICTIONARY_QUESTION');
});
