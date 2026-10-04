'use strict';

// 在维护源生成本仓物料；不写消费端仓库，也不修改应用或个人数据。
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { build } = require('./export-reading-domain.cjs');
const root = path.resolve(__dirname, '..');
const read = name => JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
const write = (name, value) => fs.writeFileSync(path.join(root, name), JSON.stringify(value, null, 2) + '\n');
const sha = name => createHash('sha256').update(fs.readFileSync(path.join(root, name))).digest('hex');

function generate() {
  const domain = read('schemas/domain.v1.schema.json');
  const sync = read('schemas/sync-api.v1.schema.json');
  const configuration = read('contract.json');
  configuration.packageVersion = read('package.json').version;
  write('schemas/reading-domain.v1.schema.json', build());
  configuration.domainSha256 = sha('schemas/domain.v1.schema.json');
  write('contract.json', configuration);

  // OpenAPI 内嵌同一份定义供离线工具使用，转换引用但不另造第二套模型。
  function rebase(value, namespace) {
    if (Array.isArray(value)) return value.map(item => rebase(item, namespace));
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, key === '$ref'
      ? (item.startsWith(domain.$id) ? '#/components/schemas/Domain_' + item.split('/').at(-1)
        : item.startsWith('#/$defs/') ? '#/components/schemas/' + namespace + '_' + item.split('/').at(-1) : item)
      : rebase(item, namespace)]));
  }
  const api = read('openapi.json');
  api.info.version = configuration.apiVersion;
  api.info.description = api.info.description.replace(/候选 1\.[0-9]+\.[0-9]+(?:-rc\.[0-9]+)?/, '候选 ' + configuration.packageVersion);
  api.components.schemas = Object.fromEntries([['Domain', domain], ['Sync', sync]].flatMap(([namespace, source]) =>
    Object.entries(source.$defs).map(([name, value]) => [namespace + '_' + name, rebase(value, namespace)])));
  write('openapi.json', api);

  const manifest = read('shared-manifest.json');
  manifest.contractVersion = configuration.packageVersion;
  manifest.sha256 = Object.fromEntries(Object.keys(manifest.sha256).map(name => [name, sha(name)]));
  write('shared-manifest.json', manifest);
  console.log(JSON.stringify({ contractVersion: configuration.packageVersion, domainSha256: configuration.domainSha256, readingDomainSha256: sha('schemas/reading-domain.v1.schema.json') }));
}
if (require.main === module) generate();
module.exports = { generate };
