import { randomUUID } from 'crypto';
import type { Account } from '../schemas/account';
import type { Card } from '../schemas/card';

// Lunch Money entries are found by the account's name, but banks don't always send the same
// name. TrueLayer: "information about the product name of the account is only retrievable
// during the first hour after consent", so HSBC sends "BANK A/C" when a connection is made and
// the holder's name ("SMITH J") when the accounts are fetched again later. Each refresh or
// reconnection would then sync to a new Lunch Money entry.
//
// So every account keeps the name it was first synced under. When the account list is
// fetched again, each account is matched to its previous version by something that doesn't
// change and inherits that name. TrueLayer's account_id can change on reconnection (e.g.
// Monzo), so it is only the first thing tried.
//
// Each account also gets a Lunch Money ID of our own the first time it is seen, carried over
// the same way. The Lunch Money account is found by it, so renaming either side is fine.

type Source = Account | Card;

function identity(source: Source): string | undefined {
  if ('account_number' in source) {
    const number = source.account_number;
    if (number?.sort_code && number?.number) {
      return `${number.sort_code}|${number.number}|${source.currency}`;
    }
    if (number?.iban) return `${number.iban}|${source.currency}`;
    return undefined;
  }
  if (source.partial_card_number) {
    return `${source.card_network}|${source.partial_card_number}|${source.currency}`;
  }
  return undefined;
}

function kind(source: Source): string {
  return 'account_type' in source ? source.account_type : source.card_type;
}

export function lunchMoneyName(source: Source): string {
  return source.lunch_money_name || source.display_name;
}

export function keepLunchMoneyNames<T extends Source>(
  previous: T[],
  current: T[],
  newID: () => string = randomUUID,
): T[] {
  const unmatched = [...previous];
  const take = (test: (old: T) => boolean): T | undefined => {
    const i = unmatched.findIndex(test);
    return i === -1 ? undefined : unmatched.splice(i, 1)[0];
  };
  // Match in rounds, from the surest to the least sure, so a weak match can't take an account
  // that a sure one needs
  const matches = new Map<T, T>();
  const rounds: ((old: T, source: T) => boolean)[] = [
    (old, source) => old.account_id === source.account_id,
    (old, source) => identity(source) !== undefined && identity(old) === identity(source),
    // No number (e.g. Monzo pots): fall back to the name, as before
    (old, source) => identity(source) === undefined && identity(old) === undefined
      && kind(old) === kind(source) && old.currency === source.currency
      && lunchMoneyName(old) === source.display_name,
  ];
  rounds.forEach((matchesRound) => {
    current.forEach((source) => {
      if (matches.has(source)) return;
      const old = take((candidate) => matchesRound(candidate, source));
      if (old) matches.set(source, old);
    });
  });
  return current.map((source) => {
    const old = matches.get(source);
    return {
      ...source,
      lunch_money_name: old ? lunchMoneyName(old) : source.display_name,
      lunch_money_id: old?.lunch_money_id || newID(),
    };
  });
}
