'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { SyncLifecycle } = require('../tools/sync-lifecycle-reference.cjs');
test('连接桌面后独立账号退出，所有插件同步入口停止', () => {
  const b = new SyncLifecycle('A', 'account-A'); b.enable(); b.append({ fact: 'local' });
  b.connectDesktop();
  assert.equal(b.account, null); assert.equal(b.enabled, false);
  assert.throws(() => b.request(), /SYNC_DISABLED/);
  assert.throws(() => b.append({ fact: 'wrong-owner' }), /WORKSPACE_FROZEN/);
  assert.throws(() => b.signIn('account-A'), /ACCOUNT_DISABLED/);
  assert.deepEqual(b.outbox, [{ fact: 'local' }]);
});
test('插件退出自身会话不影响同账号的 Desktop 同步', () => {
  const b = new SyncLifecycle('A', 'same-account'), d = new SyncLifecycle('B', 'same-account');
  b.enable(); d.enable(); b.connectDesktop();
  assert.equal(d.request().workspace, 'B');
});
test('旧同步响应保留原工作区身份，不落入活动桌面或恢复后的 A', () => {
  const b = new SyncLifecycle('A', 'account-A'); b.enable(); const pending = b.request();
  b.connectDesktop(); assert.equal(b.receive(pending, { applied: true }), false);
  assert.equal(b.recovery[0].context.workspace, 'A');
  b.restoreIndependent(); b.signIn('account-A'); b.enable();
  assert.equal(b.receive(pending, { applied: true }), false);
});
test('恢复独立保留资料归属，重新登录不自动启用同步', () => {
  const b = new SyncLifecycle('A', 'account-A'); b.enable(); b.connectDesktop(); b.restoreIndependent();
  assert.equal(b.account, null); assert.equal(b.enabled, false); assert.equal(b.boundAccount, 'account-A');
  b.signIn('account-A'); assert.throws(() => b.request(), /SYNC_DISABLED/);
  b.enable(); assert.equal(b.request().workspace, 'A');
});
test('封存资料不能因登录另一账号而静默上传', () => {
  const b = new SyncLifecycle('A', 'account-A'); b.connectDesktop(); b.restoreIndependent();
  assert.throws(() => b.signIn('account-B'), /ACCOUNT_BINDING_MISMATCH/);
  assert.equal(b.account, null); assert.equal(b.enabled, false);
});
