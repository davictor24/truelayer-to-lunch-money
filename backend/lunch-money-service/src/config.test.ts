import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

// config is read once at import time, so load it in a fresh process for each environment.
const loadConfig = (env: Record<string, string>) => {
  const script = `process.stdout.write(JSON.stringify(require(${JSON.stringify(require.resolve('./config'))}).default))`;
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => ![
    'LOG_LEVEL', 'PORT', 'LUNCH_MONEY_ACCESS_TOKEN', 'LUNCH_MONEY_API_ORIGIN',
    'KAFKA_BROKERS', 'KAFKA_TRANSACTIONS_TOPIC', 'PENDING_CLEANUP_DRY_RUN',
  ].includes(key)));
  return JSON.parse(execFileSync(process.execPath, ['-e', script], {
    env: { ...clean, ...env },
    encoding: 'utf8',
  }));
};

test('defaults when nothing is set', () => {
  assert.deepEqual(loadConfig({}), {
    logLevel: 'info',
    port: 8081,
    lunchMoney: { apiOrigin: 'https://dev.lunchmoney.app', pendingCleanupDryRun: false },
    kafka: { brokers: ['kafka:9092'], topics: { transactions: 'transactions' } },
  });
});

test('reads every setting from the environment', () => {
  assert.deepEqual(loadConfig({
    LOG_LEVEL: 'debug',
    PORT: '9000',
    LUNCH_MONEY_ACCESS_TOKEN: 'fake-token',
    LUNCH_MONEY_API_ORIGIN: 'https://lunchmoney.invalid',
    KAFKA_BROKERS: 'broker-a:9092,broker-b:9093',
    KAFKA_TRANSACTIONS_TOPIC: 'fake-topic',
    PENDING_CLEANUP_DRY_RUN: 'true',
  }), {
    logLevel: 'debug',
    port: '9000',
    lunchMoney: {
      accessToken: 'fake-token',
      apiOrigin: 'https://lunchmoney.invalid',
      pendingCleanupDryRun: true,
    },
    kafka: { brokers: ['broker-a:9092', 'broker-b:9093'], topics: { transactions: 'fake-topic' } },
  });
});

test('a single broker is a one item list', () => {
  assert.deepEqual(loadConfig({ KAFKA_BROKERS: 'kafka.local:9092' }).kafka.brokers, ['kafka.local:9092']);
});

test('the pending clean-up dry run is only on when set to true', () => {
  assert.equal(loadConfig({ PENDING_CLEANUP_DRY_RUN: 'yes' }).lunchMoney.pendingCleanupDryRun, false);
});

test('an empty broker list falls back to the default', () => {
  assert.deepEqual(loadConfig({ KAFKA_BROKERS: '' }).kafka.brokers, ['kafka:9092']);
});
