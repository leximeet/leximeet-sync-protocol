'use strict';

// 此入口只有本机 HTTP；测试身份是显式注入的假账号，不能连接生产账号服务。
const http = require('node:http');
const { SyncDatabase } = require('./store.cjs');
const { ENTITY_TYPES, MAX_BYTES, SyncError, reject, errorBody, validate, query,
  parseJson, contract, bytes } = require('./validation.cjs');
const PREFIX = '/app-api/leximeet/v1';

function authenticate(request, identities) {
  const authorization = request.headers.authorization;
  if (!authorization || !/^Bearer [A-Za-z0-9._~-]+$/.test(authorization)) reject('UNAUTHORIZED', 401);
  const token = authorization.slice(7);
  if (!Object.hasOwn(identities, token)) reject('UNAUTHORIZED', 401);
  const identity = identities[token];
  return identity;
}

async function body(request, schema) {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers['content-type'] || '')) reject('UNSUPPORTED_CONTENT_TYPE', 415);
  if (request.headers['content-encoding'] && request.headers['content-encoding'] !== 'identity') reject('UNSUPPORTED_CONTENT_ENCODING', 415);
  if (Number(request.headers['content-length']) > MAX_BYTES) reject('REQUEST_TOO_LARGE', 413);
  const chunks = [];
  let length = 0;
  // 超限时释放缓存并继续排空请求；不销毁 socket，调用者仍能收到完整 413 JSON。
  await new Promise((resolve, rejectBody) => {
    let overflow = false;
    request.on('data', chunk => {
      length += chunk.length;
      if (length > MAX_BYTES && !overflow) {
        overflow = true;
        chunks.length = 0;
        rejectBody(new SyncError('REQUEST_TOO_LARGE', 413));
      } else if (!overflow) chunks.push(chunk);
    });
    request.once('end', resolve);
    request.once('error', rejectBody);
    request.once('aborted', () => rejectBody(new SyncError('REQUEST_ABORTED', 422)));
  });
  const value = parseJson(Buffer.concat(chunks));
  return validate(schema, value);
}

function respond(response, status, value) {
  const data = JSON.stringify(value);
  if (Buffer.byteLength(data, 'utf8') > MAX_BYTES) {
    status = 413;
    value = { error: errorBody('RESPONSE_TOO_LARGE') };
  }
  const encoded = JSON.stringify(value);
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(encoded), 'X-Content-Type-Options': 'nosniff' });
  response.end(encoded);
}

/** 调用者明确提供临时隔离根与测试身份；host 固定为 127.0.0.1，不能配置为 0.0.0.0。 */
async function startReferenceServer(options) {
  if (options.referenceOnly !== true || process.env.NODE_ENV === 'production') throw new Error('该服务仅允许显式启用本机参考模式');
  if (!options.identities || !Object.keys(options.identities).length) throw new Error('必须显式注入隔离测试身份');
  for (const identity of Object.values(options.identities)) {
    if (!identity || typeof identity.accountSubject !== 'string' || typeof identity.sessionId !== 'string' ||
        !identity.accountSubject || !identity.sessionId || !['desktop', 'browser'].includes(identity.clientKind) ||
        identity.accountSubject.length > 80 || identity.sessionId.length > 80) throw new Error('测试身份无效');
  }
  const store = new SyncDatabase(options);
  const server = http.createServer(async (request, response) => {
    try {
      // 禁止网页或扩展内容页面跨 Origin 使用这些演示 token；无 CORS 授权。
      if (request.headers.origin || request.headers['sec-fetch-site'] === 'cross-site') reject('BROWSER_ORIGIN_FORBIDDEN', 403);
      const identity = authenticate(request, options.identities);
      const url = new URL(request.url, 'http://127.0.0.1');
      if (!url.pathname.startsWith(PREFIX + '/sync/')) reject('NOT_FOUND', 404);
      const route = url.pathname.slice(PREFIX.length);
      let result;
      if (route === '/sync/capabilities' && request.method === 'GET') {
        query(url, []);
        result = { data: { apiVersion: '1.0.0', contractVersion: contract.packageVersion,
          entityTypes: [...ENTITY_TYPES], algorithmProfileIds: ['leximeet.fsrs6/1'],
          learningRuleVersions: ['leximeet.learning/2'], mergeProfileIds: ['leximeet.learning-sync/1'],
          maxBatchItems: 100, maxBodyBytes: MAX_BYTES, maxResponseBytes: MAX_BYTES,
          changeRetentionDays: 30, snapshotLeaseSeconds: 1800 } };
      } else if (route === '/sync/workspaces') {
        query(url, []);
        if (request.method === 'GET') result = store.list(identity);
        else if (request.method === 'POST') result = store.create(identity, await body(request, 'CreateWorkspaceRequest'));
        else reject('METHOD_NOT_ALLOWED', 405);
      } else {
        const match = /^\/sync\/workspaces\/([^/]+)(?:\/(push|changes|snapshots|receipts\/query)(?:\/([^/]+))?)?$/.exec(route);
        if (!match) reject('NOT_FOUND', 404);
        const [, id, operation, snapshotId] = match;
        validate('Uuid', id, require('../../schemas/domain.v1.schema.json'));
        if (!operation && request.method === 'GET') {
          query(url, []);
          result = { data: store.viewWorkspace(store.workspace(identity, id)) };
        } else if (operation === 'push' && !snapshotId && request.method === 'POST') {
          query(url, []);
          result = store.push(identity, id, await body(request, 'PushRequest'));
        } else if (operation === 'receipts/query' && !snapshotId && request.method === 'POST') {
          query(url, []);
          result = store.receipts(identity, id, await body(request, 'ReceiptsRequest'));
        } else if (operation === 'changes' && !snapshotId && request.method === 'GET') {
          result = store.changes(identity, id, query(url, ['cursor', 'generation', 'deviceId'], ['limit']));
        } else if (operation === 'snapshots' && !snapshotId && request.method === 'POST') {
          query(url, []);
          result = store.snapshot(identity, id, await body(request, 'SnapshotRequest'));
        } else if (operation === 'snapshots' && snapshotId && request.method === 'GET') {
          validate('Uuid', snapshotId, require('../../schemas/domain.v1.schema.json'));
          result = store.snapshotPage(identity, id, snapshotId, query(url, ['generation', 'deviceId'], ['cursor', 'limit']));
        } else reject('METHOD_NOT_ALLOWED', 405);
      }
      if (bytes(result) > MAX_BYTES) throw new Error('有界响应不应超过预算');
      respond(response, 200, result);
    } catch (error) {
      const known = error instanceof SyncError;
      respond(response, known ? error.status : 500,
        { error: errorBody(known ? error.code : 'INTERNAL_ERROR', known ? error.retryable : true) });
      request.resume();
    }
  });
  server.requestTimeout = 10000;
  server.headersTimeout = 10000;
  try {
    await new Promise((resolve, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(options.port ?? 0, '127.0.0.1', resolve);
    });
  } catch (error) { store.close(); throw error; }
  return {
    url: `http://127.0.0.1:${server.address().port}${PREFIX}`, isolationRoot: options.isolationRoot,
    close: async () => {
      await new Promise((resolve, rejectClose) => server.close(error => error ? rejectClose(error) : resolve()));
      store.close();
    },
  };
}

module.exports = { startReferenceServer };
