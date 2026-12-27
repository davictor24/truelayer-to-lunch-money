import test from 'node:test';
import assert from 'node:assert/strict';
import type { Account } from '../schemas/account';
import type { Card } from '../schemas/card';
import { keepLunchMoneyNames, lunchMoneyName } from './accountNames';

const now = new Date();
const account = (
  id: string,
  name: string,
  type: string,
  number?: string,
  saved?: string,
): Account => ({
  account_id: id,
  account_type: type,
  account_number: number ? { sort_code: '400000', number, swift_bic: 'HBUKGB4B' } : { swift_bic: '' },
  currency: 'GBP',
  display_name: name,
  update_timestamp: now,
  ...(saved ? { lunch_money_name: saved } : {}),
});
const card = (id: string, name: string, last4: string): Card => ({
  account_id: id,
  card_network: 'AMEX',
  card_type: 'CREDIT',
  currency: 'GBP',
  display_name: name,
  partial_card_number: last4,
  update_timestamp: now,
});
const names = (sources: (Account | Card)[]) => sources.map(lunchMoneyName);

test('existing accounts with no saved name keep the name they are synced under today', () => {
  const saved = [account('a', 'SMITH J', 'TRANSACTION', '11111116'), account('b', 'SMITH J', 'SAVINGS', '22222224')];
  const fetched = [account('a', 'SMITH J', 'TRANSACTION', '11111116'), account('b', 'SMITH J', 'SAVINGS', '22222224')];
  assert.deepEqual(names(keepLunchMoneyNames(saved, fetched)), ['SMITH J', 'SMITH J']);
});

test('HSBC sending the product name after a reconnection, with new account ids', () => {
  const saved = [
    account('a', 'SMITH J', 'TRANSACTION', '11111116', 'SMITH J'),
    account('b', 'SMITH J', 'SAVINGS', '22222224', 'SMITH J'),
  ];
  const fetched = [
    account('x', 'FLEX SAVER', 'SAVINGS', '22222224'),
    account('y', 'BANK A/C', 'TRANSACTION', '11111116'),
  ];
  const kept = keepLunchMoneyNames(saved, fetched);
  assert.deepEqual(names(kept), ['SMITH J', 'SMITH J']);
  assert.deepEqual(kept.map((a) => a.account_id), ['x', 'y']);
  assert.deepEqual(kept.map((a) => a.display_name), ['FLEX SAVER', 'BANK A/C']);
});

test('and back to the holder name an hour later', () => {
  const saved = keepLunchMoneyNames(
    [account('a', 'BANK A/C', 'TRANSACTION', '11111116')],
    [account('a', 'BANK A/C', 'TRANSACTION', '11111116')],
  );
  const fetched = [account('a', 'SMITH J', 'TRANSACTION', '11111116')];
  assert.deepEqual(names(keepLunchMoneyNames(saved, fetched)), ['BANK A/C']);
});

test('accounts without a number (Monzo pots) are matched by name when their ids change', () => {
  const saved = [account('p1', 'Savings', 'SAVINGS'), account('p2', 'Rent and Bills', 'SAVINGS')];
  const fetched = [account('q2', 'Rent and Bills', 'SAVINGS'), account('q1', 'Savings', 'SAVINGS')];
  assert.deepEqual(names(keepLunchMoneyNames(saved, fetched)), ['Rent and Bills', 'Savings']);
});

test('a renamed pot with no number becomes a new entry, as before', () => {
  const kept = keepLunchMoneyNames([account('p1', 'Savings', 'SAVINGS')], [account('q1', 'Holiday', 'SAVINGS')]);
  assert.deepEqual(names(kept), ['Holiday']);
});

test('a new account gets its own name', () => {
  const saved = [account('a', 'SMITH J', 'TRANSACTION', '11111116')];
  const fetched = [account('a', 'SMITH J', 'TRANSACTION', '11111116'), account('c', 'ISA', 'SAVINGS', '33333333')];
  assert.deepEqual(names(keepLunchMoneyNames(saved, fetched)), ['SMITH J', 'ISA']);
});

test('cards are matched by network and last digits', () => {
  const saved = [card('c1', 'Platinum Cashback Everyday Credit C', '1005')];
  const fetched = [card('c9', 'Platinum Cashback', '1005'), card('c8', 'Gold', '2006')];
  assert.deepEqual(names(keepLunchMoneyNames(saved, fetched)), ['Platinum Cashback Everyday Credit C', 'Gold']);
});

test('a first connection has nothing to match', () => {
  assert.deepEqual(names(keepLunchMoneyNames([], [account('a', 'BANK A/C', 'TRANSACTION', '1')])), ['BANK A/C']);
});
