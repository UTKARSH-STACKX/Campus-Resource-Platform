import type { Db } from '../database/pool.js';

/** Insert an in-app notification inside the caller's transaction. */
export async function notify(c: Db, userId: string, type: string, title: string, body = ''): Promise<void> {
  await c.query(`INSERT INTO notifications (user_id, type, title, body) VALUES ($1,$2,$3,$4)`, [
    userId,
    type,
    title,
    body,
  ]);
}

export async function audit(
  c: Db,
  actorId: string | null,
  action: string,
  entityType: string,
  entityId: string,
  metadata: Record<string, unknown> = {},
): Promise<void> {
  await c.query(
    `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata_json)
     VALUES ($1,$2,$3,$4,$5)`,
    [actorId, action, entityType, entityId, JSON.stringify(metadata)],
  );
}
