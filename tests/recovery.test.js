import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openControl } from '../src/control/database.js';
import { exportEvidence, verifyEvidence } from '../src/control/evidence.js';
import { acceptReceipt } from '../src/control/receipts.js';
import {
  acceptRecoveryResponse,
  closeRecovery,
  listRecoveries,
  recoveryReport,
  recoveryRequest,
  startRecovery
} from '../src/control/recovery.js';
import { answerRecovery } from '../src/panel/recovery.js';
import { receiveEnvelope } from '../src/panel/inbox.js';
import { fingerprint } from '../src/wire/signing.js';
import { at, code, emit, queued, setup, signed } from './support.js';

function observe(panel, key, envelopes, minute) {
  const results = [];
  for (const envelope of envelopes) {
    results.push(receiveEnvelope(panel, envelope, key, at(minute)).receipt);
    minute += 1;
  }
  return results;
}

function roundTrip(ctx, panel, session, minute, { budget = null } = {}) {
  const request = recoveryRequest(ctx.control, session, at(minute), budget === null ? {} : { budget });
  if (request.items.length === 0) {
    return { request, answer: null, imported: null };
  }
  const answer = answerRecovery(panel, request);
  const imported = acceptRecoveryResponse(ctx.control, answer, at(minute + 1));
  return { request, answer, imported };
}

test('对账按范围区分已应用、被越过与未取得证据三类状态', t => {
  const ctx = setup(t);
  const panel = ctx.panel('alpha');
  const key = ctx.keys.alpha.privateKey;
  emit(ctx, { expiresAt: at(40) });
  emit(ctx, { requestId: 'second', issuedAt: at(1), expiresAt: at(40) }, at(1));
  emit(ctx, { requestId: 'third', issuedAt: at(2), expiresAt: at(40) }, at(2));
  const envelopes = queued(ctx, 'alpha', at(3));
  // 断联中先拿到第 3 版（成为前沿），再收到第 1 版（被越过）；第 2 版从未观察。
  receiveEnvelope(panel, envelopes[2], key, at(3));
  receiveEnvelope(panel, envelopes[0], key, at(4));

  const started = startRecovery(ctx.control, {
    session: 'ridge-check', station: 'alpha', topic: 'detour', budget: 2
  }, at(5));
  assert.equal(started.remaining, 3);
  assert.deepEqual(started.scope, { from: 1, to: 3 });

  const first = roundTrip(ctx, panel, 'ridge-check', 6, { budget: 2 });
  assert.deepEqual(first.request.items.map(item => item.sequence), [1, 2]);
  assert.equal(first.imported.observed, 1);
  assert.equal(first.imported.unobserved, 1);
  assert.equal(first.imported.accepted[0].state, 'superseded');
  assert.deepEqual(first.imported.unobservedItems, [{ topic: 'detour', sequence: 2 }]);
  assert.equal(first.imported.remaining, 2);

  const report = recoveryReport(ctx.control, 'ridge-check', at(8));
  const bySequence = Object.fromEntries(report.items.map(item => [item.sequence, item]));
  assert.equal(bySequence[1].state, 'superseded');
  assert.equal(bySequence[1].headSequence, 3);
  assert.equal(bySequence[2].state, 'unconfirmed');
  assert.equal(bySequence[2].deliverable, true);
  assert.equal(bySequence[3].state, 'unconfirmed');
  assert.deepEqual(report.counts, { applied: 0, superseded: 1, unconfirmed: 2 });
  assert.equal(report.complete, false);
  assert.equal(report.rounds, 1);
  assert.equal(report.fragments, 2);
});

test('通信预算只够一部分时保存进度，下一轮从未确认位置接着办理', t => {
  const ctx = setup(t);
  const panel = ctx.panel('alpha');
  const key = ctx.keys.alpha.privateKey;
  for (const requestId of ['r1', 'r2', 'r3', 'r4']) {
    emit(ctx, { requestId, issuedAt: at(0), expiresAt: at(40) }, at(0));
  }
  const envelopes = queued(ctx, 'alpha', at(1));
  observe(panel, key, envelopes, 1);

  startRecovery(ctx.control, { session: 'budgeted', station: 'alpha', topic: 'detour', budget: 2 }, at(2));
  const first = roundTrip(ctx, panel, 'budgeted', 3, { budget: 2 });
  assert.deepEqual(first.request.items.map(item => item.sequence), [1, 2]);
  assert.equal(first.imported.remaining, 2);

  // 更小的轮次预算同样允许；超过会话预算被拒绝。
  assert.throws(() => recoveryRequest(ctx.control, 'budgeted', at(4), { budget: 3 }), code('invalid_input'));
  const second = roundTrip(ctx, panel, 'budgeted', 5, { budget: 1 });
  assert.deepEqual(second.request.items.map(item => item.sequence), [3]);
  const third = roundTrip(ctx, panel, 'budgeted', 7);
  assert.deepEqual(third.request.items.map(item => item.sequence), [4]);
  assert.equal(third.request.complete, false);

  const empty = recoveryRequest(ctx.control, 'budgeted', at(9));
  assert.deepEqual(empty.items, []);
  assert.equal(empty.complete, true);
  assert.equal(empty.remaining, 0);

  const report = recoveryReport(ctx.control, 'budgeted', at(9));
  assert.equal(report.complete, true);
  assert.equal(report.counts.applied, 4);
  assert.equal(report.rounds, 3);
  assert.equal(report.fragments, 4);
});

test('重复回传同一核对片段结论一致，未观察标记不能推翻已确认证据', t => {
  const ctx = setup(t);
  const panel = ctx.panel('alpha');
  const key = ctx.keys.alpha.privateKey;
  emit(ctx, { expiresAt: at(40) });
  emit(ctx, { requestId: 'second', issuedAt: at(1), expiresAt: at(40) }, at(1));
  const envelopes = queued(ctx, 'alpha', at(2));
  receiveEnvelope(panel, envelopes[1], key, at(2));

  startRecovery(ctx.control, { session: 'replay', station: 'alpha', topic: 'detour', budget: 2 }, at(3));
  const request = recoveryRequest(ctx.control, 'replay', at(4));
  const answer = answerRecovery(panel, request);
  const imported = acceptRecoveryResponse(ctx.control, answer, at(5));
  assert.deepEqual(imported.accepted.map(item => item.replayed), [false]);
  assert.equal(imported.unobserved, 1);

  // 中心再次收到同一片段：收据幂等重放，轮次增加，结论不变。
  const again = acceptRecoveryResponse(ctx.control, answer, at(6));
  assert.deepEqual(again.accepted.map(item => item.replayed), [true]);
  assert.equal(again.unobserved, 1);
  const report = recoveryReport(ctx.control, 'replay', at(7));
  const states = Object.fromEntries(report.items.map(item => [item.sequence, item.state]));
  assert.deepEqual(states, { 1: 'unconfirmed', 2: 'applied' });

  // 伪造把已确认版本标为未观察的回应，不会降级既有结论。
  const hostile = structuredClone(answer);
  hostile.items = hostile.items.map(item => ({ ...item, status: 'unobserved', receipt: null }));
  const ignored = acceptRecoveryResponse(ctx.control, hostile, at(8));
  assert.equal(ignored.unobserved, 2);
  const after = recoveryReport(ctx.control, 'replay', at(8));
  assert.equal(after.items.find(item => item.sequence === 2).state, 'applied');
});

test('设备在两个回传片段之间重启，原始收据逐字节恢复且可复验', t => {
  const ctx = setup(t, { durable: true });
  let panel = ctx.panel('alpha');
  const key = ctx.keys.alpha.privateKey;
  emit(ctx, { expiresAt: at(40) });
  emit(ctx, { requestId: 'second', issuedAt: at(1), expiresAt: at(40) }, at(1));
  const envelopes = queued(ctx, 'alpha', at(2));
  const firstReceipt = receiveEnvelope(panel, envelopes[0], key, at(2)).receipt;
  ctx.close(panel);

  startRecovery(ctx.control, { session: 'restart', station: 'alpha', topic: 'detour', budget: 1 }, at(3));
  const firstRequest = recoveryRequest(ctx.control, 'restart', at(4));
  panel = ctx.panel('alpha');
  const firstAnswer = answerRecovery(panel, firstRequest);
  assert.deepEqual(firstAnswer.items[0].receipt, firstReceipt);
  acceptRecoveryResponse(ctx.control, firstAnswer, at(5));

  // 重启后第二片段仍能取回，收据与重启前同源持久化数据一致。
  ctx.close(panel);
  panel = ctx.panel('alpha');
  receiveEnvelope(panel, envelopes[1], key, at(6));
  ctx.close(panel);
  panel = ctx.panel('alpha');
  const second = roundTrip(ctx, panel, 'restart', 7);
  assert.equal(second.answer.items[0].status, 'observed');
  assert.equal(second.imported.accepted[0].state, 'applied');
  const report = recoveryReport(ctx.control, 'restart', at(8));
  assert.equal(report.complete, true);
});

test('值守员可抽查单个结论，证据复验与对账报告一致', t => {
  const ctx = setup(t);
  const panel = ctx.panel('alpha');
  const key = ctx.keys.alpha.privateKey;
  emit(ctx, { expiresAt: at(40) });
  emit(ctx, { requestId: 'second', issuedAt: at(1), expiresAt: at(40) }, at(1));
  const envelopes = queued(ctx, 'alpha', at(2));
  receiveEnvelope(panel, envelopes[1], key, at(2));
  receiveEnvelope(panel, envelopes[0], key, at(3));

  startRecovery(ctx.control, { session: 'spotcheck', station: 'alpha', topic: 'detour', budget: 2 }, at(4));
  roundTrip(ctx, panel, 'spotcheck', 5);

  // 抽查被越过的第 1 版：导出原始信封、收据和所引用前沿，独立复验。
  const evidence = exportEvidence(ctx.control, 'detour', 1, 'alpha');
  const verified = verifyEvidence(ctx.directory, evidence);
  assert.deepEqual([verified.state, verified.headSequence], ['superseded', 2]);
  const report = recoveryReport(ctx.control, 'spotcheck', at(7));
  const entry = report.items.find(item => item.sequence === 1);
  assert.equal(entry.state, verified.state);
  assert.equal(entry.digest, verified.digest);
});

test('报告区分仍可安排投递与已过期但凭证待补的版本', t => {
  const ctx = setup(t);
  const panel = ctx.panel('alpha');
  emit(ctx, { expiresAt: at(5) });
  emit(ctx, { requestId: 'second', issuedAt: at(1), expiresAt: at(40) }, at(1));
  // 两版都没有任何观察。
  startRecovery(ctx.control, { session: 'windows', station: 'alpha', topic: 'detour', budget: 2 }, at(2));
  const answer = answerRecovery(panel, recoveryRequest(ctx.control, 'windows', at(2)));
  acceptRecoveryResponse(ctx.control, answer, at(3));

  const report = recoveryReport(ctx.control, 'windows', at(10));
  const expired = report.items.find(item => item.sequence === 1);
  const deliverable = report.items.find(item => item.sequence === 2);
  assert.equal(expired.state, 'unconfirmed');
  assert.equal(expired.deliverable, false);
  assert.equal(deliverable.deliverable, true);
  assert.equal(report.deliverable, 1);
  assert.deepEqual(report.counts, { applied: 0, superseded: 0, unconfirmed: 2 });
});

test('对账只固定创建时的范围快照，之后发布的新版本不改变会话', t => {
  const ctx = setup(t);
  const panel = ctx.panel('alpha');
  const key = ctx.keys.alpha.privateKey;
  emit(ctx, { expiresAt: at(40) });
  startRecovery(ctx.control, { session: 'scoped', station: 'alpha', topic: 'detour', budget: 2 }, at(1));
  emit(ctx, { requestId: 'later', issuedAt: at(2), expiresAt: at(40) }, at(2));
  const report = recoveryReport(ctx.control, 'scoped', at(3));
  assert.deepEqual(report.scope, { from: 1, to: 1 });
  assert.equal(report.items.length, 1);

  // 显式范围与序号过滤同样生效。
  const envelopes = queued(ctx, 'alpha', at(3));
  observe(panel, key, envelopes, 3);
  startRecovery(ctx.control, {
    session: 'narrow', station: 'alpha', topic: 'detour', from: 2, to: 2, budget: 1
  }, at(6));
  const narrow = recoveryReport(ctx.control, 'narrow', at(6));
  assert.deepEqual(narrow.items.map(item => item.sequence), [2]);
});

test('会话参数、回应范围和异常条目被稳定错误码隔离', t => {
  const ctx = setup(t);
  const panel = ctx.panel('alpha');
  emit(ctx, { expiresAt: at(40) });
  emit(ctx, { requestId: 'second', issuedAt: at(1), expiresAt: at(40) }, at(1));

  assert.throws(() => startRecovery(ctx.control, { station: 'alpha', topic: 'detour', budget: 257 }, at(1)),
    code('invalid_input'));
  assert.throws(() => startRecovery(ctx.control, {
    station: 'alpha', topic: 'detour', budget: 1, from: 3, to: 5
  }, at(1)), code('empty_scope'));
  assert.throws(() => startRecovery(ctx.control, { station: 'ghost', topic: 'detour', budget: 1 }, at(1)),
    code('unknown_station'));

  startRecovery(ctx.control, { session: 'guard', station: 'alpha', topic: 'detour', budget: 2 }, at(2));
  // 同一会话标识重放但参数不同。
  assert.throws(() => startRecovery(ctx.control, {
    session: 'guard', station: 'alpha', topic: 'detour', budget: 1
  }, at(2)), code('session_conflict'));
  // 相同参数重放返回同一会话。
  const replay = startRecovery(ctx.control, {
    session: 'guard', station: 'alpha', topic: 'detour', budget: 2
  }, at(2));
  assert.equal(replay.session, 'guard');

  const request = recoveryRequest(ctx.control, 'guard', at(3));
  // 屏端拒绝别的站点的请求。
  assert.throws(() => answerRecovery(ctx.panel('beta'), request), code('wrong_recipient'));

  const answer = answerRecovery(panel, request);
  // 塞入范围外条目，中心在批次内隔离而不影响其余项。
  answer.items.push({ topic: 'detour', sequence: 99, status: 'unobserved', receipt: null });
  const imported = acceptRecoveryResponse(ctx.control, answer, at(4));
  assert.equal(imported.rejected.some(item => item.code === 'outside_scope'), true);
  assert.equal(imported.rejected.every(item => item.origin === 'center'), true);

  closeRecovery(ctx.control, 'guard', at(5));
  assert.throws(() => recoveryRequest(ctx.control, 'guard', at(6)), code('recovery_closed'));
  assert.throws(() => acceptRecoveryResponse(ctx.control, answer, at(6)), code('recovery_closed'));
  assert.deepEqual(closeRecovery(ctx.control, 'guard', at(7)), { session: 'guard', status: 'closed', replayed: true });
});

test('多主题范围按主题与序号稳定排序，逐站独立对账', t => {
  const ctx = setup(t);
  const alpha = ctx.panel('alpha');
  const beta = ctx.panel('beta');
  emit(ctx, { expiresAt: at(40) });
  emit(ctx, { requestId: 'bus-release', topic: 'bus', audience: { kind: 'station', id: 'alpha' }, expiresAt: at(40) });
  // 不限定主题：覆盖 alpha 名下全部主题。
  startRecovery(ctx.control, { session: 'all-topics', station: 'alpha', budget: 4 }, at(2));
  const request = recoveryRequest(ctx.control, 'all-topics', at(3));
  assert.deepEqual(request.items.map(item => [item.topic, item.sequence]),
    [['bus', 1], ['detour', 1]]);
  const answer = answerRecovery(alpha, request);
  assert.equal(answer.items.every(item => item.status === 'unobserved'), true);
  const imported = acceptRecoveryResponse(ctx.control, answer, at(4));
  assert.equal(imported.unobserved, 2);

  startRecovery(ctx.control, { session: 'beta-only', station: 'beta', topic: 'detour', budget: 1 }, at(5));
  const betaRequest = recoveryRequest(ctx.control, 'beta-only', at(6));
  assert.deepEqual(betaRequest.items.map(item => item.station ?? item.topic), ['detour']);
  const betaAnswer = answerRecovery(beta, betaRequest);
  assert.equal(betaAnswer.station, 'beta');
  acceptRecoveryResponse(ctx.control, betaAnswer, at(7));

  const sessions = listRecoveries(ctx.control);
  assert.deepEqual(sessions.sessions.map(item => item.session), ['all-topics', 'beta-only']);
  assert.equal(listRecoveries(ctx.control, { station: 'beta' }).sessions.length, 1);
});

test('常规归账已确认的进度在对账中直接复用，不占用本轮预算', t => {
  const ctx = setup(t);
  const panel = ctx.panel('alpha');
  const key = ctx.keys.alpha.privateKey;
  emit(ctx, { expiresAt: at(40) });
  emit(ctx, { requestId: 'second', issuedAt: at(1), expiresAt: at(40) }, at(1));
  const envelopes = queued(ctx, 'alpha', at(2));
  const receipt = receiveEnvelope(panel, envelopes[0], key, at(2)).receipt;
  // 第 1 版已通过既有通道归账。
  acceptReceipt(ctx.control, receipt, at(3));

  startRecovery(ctx.control, { session: 'credit', station: 'alpha', topic: 'detour', budget: 1 }, at(4));
  const request = recoveryRequest(ctx.control, 'credit', at(5));
  assert.deepEqual(request.items.map(item => item.sequence), [2]);
  const report = recoveryReport(ctx.control, 'credit', at(5));
  assert.deepEqual(report.counts, { applied: 1, superseded: 0, unconfirmed: 1 });
  assert.equal(fingerprint(envelopes[0]) === report.items[0].digest, true);
});

test('篡改收据在轮次内隔离，同批其余有效证据照常归账', t => {
  const ctx = setup(t);
  const panel = ctx.panel('alpha');
  const key = ctx.keys.alpha.privateKey;
  emit(ctx, { expiresAt: at(40) });
  emit(ctx, { requestId: 'second', issuedAt: at(1), expiresAt: at(40) }, at(1));
  observe(panel, key, queued(ctx, 'alpha', at(2)), 2);

  startRecovery(ctx.control, { session: 'tamper', station: 'alpha', topic: 'detour', budget: 2 }, at(5));
  const request = recoveryRequest(ctx.control, 'tamper', at(6));
  const answer = answerRecovery(panel, request);
  // 用格式合法但来自另一身份的签名替换，保持批次结构可解析、单项验签失败。
  answer.items[0].receipt = signed('receipt', answer.items[0].receipt.body, ctx.keys.beta);
  const imported = acceptRecoveryResponse(ctx.control, answer, at(7));
  assert.equal(imported.accepted.length, 1);
  assert.equal(imported.accepted[0].sequence, 2);
  assert.deepEqual(imported.rejected.map(item => [item.index, item.code, item.origin]),
    [[0, 'invalid_signature', 'center']]);
  // 被隔离的版本仍未确认，下一轮继续出现在请求里。
  const again = recoveryRequest(ctx.control, 'tamper', at(8));
  assert.deepEqual(again.items.map(item => item.sequence), [1]);
});

test('屏端产生的拒绝条目原样转达，并标明来源', t => {
  const ctx = setup(t);
  const panel = ctx.panel('alpha');
  emit(ctx, { expiresAt: at(40) });
  startRecovery(ctx.control, { session: 'panel-reject', station: 'alpha', topic: 'detour', budget: 1 }, at(2));
  const request = recoveryRequest(ctx.control, 'panel-reject', at(3));
  const answer = answerRecovery(panel, request);
  answer.rejected.push({ index: 0, code: 'evidence_conflict', message: 'stored mismatch' });
  const imported = acceptRecoveryResponse(ctx.control, answer, at(4));
  assert.deepEqual(imported.rejected, [
    { index: 0, code: 'evidence_conflict', message: 'stored mismatch', origin: 'panel' }
  ]);
  assert.equal(recoveryReport(ctx.control, 'panel-reject', at(4)).counts.unconfirmed, 1);
});

test('会话与进度跨控制端进程重开后保留，可继续下一轮', t => {
  const ctx = setup(t, { durable: true });
  const panel = ctx.panel('alpha');
  const key = ctx.keys.alpha.privateKey;
  emit(ctx, { expiresAt: at(40) });
  emit(ctx, { requestId: 'second', issuedAt: at(1), expiresAt: at(40) }, at(1));
  observe(panel, key, queued(ctx, 'alpha', at(2)), 2);

  startRecovery(ctx.control, { session: 'durable-session', station: 'alpha', topic: 'detour', budget: 1 }, at(5));
  roundTrip(ctx, panel, 'durable-session', 6, { budget: 1 });
  ctx.close(ctx.control);
  ctx.control = ctx.track(openControl(ctx.controlPath));

  const reopened = recoveryReport(ctx.control, 'durable-session', at(8));
  assert.equal(reopened.status, 'open');
  assert.equal(reopened.rounds, 1);
  assert.deepEqual(reopened.counts, { applied: 1, superseded: 0, unconfirmed: 1 });
  const continued = roundTrip(ctx, panel, 'durable-session', 9, { budget: 1 });
  assert.deepEqual(continued.request.items.map(item => item.sequence), [2]);
  assert.equal(recoveryReport(ctx.control, 'durable-session', at(10)).complete, true);
});
