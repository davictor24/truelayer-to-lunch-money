import {
  afterEach, beforeEach, describe, mock, test,
} from 'node:test';
import assert from 'node:assert/strict';
import type { EachMessagePayload } from 'kafkajs';
import logger from '../utils/logger';
import {
  DEFAULT_KEY, FakeConsumer, FakeLunchMoney, TOPIC, createService, lmAsset, source, txn,
} from './lunchMoney.fakes';
import defaultService, { LunchMoneyService } from './lunchMoney';

let api: FakeLunchMoney;

beforeEach(() => {
  api = new FakeLunchMoney();
});

afterEach(() => {
  mock.restoreAll();
});

const payload = (value: Buffer | null) => ({
  topic: TOPIC,
  partition: 0,
  message: {
    key: null, value, timestamp: '0', attributes: 0, offset: '0', headers: {},
  },
  heartbeat: async () => {},
  pause: () => () => {},
}) as unknown as EachMessagePayload;

const emit = (consumer: FakeConsumer, event: keyof FakeConsumer['events'], data: unknown = {}) => {
  const handler = consumer.handlers.get(consumer.events[event]);
  assert.ok(handler, `no handler for ${event}`);
  handler(data);
};

const deliver = (consumer: FakeConsumer, message: EachMessagePayload) => {
  assert.ok(consumer.eachMessage, 'consumer is not running');
  return consumer.eachMessage(message);
};

describe('module', () => {
  test('exports a ready-made service instance', () => {
    assert.ok(defaultService instanceof LunchMoneyService);
    assert.equal(defaultService.isHealthy(), false);
  });
});

describe('consumer setup', () => {
  test('uses the lunch-money-service group with a long session timeout', () => {
    const { consumerArgs } = createService();
    assert.deepEqual(consumerArgs, [{ groupId: 'lunch-money-service', sessionTimeout: 300000 }]);
  });

  test('listens for join, disconnect, stop and crash', () => {
    const { consumer } = createService();
    assert.deepEqual([...consumer.handlers.keys()].sort(), [
      'consumer.crash', 'consumer.disconnect', 'consumer.group_join', 'consumer.stop',
    ]);
  });
});

describe('health', () => {
  test('unhealthy until the consumer joins its group', () => {
    const { service, consumer } = createService();
    assert.equal(service.isHealthy(), false);
    emit(consumer, 'GROUP_JOIN');
    assert.equal(service.isHealthy(), true);
  });

  ['DISCONNECT', 'STOP'].forEach((event) => {
    test(`unhealthy again after ${event}`, () => {
      const { service, consumer } = createService();
      emit(consumer, 'GROUP_JOIN');
      emit(consumer, event as 'STOP');
      assert.equal(service.isHealthy(), false);
    });
  });

  test('a crash that kafkajs will restart from marks unhealthy but does not exit', () => {
    const exit = mock.method(process, 'exit', () => undefined as never);
    const { service, consumer } = createService();
    emit(consumer, 'GROUP_JOIN');
    emit(consumer, 'CRASH', { payload: { restart: true, error: new Error('x') } });
    assert.equal(service.isHealthy(), false);
    assert.equal(exit.mock.callCount(), 0);
    emit(consumer, 'GROUP_JOIN');
    assert.equal(service.isHealthy(), true);
  });

  test('a crash without restart exits the process with 1', () => {
    const exit = mock.method(process, 'exit', () => undefined as never);
    const { service, consumer } = createService();
    emit(consumer, 'GROUP_JOIN');
    emit(consumer, 'CRASH', { payload: { restart: false, error: new Error('x') } });
    assert.equal(service.isHealthy(), false);
    assert.deepEqual(exit.mock.calls.map((c) => c.arguments), [[1]]);
  });
});

describe('start', () => {
  test('caches the pending category and assets, then subscribes and runs', async () => {
    api.categories = [{ id: 42, name: 'Pending' }];
    api.assets = [lmAsset(7)];
    const { internals, consumer } = createService();
    await internals.start();
    assert.equal(internals.cachedPendingCategoryID, 42);
    assert.equal(internals.getAssetID(DEFAULT_KEY), 7);
    assert.equal(consumer.connect.mock.callCount(), 1);
    assert.deepEqual(consumer.subscribe.mock.calls[0].arguments, [{ topic: TOPIC }]);
    assert.equal(consumer.run.mock.callCount(), 1);
    assert.equal(typeof consumer.eachMessage, 'function');
  });

  test('does not connect to Kafka if caching fails', async () => {
    api.overrides.push((c) => (c.path === '/v2/manual_accounts'
      ? new Response('denied', { status: 401 })
      : undefined));
    const { internals, consumer } = createService();
    await assert.rejects(internals.start(), /Error fetching assets: 401 denied/);
    assert.equal(consumer.connect.mock.callCount(), 0);
    assert.equal(consumer.run.mock.callCount(), 0);
  });

  test('a Kafka connection failure rejects start', async () => {
    const { internals, consumer } = createService();
    consumer.connect.mock.mockImplementation(async () => { throw new Error('broker down'); });
    await assert.rejects(internals.start(), { message: 'broker down' });
  });
});

describe('eachMessage', () => {
  const started = async () => {
    api.categories = [{ id: 42, name: 'Pending' }];
    api.assets = [lmAsset(7)];
    const created = createService();
    await created.internals.start();
    api.calls = [];
    return created;
  };

  test('parses the message and processes it', async () => {
    const { consumer } = await started();
    const message = {
      source: source({ balance: 1.23 }),
      transactions: [txn({ status: 'pending' })],
    };
    await deliver(consumer, payload(Buffer.from(JSON.stringify(message))));
    assert.deepEqual(api.calls.map((c) => `${c.method} ${c.path}`), [
      'PUT /v2/manual_accounts/7',
      'POST /v2/transactions',
    ]);
    const body = api.calls[1].body as { transactions: { category_id: number }[] };
    assert.equal(body.transactions[0].category_id, 42);
  });

  test('a message without a value is ignored', async () => {
    const { consumer } = await started();
    await deliver(consumer, payload(null));
    assert.equal(api.calls.length, 0);
  });

  test('a processing error rejects so kafkajs does not commit the offset', async () => {
    const { consumer } = await started();
    api.overrides.push(() => new Response('bad', { status: 400 }));
    const message = { source: source({ balance: 1 }), transactions: [] };
    await assert.rejects(
      deliver(consumer, payload(Buffer.from(JSON.stringify(message)))),
      /Error updating balance for asset Test Bank\|Everyday Account\|cash\|checking\|gbp: 400 bad/,
    );
  });

  test('invalid JSON is logged and skipped so the offset is committed', async () => {
    const { consumer } = await started();
    const error = mock.method(logger, 'error', () => logger);
    await deliver(consumer, payload(Buffer.from('{not json')));
    assert.equal(api.calls.length, 0);
    assert.equal(error.mock.callCount(), 1);
    assert.match(
      String(error.mock.calls[0].arguments[0]),
      /^Skipping message at partition 0 offset 0, it is not valid JSON: /,
    );
  });

  ['CHARGE', 'PREPAID'].forEach((subType) => {
    test(`a ${subType} card is logged and skipped so the offset is committed`, async () => {
      const { consumer } = await started();
      const error = mock.method(logger, 'error', () => logger);
      const message = {
        source: source({ type: 'CARD', sub_type: subType, balance: 5 }),
        transactions: [txn()],
      };
      await deliver(consumer, payload(Buffer.from(JSON.stringify(message))));
      assert.equal(api.calls.length, 0);
      assert.equal(error.mock.callCount(), 1);
      const logged = String(error.mock.calls[0].arguments[0]);
      assert.match(logged, /^Skipping message for source Test Bank\|Everyday Account\|CARD\|/);
      assert.match(logged, /Invalid transaction source subtype/);
      assert.doesNotMatch(logged, /fake-token-for-tests/);
    });
  });

  test('a network failure that runs out of retries still rejects', async () => {
    const { consumer } = await started();
    mock.method(logger, 'error', () => logger);
    mock.method(logger, 'warn', () => logger);
    mock.method(globalThis, 'fetch', async () => { throw new TypeError('fetch failed'); });
    mock.method(globalThis, 'setTimeout', (fn: () => void) => { fn(); return 0; });
    const message = { source: source({ balance: 1 }), transactions: [] };
    await assert.rejects(
      deliver(consumer, payload(Buffer.from(JSON.stringify(message)))),
      /Gave up updating balance .* after 8 attempts: network error: fetch failed/,
    );
  });
});
