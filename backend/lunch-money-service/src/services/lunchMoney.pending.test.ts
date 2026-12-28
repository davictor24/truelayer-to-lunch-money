import {
  afterEach, beforeEach, describe, mock, test,
} from 'node:test';
import assert from 'node:assert/strict';
import config from '../config';
import logger from '../utils/logger';
import {
  ACCESS_TOKEN, DEFAULT_KEY, FakeLunchMoney, Internals, Row,
  createService, jsonResponse, lmAsset, source, txn,
} from './lunchMoney.fakes';

process.env.TZ = 'Europe/London';

const ASSET = 7;
// A full sync from 1 May. Rows dated 1 May are left alone,
// as the bank may count that day differently
const SINCE = '2024-05-01T10:00:00.000Z';

let api: FakeLunchMoney;
let service: Internals;
let nextID = 1;

const row = (date: string, externalID: string | null, overrides: Partial<Row> = {}): Row => {
  nextID += 1;
  return {
    id: nextID, manual_account_id: ASSET, date, external_id: externalID, ...overrides,
  };
};
const ids = () => api.rows.map((r) => r.external_id);
const deletes = () => api.callsTo('DELETE', '/v2/transactions');

beforeEach(() => {
  api = new FakeLunchMoney();
  service = createService().internals;
  service.cachedPendingCategoryID = 42;
  service.cacheAsset(DEFAULT_KEY, ASSET);
  config.lunchMoney.pendingCleanupDryRun = false;
});

afterEach(() => {
  config.lunchMoney.pendingCleanupDryRun = false;
  mock.restoreAll();
});

describe('removing pending transactions that have gone', () => {
  test('a full sync removes pending rows the bank no longer has, and nothing else', async () => {
    api.rows = [
      row('2024-05-08', 'still-pending'),
      row('2024-05-08', 'gone-pending'),
      row('2023-01-02', 'very-old-pending'),
      row('2024-05-08', 'cleared-1'),
      row('2024-05-08', null),
      row('2024-05-01', 'first-day-pending'),
      row('2024-05-08', 'split-pending', { split_parent_id: 99 }),
      row('2024-05-08', 'group-pending', { is_group_parent: true }),
      row('2024-05-08', 'other-asset-pending', { manual_account_id: 8 }),
    ];
    await service.processTransactions({
      source: source({ balance: 1 }),
      transactions: [txn({ normalised_provider_transaction_id: 'still', status: 'pending' })],
      all_pending_since: SINCE,
    });

    assert.deepEqual(ids(), [
      'still-pending',
      'cleared-1',
      null,
      'first-day-pending',
      'split-pending',
      'group-pending',
      'other-asset-pending',
    ]);
    const [list] = api.callsTo('GET', '/v2/transactions');
    assert.equal(list.query.get('manual_account_id'), String(ASSET));
    assert.equal(list.headers.Authorization, `Bearer ${ACCESS_TOKEN}`);
    assert.equal(deletes().length, 1);
  });

  test('it runs after the transactions are added', async () => {
    api.rows = [row('2024-05-08', 'gone-pending')];
    await service.processTransactions({
      source: source({ balance: 1 }),
      transactions: [txn()],
      all_pending_since: SINCE,
    });
    assert.deepEqual(api.calls.map((c) => `${c.method} ${c.path}`), [
      `PUT /v2/manual_accounts/${ASSET}`,
      'POST /v2/transactions',
      'GET /v2/transactions',
      'DELETE /v2/transactions',
    ]);
  });

  test('a regular sync never lists or removes anything', async () => {
    api.rows = [row('2024-05-08', 'gone-pending')];
    await service.processTransactions({ source: source(), transactions: [txn()] });
    assert.equal(api.callsTo('GET', '/v2/transactions').length, 0);
    assert.equal(api.rows.length, 1);
  });

  test('a full sync with no transactions still removes gone pending rows', async () => {
    api.rows = [row('2024-05-08', 'gone-pending')];
    await service.processTransactions({
      source: source({ balance: 1 }), transactions: [], all_pending_since: SINCE,
    });
    assert.equal(api.rows.length, 0);
  });

  test('nothing gone means no delete request', async () => {
    api.rows = [row('2024-05-08', 'still-pending'), row('2024-05-08', 'cleared-1')];
    await service.processTransactions({
      source: source({ balance: 1 }),
      transactions: [txn({ normalised_provider_transaction_id: 'still', status: 'pending' })],
      all_pending_since: SINCE,
    });
    assert.equal(deletes().length, 0);
  });

  test('a cleared transaction with the same ID does not keep its pending row', async () => {
    api.rows = [row('2024-05-08', 'same-pending'), row('2024-05-08', 'same')];
    await service.processTransactions({
      source: source({ balance: 1 }),
      transactions: [txn({ normalised_provider_transaction_id: 'same' })],
      all_pending_since: SINCE,
    });
    assert.deepEqual(ids(), ['same']);
  });

  test('removes in batches of 100', async () => {
    api.rows = Array.from({ length: 250 }, (_, i) => row('2024-05-08', `gone${i}-pending`));
    await service.processTransactions({
      source: source({ balance: 1 }), transactions: [], all_pending_since: SINCE,
    });
    const sizes = deletes().map((c) => (c.body as { ids: number[] }).ids.length);
    assert.deepEqual(sizes, [100, 100, 50]);
    assert.equal(api.rows.length, 0);
  });

  test('reads every page of the account', async () => {
    api.rows = Array.from({ length: 4500 }, (_, i) => row('2024-05-08', `kept${i}`));
    api.rows.push(row('2024-05-08', 'gone-pending'));
    const listed = await service.listTransactions(ASSET);
    assert.equal(listed.length, 4501);
    assert.deepEqual(
      api.callsTo('GET', '/v2/transactions').map((c) => c.query.get('offset')),
      ['0', '2000', '4000'],
    );
  });

  test('a dry run logs what it would remove and removes nothing', async () => {
    config.lunchMoney.pendingCleanupDryRun = true;
    const info = mock.method(logger, 'info', () => logger);
    api.rows = [row('2024-05-08', 'gone-pending')];
    await service.processTransactions({
      source: source({ balance: 1 }), transactions: [], all_pending_since: SINCE,
    });
    assert.equal(deletes().length, 0);
    assert.equal(api.rows.length, 1);
    const logged = info.mock.calls.map((c) => String(c.arguments[0]));
    assert.ok(logged.some((line) => line.includes('gone-pending')
      && line.startsWith('Dry run: would remove 1 pending transaction for asset')));
  });

  test('a failure is logged and does not fail the message', async () => {
    const error = mock.method(logger, 'error', () => logger);
    api.rows = [row('2024-05-08', 'gone-pending')];
    api.overrides.push((c) => (c.method === 'DELETE'
      ? jsonResponse({ message: 'nope' }, 422)
      : undefined));
    await service.processTransactions({
      source: source({ balance: 1 }), transactions: [txn()], all_pending_since: SINCE,
    });
    assert.equal(api.callsTo('POST', '/v2/transactions').length, 1);
    assert.ok(error.mock.calls.some((c) => String(c.arguments[0])
      .startsWith('Could not remove gone pending transactions')));
  });

  test('an unreadable start time removes nothing', async () => {
    const warn = mock.method(logger, 'warn', () => logger);
    api.rows = [row('2024-05-08', 'gone-pending')];
    await service.processTransactions({
      source: source({ balance: 1 }), transactions: [], all_pending_since: 'not a date',
    });
    assert.equal(api.callsTo('GET', '/v2/transactions').length, 0);
    assert.equal(api.rows.length, 1);
    assert.equal(warn.mock.callCount(), 1);
  });

  test('works for an asset created by the same message', async () => {
    const fresh = createService().internals;
    fresh.cachedPendingCategoryID = 42;
    api.nextAssetID = ASSET;
    api.assets = [lmAsset(1, { name: 'Something else' })];
    api.rows = [row('2024-05-08', 'gone-pending')];
    await fresh.processTransactions({
      source: source({ balance: 1 }), transactions: [], all_pending_since: SINCE,
    });
    assert.equal(api.rows.length, 0);
  });
});
