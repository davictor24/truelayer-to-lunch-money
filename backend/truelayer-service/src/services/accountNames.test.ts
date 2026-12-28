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

const counter = () => {
  let n = 0;
  return () => { n += 1; return `id-${n}`; };
};
const withID = <T extends Account | Card>(source: T, id: string): T => ({
  ...source,
  lunch_money_id: id,
});
const ids = (sources: (Account | Card)[]) => sources.map((source) => source.lunch_money_id);

test('every account gets a Lunch Money ID of its own the first time', () => {
  const fetched = [account('a', 'SMITH J', 'TRANSACTION', '11111116'), card('c1', 'Gold', '2006')];
  assert.deepEqual(ids(keepLunchMoneyNames([], fetched, counter())), ['id-1', 'id-2']);
});

test('the default IDs are unique', () => {
  const fetched = [account('a', 'A', 'TRANSACTION', '1'), account('b', 'B', 'TRANSACTION', '2')];
  const [first, second] = ids(keepLunchMoneyNames([], fetched));
  assert.match(first ?? '', /^[0-9a-f-]{36}$/);
  assert.notEqual(first, second);
});

test('a matched account keeps its ID, however it was matched', () => {
  const saved = [
    withID(account('a', 'SMITH J', 'TRANSACTION', '11111116'), 'kept-by-account-id'),
    withID(account('old-b', 'SMITH J', 'SAVINGS', '22222224'), 'kept-by-number'),
    withID(account('old-p', 'Holiday', 'SAVINGS'), 'kept-by-name'),
    withID(card('old-c', 'Platinum', '1005'), 'kept-by-card-number'),
  ];
  const fetched = [
    account('a', 'BANK A/C', 'TRANSACTION', '11111116'),
    account('new-b', 'FLEX SAVER', 'SAVINGS', '22222224'),
    account('new-p', 'Holiday', 'SAVINGS'),
  ];
  const cards = keepLunchMoneyNames([saved[3]], [card('new-c', 'Platinum Cashback', '1005')], counter());
  assert.deepEqual(ids(keepLunchMoneyNames(saved.slice(0, 3), fetched, counter())), [
    'kept-by-account-id', 'kept-by-number', 'kept-by-name',
  ]);
  assert.deepEqual(ids(cards), ['kept-by-card-number']);
});

test('an account saved before IDs existed gets one, keeping its name', () => {
  const saved = [account('a', 'SMITH J', 'TRANSACTION', '11111116', 'Main Account')];
  const [kept] = keepLunchMoneyNames(saved, [account('a', 'BANK A/C', 'TRANSACTION', '11111116')], counter());
  assert.equal(kept.lunch_money_id, 'id-1');
  assert.equal(kept.lunch_money_name, 'Main Account');
});

test('a new account next to known ones gets a new ID', () => {
  const saved = [withID(account('a', 'SMITH J', 'TRANSACTION', '11111116'), 'old')];
  const fetched = [account('a', 'SMITH J', 'TRANSACTION', '11111116'), account('c', 'ISA', 'SAVINGS', '33333333')];
  assert.deepEqual(ids(keepLunchMoneyNames(saved, fetched, counter())), ['old', 'id-1']);
});
