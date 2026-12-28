// Checks how the Lunch Money v2 API really behaves, for the parts this sync would use.
// Run against a test budget only: LUNCH_MONEY_TEST_TOKEN=... node check-v2.mjs
// It creates its own accounts (institution "v2 check") and deletes them at the end.
const API = 'https://api.lunchmoney.dev/v2';
const TOKEN = process.env.LUNCH_MONEY_TEST_TOKEN;
if (!TOKEN) throw new Error('Set LUNCH_MONEY_TEST_TOKEN');

const results = [];
const created = [];
const run = `${Date.now()}`;

async function call(method, path, body) {
  for (let attempt = 1; ; attempt += 1) {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (res.status === 429 && attempt < 5) {
      const wait = Number(res.headers.get('retry-after') ?? 5) * 1000;
      await new Promise((r) => { setTimeout(r, wait); });
      continue;
    }
    let json;
    try { json = text ? JSON.parse(text) : undefined; } catch { json = text; }
    return { status: res.status, body: json, headers: res.headers };
  }
}

function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : `\n      ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`);
}

async function account(type, subtype, extra = {}) {
  const res = await call('POST', '/manual_accounts', {
    name: `${subtype} ${run}`,
    institution_name: 'v2 check',
    type,
    subtype,
    balance: '100',
    currency: 'gbp',
    external_id: `check-${type}-${run}`,
    ...extra,
  });
  if (res.status > 299) throw new Error(`Could not create account: ${res.status} ${JSON.stringify(res.body)}`);
  created.push(res.body.id);
  return res.body;
}

const txn = (accountID, externalID, amount, extra = {}) => ({
  date: '2026-12-01',
  amount,
  payee: `Shop ${externalID ?? 'no id'}`,
  currency: 'gbp',
  manual_account_id: accountID,
  status: 'reviewed',
  ...(externalID ? { external_id: externalID } : {}),
  ...extra,
});

const insert = (transactions, options = {}) => call('POST', '/transactions', {
  transactions, apply_rules: false, skip_duplicates: false, skip_balance_update: true, ...options,
});

const list = async (accountID) => {
  const res = await call('GET', `/transactions?manual_account_id=${accountID}&start_date=2000-01-01&end_date=2030-01-01&limit=2000`);
  return res.body.transactions;
};

const getAccount = async (id) => (await call('GET', `/manual_accounts/${id}`)).body;

async function main() {
  const me = await call('GET', '/me');
  if (me.body?.budget_name !== 'TrueLayer test') {
    throw new Error(`Refusing to run on budget "${me.body?.budget_name}"`);
  }
  console.log(`Budget: ${me.body.budget_name}`);
  ['ratelimit-limit', 'ratelimit-remaining', 'ratelimit-reset', 'x-ratelimit-reset'].forEach((h) => {
    console.log(`  header ${h}: ${me.headers.get(h)}`);
  });

  // Accounts
  const cash = await account('cash', 'checking');
  check('an account keeps the external_id it was created with', cash.external_id === `check-cash-${run}`, cash.external_id);
  const all = (await call('GET', '/manual_accounts')).body.manual_accounts;
  check('the account list includes external_id', all.find((a) => a.id === cash.id)?.external_id === cash.external_id);
  const renamed = await call('PUT', `/manual_accounts/${cash.id}`, { name: `renamed ${run}`, display_name: `renamed ${run}` });
  check('renaming keeps the external_id', renamed.status === 200 && renamed.body.external_id === cash.external_id, { status: renamed.status, name: renamed.body.name, external_id: renamed.body.external_id });
  const sameID = await call('POST', '/manual_accounts', {
    name: `second ${run}`, institution_name: 'v2 check', type: 'cash', subtype: 'checking', balance: '0', currency: 'gbp', external_id: cash.external_id,
  });
  if (sameID.status < 300) created.push(sameID.body.id);
  check('(info) a second account with the same external_id', true, `status ${sameID.status}${sameID.status > 299 ? ` ${JSON.stringify(sameID.body)}` : ', allowed'}`);
  const balanced = await call('PUT', `/manual_accounts/${cash.id}`, { balance: '123.45' });
  check('setting a balance', balanced.status === 200 && Number(balanced.body.balance) === 123.45, { status: balanced.status, balance: balanced.body.balance, as_of: balanced.body.balance_as_of });

  // Inserting, and duplicates by external_id
  const first = await insert([txn(cash.id, `a-${run}`, 5), txn(cash.id, `b-${run}`, 6), txn(cash.id, `c-${run}`, 7)]);
  check('a batch of 3 new transactions is inserted (201)', first.status === 201 && first.body.transactions?.length === 3, { status: first.status, inserted: first.body.transactions?.length, skipped: first.body.skipped_duplicates?.length });

  const mixed = await insert([txn(cash.id, `a-${run}`, 5), txn(cash.id, `d-${run}`, 8), txn(cash.id, `e-${run}`, 9)]);
  check('a batch with one existing external_id inserts the new ones and skips the old one',
    mixed.status === 201 && mixed.body.transactions?.length === 2 && mixed.body.skipped_duplicates?.length === 1,
    { status: mixed.status, inserted: mixed.body.transactions?.map((t) => t.external_id), skipped: mixed.body.skipped_duplicates, error: mixed.status > 299 ? mixed.body : undefined });

  const twice = await insert([txn(cash.id, `f-${run}`, 10), txn(cash.id, `f-${run}`, 10)]);
  const fRows = (await list(cash.id)).filter((t) => t.external_id === `f-${run}`);
  check('the same external_id twice in one batch refuses the whole batch (400), inserting nothing', twice.status === 400 && fRows.length === 0, { status: twice.status, rows: fRows.length, skipped: twice.body.skipped_duplicates?.length, error: twice.status > 299 ? twice.body : undefined });

  const noID1 = await insert([txn(cash.id, undefined, 11)]);
  const noID2 = await insert([txn(cash.id, undefined, 11)]);
  const noIDRows = (await list(cash.id)).filter((t) => !t.external_id);
  check('without external_id and skip_duplicates false, both copies are kept', noIDRows.length === 2, { statuses: [noID1.status, noID2.status], rows: noIDRows.length });
  const noID3 = await insert([txn(cash.id, undefined, 11)], { skip_duplicates: true });
  check('without external_id and skip_duplicates true, a same date/payee/amount copy is skipped', noID3.status === 201 && noID3.body.skipped_duplicates?.length === 1, { status: noID3.status, inserted: noID3.body.transactions?.length, skipped: noID3.body.skipped_duplicates?.length });

  // Sign convention and balances
  const before = Number((await getAccount(cash.id)).balance);
  await insert([txn(cash.id, `spend-${run}`, 10)], { skip_balance_update: false });
  const afterSpend = Number((await getAccount(cash.id)).balance);
  check('cash account: a positive amount is money out (balance goes down)', afterSpend === before - 10, { before, after: afterSpend });
  await insert([txn(cash.id, `skip-${run}`, 10)], { skip_balance_update: true });
  const afterSkip = Number((await getAccount(cash.id)).balance);
  check('skip_balance_update leaves the balance alone', afterSkip === afterSpend, { before: afterSpend, after: afterSkip });

  const card = await account('credit', 'credit card');
  const cardBefore = Number(card.balance);
  await insert([txn(card.id, `buy-${run}`, 20)], { skip_balance_update: false });
  const cardAfter = Number((await getAccount(card.id)).balance);
  check('(info) credit card: balance after a positive (purchase) amount of 20', true, { before: cardBefore, after: cardAfter });

  // What comes back
  const weird = await insert([txn(cash.id, `weird-${run}`, '12.3456', { payee: 'Tom & Jerry <Ltd> "quoted"' })]);
  const weirdRow = (await list(cash.id)).find((t) => t.external_id === `weird-${run}`);
  check('payee text comes back as sent (no HTML escaping)', weirdRow?.payee === 'Tom & Jerry <Ltd> "quoted"', weirdRow?.payee);
  check('a 4 decimal string amount is kept', Number(weirdRow?.amount) === 12.3456, { status: weird.status, amount: weirdRow?.amount });
  check('(info) inserted row fields', true, weirdRow && Object.keys(weirdRow).join(', '));

  const longID = 'x'.repeat(76);
  const tooLong = await insert([txn(cash.id, longID, 1)]);
  check('(info) a 76 character external_id', true, `status ${tooLong.status} ${tooLong.status > 299 ? JSON.stringify(tooLong.body) : ''}`);

  const batch = Array.from({ length: 500 }, (_, i) => txn(cash.id, `bulk${i}-${run}`, 1));
  const started = Date.now();
  const big = await insert(batch);
  check('500 transactions in one request', big.status === 201 && big.body.transactions?.length === 500, `status ${big.status}, ${big.body.transactions?.length} inserted in ${Date.now() - started} ms`);
  const over = await insert([...batch.slice(0, 500), txn(cash.id, `bulk500-${run}`, 1)].map((t, i) => ({ ...t, external_id: `over${i}-${run}` })));
  check('501 transactions is refused with a 400 and nothing is inserted',
    over.status === 400 && !(await list(cash.id)).some((t) => t.external_id?.startsWith('over')), `status ${over.status}`);

  // Bad input and errors
  const badCategory = await insert([txn(cash.id, `bad-${run}`, 1, { category_id: 1 })]);
  check('a bad category is an error status, not a 200 with an error inside', badCategory.status >= 400, { status: badCategory.status, body: badCategory.body });
  const partial = await insert([txn(cash.id, `okay-${run}`, 1), txn(cash.id, `bad2-${run}`, 1, { category_id: 1 })]);
  const okayRows = (await list(cash.id)).filter((t) => t.external_id === `okay-${run}`);
  check('one bad transaction fails the whole batch, inserting none of it', partial.status >= 400 && okayRows.length === 0, { status: partial.status, okay_inserted: okayRows.length });

  // Deleting
  const rows = await list(cash.id);
  const [x, y] = rows;
  const missing = await call('DELETE', '/transactions', { ids: [x.id, 1] });
  const stillThere = (await list(cash.id)).some((t) => t.id === x.id);
  check('deleting a batch with one missing id deletes nothing', missing.status === 404 && stillThere, { status: missing.status });
  const removed = await call('DELETE', '/transactions', { ids: [x.id, y.id] });
  const gone = !(await list(cash.id)).some((t) => t.id === x.id || t.id === y.id);
  check('bulk delete removes them, 204', removed.status === 204 && gone, { status: removed.status });
  const again = await insert([{ ...txn(cash.id, x.external_id, Number(x.amount)), payee: x.payee }]);
  check('a deleted external_id can be inserted again', again.status === 201 && again.body.transactions?.length === 1, { status: again.status, inserted: again.body.transactions?.length });
}

async function cleanUp() {
  for (const id of created) {
    const res = await call('DELETE', `/manual_accounts/${id}?delete_items=true&delete_balance_history=true`);
    console.log(`Removed test account ${id}: ${res.status}`);
  }
}

try {
  await main();
} catch (err) {
  check('script ran to the end', false, err.stack);
} finally {
  await cleanUp();
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
}
