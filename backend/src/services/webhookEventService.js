import { query } from "../db/neon.js";

export const claimWebhookEvent = async ({
  eventId,
  eventType,
  payload,
  queryFn = query,
}) => {
  const inserted = await queryFn(
    `INSERT INTO webhook_events (
      event_id, event_type, payload, processing_status, attempt_count,
      received_at, updated_at, processing_started_at
    ) VALUES ($1, $2, $3, 'processing', 1, NOW(), NOW(), NOW())
    ON CONFLICT (event_id) DO NOTHING
    RETURNING id`,
    [eventId, eventType, JSON.stringify(payload)]
  );
  if (inserted.rows.length) return { claimed: true, inserted: true };

  const reclaimed = await queryFn(
    `UPDATE webhook_events
     SET processing_status = 'processing', attempt_count = attempt_count + 1,
         updated_at = NOW(), processing_started_at = NOW()
     WHERE event_id = $1
       AND (processing_status = 'failed'
         OR (processing_status = 'processing'
             AND processing_started_at < NOW() - INTERVAL '5 minutes'))
     RETURNING id`,
    [eventId]
  );
  return { claimed: reclaimed.rows.length > 0, inserted: false };
};
