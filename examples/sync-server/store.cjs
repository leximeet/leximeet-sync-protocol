'use strict';

const fs = require('node:fs');
const { attemptBinding } = require('../../tools/learning-reference.cjs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { randomUUID, randomBytes, createHmac, timingSafeEqual } = require('node:crypto');
const { ENTITY_TYPES, MAX_BYTES, PAGE_TARGET_BYTES, SyncError, reject, errorBody,
  bytes, validate, checkClient, checkData, hash, contract } = require('./validation.cjs');

/** 单进程、串行 SQLite 参考存储。生产服务需替换认证、数据库适配及运维设施。 */
class SyncDatabase {
  constructor({ databasePath, isolationRoot, now = Date.now, fault = () => {} }) {
    if (!isolationRoot || !databasePath) throw new Error('必须显式提供隔离目录和数据库路径');
    const isolated = fs.realpathSync(isolationRoot);
    const resolved = path.resolve(databasePath);
    const parent = fs.realpathSync(path.dirname(resolved));
    if (parent !== isolated && !parent.startsWith(isolated + path.sep)) throw new Error('数据库必须位于隔离目录内');
    if (fs.existsSync(resolved) && fs.lstatSync(resolved).isSymbolicLink()) throw new Error('数据库不能是符号链接');
    if (!fs.existsSync(resolved)) fs.closeSync(fs.openSync(resolved, 'wx', 0o600));
    this.db = new DatabaseSync(resolved);
    this.now = now;
    this.fault = fault;
    const tables = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
    if (tables.length) {
      const marker = tables.some(row => row.name === 'reference_meta') &&
        this.db.prepare("SELECT value FROM reference_meta WHERE key='purpose'").get()?.value;
      if (marker !== 'LMSP_LOCAL_REFERENCE_ONLY') {
        this.db.close();
        throw new Error('拒绝打开非 LMSP 联调数据库');
      }
      if (this.db.prepare("SELECT value FROM reference_meta WHERE key='domain_sha256'").get()?.value !== contract.domainSha256) {
        this.db.close();
        throw new Error('预发布联调库模型已变更，请在新隔离目录重建');
      }
    }
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA foreign_keys=ON;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS reference_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS workspaces (
        workspace_id TEXT PRIMARY KEY, account TEXT NOT NULL, generation TEXT NOT NULL,
        name TEXT NOT NULL, local_generation TEXT NOT NULL, head_seq TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS workspace_account ON workspaces(account);
      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY, account TEXT NOT NULL, client_kind TEXT NOT NULL,
        device_id TEXT NOT NULL, capability_hash TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS create_receipts (
        account TEXT NOT NULL, device_id TEXT NOT NULL, request_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL, response TEXT NOT NULL,
        PRIMARY KEY(account, device_id, request_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS records (
        workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), generation TEXT NOT NULL,
        entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, revision TEXT NOT NULL,
        data TEXT NOT NULL, deleted_at TEXT, commit_seq TEXT NOT NULL,
        PRIMARY KEY(workspace_id, generation, entity_type, entity_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS changes (
        workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), generation TEXT NOT NULL,
        seq TEXT NOT NULL, seq_length INTEGER NOT NULL, record TEXT NOT NULL, committed_at INTEGER NOT NULL,
        PRIMARY KEY(workspace_id, generation, seq)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS changes_order ON changes(workspace_id, generation, seq_length, seq);
      CREATE TABLE IF NOT EXISTS receipts (
        workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), generation TEXT NOT NULL,
        device_id TEXT NOT NULL, mutation_id TEXT NOT NULL, fingerprint TEXT NOT NULL, receipt TEXT NOT NULL,
        PRIMARY KEY(workspace_id, generation, device_id, mutation_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS practice_sequences (
        workspace_id TEXT NOT NULL, generation TEXT NOT NULL, origin_device TEXT NOT NULL,
        device_seq TEXT NOT NULL, entity_id TEXT NOT NULL,
        PRIMARY KEY(workspace_id, generation, origin_device, device_seq)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS attempt_bindings (
        workspace_id TEXT NOT NULL, generation TEXT NOT NULL, attempt_id TEXT NOT NULL, binding TEXT NOT NULL,
        PRIMARY KEY(workspace_id, generation, attempt_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS snapshots (
        snapshot_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id),
        generation TEXT NOT NULL, account TEXT NOT NULL, device_id TEXT NOT NULL,
        capability_hash TEXT NOT NULL, request_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
        head_seq TEXT NOT NULL, expires_at INTEGER NOT NULL, records TEXT NOT NULL,
        UNIQUE(workspace_id, generation, device_id, request_id)
      ) STRICT;
    `);
    this.db.prepare("INSERT OR IGNORE INTO reference_meta VALUES ('purpose', ?)").run('LMSP_LOCAL_REFERENCE_ONLY');
    this.db.prepare("INSERT OR IGNORE INTO reference_meta VALUES ('domain_sha256', ?)").run(contract.domainSha256);
    this.db.prepare("INSERT OR IGNORE INTO reference_meta VALUES ('cursor_secret', ?)").run(randomBytes(32).toString('hex'));
    this.secret = Buffer.from(this.db.prepare("SELECT value FROM reference_meta WHERE key='cursor_secret'").get().value, 'hex');
  }

  transaction(action) {
    // BEGIN IMMEDIATE 获得写锁以后才读取/增加 head；事务中不 await，提交可见顺序不会越号。
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  workspace(identity, id, generation) {
    const row = this.db.prepare('SELECT * FROM workspaces WHERE workspace_id=? AND account=?').get(id, identity.accountSubject);
    if (!row) reject('WORKSPACE_NOT_FOUND', 404);
    if (generation !== undefined && generation !== row.generation) reject('GENERATION_MISMATCH', 409);
    return row;
  }

  viewWorkspace(row) {
    return { workspaceId: row.workspace_id, generation: row.generation, name: row.name,
      headSeq: row.head_seq, supportedEntityTypes: [...ENTITY_TYPES] };
  }

  binding(identity, deviceId) {
    const row = this.db.prepare('SELECT * FROM sessions WHERE session_id=?').get(identity.sessionId);
    if (!row || row.account !== identity.accountSubject || row.client_kind !== identity.clientKind || row.device_id !== deviceId) {
      reject('DEVICE_BINDING_MISMATCH', 403);
    }
    return row;
  }

  bind(identity, client) {
    const capability = checkClient(client, identity);
    const prior = this.db.prepare('SELECT * FROM sessions WHERE session_id=?').get(identity.sessionId);
    if (prior && (prior.account !== identity.accountSubject || prior.device_id !== client.deviceId || prior.client_kind !== client.clientKind)) {
      reject('DEVICE_BINDING_MISMATCH', 403);
    }
    this.db.prepare(`INSERT INTO sessions VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET capability_hash=excluded.capability_hash`).run(
      identity.sessionId, identity.accountSubject, client.clientKind, client.deviceId, capability);
    return { device_id: client.deviceId, capability_hash: capability };
  }

  list(identity) {
    return { data: { items: this.db.prepare('SELECT * FROM workspaces WHERE account=? ORDER BY workspace_id')
      .all(identity.accountSubject).map(row => this.viewWorkspace(row)) } };
  }

  create(identity, request) {
    return this.transaction(() => {
      this.bind(identity, request.client);
      const previous = this.db.prepare('SELECT * FROM create_receipts WHERE account=? AND device_id=? AND request_id=?')
        .get(identity.accountSubject, request.client.deviceId, request.requestId);
      const fingerprint = hash(request);
      if (previous) {
        if (previous.fingerprint !== fingerprint) reject('IDEMPOTENCY_KEY_REUSED', 409);
        return JSON.parse(previous.response);
      }
      let row = this.db.prepare('SELECT * FROM workspaces WHERE workspace_id=?').get(request.workspaceId);
      if (row) {
        if (row.account !== identity.accountSubject) reject('WORKSPACE_NOT_FOUND', 404);
        if (row.local_generation !== request.localGeneration) reject('WORKSPACE_BINDING_MISMATCH', 409);
      } else {
        const count = this.db.prepare('SELECT COUNT(*) AS count FROM workspaces WHERE account=?').get(identity.accountSubject).count;
        if (count >= 20) reject('WORKSPACE_LIMIT', 409);
        this.db.prepare('INSERT INTO workspaces VALUES (?, ?, ?, ?, ?, ?)').run(
          request.workspaceId, identity.accountSubject, randomUUID(), request.name, request.localGeneration, '0');
        row = this.workspace(identity, request.workspaceId);
      }
      const response = { data: this.viewWorkspace(row) };
      this.db.prepare('INSERT INTO create_receipts VALUES (?, ?, ?, ?, ?)').run(
        identity.accountSubject, request.client.deviceId, request.requestId, fingerprint, JSON.stringify(response));
      return response;
    });
  }

  record(workspace, type, id) {
    const row = this.db.prepare('SELECT * FROM records WHERE workspace_id=? AND generation=? AND entity_type=? AND entity_id=?')
      .get(workspace.workspace_id, workspace.generation, type, id);
    return row ? { record: { entityType: type, entityId: id, revision: row.revision,
      deletedAt: row.deleted_at, data: JSON.parse(row.data) }, seq: row.commit_seq } : null;
  }

  /** 批内每一项独立落事务；业务失败也保存终态回执，系统故障则整项回滚。 */
  commit(identity, workspaceId, generation, client, mutation) {
    return this.transaction(() => {
      const workspace = this.workspace(identity, workspaceId, generation);
      this.bind(identity, client);
      const key = [workspaceId, generation, client.deviceId, mutation.mutationId];
      const previous = this.db.prepare('SELECT * FROM receipts WHERE workspace_id=? AND generation=? AND device_id=? AND mutation_id=?').get(...key);
      const fingerprint = hash(mutation);
      if (previous) {
        if (previous.fingerprint !== fingerprint) return this.receipt(mutation, 'rejected', 'IDEMPOTENCY_KEY_REUSED');
        const receipt = JSON.parse(previous.receipt);
        if (receipt.status === 'applied') receipt.status = 'duplicate';
        return receipt;
      }
      const current = this.record(workspace, mutation.entityType, mutation.entityId);
      let receipt, next;
      if (mutation.operation === 'append' && current) {
        receipt = hash(current.record.data) === hash(mutation.data) ?
          this.receipt(mutation, 'duplicate', null, current.seq) : this.receipt(mutation, 'rejected', 'EVENT_ID_REUSED');
      } else if (mutation.operation === 'create' && current) {
        receipt = this.receipt(mutation, 'conflict', current.record.deletedAt ? 'ENTITY_DELETED' : 'REVISION_CONFLICT');
      } else if (!['create', 'append'].includes(mutation.operation) && !current) {
        receipt = this.receipt(mutation, 'rejected', 'ENTITY_NOT_FOUND');
      } else if (current && current.record.revision !== mutation.baseRevision) {
        receipt = this.receipt(mutation, 'conflict', 'REVISION_CONFLICT');
      } else if (current?.record.deletedAt && mutation.operation === 'patch') {
        receipt = this.receipt(mutation, 'conflict', 'ENTITY_DELETED');
      } else {
        next = current ? structuredClone(current.record) : {
          entityType: mutation.entityType, entityId: mutation.entityId, revision: '0', deletedAt: null, data: mutation.data };
        next.revision = (BigInt(next.revision) + 1n).toString();
        if (mutation.operation === 'patch') next.data = { ...next.data, ...mutation.data };
        if (mutation.operation === 'delete') next.deletedAt = new Date(this.now()).toISOString();
        if (mutation.operation === 'restore') next.deletedAt = null;
        try {
          checkData(next.entityType, next.entityId, next.data, workspaceId,
            (type, id) => this.record(workspace, type, id), this.now());
          this.checkPractice(workspace, next);
          // 为分页 envelope 与 HMAC 游标保留预算；超大实体在提交前拒绝，避免永久卡住游标。
          if (bytes(next) > MAX_BYTES - 4096) reject('RECORD_TOO_LARGE');
        } catch (error) {
          if (!(error instanceof SyncError)) throw error;
          receipt = this.receipt(mutation, 'rejected', error.code);
          next = null;
        }
      }
      if (next) {
        const seq = (BigInt(workspace.head_seq) + 1n).toString();
        if (seq.length > 40 || next.revision.length > 40) throw new Error('序号超出合同范围');
        this.db.prepare(`INSERT INTO records VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(workspace_id, generation, entity_type, entity_id) DO UPDATE SET
          revision=excluded.revision, data=excluded.data, deleted_at=excluded.deleted_at, commit_seq=excluded.commit_seq`).run(
          workspaceId, generation, next.entityType, next.entityId, next.revision, JSON.stringify(next.data), next.deletedAt, seq);
        this.fault('afterRecord', mutation);
        this.db.prepare('UPDATE workspaces SET head_seq=? WHERE workspace_id=?').run(seq, workspaceId);
        this.db.prepare('INSERT INTO changes VALUES (?, ?, ?, ?, ?, ?)').run(
          workspaceId, generation, seq, seq.length, JSON.stringify(next), this.now());
        if (next.entityType === 'practice') {
          this.db.prepare('INSERT INTO practice_sequences VALUES (?, ?, ?, ?, ?)').run(
            workspaceId, generation, next.data.origin.deviceId, next.data.deviceSeq, next.entityId);
          this.db.prepare('INSERT OR IGNORE INTO attempt_bindings VALUES (?, ?, ?, ?)').run(
            workspaceId, generation, next.data.attemptId, attemptBinding(next.data));
        }
        this.fault('afterLog', mutation);
        receipt = this.receipt(mutation, 'applied', null, seq);
      }
      this.db.prepare('INSERT INTO receipts VALUES (?, ?, ?, ?, ?, ?)').run(...key, fingerprint, JSON.stringify(receipt));
      this.fault('afterReceipt', mutation);
      this.fault('beforeCommit', mutation);
      return receipt;
    });
  }

  receipt(mutation, status, code = null, seq = null) {
    return { mutationId: mutation.mutationId, status, entity: null, error: code ? errorBody(code) : null, commitSeq: seq };
  }

  checkPractice(workspace, next) {
    if (next.entityType !== 'practice') return;
    const data = next.data;
    const sequence = this.db.prepare(`SELECT entity_id FROM practice_sequences
      WHERE workspace_id=? AND generation=? AND origin_device=? AND device_seq=?`).get(
      workspace.workspace_id, workspace.generation, data.origin.deviceId, data.deviceSeq);
    if (sequence && sequence.entity_id !== next.entityId) reject('DEVICE_SEQUENCE_REUSED');
    const attempt = this.db.prepare('SELECT binding FROM attempt_bindings WHERE workspace_id=? AND generation=? AND attempt_id=?')
      .get(workspace.workspace_id, workspace.generation, data.attemptId);
    if (attempt && attempt.binding !== attemptBinding(data)) reject('ATTEMPT_BINDING_MISMATCH');
  }

  push(identity, id, request) {
    // 调用者先对整批结构/UTF-8 帧做了校验；这里先校验身份、世代、能力，再写第一项。
    this.workspace(identity, id, request.generation);
    checkClient(request.client, identity);
    this.transaction(() => this.bind(identity, request.client));
    const receipts = request.mutations.map(mutation => this.commit(identity, id, request.generation, request.client, mutation));
    return { data: { generation: request.generation, receipts, headSeq: this.workspace(identity, id).head_seq } };
  }

  receipts(identity, id, request) {
    this.workspace(identity, id, request.generation);
    this.binding(identity, request.deviceId);
    const receipts = [], unknownMutationIds = [];
    const select = this.db.prepare('SELECT receipt FROM receipts WHERE workspace_id=? AND generation=? AND device_id=? AND mutation_id=?');
    for (const mutationId of request.mutationIds) {
      const row = select.get(id, request.generation, request.deviceId, mutationId);
      if (row) receipts.push(JSON.parse(row.receipt)); else unknownMutationIds.push(mutationId);
    }
    return { data: { receipts, unknownMutationIds } };
  }

  scope(identity, workspace, binding) {
    return { account: identity.accountSubject, workspace: workspace.workspace_id, generation: workspace.generation,
      device: binding.device_id, capabilities: binding.capability_hash };
  }

  cursor(kind, scope, fields) {
    const payload = Buffer.from(JSON.stringify({ v: 1, kind, ...scope, ...fields, issuedAt: this.now() })).toString('base64url');
    const signature = createHmac('sha256', this.secret).update(payload).digest('base64url');
    const result = payload + '.' + signature;
    if (result.length > 1024) throw new Error('游标超出合同范围');
    return result;
  }

  decodeCursor(value, kind, scope) {
    if (typeof value !== 'string' || value.length > 1024 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value)) reject('INVALID_CURSOR', 422);
    const [payload, encodedSignature] = value.split('.');
    const expected = createHmac('sha256', this.secret).update(payload).digest();
    const signature = Buffer.from(encodedSignature, 'base64url');
    if (signature.length !== expected.length || !timingSafeEqual(signature, expected)) reject('INVALID_CURSOR', 422);
    let parsed;
    try { parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { reject('INVALID_CURSOR'); }
    if (parsed.v !== 1 || parsed.kind !== kind) reject('INVALID_CURSOR');
    for (const [key, wanted] of Object.entries(scope)) {
      if (parsed[key] !== wanted) reject(key === 'capabilities' ? 'CAPABILITY_MISMATCH' : 'CURSOR_SCOPE_MISMATCH', 409);
    }
    if (!Number.isSafeInteger(parsed.issuedAt) || this.now() - parsed.issuedAt > 30 * 86400000 || parsed.issuedAt > this.now()) {
      reject('CURSOR_EXPIRED', 410);
    }
    return parsed;
  }

  snapshot(identity, id, request) {
    return this.transaction(() => {
      const workspace = this.workspace(identity, id, request.generation);
      const binding = this.bind(identity, request.client);
      const previous = this.db.prepare('SELECT * FROM snapshots WHERE workspace_id=? AND generation=? AND device_id=? AND request_id=?')
        .get(id, request.generation, request.client.deviceId, request.requestId);
      if (previous) {
        if (previous.fingerprint !== hash(request)) reject('IDEMPOTENCY_KEY_REUSED', 409);
        if (previous.expires_at <= this.now()) reject('SNAPSHOT_EXPIRED', 410);
        return this.snapshotView(previous);
      }
      const records = this.db.prepare('SELECT entity_type, entity_id FROM records WHERE workspace_id=? AND generation=? ORDER BY entity_type, entity_id')
        .all(id, request.generation).map(row => this.record(workspace, row.entity_type, row.entity_id).record);
      const row = { snapshot_id: randomUUID(), generation: workspace.generation, head_seq: workspace.head_seq, expires_at: this.now() + 1800000 };
      this.db.prepare('INSERT INTO snapshots VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        row.snapshot_id, id, workspace.generation, identity.accountSubject, request.client.deviceId,
        binding.capability_hash, request.requestId, hash(request), row.head_seq, row.expires_at, JSON.stringify(records));
      return this.snapshotView(row);
    });
  }

  snapshotView(row) {
    return { data: { snapshotId: row.snapshot_id, generation: row.generation, headSeq: row.head_seq,
      expiresAt: new Date(row.expires_at).toISOString() } };
  }

  snapshotPage(identity, id, snapshotId, query) {
    const workspace = this.workspace(identity, id, query.generation);
    const binding = this.binding(identity, query.deviceId);
    const row = this.db.prepare('SELECT * FROM snapshots WHERE snapshot_id=? AND workspace_id=? AND account=?')
      .get(snapshotId, id, identity.accountSubject);
    if (!row) reject('SNAPSHOT_NOT_FOUND', 404);
    if (row.generation !== query.generation) reject('GENERATION_MISMATCH', 409);
    if (row.device_id !== query.deviceId) reject('DEVICE_BINDING_MISMATCH', 403);
    if (row.capability_hash !== binding.capability_hash) reject('CAPABILITY_MISMATCH', 409);
    if (row.expires_at <= this.now()) reject('SNAPSHOT_EXPIRED', 410);
    const scope = this.scope(identity, workspace, binding);
    const cursor = query.cursor ? this.decodeCursor(query.cursor, 'snapshot', scope) : { offset: 0, snapshotId };
    if (cursor.snapshotId !== snapshotId || !Number.isInteger(cursor.offset) || cursor.offset < 0) reject('INVALID_CURSOR');
    const records = JSON.parse(row.records);
    if (cursor.offset > records.length) reject('INVALID_CURSOR');
    return this.page(records.slice(cursor.offset, cursor.offset + query.limit), selected => {
      const offset = cursor.offset + selected.length;
      const complete = offset === records.length;
      return { data: { snapshotId, generation: row.generation, headSeq: row.head_seq, records: selected,
        nextPageCursor: complete ? null : this.cursor('snapshot', scope, { snapshotId, offset }), complete,
        nextSyncCursor: complete ? this.cursor('changes', scope, { after: row.head_seq, head: null }) : null } };
    });
  }

  changes(identity, id, query) {
    const workspace = this.workspace(identity, id, query.generation);
    const binding = this.binding(identity, query.deviceId);
    const scope = this.scope(identity, workspace, binding);
    const cursor = this.decodeCursor(query.cursor, 'changes', scope);
    validate('Revision', cursor.after, require('../../schemas/domain.v1.schema.json'));
    if (cursor.head !== null) validate('Revision', cursor.head, require('../../schemas/domain.v1.schema.json'));
    const head = cursor.head ?? workspace.head_seq;
    if (BigInt(cursor.after) > BigInt(head) || BigInt(head) > BigInt(workspace.head_seq)) reject('INVALID_CURSOR');
    const rows = this.db.prepare(`SELECT seq, record FROM changes WHERE workspace_id=? AND generation=?
      AND (seq_length > ? OR (seq_length = ? AND seq > ?))
      AND (seq_length < ? OR (seq_length = ? AND seq <= ?))
      ORDER BY seq_length, seq LIMIT ?`).all(
      id, workspace.generation, cursor.after.length, cursor.after.length, cursor.after, head.length, head.length, head, query.limit);
    const changes = rows.map(row => ({ seq: row.seq, record: JSON.parse(row.record) }));
    return this.page(changes, selected => {
      const after = selected.at(-1)?.seq ?? cursor.after;
      const complete = after === head;
      return { data: { generation: workspace.generation, changes: selected,
        nextCursor: this.cursor('changes', scope, { after, head: complete ? null : head }), complete, headSeq: head } };
    });
  }

  page(items, build) {
    const selected = [];
    for (const item of items) {
      const candidate = build([...selected, item]);
      const size = bytes(candidate);
      if (size > MAX_BYTES && !selected.length) reject('RECORD_TOO_LARGE', 413);
      if (selected.length && (size > MAX_BYTES || size > PAGE_TARGET_BYTES)) break;
      selected.push(item);
    }
    const result = build(selected);
    if (bytes(result) > MAX_BYTES) reject('RESPONSE_TOO_LARGE', 413);
    return result;
  }

  close() { this.db.close(); }
}

module.exports = { SyncDatabase };
