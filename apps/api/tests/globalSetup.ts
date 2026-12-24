import pg from 'pg';
import { runMigrations } from '../src/database/migrate.js';

const url =
  process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/campus_test';

/** Rebuild the test database from scratch so every run proves the migrations work from empty. */
export default async function setup() {
  const dbName = new URL(url).pathname.slice(1);
  if (!dbName.endsWith('_test')) {
    throw new Error(`Refusing to wipe database "${dbName}": test databases must end with _test.`);
  }
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  await client.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await client.end();
  await runMigrations(url);
}
