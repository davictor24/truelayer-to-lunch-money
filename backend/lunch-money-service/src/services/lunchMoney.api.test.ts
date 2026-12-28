import {
  afterEach, beforeEach, describe, mock, test,
} from 'node:test';
import assert from 'node:assert/strict';
import logger from '../utils/logger';
import {
  ACCESS_TOKEN, DEFAULT_KEY, FakeLunchMoney, Internals, LMTxns,
  createService, jsonResponse, lmAsset, source, txn,
} from './lunchMoney.fakes';

process.env.TZ = 'Europe/London';

let api: FakeLunchMoney;
let service: Internals;

beforeEach(() => {
  api = new FakeLunchMoney();
  service = createService().internals;
});

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

const authOnly = { Authorization: `Bearer ${ACCESS_TOKEN}` };
const authJson = { ...authOnly, 'Content-Type': 'application/json' };

describe('pending category', () => {
  test('uses the existing Pending category without creating one', async () => {
    api.categories = [{ id: 1, name: 'Groceries' }, { id: 2, name: 'Pending' }, { id: 3, name: 'Pending' }];
    assert.equal(await service.getPendingCategoryID(), 2);
    assert.equal(api.calls.length, 1);
    assert.deepEqual(api.calls[0], {
      method: 'GET',
      path: '/v2/categories',
      query: new URLSearchParams(),
      headers: authOnly,
      body: undefined,
    });
  });

  test('the name match is exact', async () => {
    api.categories = [{ id: 1, name: 'pending' }, { id: 2, name: 'Pending ' }];
    assert.equal(await service.getPendingCategoryID(), 900);
    assert.equal(api.callsTo('POST', '/v2/categories').length, 1);
  });

  test('creates the category excluded from budget and totals when missing', async () => {
    api.categories = [{ id: 1, name: 'Groceries' }];
    assert.equal(await service.getPendingCategoryID(), 900);
    const [create] = api.callsTo('POST', '/v2/categories');
    assert.deepEqual(create.headers, authJson);
    assert.deepEqual(create.body, {
      name: 'Pending', exclude_from_budget: true, exclude_from_totals: true,
    });
  });

  test('creates the category when there are none at all', async () => {
    assert.equal(await service.getPendingCategoryID(), 900);
  });

  test('cachePendingCategoryID stores the id used for pending transactions', async () => {
    api.categories = [{ id: 77, name: 'Pending' }];
    await service.cachePendingCategoryID();
    assert.equal(service.cachedPendingCategoryID, 77);
    assert.equal(service.transformTransaction(txn({ status: 'pending' }), 1, true).category_id, 77);
  });

  test('a failed lookup rejects', async () => {
    api.overrides.push(() => jsonResponse({ error: 'Access token does not exist.' }, 401));
    await assert.rejects(service.getPendingCategoryID(), /Error fetching categories: 401/);
  });

  test('a failed creation rejects', async () => {
    api.overrides.push((c) => (c.method === 'POST' ? jsonResponse({ error: 'nope' }, 400) : undefined));
    await assert.rejects(service.getPendingCategoryID(), /Error creating pending category: 400/);
  });
});

describe('asset cache', () => {
  test('cacheAssets keys every Lunch Money asset both ways', async () => {
    api.assets = [
      lmAsset(1),
      lmAsset(2, {
        name: 'Rainy Day', display_name: 'Rainy Day', subtype: 'savings',
      }),
      lmAsset(3, {
        name: 'Credit Card', type: 'credit', subtype: 'credit card', institution_name: 'Other Bank',
      }),
    ];
    await service.cacheAssets();
    assert.equal(service.getAssetID(DEFAULT_KEY), 1);
    assert.equal(service.getAssetID('Test Bank|Rainy Day|cash|savings|gbp'), 2);
    assert.equal(service.getAssetID('Other Bank|Credit Card|credit|credit card|gbp'), 3);
    assert.equal(service.getAssetKey(2), 'Test Bank|Rainy Day|cash|savings|gbp');
    assert.deepEqual(api.calls.map((c) => [c.method, c.path, c.headers]), [['GET', '/v2/manual_accounts', authOnly]]);
  });

  test('cacheAssets replaces what was cached before', async () => {
    service.cacheAsset('Old|Gone|cash|checking|gbp', 99);
    api.assets = [lmAsset(1)];
    await service.cacheAssets();
    assert.equal(service.getAssetID('Old|Gone|cash|checking|gbp'), undefined);
    assert.equal(service.getAssetKey(99), undefined);
    assert.equal(service.getAssetID(DEFAULT_KEY), 1);
  });

  test('an empty asset list empties the cache', async () => {
    service.cacheAsset(DEFAULT_KEY, 1);
    await service.cacheAssets();
    assert.equal(service.getAssetID(DEFAULT_KEY), undefined);
  });

  test('a Lunch Money asset matches the key of the TrueLayer source it came from', async () => {
    api.assets = [lmAsset(5)];
    await service.cacheAssets();
    const asset = service.transformTransactionSource(source());
    assert.equal(service.getAssetID(service.getKeyForAsset(asset)), 5);
  });

  test('unknown keys and ids are undefined', () => {
    assert.equal(service.getAssetID('nope'), undefined);
    assert.equal(service.getAssetKey(123), undefined);
  });

  test('getAssets returns the assets from the API', async () => {
    api.assets = [lmAsset(1), lmAsset(2)];
    assert.deepEqual(await service.getAssets(), api.assets);
  });
});

describe('createAsset and updateAssetBalance', () => {
  test('createAsset posts the asset and returns the new id', async () => {
    const asset = service.transformTransactionSource(source({ balance: 12.5 }));
    assert.equal(await service.createAsset(asset), 500);
    const [create] = api.callsTo('POST', '/v2/manual_accounts');
    assert.deepEqual(create.headers, authJson);
    assert.deepEqual(create.body, {
      type: 'cash',
      subtype: 'checking',
      name: 'Everyday Account',
      display_name: 'Everyday Account',
      balance: '12.5',
      currency: 'gbp',
      institution_name: 'Test Bank',
    });
  });

  test('createAsset defaults a missing balance to 0', async () => {
    const asset = service.transformTransactionSource(source({ balance: NaN }));
    await service.createAsset(asset);
    assert.equal((api.callsTo('POST', '/v2/manual_accounts')[0].body as { balance: string }).balance, '0');
  });

  test('createAsset does not cache by itself', async () => {
    await service.createAsset(service.transformTransactionSource(source()));
    assert.equal(service.getAssetID(DEFAULT_KEY), undefined);
  });

  test('createAsset rejects on a 4xx', async () => {
    api.overrides.push(() => jsonResponse({ errors: ['bad currency'] }, 400));
    await assert.rejects(
      service.createAsset(service.transformTransactionSource(source())),
      { message: `Error creating asset ${DEFAULT_KEY}: 400 {"errors":["bad currency"]}` },
    );
  });

  test('updateAssetBalance puts only the balance to the asset url', async () => {
    service.cacheAsset(DEFAULT_KEY, 31);
    await service.updateAssetBalance(31, '-45.1');
    assert.deepEqual(api.calls, [{
      method: 'PUT',
      path: '/v2/manual_accounts/31',
      query: new URLSearchParams(),
      headers: authJson,
      body: { balance: '-45.1' },
    }]);
  });

  test('updateAssetBalance rejects on a 4xx', async () => {
    service.cacheAsset(DEFAULT_KEY, 31);
    api.overrides.push(() => jsonResponse({ error: 'not found' }, 404));
    await assert.rejects(
      service.updateAssetBalance(31, '1'),
      { message: `Error updating balance for asset ${DEFAULT_KEY}: 404 {"error":"not found"}` },
    );
  });
});

describe('insertTransactions', () => {
  const batch = (): LMTxns => ({
    transactions: [service.transformTransaction(txn(), 7, true)],
    apply_rules: true,
    skip_duplicates: false,
    skip_balance_update: true,
  });

  test('posts the batch as is', async () => {
    const body = batch();
    await service.insertTransactions(body);
    const [insert] = api.callsTo('POST', '/v2/transactions');
    assert.deepEqual(insert.headers, authJson);
    assert.deepEqual(insert.body, JSON.parse(JSON.stringify(body)));
  });

  test('an empty batch makes no request', async () => {
    await service.insertTransactions({ ...batch(), transactions: [] });
    assert.equal(api.calls.length, 0);
  });

  test('a 400 for an invalid transaction rejects with the reason', async () => {
    api.overrides.push(() => jsonResponse({
      message: 'Request Validation Failure',
      errors: [{ errMsg: 'transactions[0] category ID does not belong to this account: 1' }],
    }, 400));
    await assert.rejects(
      service.insertTransactions(batch()),
      /Error inserting transactions: 400 .*category ID does not belong/,
    );
  });

  test('a skipped duplicate is fine', async () => {
    api.insertResponse = {
      transactions: [],
      skipped_duplicates: [{ reason: 'duplicate_external_id', request_transactions_index: 0 }],
    };
    await service.insertTransactions(batch());
  });

  test('a 204 with no body is fine', async () => {
    api.overrides.push(() => new Response(null, { status: 204 }));
    await service.insertTransactions(batch());
    assert.equal(api.calls.length, 1);
  });

  test('a 4xx rejects', async () => {
    api.overrides.push(() => jsonResponse({ error: 'bad' }, 400));
    await assert.rejects(service.insertTransactions(batch()), /Error inserting transactions: 400/);
  });
});

describe('processTransactions', () => {
  const inserted = () => api.callsTo('POST', '/v2/transactions').map((c) => c.body as LMTxns);

  beforeEach(() => {
    service.cachedPendingCategoryID = 42;
  });

  test('known asset with a balance: updates the balance then inserts each transaction', async () => {
    service.cacheAsset(DEFAULT_KEY, 7);
    await service.processTransactions({
      source: source({ balance: 99.99 }),
      transactions: [
        txn({ normalised_provider_transaction_id: 'p1', status: 'pending', description: 'TAXI' }),
        txn({ normalised_provider_transaction_id: 'c1' }),
      ],
    });
    assert.deepEqual(api.calls.map((c) => `${c.method} ${c.path}`), [
      'PUT /v2/manual_accounts/7',
      'POST /v2/transactions',
      'POST /v2/transactions',
    ]);
    assert.deepEqual(api.calls[0].body, { balance: '99.99' });
    const [cleared, pending] = inserted();
    assert.deepEqual(cleared, {
      transactions: [{
        date: '2024-05-10',
        amount: 3.5,
        payee: 'COFFEE SHOP',
        currency: 'gbp',
        manual_account_id: 7,
        status: 'reviewed',
        external_id: 'c1',
      }],
      apply_rules: true,
      skip_duplicates: false,
      skip_balance_update: true,
    });
    assert.deepEqual(pending, {
      transactions: [{
        date: '2024-05-10',
        amount: 3.5,
        category_id: 42,
        payee: 'TAXI - Pending',
        currency: 'gbp',
        manual_account_id: 7,
        status: 'reviewed',
        external_id: 'p1-pending',
      }],
      apply_rules: false,
      skip_duplicates: false,
      skip_balance_update: true,
    });
  });

  test('inserts in batches, cleared first, each waiting for the one before', async () => {
    service.cacheAsset(DEFAULT_KEY, 7);
    let inFlight = 0;
    let maxInFlight = 0;
    api.overrides.push((c) => {
      if (c.path !== '/v2/transactions') {
        return undefined;
      }
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise((resolve) => {
        setImmediate(() => {
          inFlight -= 1;
          resolve(jsonResponse({ transactions: [], skipped_duplicates: [] }, 201));
        });
      });
    });
    await service.processTransactions({
      source: source(),
      transactions: [
        txn({ normalised_provider_transaction_id: 'p1', status: 'pending' }),
        txn({ normalised_provider_transaction_id: 'c1' }),
        txn({ normalised_provider_transaction_id: 'p2', status: 'pending' }),
        txn({ normalised_provider_transaction_id: 'c2' }),
      ],
    });
    assert.equal(maxInFlight, 1);
    assert.deepEqual(
      inserted().map((b) => b.transactions.map((t) => t.external_id)),
      [['c1', 'c2'], ['p1-pending', 'p2-pending']],
    );
  });

  test('a known asset with id 0 is used, not created again', async () => {
    service.cacheAsset(DEFAULT_KEY, 0);
    await service.processTransactions({ source: source({ balance: 2 }), transactions: [txn()] });
    assert.deepEqual(api.calls.map((c) => `${c.method} ${c.path}`), [
      'PUT /v2/manual_accounts/0',
      'POST /v2/transactions',
    ]);
    assert.equal(inserted()[0].transactions[0].manual_account_id, 0);
  });

  test('known asset with a zero balance still updates it', async () => {
    service.cacheAsset(DEFAULT_KEY, 7);
    await service.processTransactions({ source: source({ balance: 0 }), transactions: [] });
    assert.deepEqual(api.calls.map((c) => [c.method, c.path, c.body]), [['PUT', '/v2/manual_accounts/7', { balance: '0' }]]);
  });

  test('known asset without a balance does not touch the asset', async () => {
    service.cacheAsset(DEFAULT_KEY, 7);
    await service.processTransactions({ source: source(), transactions: [txn()] });
    assert.deepEqual(api.calls.map((c) => `${c.method} ${c.path}`), ['POST /v2/transactions']);
  });

  test('known asset with a NaN balance does not touch the asset', async () => {
    service.cacheAsset(DEFAULT_KEY, 7);
    await service.processTransactions({ source: source({ balance: NaN }), transactions: [] });
    assert.equal(api.calls.length, 0);
  });

  test('unknown asset: creates it with its balance, caches it, does not PUT', async () => {
    await service.processTransactions({
      source: source({ balance: 10 }),
      transactions: [txn()],
    });
    assert.deepEqual(api.calls.map((c) => `${c.method} ${c.path}`), [
      'POST /v2/manual_accounts',
      'POST /v2/transactions',
    ]);
    assert.equal((api.calls[0].body as { balance: string }).balance, '10');
    assert.equal(service.getAssetID(DEFAULT_KEY), 500);
    assert.equal(service.getAssetKey(500), DEFAULT_KEY);
    assert.equal(inserted()[0].transactions[0].manual_account_id, 500);
  });

  test('unknown asset is created only once across messages', async () => {
    await service.processTransactions({ source: source(), transactions: [] });
    await service.processTransactions({ source: source({ balance: 3 }), transactions: [] });
    assert.deepEqual(api.calls.map((c) => `${c.method} ${c.path}`), [
      'POST /v2/manual_accounts',
      'PUT /v2/manual_accounts/500',
    ]);
  });

  test('a different source creates a separate asset', async () => {
    service.cacheAsset(DEFAULT_KEY, 7);
    await service.processTransactions({
      source: source({ name: 'Joint Account' }),
      transactions: [],
    });
    assert.deepEqual(api.calls.map((c) => `${c.method} ${c.path}`), ['POST /v2/manual_accounts']);
    assert.equal(service.getAssetID('Test Bank|Joint Account|cash|checking|gbp'), 500);
  });

  test('empty transactions: nothing inserted', async () => {
    service.cacheAsset(DEFAULT_KEY, 7);
    await service.processTransactions({ source: source(), transactions: [] });
    assert.equal(inserted().length, 0);
  });

  test('credit card amounts are sent as they are, account amounts flipped', async () => {
    await service.processTransactions({
      source: source({ name: 'Card', type: 'CARD', sub_type: 'CREDIT' }),
      transactions: [txn(), txn({ status: 'pending' })],
    });
    assert.deepEqual(inserted().map((b) => b.transactions[0].amount), [-3.5, -3.5]);
    service.cacheAsset(DEFAULT_KEY, 7);
    await service.processTransactions({ source: source(), transactions: [txn()] });
    assert.equal(inserted()[2].transactions[0].amount, 3.5);
  });

  test('a transaction without an id is inserted with skip_duplicates', async () => {
    service.cacheAsset(DEFAULT_KEY, 7);
    await service.processTransactions({
      source: source(),
      transactions: [txn({ normalised_provider_transaction_id: undefined })],
    });
    assert.equal(inserted()[0].skip_duplicates, true);
    assert.equal(inserted()[0].transactions[0].external_id, undefined);
  });

  describe('a source that can never be mapped is skipped, not retried', () => {
    let error: ReturnType<typeof mock.method>;
    beforeEach(() => {
      error = mock.method(logger, 'error', () => logger);
    });

    test('an invalid source type', async () => {
      await service.processTransactions({ source: source({ type: 'LOAN' }), transactions: [txn()] });
      assert.equal(api.calls.length, 0);
      assert.deepEqual(error.mock.calls.map((c) => c.arguments[0]), [
        'Skipping message for source Test Bank|Everyday Account|LOAN|TRANSACTION|GBP, '
        + 'it can never be processed: Invalid transaction source type',
      ]);
    });

    ['CHARGE', 'PREPAID'].forEach((subType) => {
      test(`an invalid source subtype ${subType}`, async () => {
        service.cacheAsset(DEFAULT_KEY, 7);
        await service.processTransactions({
          source: source({ type: 'CARD', sub_type: subType, balance: 1 }),
          transactions: [txn()],
        });
        assert.equal(api.calls.length, 0);
        assert.deepEqual(error.mock.calls.map((c) => c.arguments[0]), [
          `Skipping message for source Test Bank|Everyday Account|CARD|${subType}|GBP, `
          + 'it can never be processed: Invalid transaction source subtype',
        ]);
      });
    });
  });

  describe('errors propagate so the message is not committed', () => {
    let error: ReturnType<typeof mock.method>;
    beforeEach(() => {
      error = mock.method(logger, 'error', () => logger);
    });

    test('a failed asset creation, without caching or inserting', async () => {
      api.overrides.push(() => jsonResponse({ error: 'bad' }, 400));
      await assert.rejects(
        service.processTransactions({ source: source(), transactions: [txn()] }),
        /Error creating asset/,
      );
      assert.equal(service.getAssetID(DEFAULT_KEY), undefined);
      assert.equal(inserted().length, 0);
      assert.equal(error.mock.callCount(), 1);
    });

    test('a failed balance update, before any insert', async () => {
      service.cacheAsset(DEFAULT_KEY, 7);
      api.overrides.push((c) => (c.method === 'PUT' ? jsonResponse({ error: 'bad' }, 422) : undefined));
      await assert.rejects(
        service.processTransactions({ source: source({ balance: 1 }), transactions: [txn()] }),
        /Error updating balance/,
      );
      assert.equal(inserted().length, 0);
    });

    test('a rejected batch fails the message and stops the rest', async () => {
      service.cacheAsset(DEFAULT_KEY, 7);
      api.overrides.push((c) => {
        const body = c.body as LMTxns | undefined;
        return body?.transactions?.some((t) => t.external_id === 'bad')
          ? jsonResponse({ message: 'Request Validation Failure', errors: [{ errMsg: 'rejected' }] }, 400)
          : undefined;
      });
      await assert.rejects(
        service.processTransactions({
          source: source(),
          transactions: [
            txn({ normalised_provider_transaction_id: 'good1' }),
            txn({ normalised_provider_transaction_id: 'bad' }),
            txn({ normalised_provider_transaction_id: 'good2' }),
            txn({ normalised_provider_transaction_id: 'good3', status: 'pending' }),
          ],
        }),
        /Error inserting transactions: 400/,
      );
      // The cleared batch was refused, so the pending one was never sent
      assert.deepEqual(
        inserted().map((b) => b.transactions.map((t) => t.external_id)),
        [['good1', 'bad', 'good2']],
      );
    });

    test('a non-Error throw is logged as a string and rethrown', async () => {
      service.cacheAsset(DEFAULT_KEY, 7);
      mock.method(service, 'insertTransactions', async () => {
        // eslint-disable-next-line @typescript-eslint/no-throw-literal
        throw 'plain string';
      });
      await assert.rejects(
        service.processTransactions({ source: source(), transactions: [txn()] }),
        (err) => err === 'plain string',
      );
      assert.equal(error.mock.calls[0].arguments[0], 'plain string');
    });
  });
});
