'use strict';

// 客户端任务隔离的参考模型；服务端只能校验认证与消息，不能据自报 mode 推断真实 UI 状态。
const copy = value => structuredClone(value);
const fail = code => { throw Object.assign(new Error(code), { code }); };
class SyncLifecycle {
  constructor(workspace, accountSubject) {
    this.workspace = workspace; this.boundAccount = accountSubject;
    this.account = accountSubject; this.mode = 'independent'; this.epoch = 1;
    this.enabled = false; this.outbox = []; this.recovery = [];
  }
  signIn(account) {
    if (this.mode !== 'independent') fail('ACCOUNT_DISABLED');
    if (account !== this.boundAccount) fail('ACCOUNT_BINDING_MISMATCH');
    this.account = account; this.enabled = false;
  }
  enable() {
    if (this.mode !== 'independent' || !this.account || this.account !== this.boundAccount) fail('SYNC_DISABLED');
    this.enabled = true;
  }
  request() {
    if (this.mode !== 'independent' || !this.account || !this.enabled) fail('SYNC_DISABLED');
    return { workspace: this.workspace, account: this.account, epoch: this.epoch };
  }
  append(value) {
    if (this.mode !== 'independent') fail('WORKSPACE_FROZEN');
    this.outbox.push(copy(value));
  }
  connectDesktop() {
    this.mode = 'connected'; this.epoch++; this.enabled = false; this.account = null;
  }
  restoreIndependent() {
    this.mode = 'independent'; this.epoch++; this.enabled = false; this.account = null;
  }
  receive(context, receipt) {
    if (this.mode !== 'independent' || context.epoch !== this.epoch || context.account !== this.account || context.workspace !== this.workspace) {
      this.recovery.push({ context: copy(context), receipt: copy(receipt) }); return false;
    }
    return true;
  }
}
module.exports = { SyncLifecycle };
