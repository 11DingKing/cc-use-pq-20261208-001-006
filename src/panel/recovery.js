import { installedConfig } from '../storage.js';
import { readRecoveryRequest } from '../wire/recovery.js';
import { requireThat } from '../wire/values.js';

// 对账查询是只读操作：屏端只复述自己持久化的观察，重启后同一份原始收据仍可原样取回。
export function answerRecovery(db, input) {
  const request = readRecoveryRequest(input);
  const { station } = installedConfig(db);
  requireThat(request.station === station.id, 'wrong_recipient', 'Recovery request is for another station');
  const items = [];
  const rejected = [];
  const lookup = db.prepare('SELECT receipt FROM observations WHERE envelope_digest = ?');
  for (const [index, item] of request.items.entries()) {
    const row = lookup.get(item.digest);
    if (!row) {
      items.push({ topic: item.topic, sequence: item.sequence, status: 'unobserved', receipt: null });
      continue;
    }
    const receipt = JSON.parse(row.receipt);
    if (receipt.body.station !== station.id || receipt.body.topic !== item.topic
      || receipt.body.sequence !== item.sequence || receipt.body.envelopeDigest !== item.digest) {
      rejected.push({
        index,
        code: 'evidence_conflict',
        message: 'Stored observation does not match the requested delivery'
      });
      continue;
    }
    items.push({ topic: item.topic, sequence: item.sequence, status: 'observed', receipt });
  }
  return { session: request.session, station: station.id, items, rejected };
}
