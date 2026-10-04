'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startReferenceServer } = require('./server.cjs');

function isolationDirectory(args) {
  if (!args.length) return fs.mkdtempSync(path.join(os.tmpdir(), 'leximeet-lmsp-reference-'));
  if (args.length !== 2 || args[0] !== '--isolation-root' || !path.isAbsolute(args[1])) {
    throw new Error('只接受 --isolation-root 绝对路径，目录必须是专用空目录或已有参考库');
  }
  if (!fs.statSync(args[1]).isDirectory() || fs.lstatSync(args[1]).isSymbolicLink()) throw new Error('隔离根必须是真实目录');
  const isolated = fs.realpathSync(args[1]);
  const marker = path.join(isolated, '.lmsp-reference.json');
  if (!fs.existsSync(marker)) {
    if (fs.readdirSync(isolated).length) throw new Error('首次启动要求专用空目录');
    fs.writeFileSync(marker, JSON.stringify({ purpose: 'LMSP_LOCAL_REFERENCE_ONLY' }), { flag: 'wx', mode: 0o600 });
  } else if (JSON.parse(fs.readFileSync(marker, 'utf8')).purpose !== 'LMSP_LOCAL_REFERENCE_ONLY') {
    throw new Error('隔离目录标记无效');
  }
  return isolated;
}

// 默认创建独立临时库；重启测试可指定已有专用目录。演示 token 只对应注入的假账号。
let isolated;
try { isolated = isolationDirectory(process.argv.slice(2)); } catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
if (isolated) {
startReferenceServer({ referenceOnly: true, isolationRoot: isolated, databasePath: path.join(isolated, 'sync.sqlite'),
  identities: { 'demo-desktop': { accountSubject: 'demo-account', sessionId: 'desktop-session', clientKind: 'desktop' },
    'demo-browser': { accountSubject: 'demo-account', sessionId: 'browser-session', clientKind: 'browser' } } })
  .then(runtime => {
    console.log(JSON.stringify({ referenceOnly: true, url: runtime.url, isolatedData: isolated,
      identitySource: '本机注入假账号；演示 token 见联调文档' }));
    const stop = () => runtime.close().then(() => process.exit(0));
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  }).catch(error => { console.error(error.message); process.exitCode = 1; });
}
