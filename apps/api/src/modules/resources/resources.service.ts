import { pool, withTx } from '../../database/pool.js';
import { AppError, conflict, notFound } from '../../utils/errors.js';
import { audit } from '../notifications.js';
import { bus } from '../../utils/events.js';

export const RESOURCE_TYPES = [
  'COMPUTER_LAB','CLASSROOM','SEMINAR_HALL','PROJECTOR','GPU_WORKSTATION','SPORTS_FACILITY','STUDY_ROOM','EVENT_EQUIPMENT','OTHER',
] as const;

const IST_OFFSET = '+05:30';

export interface ListFilters {
  q?: string;
  type?: string;
  building?: string;
  minCapacity?: number;
  includeInactive?: boolean;
  page: number;
  pageSize: number;
}

export async function listResources(f: ListFilters) {
  const where: string[] = [];
  const args: unknown[] = [];
  const add = (sql: string, v: unknown) => { args.push(v); where.push(sql.replace('?', `$${args.length}`)); };
  if (!f.includeInactive) where.push(`r.status = 'ACTIVE'`);
  if (f.type) add('r.type = ?', f.type);
  if (f.building) add('r.building ILIKE ?', `%${f.building}%`);
  if (f.minCapacity) add('r.capacity >= ?', f.minCapacity);
  if (f.q) {
    args.push(`%${f.q}%`);
    where.push(`(r.name ILIKE $${args.length} OR r.description ILIKE $${args.length} OR EXISTS (
      SELECT 1 FROM resource_features rf WHERE rf.resource_id = r.id
        AND (rf.feature_name ILIKE $${args.length} OR rf.feature_value ILIKE $${args.length})))`);
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const limitIdx = args.length + 1;
  const [rows, total] = await Promise.all([
    pool.query(
      `SELECT r.*, COALESCE((SELECT jsonb_agg(jsonb_build_object('name', feature_name, 'value', feature_value))
                              FROM resource_features WHERE resource_id = r.id), '[]'::jsonb) AS features
         FROM resources r ${w} ORDER BY r.name LIMIT $${limitIdx} OFFSET $${limitIdx + 1}`,
      [...args, f.pageSize, (f.page - 1) * f.pageSize],
    ),
    pool.query<{ n: number }>(`SELECT count(*)::int n FROM resources r ${w}`, args),
  ]);
  return { items: rows.rows.map(toDto), page: f.page, pageSize: f.pageSize, total: total.rows[0]!.n };
}

export async function getResource(id: string, includeInactive = false) {
  const r = await pool.query(`SELECT * FROM resources WHERE id = $1`, [id]);
  const row = r.rows[0];
  if (!row || (!includeInactive && row.status !== 'ACTIVE')) throw notFound('Resource');
  const [features, hours] = await Promise.all([
    pool.query(`SELECT feature_name AS name, feature_value AS value FROM resource_features WHERE resource_id = $1 ORDER BY feature_name`, [id]),
    pool.query(`SELECT weekday, to_char(opens_at,'HH24:MI') AS "opensAt", to_char(closes_at,'HH24:MI') AS "closesAt", is_closed AS "isClosed" FROM resource_hours WHERE resource_id = $1 ORDER BY weekday`, [id]),
  ]);
  return { ...toDto(row), features: features.rows, hours: hours.rows };
}

function toDto(r: any) {
  return {
    id: r.id, name: r.name, type: r.type, description: r.description, building: r.building, room: r.room,
    capacity: r.capacity, bookingMode: r.booking_mode, slotMinutes: r.slot_minutes, status: r.status,
    requiresApproval: r.requires_approval, minDurationMinutes: r.min_duration_minutes,
    maxDurationMinutes: r.max_duration_minutes, features: r.features ?? undefined,
  };
}

/**
 * Availability for one calendar day in Asia/Kolkata (YYYY-MM-DD).
 * EXCLUSIVE: busy intervals (bookings + blocks come from the same claims table) and free windows.
 * CAPACITY: per-slot remaining units, with blocked slots marked.
 * The backend computes this; the frontend never decides availability on its own.
 */
export async function getAvailability(resourceId: string, date: string) {
  const res = (await pool.query(`SELECT * FROM resources WHERE id = $1`, [resourceId])).rows[0];
  if (!res || res.status !== 'ACTIVE') throw notFound('Resource');
  const dayStart = new Date(`${date}T00:00:00${IST_OFFSET}`);
  if (Number.isNaN(dayStart.getTime())) throw new AppError(422, 'VALIDATION_ERROR', 'date must be YYYY-MM-DD.');
  const dayEnd = new Date(dayStart.getTime() + 86_400_000);
  const weekday = new Date(dayStart.getTime() + 330 * 60_000).getUTCDay();

  const hrs = (await pool.query(
    `SELECT to_char(opens_at,'HH24:MI') o, to_char(closes_at,'HH24:MI') c, is_closed FROM resource_hours WHERE resource_id=$1 AND weekday=$2`,
    [resourceId, weekday],
  )).rows[0];
  const base = { resourceId, date, timeZone: 'Asia/Kolkata', bookingMode: res.booking_mode, slotMinutes: res.slot_minutes };
  if (!hrs || hrs.is_closed) return { ...base, open: false, opensAt: null, closesAt: null, busy: [], free: [], slots: [] };

  const opens = new Date(`${date}T${hrs.o}:00${IST_OFFSET}`);
  const closes = new Date(`${date}T${hrs.c}:00${IST_OFFSET}`);
  const now = new Date();

  if (res.booking_mode === 'EXCLUSIVE') {
    const claims = (await pool.query(
      `SELECT lower(c.during) AS s, upper(c.during) AS e,
              CASE WHEN c.block_id IS NOT NULL THEN 'BLOCK' ELSE 'BOOKED' END AS kind, bl.reason
         FROM resource_claims c LEFT JOIN resource_blocks bl ON bl.id = c.block_id
        WHERE c.resource_id = $1 AND c.during && tstzrange($2, $3, '[)') ORDER BY lower(c.during)`,
      [resourceId, dayStart, dayEnd],
    )).rows as { s: Date; e: Date; kind: string; reason: string | null }[];
    const free: { startsAt: string; endsAt: string }[] = [];
    let cursor = new Date(Math.max(opens.getTime(), now.getTime()));
    // align cursor up to the next slot boundary
    const slotMs = res.slot_minutes * 60_000;
    const alignedFromOpen = opens.getTime() + Math.ceil((cursor.getTime() - opens.getTime()) / slotMs) * slotMs;
    cursor = new Date(alignedFromOpen);
    for (const c of claims) {
      if (c.s > cursor && c.s <= closes) free.push({ startsAt: cursor.toISOString(), endsAt: new Date(Math.min(c.s.getTime(), closes.getTime())).toISOString() });
      if (c.e > cursor) cursor = c.e;
    }
    if (cursor < closes) free.push({ startsAt: cursor.toISOString(), endsAt: closes.toISOString() });
    return {
      ...base, open: true, opensAt: opens.toISOString(), closesAt: closes.toISOString(),
      busy: claims.map((c) => ({ startsAt: c.s.toISOString(), endsAt: c.e.toISOString(), kind: c.kind, reason: c.kind === 'BLOCK' ? c.reason : undefined })),
      free: free.filter((f) => f.startsAt < f.endsAt), slots: [],
    };
  }

  // CAPACITY
  const slotMs = res.slot_minutes * 60_000;
  const times: Date[] = [];
  for (let t = opens.getTime(); t + slotMs <= closes.getTime(); t += slotMs) times.push(new Date(t));
  const inv = (await pool.query(
    `SELECT starts_at, reserved_units, total_capacity, is_blocked FROM resource_slot_inventory
      WHERE resource_id = $1 AND starts_at >= $2 AND starts_at < $3`, [resourceId, opens, closes])).rows as any[];
  const blocks = (await pool.query(
    `SELECT starts_at, ends_at FROM resource_blocks WHERE resource_id=$1 AND tstzrange(starts_at, ends_at,'[)') && tstzrange($2,$3,'[)')`,
    [resourceId, opens, closes])).rows as { starts_at: Date; ends_at: Date }[];
  const byStart = new Map(inv.map((r) => [new Date(r.starts_at).getTime(), r]));
  const slots = times.map((t) => {
    const row = byStart.get(t.getTime());
    const total = row?.total_capacity ?? res.capacity;
    const blocked = !!row?.is_blocked || blocks.some((b) => b.starts_at.getTime() < t.getTime() + slotMs && b.ends_at.getTime() > t.getTime());
    const remaining = blocked ? 0 : total - (row?.reserved_units ?? 0);
    return { startsAt: t.toISOString(), endsAt: new Date(t.getTime() + slotMs).toISOString(), totalCapacity: total, remaining, blocked, past: t < now };
  });
  return { ...base, open: true, opensAt: opens.toISOString(), closesAt: closes.toISOString(), busy: [], free: [], slots };
}

// ---------------------------------------------------------------- admin CRUD
export interface ResourceInput {
  name: string; type: (typeof RESOURCE_TYPES)[number]; description?: string; building?: string; room?: string;
  capacity: number; bookingMode: 'EXCLUSIVE' | 'CAPACITY'; slotMinutes?: number; requiresApproval?: boolean;
  minDurationMinutes?: number; maxDurationMinutes?: number;
  features?: { name: string; value?: string }[];
  hours?: { weekday: number; opensAt: string; closesAt: string; isClosed?: boolean }[];
}

export async function createResource(input: ResourceInput, actorId: string) {
  if (input.bookingMode === 'EXCLUSIVE' && input.capacity < 1) throw new AppError(422, 'VALIDATION_ERROR', 'Capacity must be at least 1.');
  const id = await withTx(async (c) => {
    let rid: string;
    try {
      rid = (await c.query<{ id: string }>(
        `INSERT INTO resources (name,type,description,building,room,capacity,booking_mode,slot_minutes,requires_approval,min_duration_minutes,max_duration_minutes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
        [input.name, input.type, input.description ?? '', input.building ?? '', input.room ?? '', input.capacity, input.bookingMode,
         input.slotMinutes ?? 30, input.requiresApproval ?? false, input.minDurationMinutes ?? 30, input.maxDurationMinutes ?? 240],
      )).rows[0]!.id;
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw conflict('DUPLICATE_RESOURCE', 'A resource with this name already exists.');
      throw e;
    }
    for (const f of input.features ?? []) {
      await c.query(`INSERT INTO resource_features (resource_id, feature_name, feature_value) VALUES ($1,$2,$3)`, [rid, f.name, f.value ?? '']);
    }
    const hours = input.hours ?? Array.from({ length: 7 }, (_, d) => ({ weekday: d, opensAt: '08:00', closesAt: '20:00', isClosed: false }));
    for (const h of hours) {
      await c.query(`INSERT INTO resource_hours (resource_id, weekday, opens_at, closes_at, is_closed) VALUES ($1,$2,$3,$4,$5)`,
        [rid, h.weekday, h.opensAt, h.closesAt, h.isClosed ?? false]);
    }
    await audit(c, actorId, 'RESOURCE_CREATED', 'resource', rid, { name: input.name });
    return rid;
  });
  return getResource(id, true);
}

export type ResourcePatch = Partial<Pick<ResourceInput, 'name' | 'description' | 'building' | 'room' | 'capacity' | 'slotMinutes' | 'requiresApproval' | 'minDurationMinutes' | 'maxDurationMinutes' | 'bookingMode'>> & { status?: 'ACTIVE' | 'DISABLED' | 'MAINTENANCE' | 'ARCHIVED' };

/** Edit rules from Addendum 2.3: capacity/slot/mode changes are only allowed when they cannot invalidate bookings. */
export async function updateResource(id: string, patch: ResourcePatch, actorId: string) {
  await withTx(async (c) => {
    const cur = (await c.query(`SELECT * FROM resources WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!cur) throw notFound('Resource');
    const futureActive = (await c.query(
      `SELECT count(*)::int n FROM bookings WHERE resource_id = $1 AND ends_at > now()
         AND status IN ('PENDING_APPROVAL','PENDING_CONFIRMATION','CONFIRMED','CHECKED_IN')`, [id])).rows[0].n as number;
    if ((patch.bookingMode && patch.bookingMode !== cur.booking_mode) || (patch.slotMinutes && patch.slotMinutes !== cur.slot_minutes)) {
      if (futureActive > 0) throw conflict('RESOURCE_IN_USE', 'Booking mode and slot size cannot change while future bookings exist.');
      await c.query(`DELETE FROM resource_slot_inventory WHERE resource_id = $1 AND reserved_units = 0`, [id]);
    }
    if (patch.capacity !== undefined && cur.booking_mode === 'CAPACITY' && patch.capacity < cur.capacity) {
      const over = await c.query(
        `SELECT starts_at FROM resource_slot_inventory WHERE resource_id = $1 AND starts_at > now() AND reserved_units > $2 ORDER BY starts_at LIMIT 5`,
        [id, patch.capacity]);
      if (over.rowCount) throw conflict('CAPACITY_IN_USE', 'Some future slots already have more units reserved than the new capacity.', over.rows.map((r) => r.starts_at));
    }
    await c.query(
      `UPDATE resources SET name = COALESCE($2,name), description = COALESCE($3,description), building = COALESCE($4,building),
              room = COALESCE($5,room), capacity = COALESCE($6,capacity), slot_minutes = COALESCE($7,slot_minutes),
              requires_approval = COALESCE($8,requires_approval), min_duration_minutes = COALESCE($9,min_duration_minutes),
              max_duration_minutes = COALESCE($10,max_duration_minutes), booking_mode = COALESCE($11::booking_mode,booking_mode),
              status = COALESCE($12,status), updated_at = now() WHERE id = $1`,
      [id, patch.name, patch.description, patch.building, patch.room, patch.capacity, patch.slotMinutes, patch.requiresApproval,
       patch.minDurationMinutes, patch.maxDurationMinutes, patch.bookingMode, patch.status]);
    if (patch.capacity !== undefined && cur.booking_mode === 'CAPACITY') {
      await c.query(`SELECT id FROM resource_slot_inventory WHERE resource_id=$1 AND starts_at > now() ORDER BY starts_at FOR UPDATE`, [id]);
      await c.query(`UPDATE resource_slot_inventory SET total_capacity = $2 WHERE resource_id = $1 AND starts_at > now()`, [id, patch.capacity]);
    }
    await audit(c, actorId, 'RESOURCE_UPDATED', 'resource', id, patch as Record<string, unknown>);
  });
  bus.publish('availability:changed', { resourceId: id });
  return getResource(id, true);
}
