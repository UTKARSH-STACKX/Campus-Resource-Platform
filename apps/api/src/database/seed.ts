import bcrypt from 'bcrypt';
import { env } from '../config/env.js';
import { closePool, pool } from './pool.js';
import { parseCollegeEmail } from '../utils/email.js';

/**
 * Usage:
 *   npm run api:seed                 -> creates the first administrator (from ADMIN_EMAIL / ADMIN_PASSWORD)
 *                                       and the demo resources
 *   npm run api:seed -- --demo-users -> ALSO creates sample student/faculty accounts (development only)
 *
 * The administrator can only be created here, never through the public API.
 */
const demoUsers = process.argv.includes('--demo-users');

async function seedAdmin() {
  const email = parseCollegeEmail(env.ADMIN_EMAIL, env.COLLEGE_EMAIL_DOMAIN);
  if (!email) throw new Error(`ADMIN_EMAIL must be a valid name@${env.COLLEGE_EMAIL_DOMAIN} address.`);
  if (env.ADMIN_PASSWORD.length < 12 || env.ADMIN_PASSWORD.startsWith('change_me')) {
    throw new Error('Set a strong ADMIN_PASSWORD (12+ characters) in .env before seeding.');
  }
  const hash = await bcrypt.hash(env.ADMIN_PASSWORD, env.BCRYPT_COST);
  const r = await pool.query(
    `INSERT INTO users (email, email_canonical, password_hash, full_name, requested_role, role, account_status, email_verified_at)
     VALUES ($1,$1,$2,'Administrator','FACULTY','ADMIN','ACTIVE',now())
     ON CONFLICT (email_canonical) DO NOTHING RETURNING id`,
    [email, hash],
  );
  console.log(r.rowCount ? `Created administrator ${email}` : `Administrator ${email} already exists (unchanged)`);
}

async function seedDemoUsers() {
  const hash = await bcrypt.hash('DemoPassw0rd!', env.BCRYPT_COST);
  const rows: [string, string, 'STUDENT' | 'FACULTY'][] = [
    ['demo.student@knit.ac.in', 'Demo Student', 'STUDENT'],
    ['demo.student2@knit.ac.in', 'Demo Student Two', 'STUDENT'],
    ['demo.faculty@knit.ac.in', 'Demo Faculty', 'FACULTY'],
  ];
  for (const [email, name, role] of rows) {
    await pool.query(
      `INSERT INTO users (email, email_canonical, password_hash, full_name, requested_role, role, account_status, email_verified_at)
       VALUES ($1,$1,$2,$3,$4,$4,'ACTIVE',now()) ON CONFLICT (email_canonical) DO NOTHING`,
      [email, hash, name, role],
    );
  }
  console.log('Demo users ready (password: DemoPassw0rd!) - DEVELOPMENT ONLY, never seed these in production.');
}

type Seed = {
  name: string; type: string; description: string; building: string; room: string;
  capacity: number; mode: 'EXCLUSIVE' | 'CAPACITY'; slot: number; approval?: boolean; maxMinutes?: number;
  features: [string, string][];
};

const resources: Seed[] = [
  { name: 'Computer Lab 3', type: 'COMPUTER_LAB', description: '60-seat computer laboratory for practicals and workshops.', building: 'Academic Block A', room: 'A-301', capacity: 60, mode: 'CAPACITY', slot: 30, maxMinutes: 240, features: [['Seats', '60'], ['OS', 'Ubuntu 24.04'], ['Projector', 'Yes']] },
  { name: 'Seminar Hall', type: 'SEMINAR_HALL', description: 'Air-conditioned hall for events, talks and defences.', building: 'Main Building', room: 'Ground Floor', capacity: 100, mode: 'EXCLUSIVE', slot: 30, approval: true, maxMinutes: 480, features: [['Seats', '100'], ['Audio system', 'Yes'], ['Projector', 'Yes']] },
  { name: 'Portable Projector P1', type: 'PROJECTOR', description: 'HD portable projector with HDMI and carry case.', building: 'Central Store', room: 'Store 1', capacity: 1, mode: 'EXCLUSIVE', slot: 30, maxMinutes: 240, features: [['Resolution', '1080p'], ['Ports', 'HDMI, VGA']] },
  { name: 'Study Room 2', type: 'STUDY_ROOM', description: 'Quiet group study room.', building: 'Library', room: 'L-102', capacity: 8, mode: 'CAPACITY', slot: 60, maxMinutes: 180, features: [['Seats', '8'], ['Whiteboard', 'Yes']] },
  { name: 'GPU Workstation G1', type: 'GPU_WORKSTATION', description: 'Workstation with a CUDA-capable GPU for training and rendering.', building: 'Research Block', room: 'R-12', capacity: 1, mode: 'EXCLUSIVE', slot: 60, maxMinutes: 240, features: [['GPU', 'NVIDIA 24 GB'], ['RAM', '64 GB']] },
  { name: 'Badminton Court 1', type: 'SPORTS_FACILITY', description: 'Indoor badminton court.', building: 'Sports Complex', room: 'Court 1', capacity: 1, mode: 'EXCLUSIVE', slot: 60, maxMinutes: 120, features: [['Surface', 'Wooden']] },
];

async function seedResources() {
  for (const r of resources) {
    const ins = await pool.query<{ id: string }>(
      `INSERT INTO resources (name,type,description,building,room,capacity,booking_mode,slot_minutes,requires_approval,max_duration_minutes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (name) DO NOTHING RETURNING id`,
      [r.name, r.type, r.description, r.building, r.room, r.capacity, r.mode, r.slot, r.approval ?? false, r.maxMinutes ?? 240],
    );
    const id = ins.rows[0]?.id;
    if (!id) continue;
    for (const [n, v] of r.features) {
      await pool.query(`INSERT INTO resource_features (resource_id, feature_name, feature_value) VALUES ($1,$2,$3)`, [id, n, v]);
    }
    await pool.query(
      `INSERT INTO resource_hours (resource_id, weekday, opens_at, closes_at, is_closed)
       SELECT $1, d, '08:00', '20:00', false FROM generate_series(0,6) d`,
      [id],
    );
  }
  console.log(`Resources ready (${resources.length} demo resources).`);
}

try {
  await seedAdmin();
  await seedResources();
  if (demoUsers) {
    if (env.NODE_ENV === 'production') throw new Error('Refusing to seed demo users in production.');
    await seedDemoUsers();
  }
} finally {
  await closePool();
}
