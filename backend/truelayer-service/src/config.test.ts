import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

type Config = typeof import('./config').default;

const VARIABLES = [
  'LOG_LEVEL', 'PORT', 'TRUELAYER_AUTH_ORIGIN', 'TRUELAYER_API_ORIGIN', 'TRUELAYER_USE_SANDBOX',
  'TRUELAYER_PROVIDERS', 'TRUELAYER_CLIENT_ID', 'TRUELAYER_STATE_SECRET', 'MONGO_URL',
  'KAFKA_BROKERS', 'KAFKA_TRANSACTIONS_TOPIC',
];

// config reads the environment when it is loaded, so load a fresh copy for each environment
function loadConfig(env: Record<string, string> = {}): Config {
  const saved = { ...process.env };
  VARIABLES.forEach((name) => { delete process.env[name]; });
  Object.assign(process.env, env);
  try {
    delete require.cache[require.resolve('./config')];
    // eslint-disable-next-line global-require, @typescript-eslint/no-var-requires
    return require('./config').default;
  } finally {
    process.env = saved;
  }
}

describe('config', () => {
  test('uses live TrueLayer with every supported provider by default', () => {
    const { truelayer } = loadConfig();
    assert.equal(truelayer.authOrigin, 'https://auth.truelayer.com');
    assert.equal(truelayer.apiOrigin, 'https://api.truelayer.com');
    const providers = truelayer.providers.split(' ');
    assert.ok(providers.includes('uk-ob-all'));
    assert.ok(providers.includes('uk-oauth-all'));
    assert.equal(providers.length, 22);
    assert.ok(providers.every((provider) => /^[a-z]{2}-[a-z0-9]+-all$/.test(provider)));
  });

  test('uses the sandbox and its mock bank when TRUELAYER_USE_SANDBOX is true', () => {
    const { truelayer } = loadConfig({ TRUELAYER_USE_SANDBOX: 'true' });
    assert.equal(truelayer.authOrigin, 'https://auth.truelayer-sandbox.com');
    assert.equal(truelayer.apiOrigin, 'https://api.truelayer-sandbox.com');
    assert.equal(truelayer.providers, 'uk-cs-mock');
  });

  test('only the exact value true turns on the sandbox', () => {
    ['TRUE', '1', 'yes', 'false'].forEach((value) => {
      const { truelayer } = loadConfig({ TRUELAYER_USE_SANDBOX: value });
      assert.equal(truelayer.authOrigin, 'https://auth.truelayer.com', value);
    });
  });

  test('explicit origins and providers win over the sandbox setting', () => {
    const { truelayer } = loadConfig({
      TRUELAYER_USE_SANDBOX: 'true',
      TRUELAYER_AUTH_ORIGIN: 'https://auth.example.test',
      TRUELAYER_API_ORIGIN: 'https://api.example.test',
      TRUELAYER_PROVIDERS: 'uk-ob-all',
    });
    assert.equal(truelayer.authOrigin, 'https://auth.example.test');
    assert.equal(truelayer.apiOrigin, 'https://api.example.test');
    assert.equal(truelayer.providers, 'uk-ob-all');
  });

  test('splits KAFKA_BROKERS on commas', () => {
    assert.deepEqual(
      loadConfig({ KAFKA_BROKERS: 'kafka-a.example.test:9092,kafka-b.example.test:9092' }).kafka.brokers,
      ['kafka-a.example.test:9092', 'kafka-b.example.test:9092'],
    );
    assert.deepEqual(loadConfig({ KAFKA_BROKERS: 'one:9092' }).kafka.brokers, ['one:9092']);
  });

  test('has working defaults for the cluster', () => {
    const config = loadConfig();
    assert.equal(config.logLevel, 'info');
    assert.equal(config.port, 8080);
    assert.deepEqual(config.kafka.brokers, ['kafka:9092']);
    assert.equal(config.kafka.topics.transactions, 'transactions');
    assert.equal(config.mongo.url, 'mongodb://mongo:27017/connections');
    assert.equal(config.truelayer.clientID, undefined);
    assert.equal(config.truelayer.state.secret, undefined);
  });

  test('reads the rest from the environment', () => {
    const config = loadConfig({
      LOG_LEVEL: 'debug',
      PORT: '9000',
      TRUELAYER_CLIENT_ID: 'fake-client-id',
      TRUELAYER_STATE_SECRET: 'fake-state-secret',
      MONGO_URL: 'mongodb://mongo.example.test:27017/test',
      KAFKA_TRANSACTIONS_TOPIC: 'test-transactions',
    });
    assert.equal(config.logLevel, 'debug');
    assert.equal(config.port, '9000');
    assert.equal(config.truelayer.clientID, 'fake-client-id');
    assert.equal(config.truelayer.state.secret, 'fake-state-secret');
    assert.equal(config.mongo.url, 'mongodb://mongo.example.test:27017/test');
    assert.equal(config.kafka.topics.transactions, 'test-transactions');
  });
});
