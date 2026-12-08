import { count, digestText, id, record, requireThat, text } from './values.js';
import { readReceipt } from './messages.js';

function validateRecoveryItems(items) {
  requireThat(Array.isArray(items) && items.length >= 1 && items.length <= 256,
    'invalid_input', 'Recovery request must contain between 1 and 256 items');
  let previous = null;
  for (const item of items) {
    record(item, ['topic', 'sequence', 'digest'], 'recovery request item');
    id(item.topic, 'topic');
    count(item.sequence, 'sequence', 1);
    digestText(item.digest, 'digest');
    if (previous) {
      const ordered = item.topic > previous.topic
        || (item.topic === previous.topic && item.sequence > previous.sequence);
      requireThat(ordered, 'invalid_input',
        'Recovery request items must be unique and ordered by topic and sequence');
    }
    previous = item;
  }
}

// 传输给屏端的请求只要求三项 wire 字段；中心输出里附带的进度字段由值守台本地使用。
export function readRecoveryRequest(value) {
  requireThat(value !== null && typeof value === 'object' && !Array.isArray(value),
    'invalid_input', 'Recovery request must be an object');
  requireThat(Object.hasOwn(value, 'session') && Object.hasOwn(value, 'station')
    && Object.hasOwn(value, 'items'), 'invalid_input', 'Recovery request is missing required fields');
  id(value.session, 'session');
  id(value.station, 'station');
  validateRecoveryItems(value.items);
  return value;
}

export function readRecoveryResponse(value) {
  record(value, ['session', 'station', 'items', 'rejected'], 'recovery response');
  id(value.session, 'session');
  id(value.station, 'station');
  requireThat(Array.isArray(value.items) && value.items.length <= 256,
    'invalid_input', 'Recovery response must contain at most 256 items');
  const seen = new Set();
  for (const item of value.items) {
    record(item, ['topic', 'sequence', 'status', 'receipt'], 'recovery response item');
    id(item.topic, 'topic');
    count(item.sequence, 'sequence', 1);
    requireThat(item.status === 'observed' || item.status === 'unobserved',
      'invalid_input', 'Recovery response status must be observed or unobserved');
    const key = `${item.topic}:${item.sequence}`;
    requireThat(!seen.has(key), 'invalid_input', 'Recovery response repeats a topic and sequence');
    seen.add(key);
    if (item.status === 'observed') {
      requireThat(item.receipt !== null, 'invalid_input', 'Observed item must carry its signed receipt');
      readReceipt(item.receipt);
    } else {
      requireThat(item.receipt === null, 'invalid_input', 'Unobserved item cannot carry a receipt');
    }
  }
  requireThat(Array.isArray(value.rejected) && value.rejected.length <= 256,
    'invalid_input', 'Recovery response rejections must be a list of at most 256 entries');
  for (const rejection of value.rejected) {
    record(rejection, ['index', 'code', 'message'], 'recovery rejection');
    count(rejection.index, 'index', 0);
    text(rejection.code, 'code', 64);
    text(rejection.message, 'message', 256);
  }
  return value;
}
