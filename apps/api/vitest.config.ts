import { defineConfig } from 'vitest/config';

const DB = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/campus_test';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    globalSetup: ['tests/globalSetup.ts'],
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 120_000,
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: DB,
      JWT_ACCESS_SECRET: 'test-access-secret-test-access-secret-0123456789',
      OTP_HMAC_SECRET: 'test-otp-secret-test-otp-secret-0123456789ab',
      RATE_LIMIT_ENABLED: 'false',
      BCRYPT_COST: '4',
      DB_POOL_MAX: '40',
      WEB_ORIGIN: 'http://localhost:5173',
      COLLEGE_EMAIL_DOMAIN: 'knit.ac.in',
    },
  },
});
