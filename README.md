# Stateful Booking and CRM Sync

An n8n and PostgreSQL proof of concept for booking a resource through Telegram or a webhook. PostgreSQL enforces availability, keeps the conversation state, and upserts a CRM contact and lead on each booking attempt. A conflict returns up to three alternative times without asking the customer to send their details again.

```mermaid
flowchart LR
    A[Telegram or authenticated webhook] --> B[n8n validates the event]
    B --> C[PostgreSQL locks the session and checks for a replay]
    C --> D[Upsert the contact and lead]
    D --> E[Insert the booking]
    E -->|23P01| F[Find alternatives and save the new offer]
    E -->|Success| G[Save the confirmation]
    F --> H[Return times or show Telegram buttons]
    G --> H
    C -->|Cancel| I[Release the slot and save cancellation]
    I --> H
```

The diagram follows reservation and cancellation events. `start` resumes the saved state, and `details` captures the contact and service before a slot is requested.

## Run the checks

Run the default checks with Node.js 22 or later. There are no package dependencies.

```sh
node --test
```

The default suite exercises the JavaScript state machine with an in-memory store, the SQL constraint declaration, and the workflow structure and code. To exercise the real constraint, concurrent inserts, cancellation, and PostgreSQL CRM upserts, run the opt-in test on a disposable PostgreSQL 14+ database. The schema is a one-time migration. Use a role that can create tables and install `btree_gist` in the database. The test uses the standard `psql` connection settings and writes test records.

```sh
createdb booking_sync_poc
export PGDATABASE=booking_sync_poc
psql -X -v ON_ERROR_STOP=1 -f sql/001_schema.sql
BOOKING_TEST_POSTGRES=1 node --test
```

## Import into n8n

1. Apply [`sql/001_schema.sql`](sql/001_schema.sql) to a fresh PostgreSQL 14+ database.
2. Import [`stateful_booking_crm_sync.workflow.json`](n8n/stateful_booking_crm_sync.workflow.json) into an n8n instance that supports Postgres node v2.6, Telegram nodes v1.2, and the other node versions in the export. The imported workflow starts inactive.
3. Assign your PostgreSQL credential to **PostgreSQL Booking Transaction**. Set an **HTTP Header Auth** credential on **Booking Webhook** with the header name `X-Booking-Token` and a secret you choose.
4. Assign your Telegram bot credential to **Telegram Trigger**, **Answer Telegram Callback**, and **Send Telegram Reply**. Telegram needs your n8n webhook endpoint to be reachable over HTTPS. In **Normalize Booking Event**, set `telegramResourceId` and `telegramDurationMinutes` for your setup. The supplied defaults are `default` and `60`.
5. Save and activate the workflow. For a webhook-only instance, remove the three Telegram nodes before activating. Use the production URL shown on **Booking Webhook**.

In a private Telegram chat, send `/book`, then a message such as `Casey Rivera | +1 (202) 555-0142 | consultation`. Next send a future timestamp such as `2030-05-15T10:00:00+08:00`. For a conflict, tap one of the UTC times on the returned buttons, or send a new start time. Send `/book` to resume or `/cancel` to release a confirmed slot.

## Webhook events

Send JSON to `POST /webhook/booking-events` with the configured header. Use an opaque `sessionId` scoped to your trusted caller. Use a new `eventId` for each action and repeat the same ID and body on a retry. A repeated ID returns the saved outcome and version with `replayed: true`.

| Action | Additional fields | Result |
| --- | --- | --- |
| `start` | None | Starts or resumes a session. After cancellation, it starts a new booking in the same session. |
| `details` | `name`, `phone`, `serviceKey`, `resourceId`, `durationMinutes` | Saves the details and waits for a time. Duration is an integer from 1 to 1,440 minutes. |
| `request_slot` | `startsAt` | Tries a future ISO 8601 start time with `Z` or a numeric UTC offset. |
| `select_alternative` | `version`, `optionIndex` | Uses the returned `session.version` and a zero-based index into `session.alternatives`. |
| `cancel` | None | Cancels the session and releases its booking if one exists. |

Set `BOOKING_WEBHOOK_URL` and `BOOKING_WEBHOOK_TOKEN` in your shell and send these events in order.

```sh
post_booking() {
  curl -sS "$BOOKING_WEBHOOK_URL" \
    -H "X-Booking-Token: $BOOKING_WEBHOOK_TOKEN" \
    -H 'Content-Type: application/json' \
    --data-binary "$1"
  printf '\n'
}

post_booking '{"sessionId":"demo-a","eventId":"1","action":"start"}'
post_booking '{"sessionId":"demo-a","eventId":"2","action":"details","name":"Casey Rivera","phone":"+1 (202) 555-0142","serviceKey":"consultation","resourceId":"room-1","durationMinutes":60}'
post_booking '{"sessionId":"demo-a","eventId":"3","action":"request_slot","startsAt":"2030-05-15T10:00:00+08:00"}'
```

Repeat the example with a fresh `sessionId` and the same resource and time to see `awaiting_alternative_slot`. Send `select_alternative` with the returned version and `optionIndex: 0` to reserve the first alternative. Repeating `demo-a`'s `eventId: "3"` gives the original booking ID. Use `cancel` with a fresh event ID to release either session's confirmed time. The webhook returns HTTP 200 for booking outcomes, including conflicts that return alternatives, 400 for a malformed envelope, and 422 for an invalid action in the current state. On 503, retry with the same event ID.

## Database guarantees

The GiST exclusion constraint combines resource equality with range overlap. The `btree_gist` extension provides GiST support for the text resource key.

```sql
EXCLUDE USING gist (
    resource_id WITH =,
    tstzrange(starts_at, ends_at, '[)') WITH &&
) WHERE (status <> 'cancelled')
```

`[)` includes the start and excludes the end. A 10:00–11:00 booking fits next to an 11:00–12:00 booking on the same resource. An active overlap for that resource raises SQLSTATE `23P01`. Updating a booking to `cancelled` removes it from the partial constraint, so the same time can be booked again after the transaction commits.

`booking_apply_event` is the workflow's transaction boundary. It locks the session while reading and writing state and stores the response under `(session_key, event_id)`. It serializes API writes for the same resource to avoid concurrent exclusion-index insert deadlocks. The GiST constraint also protects direct inserts. A PL/pgSQL exception block rolls back the failed booking insert on `23P01` while retaining the CRM upserts and captured details. Event replay, state changes, and a successful insert or cancellation commit together.

`booking_find_alternatives` checks the earliest available starts after the conflicted start on a 15-minute UTC grid. Each candidate fits the full service duration without an active overlap and ends within seven days of the later of the requested time and the search time. The search considers continuous, 24-hour availability. Offers remain available to other sessions until claimed, so a tap attempts the same protected insert and refreshes the offer if the slot was taken. The offer version prevents an old button from selecting a time from a newer offer.

## CRM keys and data

`crm_contacts` upserts by normalized international phone, using a `+` and 8–15 digits after stripping ASCII whitespace and common punctuation. `crm_leads` upserts by contact, normalized resource, and normalized service. The JavaScript core exposes the same identity components as stable CRM payload keys. The PoC uses these PostgreSQL tables as the CRM destination. An external CRM integration can use those keys for its own upserts.

Use test contact data for demos. PostgreSQL stores the session details and event snapshots so the workflow can resume and replay. Webhook replies expose the booking state and alternatives without echoing names or phone numbers.

## License

[MIT](LICENSE)
