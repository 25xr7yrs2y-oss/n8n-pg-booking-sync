import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { promisify } from 'node:util';
import {
  applyBookingEvent,
  buildCrmPayload,
  findAlternativeSlots,
  isBookingConflict,
  overlaps,
} from '../lib/booking-workflow-core.mjs';

const schemaFile = new URL('../sql/001_schema.sql', import.meta.url);
const workflowFile = new URL('../n8n/stateful_booking_crm_sync.workflow.json', import.meta.url);
const now = new Date('2030-01-07T08:00:00.000Z');
const at = (time) => `2030-01-07T${time}:00.000Z`;
const range = (start, end) => ({ startsAt: at(start), endsAt: at(end) });
const details = {
  name: 'Casey Rivera',
  phone: '+1 (202) 555-0142',
  serviceKey: ' Consultation ',
  resourceId: ' ROOM-1 ',
  durationMinutes: 60,
};
const constraint = 'bookings_no_overlapping_active_slots';

class TestStore {
  sessions = new Map();
  events = new Map();
  bookings = new Map();
  contacts = new Map();
  leads = new Map();
  locks = new Map();
  conflicts = [];
  contactUpserts = 0;
  leadUpserts = 0;

  async withSession(sessionKey, work) {
    const previous = this.locks.get(sessionKey);
    let release;
    const current = new Promise((resolve) => { release = resolve; });
    this.locks.set(sessionKey, current);
    await previous;

    try {
      const events = this.events.get(sessionKey) ?? new Map();
      this.events.set(sessionKey, events);
      return await work({
        getSession: () => structuredClone(this.sessions.get(sessionKey) ?? null),
        saveSession: (session) => this.sessions.set(sessionKey, structuredClone(session)),
        getEvent: (id) => structuredClone(events.get(id)),
        saveEvent: (id, result) => events.set(id, structuredClone(result)),
        upsertContact: (contact) => {
          this.contactUpserts++;
          const id = contact.phone;
          this.contacts.set(id, { ...contact });
          return id;
        },
        upsertLead: (lead) => {
          this.leadUpserts++;
          const id = JSON.stringify([lead.contactId, lead.resourceId, lead.serviceKey]);
          this.leads.set(id, { ...lead });
          return id;
        },
        insertBooking: (booking) => this.insertBooking(booking),
        listBookings: (resourceId) => [...this.bookings.values()].filter(
          (booking) => booking.resourceId === resourceId,
        ),
        cancelBooking: (id) => { this.bookings.get(id).status = 'cancelled'; },
      });
    } finally {
      release();
      if (this.locks.get(sessionKey) === current) this.locks.delete(sessionKey);
    }
  }

  insertBooking(booking) {
    const conflict = [...this.bookings.values()].some((existing) =>
      existing.status !== 'cancelled' && existing.resourceId === booking.resourceId
      && overlaps(existing, booking),
    );
    if (conflict) {
      const error = Object.assign(new Error('Conflicting reservation'), {
        code: '23P01',
        constraint,
      });
      this.conflicts.push(error);
      throw error;
    }
    const id = String(this.bookings.size + 1);
    this.bookings.set(id, { ...booking, status: 'confirmed' });
    return id;
  }
}

const makeEvent = (sessionKey, eventId, action, fields) => (
  { sessionKey, eventId, action, ...fields }
);
const send = (store, sessionKey, eventId, action, fields) => (
  applyBookingEvent(store, makeEvent(sessionKey, eventId, action, fields), { now })
);

async function prepare(store, sessionKey, bookingDetails = details) {
  assert.equal((await send(store, sessionKey, 'start', 'start')).outcome, 'awaiting_details');
  assert.equal((await send(store, sessionKey, 'details', 'details', bookingDetails)).outcome, 'awaiting_slot');
}

function request(store, sessionKey, startsAt, eventId = 'request') {
  return send(store, sessionKey, eventId, 'request_slot', { startsAt });
}

test('half-open ranges permit adjacent bookings on the same resource', async () => {
  assert.equal(overlaps(range('09:00', '10:00'), range('10:00', '11:00')), false);
  assert.equal(overlaps(range('09:00', '10:00'), range('09:59', '11:00')), true);
  const store = new TestStore();
  await prepare(store, 'webhook:early');
  await prepare(store, 'webhook:late');
  assert.equal((await request(store, 'webhook:early', at('09:00'))).outcome, 'confirmed');
  assert.equal((await request(store, 'webhook:late', at('10:00'))).outcome, 'confirmed');
});

test('competing attempts produce one booking and a handled 23P01', async () => {
  const store = new TestStore();
  await prepare(store, 'webhook:first');
  await prepare(store, 'webhook:second');
  const results = await Promise.all([
    request(store, 'webhook:first', at('09:00')),
    request(store, 'webhook:second', at('09:30')),
  ]);
  assert.deepEqual(results.map(({ outcome }) => outcome).sort(), [
    'awaiting_alternative_slot', 'confirmed',
  ]);
  assert.equal(store.bookings.size, 1);
  assert.equal(store.conflicts.length, 1);
  assert.equal(store.conflicts[0].code, '23P01');
  assert.equal(isBookingConflict(store.conflicts[0]), true);
  assert.equal(isBookingConflict({ code: '23P01', constraint: 'other_constraint' }), false);
  assert.equal(isBookingConflict({ code: '23505', constraint }), false);
});

test('cancellation immediately frees the original slot', async () => {
  const store = new TestStore();
  await prepare(store, 'webhook:original');
  await prepare(store, 'webhook:replacement');
  const original = await request(store, 'webhook:original', at('09:00'));
  const cancelled = await send(store, 'webhook:original', 'cancel', 'cancel');
  assert.equal(cancelled.outcome, 'cancelled');
  assert.equal(store.bookings.get(original.session.bookingId).status, 'cancelled');
  assert.equal((await request(store, 'webhook:replacement', at('09:00'))).outcome, 'confirmed');
  assert.equal(store.bookings.size, 2);
});

test('an alternative keeps the captured details through confirmation', async () => {
  const store = new TestStore();
  await prepare(store, 'webhook:occupied');
  await prepare(store, 'telegram:420', { ...details, phone: '+82 10-2345-6789' });
  await request(store, 'webhook:occupied', at('09:00'));
  const conflict = await request(store, 'telegram:420', at('09:15'));
  assert.equal(conflict.outcome, 'awaiting_alternative_slot');
  assert.deepEqual(conflict.session.alternatives, [
    range('10:00', '11:00'), range('10:15', '11:15'), range('10:30', '11:30'),
  ]);
  const stale = await send(store, 'telegram:420', 'stale-click', 'select_alternative', {
    version: conflict.session.version - 1,
    optionIndex: 0,
  });
  assert.equal(stale.outcome, 'invalid_action');
  const selection = { version: conflict.session.version, optionIndex: 0 };
  const confirmed = await send(store, 'telegram:420', 'click', 'select_alternative', selection);
  assert.equal(confirmed.outcome, 'confirmed');
  assert.equal(confirmed.session.name, details.name);
  assert.equal(confirmed.session.phone, '+821023456789');
  assert.equal(confirmed.session.serviceKey, 'consultation');
  assert.equal(store.bookings.get(confirmed.session.bookingId).startsAt, at('10:00'));
  const replay = await send(store, 'telegram:420', 'click', 'select_alternative', selection);
  assert.deepEqual(replay, { ...confirmed, replayed: true });
  const repeatedTap = await send(store, 'telegram:420', 'second-click', 'select_alternative', selection);
  assert.equal(repeatedTap.outcome, 'invalid_action');
  assert.equal(store.bookings.size, 2);
});

test('an alternative that is taken before selection produces a fresh versioned offer', async () => {
  const store = new TestStore();
  await prepare(store, 'webhook:occupied');
  await prepare(store, 'webhook:waiting');
  await prepare(store, 'webhook:race');
  await request(store, 'webhook:occupied', at('09:00'));
  const waiting = await request(store, 'webhook:waiting', at('09:15'));
  assert.equal((await request(store, 'webhook:race', at('10:00'))).outcome, 'confirmed');
  const refreshed = await send(store, 'webhook:waiting', 'tap', 'select_alternative', {
    version: waiting.session.version,
    optionIndex: 0,
  });
  assert.equal(refreshed.outcome, 'awaiting_alternative_slot');
  assert.equal(refreshed.session.version, waiting.session.version + 1);
  assert.deepEqual(refreshed.session.alternatives[0], range('11:00', '12:00'));
  assert.equal(refreshed.session.phone, waiting.session.phone);
});

test('availability requires a continuous window and ignores cancelled rows', () => {
  const alternatives = findAlternativeSlots({
    requestedStartsAt: at('08:30'),
    durationMinutes: 60,
    bookings: [
      { ...range('09:15', '09:30'), status: 'confirmed' },
      { ...range('09:30', '12:00'), status: 'cancelled' },
      { ...range('10:30', '11:00'), status: 'confirmed' },
    ],
    now: new Date(at('08:32')),
  });
  assert.deepEqual(alternatives, [range('09:30', '10:30'), range('11:00', '12:00'), range('11:15', '12:15')]);
});

test('webhook retries and equivalent identities reuse contact and lead rows', async () => {
  const store = new TestStore();
  await prepare(store, 'webhook:retry');
  const outcomes = await Promise.all([
    request(store, 'webhook:retry', at('09:00')),
    request(store, 'webhook:retry', at('09:00')),
  ]);
  assert.deepEqual(outcomes.map(({ replayed }) => replayed).sort(), [false, true]);
  assert.equal(outcomes[0].session.bookingId, outcomes[1].session.bookingId);
  assert.equal(store.bookings.size, 1);
  assert.equal(store.contactUpserts, 1);
  assert.equal(store.leadUpserts, 1);

  const equivalent = { ...details, phone: '+12025550142', serviceKey: 'consultation', resourceId: 'room-1' };
  assert.deepEqual(buildCrmPayload(details), buildCrmPayload(equivalent));
  await prepare(store, 'webhook:another-session', equivalent);
  assert.equal((await request(store, 'webhook:another-session', at('10:00'))).outcome, 'confirmed');
  assert.equal(store.bookings.size, 2);
  assert.equal(store.contacts.size, 1);
  assert.equal(store.leads.size, 1);
});

test('an unexpected database error fails the event instead of proposing slots', async () => {
  const store = new TestStore();
  await prepare(store, 'webhook:unexpected');
  const error = Object.assign(new Error('Database unavailable'), { code: '08006' });
  store.insertBooking = () => { throw error; };
  await assert.rejects(request(store, 'webhook:unexpected', at('09:00')), (thrown) => thrown === error);
});

test('SQL declares the active-only half-open exclusion constraint and catches PostgreSQL 23P01', () => {
  const sql = readFileSync(schemaFile, 'utf8');
  assert.match(sql, /CREATE EXTENSION IF NOT EXISTS btree_gist;/i);
  assert.match(sql, new RegExp(`CONSTRAINT\\s+${constraint}\\s+EXCLUDE\\s+USING\\s+gist`, 'i'));
  assert.match(sql, /tstzrange\(starts_at,\s*ends_at,\s*'\[\)'\)\s+WITH\s+&&/i);
  assert.match(sql, /WHERE\s*\(status\s*<>\s*'cancelled'\)/i);
  assert.match(sql, /WHEN\s+(?:SQLSTATE\s+'23P01'|exclusion_violation)/i);
});

function getWorkflow() {
  return JSON.parse(readFileSync(workflowFile, 'utf8'));
}

test('n8n workflow has complete entry, transaction, conflict and response paths', () => {
  const workflow = getWorkflow();
  const nodes = new Map(workflow.nodes.map((node) => [node.name, node]));
  assert.equal(workflow.active, false);
  assert.equal(nodes.size, workflow.nodes.length);
  assert.equal(new Set(workflow.nodes.map(({ id }) => id)).size, nodes.size);
  const edges = new Map();
  for (const [name, outputs] of Object.entries(workflow.connections)) {
    assert.ok(nodes.has(name), `Unknown connection source ${name}`);
    const targets = outputs.main.flat().map(({ node, type, index }) => {
      assert.ok(nodes.has(node), `Unknown connection target ${node}`);
      assert.equal(type, 'main');
      assert.equal(index, 0);
      return node;
    });
    edges.set(name, targets);
  }
  function reachable(start) {
    const visited = new Set();
    const pending = [start];
    while (pending.length > 0) {
      const name = pending.pop();
      if (visited.has(name)) continue;
      visited.add(name);
      pending.push(...(edges.get(name) ?? []));
    }
    return visited;
  }
  const only = (type) => {
    const matches = workflow.nodes.filter((node) => node.type === `n8n-nodes-base.${type}`);
    assert.equal(matches.length, 1, `Expected one ${type} node`);
    return matches[0];
  };
  const webhook = only('webhook');
  const telegram = only('telegramTrigger');
  const postgres = only('postgres');
  const responder = only('respondToWebhook');
  assert.equal(webhook.parameters.httpMethod, 'POST');
  assert.equal(webhook.parameters.authentication, 'headerAuth');
  assert.equal(webhook.parameters.responseMode, 'responseNode');
  assert.ok(telegram.parameters.updates.includes('message'));
  assert.ok(telegram.parameters.updates.includes('callback_query'));
  assert.match(postgres.parameters.query, /booking_apply_event\s*\(/i);
  assert.match(postgres.parameters.query, /\$1/);
  const conflict = workflow.nodes.find((node) =>
    node.type === 'n8n-nodes-base.if' && JSON.stringify(node.parameters).includes('awaiting_alternative_slot'),
  );
  assert.ok(conflict, 'Missing conflict branch');
  assert.ok(reachable(webhook.name).has(postgres.name));
  assert.ok(reachable(telegram.name).has(postgres.name));
  assert.ok(reachable(postgres.name).has(conflict.name));
  assert.equal(workflow.connections[conflict.name].main.length, 2);
  const telegramSends = workflow.nodes.filter((node) =>
    node.type === 'n8n-nodes-base.telegram' && node.parameters.operation !== 'answerQuery',
  );
  assert.ok(telegramSends.length > 0, 'Missing Telegram reply node');
  for (const output of workflow.connections[conflict.name].main) {
    assert.ok(output.length > 0, 'Missing conflict or regular reply path');
    const downstream = new Set(output.flatMap(({ node }) => [...reachable(node)]));
    assert.ok(downstream.has(responder.name));
    assert.ok(telegramSends.some(({ name }) => downstream.has(name)));
  }
  const fromBothTriggers = new Set([...reachable(webhook.name), ...reachable(telegram.name)]);
  for (const node of workflow.nodes) {
    if (node.type !== 'n8n-nodes-base.stickyNote') assert.ok(fromBothTriggers.has(node.name), `Unreachable node ${node.name}`);
  }
});

test('n8n turns a conflict into a selectable button and redacts webhook contact details', () => {
  const { nodes } = getWorkflow();
  const inputItem = (json) => ({ first: () => ({ json }) });
  function runCode(name, data, normalized) {
    const node = nodes.find((item) => item.name === name);
    const run = new Function('$input', '$', 'Buffer', node.parameters.jsCode);
    return run(inputItem(data), () => inputItem(normalized), Buffer)[0].json;
  }
  const submitted = {
    body: { ...details, name: 'Rivera, Casey', sessionId: 'contact', eventId: '1', action: 'details' },
  };
  const webhook = runCode('Normalize Booking Event', submitted);
  assert.ok(webhook.valid);
  assert.equal(webhook.eventBase64.includes(','), false);
  const event = JSON.parse(Buffer.from(webhook.eventBase64, 'base64').toString('utf8'));
  assert.equal(event.name, submitted.body.name);
  assert.equal(event.sessionKey, 'webhook:contact');

  const result = {
    outcome: 'awaiting_alternative_slot',
    replayed: false,
    session: {
      status: 'awaiting_alternative_slot',
      name: submitted.body.name,
      phone: details.phone,
      version: 4,
      bookingId: null,
      requestedStartsAt: at('09:30'),
      alternatives: [range('10:00', '11:00')],
    },
  };
  const formatted = runCode('Build Alternative Options', { result });
  const response = runCode('Format Booking Reply', formatted, webhook);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body.session.alternatives, result.session.alternatives);
  assert.equal(Object.hasOwn(response.body.session, 'name'), false);
  assert.equal(Object.hasOwn(response.body.session, 'phone'), false);
  const tap = runCode('Normalize Booking Event', {
    update_id: 47,
    callback_query: {
      id: 'callback-47',
      message: { chat: { id: 42, type: 'private' } },
      data: formatted.buttons[0].callbackData,
    },
  });
  assert.equal(tap.callbackId, 'callback-47');
  assert.deepEqual(JSON.parse(Buffer.from(tap.eventBase64, 'base64').toString('utf8')), {
    sessionKey: 'telegram:42',
    eventId: 'update:47',
    action: 'select_alternative',
    version: 4,
    optionIndex: 0,
  });
});

if (process.env.BOOKING_TEST_POSTGRES === '1') {
  const execute = promisify(execFile);
  const literal = (value) => `'${value.replaceAll("'", "''")}'`;
  async function sql(command) {
    const { stdout } = await execute('psql', [
      '-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose', '-c', command,
    ], { timeout: 15_000 });
    return stdout.trim();
  }

  test('PostgreSQL enforces overlaps, resumes the loser and deduplicates retries', async () => {
    const prefix = `poc-${randomUUID()}`;
    const event = async (id, eventId, action, fields) => {
      const body = JSON.stringify(makeEvent(`webhook:${prefix}-${id}`, eventId, action, fields));
      return JSON.parse(await sql(`SELECT public.booking_apply_event(${literal(body)}::jsonb)`));
    };
    const users = [
      { name: 'Casey Rivera', phone: '+1 (202) 555-0142' },
      { name: 'Morgan Chen', phone: '+1 (202) 555-0143' },
    ];
    function setup(id, user) {
      return event(id, 'start', 'start').then(async ({ outcome }) => {
        assert.equal(outcome, 'awaiting_details');
        const result = await event(id, 'details', 'details', { ...details, ...user, resourceId: prefix });
        assert.equal(result.outcome, 'awaiting_slot');
      });
    }
    const grid = 15 * 60_000;
    const time = Math.ceil((Date.now() + 48 * 3_600_000) / grid) * grid;
    const startsAt = new Date(time).toISOString();
    const retryFields = { startsAt };
    await Promise.all(users.map((user, index) => setup(index, user)));
    const results = await Promise.all(users.map((_, index) => event(index, 'request', 'request_slot', retryFields)));
    assert.deepEqual(results.map(({ outcome }) => outcome).sort(), ['awaiting_alternative_slot', 'confirmed']);
    const winner = results.findIndex(({ outcome }) => outcome === 'confirmed');
    const loser = 1 - winner;
    const conflict = results[loser];
    assert.equal(conflict.session.name, users[loser].name);
    assert.equal(conflict.session.phone, `+1202555014${2 + loser}`);
    assert.equal(conflict.session.serviceKey, 'consultation');

    await assert.rejects(
      sql(`INSERT INTO public.bookings (resource_id, starts_at, ends_at)
           VALUES (${literal(prefix)}, ${literal(startsAt)}::timestamptz + interval '15 minutes',
                   ${literal(startsAt)}::timestamptz + interval '20 minutes')`),
      (error) => error.stderr.includes('23P01') && error.stderr.includes(constraint),
    );

    assert.equal(Date.parse(conflict.session.alternatives[0].startsAt), time + 3_600_000);
    const selection = { version: conflict.session.version, optionIndex: 0 };
    const adjacent = await event(loser, 'choose', 'select_alternative', selection);
    assert.equal(adjacent.outcome, 'confirmed');
    assert.deepEqual(await event(loser, 'choose', 'select_alternative', selection), { ...adjacent, replayed: true });
    assert.equal((await event(winner, 'cancel', 'cancel')).outcome, 'cancelled');

    await setup('replacement', { ...users[winner], phone: `+1202555014${2 + winner}` });
    const retried = await Promise.all([0, 1].map(() => event('replacement', 'request', 'request_slot', retryFields)));
    assert.deepEqual(retried.map(({ replayed }) => replayed).sort(), [false, true]);
    assert.ok(retried.every(({ outcome }) => outcome === 'confirmed'));
    assert.equal(retried[0].session.bookingId, retried[1].session.bookingId);
    assert.equal(await sql(`SELECT count(*) FROM public.bookings
                            WHERE resource_id = ${literal(prefix)} AND status = 'confirmed'`), '2');
    assert.equal(await sql(`SELECT count(*) FROM public.bookings
                            WHERE resource_id = ${literal(prefix)} AND status = 'cancelled'`), '1');
    assert.equal(await sql(`SELECT count(*) || ':' || count(DISTINCT contact_id) FROM public.crm_leads
                            WHERE resource_id = ${literal(prefix)}`), '2:2');
  });
}
