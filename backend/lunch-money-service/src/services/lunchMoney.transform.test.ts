import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_KEY, LMTxns, createService, source, target, txn,
} from './lunchMoney.fakes';

// Dates are formatted in the local time zone, so pin one with daylight saving.
process.env.TZ = 'Europe/London';

const { internals } = createService();
const service = internals;

describe('transformTransactionSource', () => {
  const typeCases: [string, string, string, string][] = [
    ['ACCOUNT', 'TRANSACTION', 'cash', 'checking'],
    ['ACCOUNT', 'BUSINESS_TRANSACTION', 'cash', 'checking'],
    ['ACCOUNT', 'SAVINGS', 'cash', 'savings'],
    ['ACCOUNT', 'BUSINESS_SAVINGS', 'cash', 'savings'],
    ['CARD', 'CREDIT', 'credit', 'credit card'],
    ['account', 'transaction', 'cash', 'checking'],
    ['Card', 'Credit', 'credit', 'credit card'],
  ];
  typeCases.forEach(([type, subType, typeName, subtypeName]) => {
    test(`${type}/${subType} maps to ${typeName}/${subtypeName}`, () => {
      const asset = service.transformTransactionSource(source({ type, sub_type: subType }));
      assert.equal(asset.type, typeName);
      assert.equal(asset.subtype, subtypeName);
    });
  });

  test('type and subtype are mapped independently', () => {
    const asset = service.transformTransactionSource(source({ type: 'CARD', sub_type: 'SAVINGS' }));
    assert.equal(asset.type, 'credit');
    assert.equal(asset.subtype, 'savings');
  });

  ['LOAN', 'MORTGAGE', '', 'accounts'].forEach((type) => {
    test(`invalid type "${type}" throws`, () => {
      assert.throws(
        () => service.transformTransactionSource(source({ type })),
        { message: 'Invalid transaction source type' },
      );
    });
  });

  ['CHARGE', 'PREPAID', 'DEBIT', '', 'checking'].forEach((subType) => {
    test(`invalid subtype "${subType}" throws`, () => {
      assert.throws(
        () => service.transformTransactionSource(source({ sub_type: subType })),
        { message: 'Invalid transaction source subtype' },
      );
    });
  });

  test('copies name, display name, institution and lowercases currency', () => {
    const asset = service.transformTransactionSource(source({ balance: 12.34 }));
    assert.deepEqual(asset, {
      type: 'cash',
      subtype: 'checking',
      name: 'Everyday Account',
      display_name: 'Everyday Account',
      balance: '12.34',
      currency: 'gbp',
      institution_name: 'Test Bank',
    });
  });

  const balanceCases: [string, number | undefined, string | undefined][] = [
    ['positive', 100.5, '100.5'],
    ['negative', -250.75, '-250.75'],
    ['zero', 0, '0'],
    ['missing', undefined, undefined],
    ['NaN', NaN, undefined],
  ];
  balanceCases.forEach(([label, balance, expected]) => {
    test(`${label} balance becomes ${String(expected)}`, () => {
      const asset = service.transformTransactionSource(source({ balance }));
      assert.equal(asset.balance, expected);
    });
  });

  test('a non-number balance is ignored', () => {
    const asset = service.transformTransactionSource(
      source({ balance: '12' as unknown as number }),
    );
    assert.equal(asset.balance, undefined);
  });
});

describe('getKeyForAsset', () => {
  test('joins institution, name, type, subtype and currency', () => {
    const asset = service.transformTransactionSource(source());
    assert.equal(service.getKeyForAsset(asset), DEFAULT_KEY);
  });

  test('ignores balance and display name', () => {
    const asset = service.transformTransactionSource(source({ balance: 5 }));
    assert.equal(
      service.getKeyForAsset({ ...asset, display_name: 'Something Else', balance: '1' }),
      DEFAULT_KEY,
    );
  });

  test('a card in another currency gets a different key', () => {
    const asset = service.transformTransactionSource(source({
      name: 'Travel Card', type: 'CARD', sub_type: 'CREDIT', currency: 'EUR',
    }));
    assert.equal(service.getKeyForAsset(asset), 'Test Bank|Travel Card|credit|credit card|eur');
  });
});

describe('transformTransaction', () => {
  test('a cleared transaction keeps description, id and has no category', () => {
    assert.deepEqual(service.transformTransaction(txn(), target(7, true)), {
      date: '2024-05-10',
      amount: 3.5,
      category_id: undefined,
      payee: 'COFFEE SHOP',
      currency: 'gbp',
      manual_account_id: 7,
      status: 'reviewed',
      external_id: 'fake-txn-1',
    });
  });

  test('a pending transaction gets the pending category, payee and id suffix', () => {
    assert.deepEqual(service.transformTransaction(txn({ status: 'pending' }), target(7, true)), {
      date: '2024-05-10',
      amount: 3.5,
      category_id: 42,
      payee: 'COFFEE SHOP - Pending',
      currency: 'gbp',
      manual_account_id: 7,
      status: 'reviewed',
      external_id: 'fake-txn-1-pending',
    });
  });

  test('a pending transaction without an id stays without one', () => {
    const result = service.transformTransaction(
      txn({ status: 'pending', normalised_provider_transaction_id: undefined }),
      target(7, true),
    );
    assert.equal(result.external_id, undefined);
    assert.equal(result.payee, 'COFFEE SHOP - Pending');
  });

  test('a cleared transaction without an id stays without one', () => {
    const result = service.transformTransaction(
      txn({ normalised_provider_transaction_id: undefined }),
      target(7, true),
    );
    assert.equal(result.external_id, undefined);
  });

  test('a pending transaction with an empty id is not suffixed', () => {
    const result = service.transformTransaction(
      txn({ status: 'pending', normalised_provider_transaction_id: '' }),
      target(7, true),
    );
    assert.equal(result.external_id, '');
  });

  const dateCases: [string, string][] = [
    ['2024-01-15T23:30:00Z', '2024-01-15'],
    ['2024-07-15T23:30:00Z', '2024-07-16'],
    ['2024-03-31T00:30:00Z', '2024-03-31'],
    ['2024-07-01T00:30:00+02:00', '2024-06-30'],
    ['2024-12-31T00:00:00.000Z', '2024-12-31'],
    ['2024-02-29', '2024-02-29'],
  ];
  dateCases.forEach(([timestamp, date]) => {
    test(`timestamp ${timestamp} is dated ${date} in local time`, () => {
      assert.equal(service.transformTransaction(txn({ timestamp }), target(7, true)).date, date);
    });
  });

  test('an account amount is flipped, as Lunch Money counts money out as positive', () => {
    const amount = (value: number, isCash: boolean) => service
      .transformTransaction(txn({ amount: value }), target(7, isCash)).amount;
    assert.equal(amount(1250.01, true), -1250.01);
    assert.equal(amount(-0.01, true), 0.01);
  });

  test('a card amount is kept, as cards already send purchases as positive', () => {
    assert.equal(service.transformTransaction(txn({ amount: 20 }), target(7, false)).amount, 20);
    assert.equal(
      service.transformTransaction(txn({ amount: -5.5 }), target(7, false)).amount,
      -5.5,
    );
  });

  test('uses the transaction currency, not the asset one', () => {
    assert.equal(service.transformTransaction(txn({ currency: 'USD' }), target(7, true)).currency, 'usd');
  });
});

describe('shouldSkipDuplicates', () => {
  const base = service.transformTransaction(txn(), target(7, true));

  test('false when there is an external id', () => {
    assert.equal(service.shouldSkipDuplicates(base, target()), false);
  });

  test('true when the external id is missing or empty', () => {
    assert.equal(service.shouldSkipDuplicates({ ...base, external_id: undefined }, target()), true);
    assert.equal(service.shouldSkipDuplicates({ ...base, external_id: '' }, target()), true);
  });
});

describe('transformTransactions', () => {
  const message = {
    source: source(),
    transactions: [
      txn({ normalised_provider_transaction_id: 'p1', status: 'pending' }),
      txn({ normalised_provider_transaction_id: 'c1' }),
      txn({ normalised_provider_transaction_id: undefined }),
      txn({ normalised_provider_transaction_id: 'p2', status: 'pending' }),
      txn({ normalised_provider_transaction_id: 'c2' }),
    ],
  };
  const ids = (batches: LMTxns[]) => batches.map((b) => b.transactions.map((t) => t.external_id));

  test('sends cleared ones first, then pending, those without an id in their own batch', () => {
    assert.deepEqual(ids(service.transformTransactions(message, target(7, true))), [
      ['c1', 'c2'],
      [undefined],
      ['p1-pending', 'p2-pending'],
    ]);
  });

  test('cleared transactions apply rules', () => {
    const [withID, withoutID] = service.transformTransactions(message, target(7, true));
    [withID, withoutID].forEach((r) => {
      assert.equal(r.apply_rules, true);
      assert.equal(r.skip_balance_update, true);
      r.transactions.forEach((t) => assert.equal(t.category_id, undefined));
    });
  });

  test('pending transactions skip rules', () => {
    const pending = service.transformTransactions(message, target(7, true))[2];
    assert.equal(pending.apply_rules, false);
    assert.equal(pending.skip_balance_update, true);
    pending.transactions.forEach((t) => assert.equal(t.category_id, 42));
  });

  test('skip_duplicates is only set for the batch without external ids', () => {
    assert.deepEqual(
      service.transformTransactions(message, target(7, true)).map((r) => r.skip_duplicates),
      [false, true, false],
    );
  });

  test('the same external id twice is sent once, as Lunch Money refuses such a batch', () => {
    const twice = {
      ...message,
      transactions: [
        txn({ normalised_provider_transaction_id: 'c1', amount: -1 }),
        txn({ normalised_provider_transaction_id: 'c1', amount: -2 }),
        txn({ normalised_provider_transaction_id: 'c2' }),
      ],
    };
    const [batch] = service.transformTransactions(twice, target(7, true));
    const sent = batch.transactions.map((t) => [t.external_id, t.amount]);
    assert.deepEqual(sent, [['c1', 1], ['c2', 3.5]]);
  });

  test('more than 500 are split into batches of 500', () => {
    const many = {
      ...message,
      transactions: Array.from(
        { length: 1201 },
        (_, i) => txn({ normalised_provider_transaction_id: `c${i}` }),
      ),
    };
    const sizes = service.transformTransactions(many, target(7, true))
      .map((b) => b.transactions.length);
    assert.deepEqual(sizes, [500, 500, 201]);
  });

  test('amounts are flipped for cash assets', () => {
    service.transformTransactions(message, target(7, true)).forEach((r) => {
      r.transactions.forEach((t) => assert.equal(t.amount, 3.5));
    });
  });

  test('amounts are kept for credit assets', () => {
    service.transformTransactions(message, target(7, false)).forEach((r) => {
      r.transactions.forEach((t) => assert.equal(t.amount, -3.5));
    });
  });

  test('every transaction is marked reviewed and carries the asset id', () => {
    service.transformTransactions(message, target(7, true)).forEach((r) => {
      r.transactions.forEach((t) => {
        assert.equal(t.status, 'reviewed');
        assert.equal(t.manual_account_id, 7);
      });
    });
  });

  test('no transactions gives an empty list', () => {
    assert.deepEqual(service.transformTransactions({ ...message, transactions: [] }, target()), []);
  });

  test('works for an asset that is not cached', () => {
    assert.equal(service.transformTransactions(message, target(999, false)).length, 3);
  });
});
