import { enabledChannels, type ClientChannel, type Config } from "../config.js";
import type { Db, Queryable } from "../db.js";
import { recipientFor, type Client } from "../clients.js";
import { backoffSeconds } from "../domain/billing.js";
import { renderMessage, type MessageKind, type Vars } from "../domain/templates.js";
import { PermanentError, type Channel, type Provider } from "./providers.js";

export interface EnqueueInput {
  eventKey: string; // e.g. "bill:<invoice-id>"; the channel is appended to form the idempotency key
  clientId: string | null;
  channel: Channel;
  recipient: string;
  kind: MessageKind;
  vars: Vars;
  maxAttempts: number;
}

/** Inserts a message unless one with the same key already exists. Returns true if newly queued. */
export async function enqueue(q: Queryable, m: EnqueueInput): Promise<boolean> {
  const res = await q.query(
    `INSERT INTO messages (idempotency_key, event_key, client_id, channel, recipient, kind, vars, max_attempts)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (idempotency_key) DO NOTHING`,
    [`${m.eventKey}:${m.channel}`, m.eventKey, m.clientId, m.channel, m.recipient, m.kind, m.vars, m.maxAttempts],
  );
  return res.rowCount === 1;
}

/**
 * Queues a message to a client. Only channels that are configured and that the client has contact
 * details for are used. DELIVERY_MODE=all sends on every one of them; DELIVERY_MODE=first sends on
 * the first and keeps the rest as fallbacks if delivery fails permanently.
 */
export async function enqueueForClient(
  q: Queryable,
  cfg: Config,
  client: Pick<Client, "id" | "channels" | "email" | "phone">,
  eventKey: string,
  kind: MessageKind,
  vars: Vars,
): Promise<boolean> {
  const enabled = enabledChannels(cfg);
  const usable = client.channels.filter((ch) => enabled.has(ch as ClientChannel) && recipientFor(client, ch));
  if (!usable.length) {
    await enqueueAdmin(q, cfg, `nocontact:${client.id}:${eventKey}`, "admin_alert", {
      title: "Client has no usable contact",
      text: `Could not send "${kind}" to client ${client.id}: no configured channel with contact details (client channels: ${client.channels.join(", ")}).`,
    });
    return false;
  }
  const targets = cfg.DELIVERY_MODE === "all" ? usable : usable.slice(0, 1);
  let queued = false;
  for (const channel of targets) {
    const ok = await enqueue(q, {
      eventKey, clientId: client.id, channel, recipient: recipientFor(client, channel)!,
      kind, vars, maxAttempts: cfg.MESSAGE_MAX_ATTEMPTS,
    });
    queued ||= ok;
  }
  return queued;
}

export async function enqueueAdmin(q: Queryable, cfg: Config, eventKey: string, kind: MessageKind, vars: Vars) {
  return enqueue(q, {
    eventKey: `admin:${eventKey}`,
    clientId: null,
    channel: cfg.ADMIN_CHANNEL,
    recipient: cfg.ADMIN_RECIPIENT,
    kind,
    vars: { business: cfg.BUSINESS_NAME, ...vars },
    maxAttempts: cfg.MESSAGE_MAX_ATTEMPTS,
  });
}

interface MessageRow {
  id: string;
  event_key: string;
  client_id: string | null;
  channel: Channel;
  recipient: string;
  kind: MessageKind;
  vars: Vars;
  attempts: number;
  max_attempts: number;
  message_templates: Record<string, string> | null;
}

const LEASE_SECONDS = 300;

export class OutboxWorker {
  constructor(
    private db: Db,
    private cfg: Config,
    private providers: Record<Channel, Provider>,
    private log: { info: (o: object, m?: string) => void; warn: (o: object, m?: string) => void },
  ) {}

  /**
   * Claims due messages and sends them. A claim is a time-limited lease, so if the process
   * dies mid-send the message is picked up again once the lease expires.
   */
  async processBatch(limit = 20): Promise<number> {
    const { rows } = await this.db.query<MessageRow>(
      `WITH claimed AS (
         UPDATE messages m
            SET status = 'sending', attempts = m.attempts + 1,
                locked_until = now() + make_interval(secs => $2)
           FROM (SELECT id FROM messages
                  WHERE (status = 'pending' AND next_attempt_at <= now())
                     OR (status = 'sending' AND locked_until < now())
                  ORDER BY id LIMIT $1
                  FOR UPDATE SKIP LOCKED) due
          WHERE m.id = due.id
          RETURNING m.*)
       SELECT claimed.id, claimed.event_key, claimed.client_id, claimed.channel, claimed.recipient,
              claimed.kind, claimed.vars, claimed.attempts, claimed.max_attempts, c.message_templates
         FROM claimed LEFT JOIN clients c ON c.id = claimed.client_id
        ORDER BY claimed.id`,
      [limit, LEASE_SECONDS],
    );
    for (const row of rows) await this.sendOne(row);
    return rows.length;
  }

  private async sendOne(row: MessageRow) {
    const msg = renderMessage(row.kind, row.vars, row.message_templates ?? {});
    try {
      const { id } = await this.providers[row.channel].send(row.recipient, msg);
      await this.db.query(
        `UPDATE messages SET status = 'sent', sent_at = now(), provider_message_id = $2, last_error = NULL, locked_until = NULL
          WHERE id = $1`,
        [row.id, id ?? null],
      );
      this.log.info({ messageId: row.id, channel: row.channel, kind: row.kind }, "message sent");
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      const dead = err instanceof PermanentError || row.attempts >= row.max_attempts;
      await this.db.query(
        `UPDATE messages
            SET status = $2, last_error = $3, locked_until = NULL,
                next_attempt_at = now() + make_interval(secs => $4)
          WHERE id = $1`,
        [row.id, dead ? "dead" : "pending", error, backoffSeconds(row.attempts)],
      );
      this.log.warn({ messageId: row.id, channel: row.channel, attempt: row.attempts, dead, error }, "message failed");
      if (dead) await this.onDead(row, error);
    }
  }

  /**
   * Tries the client's next configured channel that hasn't been used for this message yet.
   * If there is none and no other copy of the message was delivered or is still in flight, tells the admin.
   */
  private async onDead(row: MessageRow, error: string) {
    if (row.client_id) {
      const { rows } = await this.db.query<Client>("SELECT * FROM clients WHERE id = $1", [row.client_id]);
      const client = rows[0];
      if (client) {
        const enabled = enabledChannels(this.cfg);
        const remaining = client.channels.slice(client.channels.indexOf(row.channel) + 1);
        for (const channel of remaining) {
          const recipient = recipientFor(client, channel);
          if (!recipient || !enabled.has(channel as ClientChannel)) continue;
          const queued = await enqueue(this.db, {
            eventKey: row.event_key, clientId: client.id, channel, recipient,
            kind: row.kind, vars: row.vars, maxAttempts: row.max_attempts,
          });
          if (queued) return;
        }
      }
    }
    const alive = await this.db.query(
      `SELECT 1 FROM messages WHERE event_key = $1 AND status <> 'dead' LIMIT 1`,
      [row.event_key],
    );
    if (alive.rowCount) return; // delivered (or still trying) on another channel
    if (row.kind.startsWith("admin_")) return; // never alert about failed alerts (avoids loops)
    await enqueueAdmin(this.db, this.cfg, `dead:${row.event_key}`, "admin_alert", {
      title: "Message could not be delivered",
      text: `"${row.kind}" (${row.event_key}) failed on every channel. Last error: ${error}`,
    });
  }
}
