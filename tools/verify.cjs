'use strict';

// 合同独立离线验证。只读仓库文件，不访问 Schema $id URL，也不连接消费端或个人数据。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const Ajv2020 = require('ajv/dist/2020').default;
const addFormats = require('ajv-formats');
const root = path.resolve(__dirname, '..');
const read = name => JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
const digest = name => crypto.createHash('sha256').update(fs.readFileSync(path.join(root, name))).digest('hex');
// Dictionary v2 使用标准 JSON Schema 的 type 数组；只启用此合法表达，不放宽额外字段或类型校验。
const ajv = new Ajv2020({ strict: true, allowUnionTypes: true, allErrors: true, coerceTypes: false, useDefaults: false, removeAdditional: false });
addFormats(ajv);
const schemas = fs.readdirSync(path.join(root, 'schemas')).filter(name => name.endsWith('.json'));
for (const file of schemas) ajv.addSchema(read('schemas/' + file));
let definitions = 0;
for (const file of schemas) {
  const schema = read('schemas/' + file);
  assert(ajv.getSchema(schema.$id), '根 Schema 必须可离线编译');
  for (const name of Object.keys(schema.$defs || {})) {
    assert(ajv.getSchema(schema.$id + '#/$defs/' + name), name + ' 无法编译');
    definitions++;
  }
}

const config = read('contract.json');
assert.equal(config.domainSha256, digest('schemas/domain.v1.schema.json'));
assert.equal(config.apiVersion, '1.0.0');
assert.equal(config.status, config.transport === 'https-json' ? 'advance-design-baseline' : 'implementation-baseline');
assert.equal(config.packageVersion, '1.0.0-rc.3');
assert.equal(config.jointAcceptancePassed, false);
assert.equal(config.runtimeImplemented, false);
assert.equal(config.preReleaseCompatibility, 'none');
assert.equal(config.releasedDataPolicy, 'preserve-from-application-1.0.0');
const manifest = read('shared-manifest.json');
for (const [name, hash] of Object.entries(manifest.sha256)) assert.equal(digest(name), hash, name + ' 与共享快照不一致');
const profile = read('profiles/fsrs6-v1.json');
const golden = read('fixtures/fsrs-golden.json');
const domain = read('schemas/domain.v1.schema.json');
const semantics = read('fixtures/semantics.json');
const learningProfile = read('profiles/learning-sync-v1.json');
const learningVectors = read('fixtures/learning-rule-v2-vectors.json');
assert.equal(learningProfile.learningRuleVersion, learningVectors.ruleVersion);
assert.equal(learningVectors.cases.length, 25);
assert.deepEqual(domain.$defs.PracticeMode.enum, learningProfile.practiceModes);
assert.equal(learningProfile.profileId, config.mergeProfileId);
const eventExample = read('fixtures/learning-event-example.json');
const validateExample = ajv.getSchema(domain.$id + '#/$defs/PracticeData');
assert(validateExample(eventExample.mutation.data), ajv.errorsText(validateExample.errors));

for (const [type, name] of [['encounter','EncounterData'],['practice','PracticeData']]) {
  const validate = ajv.getSchema(domain.$id + '#/$defs/' + name);
  assert(validate(semantics[type]), type + ' 业务样例结构无效: ' + ajv.errorsText(validate.errors));
}
assert.equal(profile.profileId, golden.profileId);
assert.equal(profile.sourceRevision, golden.sourceRevision);
assert.equal(profile.parameters.length, 21);
assert.equal(profile.enableFuzzing, false);
assert.equal(golden.vectors.length, 8);
assert.deepEqual(golden.vectors.find(x => x.name === 'due-interval-sequence').events.map(x => x.intervalDays), [0,4,14,45,135,372,0,0,2,5,10,20,40]);

const primary = read('schemas/' + (config.transport === 'https-json' ? 'sync-api.v1.schema.json' : 'desktop-api.v1.schema.json'));
const cases = read('fixtures/contracts.json');
for (const fixture of cases) {
  const validate = ajv.getSchema((fixture.schema.startsWith('Host') ? read('schemas/browser-host.v1.schema.json').$id : primary.$id) + '#/$defs/' + fixture.schema);
  assert(validate, '未知样例结构 ' + fixture.schema);
  const actual = validate(fixture.value);
  assert.equal(actual, fixture.valid, fixture.name + ': ' + ajv.errorsText(validate.errors));
}

// 检查外部引用与 OpenAPI 操作参数，不把这个检查夸大为所有工具链兼容认证。
function pointer(document, fragment) {
  let node = document;
  for (const part of (fragment || '').split('/').filter(Boolean)) node = node?.[part.replace(/~1/g, '/').replace(/~0/g, '~')];
  return node;
}
function walk(node, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node);
  for (const value of Object.values(node)) if (value && typeof value === 'object') walk(value, visit);
}
if (config.transport === 'https-json') {
  const api = read('openapi.json');
  assert.equal(api.openapi, '3.1.1');
  assert.equal(api.info.version, config.apiVersion);
  const names = new Set();
  for (const [route, item] of Object.entries(api.paths)) for (const [verb, op] of Object.entries(item)) {
    assert(['get','post'].includes(verb));
    assert(!names.has(op.operationId), '重复 operationId');
    names.add(op.operationId);
    assert.deepEqual(op.security, [{clientBearer: []}]);
    for (const parameter of op.parameters) if (parameter.in === 'path') {
      assert(parameter.required && route.includes('{' + parameter.name + '}'));
    }
    for (const key of route.matchAll(/\{([^}]+)\}/g)) assert(op.parameters.some(p => p.in === 'path' && p.name === key[1]));
    assert(op.responses['200'].content['application/json']);
    walk(op, node => {
      if (!node.$ref) return;
      const [file, fragment] = node.$ref.split('#');
      if (!file) assert(pointer(api, fragment), '悬空 OpenAPI 内部引用 ' + node.$ref);
      else if (file.startsWith('./schemas/')) assert(pointer(read(file), fragment), '悬空 OpenAPI 引用 ' + node.$ref);
      else assert(ajv.getSchema(node.$ref), '未登记引用 ' + node.$ref);
    });
  }
  // 内嵌工件与原始定义逐字比较，防止只改 OpenAPI 或只改 Schema 导致两套事实。
  function rebase(value, namespace) {
    if (Array.isArray(value)) return value.map(x => rebase(x,namespace));
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([k,v]) => [k,k==='$ref' ?
      (v.startsWith(domain.$id) ? '#/components/schemas/Domain_'+v.split('/').at(-1) :
       v.startsWith('#/$defs/') ? '#/components/schemas/'+namespace+'_'+v.split('/').at(-1) : v) : rebase(v,namespace)]));
  }
  for (const [namespace,source] of [['Domain',domain],['Sync',primary]]) for (const [name,schema] of Object.entries(source.$defs)) {
    assert.deepEqual(api.components.schemas[namespace+'_'+name],rebase(schema,namespace), 'OpenAPI 内嵌结构漂移');
  }
  walk(api.components.schemas, node => { if (node.$ref) assert(pointer(api,node.$ref.split('#')[1]), '内嵌 Schema 引用失效'); });
  assert.equal(names.size, 9);
  const doc = fs.readFileSync(path.join(root, 'docs/接口规范.md'), 'utf8');
  for (const name of names) assert(doc.includes('### ' + name), '遗漏操作说明 ' + name);
} else {
  const methods = read('methods.json');
  const host = read('host-methods.json');
  assert.equal(host.length, 7);
  for (const item of host) {
    assert(cases.some(x=>x.valid && x.schema==='HostRequest' && x.value.method===item.method));
    assert(cases.some(x=>x.valid && x.schema==='HostResponse' && x.value.method===item.method));
  }
  assert.equal(methods.length, 61);
  assert.equal(new Set(methods.map(x => x.method)).size, methods.length);
  assert.equal(primary.$defs.Request.oneOf.length, methods.length);
  const doc = fs.readFileSync(path.join(root, 'docs/接口规范.md'), 'utf8');
  for (const method of methods) {
    assert(doc.includes('### ' + method.method), '遗漏方法说明');
    assert(cases.some(x => x.valid && x.value.method === method.method && x.schema === 'Request'));
    assert(cases.some(x => x.valid && x.value.method === method.method && x.schema === 'Response'));
    if (method.write) assert(primary.$defs[method.method + 'Params'].required.includes('mutationId'));
  }
}

let diagrams = 0;
const docs = ['README.md','CONTRIBUTING.md','CHANGELOG.md', ...fs.readdirSync(path.join(root, 'docs')).filter(x => x.endsWith('.md')).map(x => 'docs/' + x)];
for (const name of docs) {
  const text = fs.readFileSync(path.join(root, name), 'utf8');
  assert.equal((text.match(/^```/gm) || []).length % 2, 0, name + ' 代码围栏不完整');
  assert(!text.includes('/Users/') && !text.includes('docs/.chat/'), name + ' 混入私人路径');
  for (const [, target] of text.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
    if (/^[a-z]+:|^#/.test(target)) continue;
    const relative = target.split('#')[0];
    if (relative) assert(fs.existsSync(path.resolve(path.dirname(path.join(root,name)), relative)), name + ' 链接失效 ' + target);
  }
  diagrams += (text.match(/```mermaid/g) || []).length;
}
assert(diagrams >= 6, '开发者图解覆盖不足');
console.log(JSON.stringify({schemas: schemas.length, definitions, structuralCases: cases.length, diagrams, offline: true, runtimeIntegrationVerified: false}));
