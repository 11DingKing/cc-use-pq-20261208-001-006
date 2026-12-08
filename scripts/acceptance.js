import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const scenario = JSON.parse(readFileSync(new URL('../fixtures/scenario.json', import.meta.url), 'utf8'));
const cli = new URL('../src/cli.js', import.meta.url);
const root = mkdtempSync(join(tmpdir(), 'corridor-acceptance-'));
const time = minute => `2026-12-08T09:${String(minute).padStart(2, '0')}:00.000Z`;

function run(command, ...arguments_) {
  const result = spawnSync(process.execPath, [cli.pathname, command, ...arguments_], { encoding: 'utf8' });
  if (result.error) {
    throw result.error;
  }
  assert.equal(result.status, 0, `${command}: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

function file(name, content) {
  const path = join(root, name + '.json');
  writeFileSync(path, JSON.stringify(content));
  return path;
}

function identity(id) {
  const paths = run('key-create', '--directory', join(root, id));
  const { publicKey } = JSON.parse(readFileSync(paths.publicPath, 'utf8'));
  return { id, publicKey, secret: paths.privatePath };
}

function demo() {
  const stationKeys = new Map();
  const segments = scenario.segments.map(segment => ({
    id: segment.id,
    stations: segment.stations.map(id => {
      const station = identity(id);
      stationKeys.set(id, station.secret);
      return { id, publicKey: station.publicKey };
    })
  }));
  const source = identity(scenario.issuer.id);
  const controlDb = ['--db', join(root, 'control.sqlite')];
  const directory = file('directory', {
    segments,
    issuers: [{ ...scenario.issuer, publicKey: source.publicKey }]
  });
  run('control-init', ...controlDb, '--input', directory);
  const panelDb = {};
  for (const station of segments[0].stations) {
    const profile = run('panel-profile', ...controlDb, '--station', station.id);
    panelDb[station.id] = ['--db', join(root, station.id + '.sqlite')];
    run('panel-init', ...panelDb[station.id], '--input', file(station.id + '-profile', profile));
  }

  const topic = 'ridge-detour';
  const target = ['--topic', topic];
  const at = minute => ['--now', time(minute)];
  const command = {
    issuer: source.id,
    audience: { kind: 'segment', id: 'ridge' },
    topic,
    expiresAt: time(55)
  };
  function publish(requestId, minute, action, notice) {
    return run('notice-publish', ...controlDb, '--key', source.secret, ...at(minute),
      '--input', file(requestId, { ...command, requestId, issuedAt: time(minute), action, notice }));
  }
  function pending(station, minute) {
    return run('station-pending', ...controlDb, '--station', station, ...at(minute));
  }
  function receive(station, page, minute) {
    return run('panel-page', ...panelDb[station], ...at(minute), '--key', stationKeys.get(station),
      '--input', file(station + '-page', page));
  }
  function upload(receipts, minute) {
    return run('receipts-import', ...controlDb, ...at(minute), '--input', file('receipts', receipts));
  }

  const first = publish('first-release', 0, 'show', scenario.firstNotice);
  const update = publish('updated-release', 5, 'show', scenario.updatedNotice);
  assert.deepEqual([first.recipients, update.sequence], [2, 2]);
  assert.deepEqual(pending('visitor-centre', 6).items, []);
  const offline = 'north-gate';
  const live = 'village-square';
  const bridge = pending(offline, 6);
  assert.equal(bridge.items.length, 2);
  const readNewest = receive(offline, { ...bridge, items: [bridge.items[1]] }, 8);
  assert.equal(readNewest.receipts.items[0].body.outcome, 'applied');
  const late = receive(offline, { ...bridge, items: [bridge.items[0]] }, 9);
  assert.equal(late.receipts.items[0].body.outcome, 'superseded');
  assert.equal(upload(late.receipts, 10).accepted.length, 1);
  assert.deepEqual(receive(offline, { ...bridge, items: [bridge.items[1]] }, 11).receipts, readNewest.receipts);

  const view = run('panel-display', ...panelDb[offline], ...at(12));
  assert.equal(view.topics[0].notice.severity, 'closure');
  const evidence = run('evidence-export', ...controlDb, ...target, '--sequence', '1', '--station', offline);
  const proof = run('evidence-verify', '--directory', directory, '--input', file('evidence', evidence));
  assert.deepEqual([proof.state, proof.headSequence], ['superseded', 2]);
  assert.equal(upload(readNewest.receipts, 13).accepted[0].replayed, false);

  const clear = publish('clear-release', 15, 'clear', null);
  const onlinePage = pending(live, 16);
  const tampered = structuredClone(onlinePage);
  tampered.items[0].envelope.body.notice.heading = '未经签发的内容';
  const onlineResult = receive(live, tampered, 17);
  assert.deepEqual(onlineResult.rejected.map(item => item.code), ['invalid_signature']);
  assert.equal(onlineResult.receipts.items.length, 2);
  const uploadResult = upload(onlineResult.receipts, 18);
  assert.equal(uploadResult.accepted.length, 2);
  assert.equal(upload(onlineResult.receipts, 19).accepted.every(item => item.replayed), true);
  const status = run('notice-status', ...controlDb, ...target, '--sequence', String(clear.sequence), ...at(20));
  assert.deepEqual(status.counts, { pending: 1, expired: 0, applied: 1, superseded: 0 });
  const liveDisplay = run('panel-display', ...panelDb[live], ...at(20));
  assert.equal(liveDisplay.topics[0].state, 'cleared');
  const offlineStatus = run('station-status', ...controlDb, '--station', offline, ...at(20)).topics[0];
  assert.deepEqual([offlineStatus.desiredSequence, offlineStatus.confirmedSequence], [3, 2]);
  const audit = run('control-audit', ...controlDb);
  assert.deepEqual(audit, { ok: true, releases: 3, deliveries: 6, issues: [] });
  recoveryDrill({ run, file, controlDb, panelDb, directory, offline, live, topic, at,
    stationKeys, issuerSecret: source.secret });
  process.stdout.write(JSON.stringify({ topic, clearCounts: status.counts, deliveryEvidence: proof.state,
    affectedDisplay: liveDisplay.topics[0].state, audit }) + '\n');
}

function recoveryDrill({ run, file, controlDb, panelDb, directory, offline, live, topic, at,
  stationKeys, issuerSecret }) {
  // 新增只投递给断联屏的主题：屏端观察并留存收据，但中心尚未归账。
  const weatherTopic = 'ridge-weather';
  run('notice-publish', ...controlDb, '--key', issuerSecret, ...at(31), '--input', file('weather-publish', {
    requestId: 'weather-release',
    issuer: 'road-desk',
    audience: { kind: 'station', id: offline },
    topic: weatherTopic,
    issuedAt: time(31),
    expiresAt: time(55),
    action: 'show',
    notice: { heading: '阵风提醒', message: '高海拔路段注意横风。', severity: 'information' }
  }));
  const weatherPage = run('station-pending', ...controlDb, '--station', offline, ...at(32));
  const weatherItem = weatherPage.items.find(item => item.envelope.body.topic === weatherTopic);
  run('panel-receive', ...panelDb[offline], ...at(32), '--key', stationKeys.get(offline),
    '--input', file('weather-receive', weatherItem.envelope));

  // 会话覆盖该站全部主题，预算上限两项；既有归账进度在创建时即被复用。
  const session = 'ridge-recovery-drill';
  const started = run('recovery-start', ...controlDb, ...at(33), '--input', file('recovery-start', {
    session, station: offline, budget: 2
  }));
  assert.deepEqual(started.scope, { from: 1, to: 3 });
  // detour 第 1、2 版已归账；待核的是 detour 清屏第 3 版和新主题第 1 版。
  assert.equal(started.remaining, 2);

  // 第一轮：本轮预算只办一项，先问 detour 第 3 版清屏，断联屏从未观察，标记保留待核。
  const firstRequest = run('recovery-request', ...controlDb, '--session', session, ...at(33),
    '--budget', '1');
  assert.deepEqual(firstRequest.items.map(item => [item.topic, item.sequence]), [[topic, 3]]);
  assert.equal(firstRequest.budget, 1);
  const firstAnswer = run('recovery-answer', ...panelDb[offline], '--input', file('recovery-answer-1', firstRequest));
  assert.equal(firstAnswer.items[0].status, 'unobserved');
  const firstImport = run('recovery-import', ...controlDb, ...at(34),
    '--input', file('recovery-response-1', firstAnswer));
  assert.deepEqual(firstImport.unobservedItems, [{ topic, sequence: 3 }]);
  assert.equal(firstImport.remaining, 2);

  // 第二轮请求同时覆盖两项待核：屏端对清屏仍答未观察，对新主题交回留存的原始收据。
  const secondRequest = run('recovery-request', ...controlDb, '--session', session, ...at(35),
    '--budget', '2');
  assert.deepEqual(secondRequest.items.map(item => [item.topic, item.sequence]),
    [[topic, 3], [weatherTopic, 1]]);
  const secondAnswer = run('recovery-answer', ...panelDb[offline], '--input', file('recovery-answer-2', secondRequest));
  assert.deepEqual(secondAnswer.items.map(item => item.status), ['unobserved', 'observed']);
  const secondImport = run('recovery-import', ...controlDb, ...at(36),
    '--input', file('recovery-response-2', secondAnswer));
  assert.equal(secondImport.accepted[0].state, 'applied');
  assert.equal(secondImport.unobserved, 1);
  assert.equal(secondImport.remaining, 1);

  // 中心再次收到已核对的同一片段：收据幂等重放，结论保持一致。
  const replayed = run('recovery-import', ...controlDb, ...at(37),
    '--input', file('recovery-response-2b', secondAnswer));
  assert.equal(replayed.accepted[0].replayed, true);

  // 值守员对照既有原始收据抽查 detour 第 1 版的被越过结论。
  const evidence = run('evidence-export', ...controlDb, '--topic', topic, '--sequence', '1', '--station', offline);
  const checked = run('evidence-verify', '--directory', directory, '--input', file('recovery-evidence', evidence));
  assert.equal(checked.state, 'superseded');

  // 报告呈现三类状态、仍需安排的投递和待补凭证。
  const report = run('recovery-report', ...controlDb, '--session', session, ...at(38));
  const states = Object.fromEntries(report.items.map(item => [`${item.topic}:${item.sequence}`, item.state]));
  assert.deepEqual(states, {
    [`${topic}:1`]: 'superseded',
    [`${topic}:2`]: 'applied',
    [`${topic}:3`]: 'unconfirmed',
    [`${weatherTopic}:1`]: 'applied'
  });
  assert.deepEqual(report.counts, { applied: 2, superseded: 1, unconfirmed: 1 });
  const waiting = report.items.find(item => item.topic === topic && item.sequence === 3);
  assert.equal(waiting.deliverable, true);
  assert.equal(report.deliverable, 1);
  assert.equal(report.complete, false);
  assert.equal(report.rounds, 3);

  // 另一台屏的独立会话互不干扰；其首包曾被篡改隔离，首版证据仍待补。
  run('recovery-start', ...controlDb, ...at(39), '--input', file('recovery-live', {
    session: 'live-recovery-drill', station: live, topic, budget: 4
  }));
  const liveRequest = run('recovery-request', ...controlDb, '--session', 'live-recovery-drill', ...at(39));
  const liveAnswer = run('recovery-answer', ...panelDb[live], '--input', file('live-answer', liveRequest));
  run('recovery-import', ...controlDb, ...at(39), '--input', file('live-response', liveAnswer));
  const liveReport = run('recovery-report', ...controlDb, '--session', 'live-recovery-drill', ...at(39));
  assert.equal(liveReport.complete, false);
  assert.equal(liveReport.counts.unconfirmed, 1);
  assert.equal(liveReport.deliverable, 1);
  const listed = run('recovery-list', ...controlDb, '--station', offline);
  assert.deepEqual(listed.sessions.map(item => item.session), [session]);

  run('recovery-close', ...controlDb, '--session', session, ...at(40));
  const closed = run('recovery-report', ...controlDb, '--session', session, ...at(40));
  assert.equal(closed.status, 'closed');
}

try {
  demo();
} finally {
  rmSync(root, { recursive: true, force: true });
}
