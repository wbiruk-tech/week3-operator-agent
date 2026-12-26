import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';

import { SandboxMailService } from '../src/integrations';
import { OperatorDatabase } from '../src/persistence';

const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');

function seedProspect(opDb: OperatorDatabase, prospectId = 'p-mail'): void {
  const now = '2026-12-24T12:00:00Z';
  opDb.db
    .prepare(
      `INSERT OR IGNORE INTO companies (id, name, industry, size_band, created_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run('co-mail', 'Mail Test Ltd', 'Software', '10-20', now);
  opDb.db
    .prepare(
      `INSERT OR IGNORE INTO prospects (
         id, company_id, contact_name, contact_role, sandbox_email,
         unanswered_outbound_count, updated_at
       ) VALUES (?, ?, ?, ?, ?, 0, ?)`
    )
    .run(prospectId, 'co-mail', 'Taylor Test', 'CTO', 'taylor@mail.sandbox.local', now);
}

test('sandbox mail database: draft and inbound do not increment outbound count', () => {
  const opDb = new OperatorDatabase(':memory:');
  try {
    seedProspect(opDb);

    const draft = opDb.createSandboxDraft({
      prospectId: 'p-mail',
      to: 'taylor@mail.sandbox.local',
      from: 'alex@northstar.sandbox.local',
      subject: 'Draft subject',
      body: 'Draft body',
      productVersion: '1.0.0'
    });
    const inbound = opDb.recordSandboxInbound({
      prospectId: 'p-mail',
      to: 'alex@northstar.sandbox.local',
      from: 'taylor@mail.sandbox.local',
      subject: 'Re: Draft subject',
      body: 'Interested'
    });

    assert.equal(draft.status, 'draft');
    assert.equal(draft.subject, 'Draft subject');
    assert.equal(inbound.status, 'received');
    assert.equal(inbound.from, 'taylor@mail.sandbox.local');

    const prospect = opDb.db
      .prepare('SELECT unanswered_outbound_count FROM prospects WHERE id = ?')
      .get('p-mail') as { unanswered_outbound_count: number };
    assert.equal(prospect.unanswered_outbound_count, 0);
  } finally {
    opDb.close();
  }
});

test('sandbox mail database: sends are idempotent, transactional, and persistent', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-mail-db-'));
  const dbPath = path.join(tmpDir, 'operator.db');
  let db1: OperatorDatabase | undefined;
  let db2: OperatorDatabase | undefined;

  try {
    db1 = new OperatorDatabase(dbPath);
    seedProspect(db1);

    const first = db1.sendSandboxMessage({
      prospectId: 'p-mail',
      to: 'taylor@mail.sandbox.local',
      from: 'alex@northstar.sandbox.local',
      subject: 'Sandbox introduction',
      body: 'Hello Taylor',
      productVersion: '1.0.0',
      ownerVersion: '1.0.0',
      idempotencyKey: 'mail-key-1'
    });
    const second = db1.sendSandboxMessage({
      prospectId: 'p-mail',
      to: 'taylor@mail.sandbox.local',
      from: 'alex@northstar.sandbox.local',
      subject: 'Changed subject',
      body: 'Changed body',
      idempotencyKey: 'mail-key-1'
    });

    assert.equal(first.deduplicated, false);
    assert.equal(second.deduplicated, true);
    assert.equal(second.email.id, first.email.id);
    assert.equal(second.email.subject, 'Sandbox introduction');

    const count = db1.db
      .prepare('SELECT unanswered_outbound_count FROM prospects WHERE id = ?')
      .get('p-mail') as { unanswered_outbound_count: number };
    assert.equal(count.unanswered_outbound_count, 1);
    db1.close();
    db1 = undefined;

    db2 = new OperatorDatabase(dbPath);
    const messages = db2.listSandboxMessagesForProspect('p-mail');
    assert.equal(messages.length, 1);
    assert.equal(messages[0].status, 'sent');
    assert.equal(messages[0].idempotencyKey, 'mail-key-1');

    const restartedDuplicate = db2.sendSandboxMessage({
      prospectId: 'p-mail',
      to: 'taylor@mail.sandbox.local',
      from: 'alex@northstar.sandbox.local',
      subject: 'Third attempt',
      body: 'Third attempt',
      idempotencyKey: 'mail-key-1'
    });
    assert.equal(restartedDuplicate.deduplicated, true);

    const countAfterRestart = db2.db
      .prepare('SELECT unanswered_outbound_count FROM prospects WHERE id = ?')
      .get('p-mail') as { unanswered_outbound_count: number };
    assert.equal(countAfterRestart.unanswered_outbound_count, 1);
    assert.equal(db2.listSandboxMessages().length, 1);
  } finally {
    try {
      db2?.close();
    } finally {
      try {
        db1?.close();
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  }
});

test('sandbox mail database: draft idempotency key does not suppress a send', () => {
  const opDb = new OperatorDatabase(':memory:');
  try {
    seedProspect(opDb, 'p-draft-send');
    const idempotencyKey = 'shared-draft-send-key';
    const draft = opDb.createSandboxDraft({
      prospectId: 'p-draft-send',
      to: 'taylor@mail.sandbox.local',
      from: 'alex@northstar.sandbox.local',
      subject: 'Draft',
      body: 'Draft body',
      idempotencyKey
    });

    const sendInput = {
      prospectId: 'p-draft-send',
      to: 'taylor@mail.sandbox.local',
      from: 'alex@northstar.sandbox.local',
      subject: 'Sent',
      body: 'Sent body',
      idempotencyKey
    };
    const firstSend = opDb.sendSandboxMessage(sendInput);
    assert.equal(firstSend.deduplicated, false);
    assert.notEqual(firstSend.email.id, draft.id);
    assert.equal(firstSend.email.status, 'sent');
    const sentMessage = opDb.db
      .prepare('SELECT direction FROM messages WHERE id = ?')
      .get(firstSend.email.id) as { direction: string };
    assert.equal(sentMessage.direction, 'outbound');

    const countAfterFirstSend = opDb.db
      .prepare('SELECT unanswered_outbound_count FROM prospects WHERE id = ?')
      .get('p-draft-send') as { unanswered_outbound_count: number };
    assert.equal(countAfterFirstSend.unanswered_outbound_count, 1);

    const repeatedSend = opDb.sendSandboxMessage(sendInput);
    assert.equal(repeatedSend.deduplicated, true);
    assert.equal(repeatedSend.email.id, firstSend.email.id);
    assert.equal(repeatedSend.email.status, 'sent');

    const countAfterRepeatedSend = opDb.db
      .prepare('SELECT unanswered_outbound_count FROM prospects WHERE id = ?')
      .get('p-draft-send') as { unanswered_outbound_count: number };
    assert.equal(countAfterRepeatedSend.unanswered_outbound_count, 1);
  } finally {
    opDb.close();
  }
});

test('sandbox mail database: non-sent idempotency conflicts are explicit and preserved', () => {
  const opDb = new OperatorDatabase(':memory:');
  try {
    const conflicts = [
      { prospectId: 'p-pending-conflict', key: 'pending-conflict-key', status: 'pending_approval' },
      { prospectId: 'p-blocked-conflict', key: 'blocked-conflict-key', status: 'blocked' }
    ] as const;

    for (const conflict of conflicts) {
      seedProspect(opDb, conflict.prospectId);
      const original = opDb.createSandboxDraft({
        prospectId: conflict.prospectId,
        to: 'taylor@mail.sandbox.local',
        from: 'alex@northstar.sandbox.local',
        subject: 'Existing message',
        body: 'Must remain unchanged',
        idempotencyKey: conflict.key
      });
      opDb.db
        .prepare('UPDATE messages SET status = ? WHERE id = ?')
        .run(conflict.status, original.id);

      assert.throws(
        () => opDb.sendSandboxMessage({
          prospectId: conflict.prospectId,
          to: 'taylor@mail.sandbox.local',
          from: 'alex@northstar.sandbox.local',
          subject: 'New send',
          body: 'Must not be sent',
          idempotencyKey: conflict.key
        }),
        new RegExp(`Idempotency key conflict.*${conflict.status}`)
      );

      const preserved = opDb.db
        .prepare('SELECT id, status, idempotency_key FROM messages WHERE id = ?')
        .get(original.id) as { id: string; status: string; idempotency_key: string };
      assert.equal(preserved.id, original.id);
      assert.equal(preserved.status, conflict.status);
      assert.equal(preserved.idempotency_key, conflict.key);

      const sentCount = opDb.db
        .prepare(
          `SELECT COUNT(*) AS count FROM messages
           WHERE prospect_id = ? AND direction = 'outbound' AND status = 'sent'`
        )
        .get(conflict.prospectId) as { count: number };
      assert.equal(sentCount.count, 0);

      const prospect = opDb.db
        .prepare('SELECT unanswered_outbound_count FROM prospects WHERE id = ?')
        .get(conflict.prospectId) as { unanswered_outbound_count: number };
      assert.equal(prospect.unanswered_outbound_count, 0);
    }
  } finally {
    opDb.close();
  }
});

test('sandbox mail service: messages and send idempotency survive database restart', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-mail-service-'));
  const dbPath = path.join(tmpDir, 'operator.db');
  let db1: OperatorDatabase | undefined;
  let db2: OperatorDatabase | undefined;

  try {
    db1 = new OperatorDatabase(dbPath);
    seedProspect(db1, 'p-service-mail');
    const mail1 = new SandboxMailService(db1);

    const draft = mail1.draft({
      prospectId: 'p-service-mail',
      to: 'taylor@mail.sandbox.local',
      from: 'alex@northstar.sandbox.local',
      subject: 'Persistent draft',
      body: 'Draft body'
    });
    const inbound = mail1.recordInbound({
      prospectId: 'p-service-mail',
      to: 'alex@northstar.sandbox.local',
      from: 'taylor@mail.sandbox.local',
      subject: 'Inbound subject',
      body: 'Inbound body'
    });
    const firstSend = mail1.send({
      prospectId: 'p-service-mail',
      to: 'taylor@mail.sandbox.local',
      from: 'alex@northstar.sandbox.local',
      subject: 'Persistent send',
      body: 'Sent once',
      idempotencyKey: 'service-mail-key'
    });
    assert.equal(firstSend.deduplicated, false);
    assert.equal(mail1.listAll().length, 3);
    db1.close();
    db1 = undefined;

    db2 = new OperatorDatabase(dbPath);
    const mail2 = new SandboxMailService(db2);
    const persistedMessages = mail2.listAll();
    assert.deepEqual(
      persistedMessages.map((message) => message.id),
      [draft.id, inbound.id, firstSend.email.id]
    );

    const duplicateSend = mail2.send({
      prospectId: 'p-service-mail',
      to: 'taylor@mail.sandbox.local',
      from: 'alex@northstar.sandbox.local',
      subject: 'Retry',
      body: 'Must not send again',
      idempotencyKey: 'service-mail-key'
    });
    assert.equal(duplicateSend.deduplicated, true);
    assert.equal(duplicateSend.email.id, firstSend.email.id);
    assert.equal(mail2.listSentForProspect('p-service-mail').length, 1);

    const count = db2.db
      .prepare('SELECT unanswered_outbound_count FROM prospects WHERE id = ?')
      .get('p-service-mail') as { unanswered_outbound_count: number };
    assert.equal(count.unanswered_outbound_count, 1);
  } finally {
    try {
      db2?.close();
    } finally {
      try {
        db1?.close();
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  }
});

test('sandbox mail database: send rollback removes both message and prospect count', () => {
  const opDb = new OperatorDatabase(':memory:');
  try {
    seedProspect(opDb);
    opDb.db.exec(`
      CREATE TRIGGER fail_mail_count_update
      BEFORE UPDATE OF unanswered_outbound_count ON prospects
      BEGIN
        SELECT RAISE(ABORT, 'injected prospect count failure');
      END;
    `);

    assert.throws(
      () => opDb.sendSandboxMessage({
        prospectId: 'p-mail',
        to: 'taylor@mail.sandbox.local',
        from: 'alex@northstar.sandbox.local',
        subject: 'Must roll back',
        body: 'Neither insert nor count should remain',
        idempotencyKey: 'mail-rollback-key'
      }),
      /injected prospect count failure/
    );

    const count = opDb.db
      .prepare('SELECT unanswered_outbound_count FROM prospects WHERE id = ?')
      .get('p-mail') as { unanswered_outbound_count: number };
    assert.equal(count.unanswered_outbound_count, 0);
    const messageCount = opDb.db
      .prepare('SELECT COUNT(*) AS count FROM messages WHERE idempotency_key = ?')
      .get('mail-rollback-key') as { count: number };
    assert.equal(messageCount.count, 0);
  } finally {
    opDb.close();
  }
});

test('sandbox mail database: existing messages table gains additive fields safely', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-mail-migration-'));
  const dbPath = path.join(tmpDir, 'operator.db');
  const oldDb: DatabaseSyncType = new DatabaseSync(dbPath);

  try {
    oldDb.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE companies (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        industry TEXT NOT NULL,
        size_band TEXT NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
      CREATE TABLE prospects (
        id TEXT PRIMARY KEY,
        company_id TEXT NOT NULL,
        contact_name TEXT NOT NULL,
        contact_role TEXT NOT NULL,
        sandbox_email TEXT NOT NULL,
        approved_for_contact INTEGER NOT NULL DEFAULT 1,
        opted_out INTEGER NOT NULL DEFAULT 0,
        opt_out_at TEXT,
        opt_out_reason TEXT,
        pipeline_status TEXT NOT NULL DEFAULT 'new',
        product_id TEXT,
        hours_since_last_outbound REAL,
        unanswered_outbound_count INTEGER NOT NULL DEFAULT 0,
        pilot_accepted INTEGER NOT NULL DEFAULT 0,
        approved_discount_percent REAL NOT NULL DEFAULT 0,
        hidden_facts_json TEXT NOT NULL DEFAULT '[]',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL,
        FOREIGN KEY (company_id) REFERENCES companies(id)
      );
      CREATE TABLE conversations (
        id TEXT PRIMARY KEY,
        prospect_id TEXT NOT NULL,
        subject TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (prospect_id) REFERENCES prospects(id)
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        prospect_id TEXT NOT NULL,
        direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
        status TEXT NOT NULL CHECK (status IN ('draft', 'pending_approval', 'sent', 'received', 'blocked')),
        body TEXT NOT NULL,
        product_version TEXT,
        owner_version TEXT,
        idempotency_key TEXT UNIQUE,
        created_at TEXT NOT NULL,
        FOREIGN KEY (conversation_id) REFERENCES conversations(id)
      );
      INSERT INTO companies VALUES ('co-old', 'Old Ltd', 'Software', '1-10', '{}', '2026-12-24T12:00:00Z');
      INSERT INTO prospects (
        id, company_id, contact_name, contact_role, sandbox_email, updated_at
      ) VALUES (
        'p-old', 'co-old', 'Old Contact', 'CTO', 'old@mail.sandbox.local', '2026-12-24T12:00:00Z'
      );
      INSERT INTO conversations VALUES (
        'conv-old', 'p-old', 'Existing subject', '2026-12-24T12:00:00Z', '2026-12-24T12:00:00Z'
      );
      INSERT INTO messages (
        id, conversation_id, prospect_id, direction, status, body,
        product_version, owner_version, idempotency_key, created_at
      ) VALUES (
        'mail-old', 'conv-old', 'p-old', 'outbound', 'sent', 'Existing body',
        '1.0.0', '1.0.0', 'old-mail-key', '2026-12-24T12:00:00Z'
      );
    `);
  } finally {
    oldDb.close();
  }

  const opDb = new OperatorDatabase(dbPath);
  try {
    const existing = opDb.listSandboxMessagesForProspect('p-old');
    assert.equal(existing.length, 1);
    assert.equal(existing[0].subject, 'Existing subject');
    assert.equal(existing[0].body, 'Existing body');
    assert.equal(existing[0].to, 'old@mail.sandbox.local');

    const duplicate = opDb.sendSandboxMessage({
      prospectId: 'p-old',
      to: 'changed@mail.sandbox.local',
      from: 'alex@northstar.sandbox.local',
      subject: 'Changed',
      body: 'Changed',
      idempotencyKey: 'old-mail-key'
    });
    assert.equal(duplicate.deduplicated, true);
    assert.equal(duplicate.email.id, 'mail-old');

    const count = opDb.db
      .prepare('SELECT unanswered_outbound_count FROM prospects WHERE id = ?')
      .get('p-old') as { unanswered_outbound_count: number };
    assert.equal(count.unanswered_outbound_count, 0);
  } finally {
    opDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
