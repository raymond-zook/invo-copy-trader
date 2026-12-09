process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgresql://copytrader:devpass@localhost:5432/copytrader_test';
process.env.MASTER_KEY = process.env.MASTER_KEY ?? '0'.repeat(63) + '1';
process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? 'silent';
process.env.NODE_ENV = 'test';
