import { configTable, connect, installConfig } from '../storage.js';
import { fingerprint } from '../wire/signing.js';
import { parseDirectory } from './directory.js';

const schema = configTable + `
  CREATE TABLE topics (
    topic TEXT PRIMARY KEY,
    issuer TEXT NOT NULL,
    audience_kind TEXT NOT NULL,
    audience_id TEXT NOT NULL,
    head_sequence INTEGER NOT NULL CHECK (head_sequence > 0),
    head_issued TEXT NOT NULL,
    head_action TEXT NOT NULL CHECK (head_action IN ('show', 'clear'))
  ) STRICT;

  CREATE TABLE releases (
    topic TEXT NOT NULL REFERENCES topics(topic),
    sequence INTEGER NOT NULL CHECK (sequence > 0),
    request_id TEXT NOT NULL UNIQUE,
    request_digest TEXT NOT NULL,
    issued_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('show', 'clear')),
    PRIMARY KEY (topic, sequence)
  ) STRICT;

  CREATE TABLE deliveries (
    ordinal INTEGER PRIMARY KEY,
    topic TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    station TEXT NOT NULL,
    envelope_digest TEXT NOT NULL UNIQUE,
    envelope TEXT NOT NULL,
    UNIQUE (topic, sequence, station),
    FOREIGN KEY (topic, sequence) REFERENCES releases(topic, sequence)
  ) STRICT;

  CREATE INDEX station_delivery_order ON deliveries(station, ordinal);

  CREATE TABLE receipts (
    delivery INTEGER PRIMARY KEY REFERENCES deliveries(ordinal),
    digest TEXT NOT NULL UNIQUE,
    outcome TEXT NOT NULL CHECK (outcome IN ('applied', 'superseded')),
    head_sequence INTEGER NOT NULL,
    observed_at TEXT NOT NULL,
    received_at TEXT NOT NULL,
    document TEXT NOT NULL
  ) STRICT;

  CREATE TABLE recovery_sessions (
    session TEXT PRIMARY KEY,
    station TEXT NOT NULL,
    topic TEXT,
    from_sequence INTEGER NOT NULL CHECK (from_sequence > 0),
    to_sequence INTEGER NOT NULL CHECK (to_sequence >= from_sequence),
    budget INTEGER NOT NULL CHECK (budget BETWEEN 1 AND 256),
    status TEXT NOT NULL CHECK (status IN ('open', 'closed')),
    created_at TEXT NOT NULL,
    last_round_at TEXT,
    rounds INTEGER NOT NULL CHECK (rounds >= 0),
    fragments INTEGER NOT NULL CHECK (fragments >= 0)
  ) STRICT;

  CREATE TABLE recovery_items (
    session TEXT NOT NULL REFERENCES recovery_sessions(session),
    topic TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    delivery INTEGER NOT NULL REFERENCES deliveries(ordinal),
    PRIMARY KEY (session, topic, sequence)
  ) STRICT;

  CREATE INDEX recovery_session_order ON recovery_items(session, topic, sequence);
`;

export function openControl(path) {
  return connect(path, 101, schema);
}

export function initControl(db, document) {
  const directory = parseDirectory(document);
  return installConfig(db, directory, fingerprint(directory));
}
