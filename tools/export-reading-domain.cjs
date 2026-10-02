'use strict';

// 从维护源裁剪可达定义，供 LMCP 保存小型离线快照；消费端不在运行时跨仓加载。
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const read = file => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
function build() {
  const config = read('reading-domain-export.json'), source = read(config.source), names = new Set();
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (node.$ref?.startsWith('#/$defs/')) include(node.$ref.split('/').at(-1));
    for (const value of Object.values(node)) visit(value);
  }
  function include(name) {
    if (names.has(name)) return;
    assert(source.$defs[name], '不存在的共享定义：' + name);
    names.add(name); visit(source.$defs[name]);
  }
  config.roots.forEach(include);
  return {
    $schema: source.$schema,
    $id: 'https://leximeet.github.io/contracts/reading-domain.v1.schema.json',
    title: '词身份与采集只读结构：由 LMSP 共享模型裁剪生成',
    $defs: Object.fromEntries(Object.entries(source.$defs).filter(([name]) => names.has(name))),
  };
}
if (require.main === module) {
  const config = read('reading-domain-export.json'), output = build();
  if (process.argv.includes('--write')) fs.writeFileSync(path.join(root, config.target), JSON.stringify(output, null, 2) + '\n');
  else assert.deepEqual(read(config.target), output, '本机共享快照与维护源不一致');
  console.log('已验证本机共享模型：' + Object.keys(output.$defs).length + ' 个定义');
}
module.exports = { build };
