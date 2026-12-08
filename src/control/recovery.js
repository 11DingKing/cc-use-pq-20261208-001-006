import { write, installedConfig } from '../storage.js';
import { readRecoveryResponse } from '../wire/recovery.js';
import { DispatchError, count, id, requireThat, utc } from '../wire/values.js';
import { findStation } from './directory.js';
import { acceptReceipt } from './receipts.js';

function loadSession(db, session) {
  id(session, 'session');
  const row = db.prepare('SELECT * FROM recovery_sessions WHERE session = ?').get(session);
  requireThat(row, 'unknown_recovery', `No recovery session ${session}`);
  return row;
}

function maxSequenceForStation(db, station, topic, now) {
  const row = db.prepare(`
    SELECT max(d.sequence) AS sequence
    FROM deliveries d JOIN releases r ON r.topic = d.topic AND r.sequence = d.sequence
    WHERE d.station = ? AND (? IS NULL OR d.topic = ?) AND r.issued_at <= ?
  `).get(station, topic, topic, now);
  return row.sequence ?? 0;
}

function snapshotItems(db, session, station, topic, from, to, now) {
  const rows = db.prepare(`
    SELECT d.topic, d.sequence, d.ordinal
    FROM deliveries d JOIN releases r ON r.topic = d.topic AND r.sequence = d.sequence
    WHERE d.station = ? AND (? IS NULL OR d.topic = ?) AND d.sequence BETWEEN ? AND ?
      AND r.issued_at <= ?
    ORDER BY d.topic, d.sequence
  `).all(station, topic, topic, from, to, now);
  requireThat(rows.length, 'empty_scope', 'The recovery scope contains no issued delivery for this station');
  const insert = db.prepare('INSERT INTO recovery_items(session, topic, sequence, delivery) VALUES (?, ?, ?, ?)');
  for (const row of rows) {
    insert.run(session, row.topic, row.sequence, row.ordinal);
  }
  return rows.length;
}

export function startRecovery(db, input, now) {
  utc(now, 'now');
  requireThat(input !== null && typeof input === 'object' && !Array.isArray(input),
    'invalid_input', 'Recovery start must be an object');
  const { station, budget } = input;
  const topic = input.topic ?? null;
  const session = input.session ?? `recovery-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  findStation(installedConfig(db), station);
  id(session, 'session');
  count(budget, 'budget', 1, 256);
  if (topic !== null) {
    id(topic, 'topic');
  }
  const from = input.from ?? 1;
  count(from, 'from', 1);
  const to = input.to ?? maxSequenceForStation(db, station, topic, now);
  count(to, 'to', from);
  return write(db, () => {
    const existing = db.prepare('SELECT * FROM recovery_sessions WHERE session = ?').get(session);
    if (existing) {
      const same = existing.station === station && existing.topic === topic
        && existing.from_sequence === from && existing.to_sequence === to && existing.budget === budget;
      requireThat(same, 'session_conflict', 'Session identifier is already bound to different scope or budget');
      return summarize(db, existing, now);
    }
    db.prepare(`
      INSERT INTO recovery_sessions
        (session, station, topic, from_sequence, to_sequence, budget, status, created_at, last_round_at, rounds, fragments)
      VALUES (?, ?, ?, ?, ?, ?, 'open', ?, NULL, 0, 0)
    `).run(session, station, topic, from, to, budget, now);
    const items = snapshotItems(db, session, station, topic, from, to, now);
    return summarize(db, loadSession(db, session), now, { created: true, items });
  });
}

function pendingItems(db, session, limit) {
  return db.prepare(`
    SELECT i.topic, i.sequence, d.envelope_digest AS digest
    FROM recovery_items i
    JOIN deliveries d ON d.ordinal = i.delivery
    LEFT JOIN receipts a ON a.delivery = i.delivery
    WHERE i.session = ? AND a.delivery IS NULL
    ORDER BY i.topic, i.sequence
    LIMIT ?
  `).all(session, limit);
}

export function recoveryRequest(db, session, now, { budget = null } = {}) {
  utc(now, 'now');
  const row = loadSession(db, session);
  requireThat(row.status === 'open', 'recovery_closed', 'Closed recovery sessions cannot request more evidence');
  let limit = row.budget;
  if (budget !== null) {
    count(budget, 'budget', 1, 256);
    requireThat(budget <= row.budget, 'invalid_input', 'Round budget cannot exceed the session budget');
    limit = budget;
  }
  const items = pendingItems(db, session, limit).map(item => ({
    topic: item.topic, sequence: item.sequence, digest: item.digest
  }));
  const remaining = countUnconfirmed(db, session) - items.length;
  return {
    session,
    station: row.station,
    items,
    complete: items.length === 0 && remaining === 0,
    remaining,
    budget: limit
  };
}

function countUnconfirmed(db, session) {
  const row = db.prepare(`
    SELECT count(*) AS count
    FROM recovery_items i LEFT JOIN receipts a ON a.delivery = i.delivery
    WHERE i.session = ? AND a.delivery IS NULL
  `).get(session);
  return row.count;
}

function validateResponseItem(db, session, station, item, index) {
  const scoped = db.prepare(`
    SELECT i.delivery
    FROM recovery_items i WHERE i.session = ? AND i.topic = ? AND i.sequence = ?
  `).get(session, item.topic, item.sequence);
  requireThat(scoped, 'outside_scope', 'Recovery response item is outside the session scope', index);
  if (item.status === 'observed') {
    const receipt = item.receipt;
    requireThat(receipt.body.station === station, 'wrong_recipient',
      'Recovery receipt belongs to another station', index);
    requireThat(receipt.body.topic === item.topic && receipt.body.sequence === item.sequence,
      'evidence_conflict', 'Recovery receipt does not match its requested delivery', index);
  }
  return scoped;
}

export function acceptRecoveryResponse(db, input, now) {
  utc(now, 'now');
  const response = readRecoveryResponse(input);
  const session = loadSession(db, response.session);
  requireThat(session.status === 'open', 'recovery_closed', 'Closed recovery sessions cannot accept evidence');
  requireThat(response.station === session.station, 'wrong_recipient',
    'Recovery response belongs to another station');
  const accepted = [];
  const rejected = response.rejected.map(entry => ({ ...entry, origin: 'panel' }));
  const unobserved = [];
  let observedCount = 0;
  for (const [index, item] of response.items.entries()) {
    try {
      validateResponseItem(db, response.session, response.station, item, index);
    } catch (error) {
      if (!(error instanceof DispatchError)) {
        throw error;
      }
      rejected.push({ index, code: error.code, message: error.message, origin: 'center' });
      continue;
    }
    if (item.status === 'unobserved') {
      unobserved.push({ topic: item.topic, sequence: item.sequence });
      continue;
    }
    observedCount += 1;
    try {
      const result = acceptReceipt(db, item.receipt, now);
      accepted.push({ index, topic: item.topic, sequence: item.sequence, ...result });
    } catch (error) {
      if (!(error instanceof DispatchError)) {
        throw error;
      }
      rejected.push({ index, code: error.code, message: error.message, origin: 'center' });
    }
  }
  const fragment = write(db, () => {
    db.prepare(`
      UPDATE recovery_sessions
      SET last_round_at = ?, rounds = rounds + 1, fragments = fragments + ?
      WHERE session = ?
    `).run(now, response.items.length, response.session);
    return loadSession(db, response.session);
  });
  return {
    session: response.session,
    rounds: fragment.rounds,
    observed: observedCount,
    unobserved: unobserved.length,
    unobservedItems: unobserved,
    accepted,
    rejected,
    remaining: countUnconfirmed(db, response.session)
  };
}

function reportRow(row) {
  const confirmed = row.outcome !== null;
  const deliverable = !confirmed && row.issued_at <= row.now && row.now < row.expires_at;
  return {
    topic: row.topic,
    sequence: row.sequence,
    digest: row.envelope_digest,
    state: confirmed ? row.outcome : 'unconfirmed',
    observedAt: row.observed_at ?? null,
    receivedAt: row.received_at ?? null,
    headSequence: row.head_sequence ?? null,
    deliverable,
    expiresAt: row.expires_at
  };
}

export function recoveryReport(db, session, now) {
  utc(now, 'now');
  const row = loadSession(db, session);
  const rows = db.prepare(`
    SELECT i.topic, i.sequence, d.envelope_digest, r.expires_at, r.issued_at,
      a.outcome, a.observed_at, a.received_at, a.head_sequence, ? AS now
    FROM recovery_items i
    JOIN deliveries d ON d.ordinal = i.delivery
    JOIN releases r ON r.topic = d.topic AND r.sequence = d.sequence
    LEFT JOIN receipts a ON a.delivery = i.delivery
    WHERE i.session = ?
    ORDER BY i.topic, i.sequence
  `).all(now, session);
  const items = rows.map(reportRow);
  const counts = { applied: 0, superseded: 0, unconfirmed: 0 };
  let deliverable = 0;
  for (const item of items) {
    counts[item.state] += 1;
    if (item.deliverable) {
      deliverable += 1;
    }
  }
  return {
    session,
    station: row.station,
    topic: row.topic,
    scope: { from: row.from_sequence, to: row.to_sequence },
    budget: row.budget,
    status: row.status,
    createdAt: row.created_at,
    lastRoundAt: row.last_round_at,
    rounds: row.rounds,
    fragments: row.fragments,
    at: now,
    counts,
    complete: counts.unconfirmed === 0,
    deliverable,
    items
  };
}

export function closeRecovery(db, session, now) {
  utc(now, 'now');
  const row = loadSession(db, session);
  return write(db, () => {
    if (row.status === 'closed') {
      return { session, status: 'closed', replayed: true };
    }
    db.prepare("UPDATE recovery_sessions SET status = 'closed', last_round_at = ? WHERE session = ?")
      .run(now, session);
    return { session, status: 'closed', replayed: false };
  });
}

export function listRecoveries(db, { station = null } = {}) {
  installedConfig(db);
  if (station !== null) {
    findStation(installedConfig(db), station);
  }
  const rows = db.prepare(`
    SELECT session, station, topic, from_sequence AS fromSequence, to_sequence AS toSequence,
      budget, status, created_at AS createdAt, last_round_at AS lastRoundAt, rounds, fragments
    FROM recovery_sessions
    WHERE ? IS NULL OR station = ?
    ORDER BY created_at, session
  `).all(station, station);
  return { sessions: rows };
}

function summarize(db, row, now, extra = {}) {
  return {
    session: row.session,
    station: row.station,
    topic: row.topic,
    scope: { from: row.from_sequence, to: row.to_sequence },
    budget: row.budget,
    status: row.status,
    createdAt: row.created_at,
    lastRoundAt: row.last_round_at,
    rounds: row.rounds,
    fragments: row.fragments,
    remaining: countUnconfirmed(db, row.session),
    at: now,
    ...extra
  };
}
