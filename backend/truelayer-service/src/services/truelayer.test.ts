import {
  afterEach, describe, mock, test,
} from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import {
  DAY, MINUTE, fakeAccount, fakeCard, fakeConnection, fakeMetadata, fetchedURLs, flush, json,
  mockFetch, query, text,
} from '../testing/helpers';
import config from '../config';
import logger from '../utils/logger';
import ConnectionModel from '../models/connection';
import { decrypt, encrypt } from '../utils/encryption';
import type { Connection, Token } from '../schemas/connection';
import { TruelayerService } from './truelayer';

interface Source {
  account_id: string;
  name: string;
  connection_name: string;
  type: 'account' | 'card';
  sub_type: string;
  provider: string;
  balance?: number;
  currency: string;
}

interface Transaction {
  description: string;
  amount: number;
  status?: 'cleared' | 'pending';
}

interface Message { key: string; value: string }

// The private parts of the service that are worth testing directly
interface Internals {
  producer: {
    connect: () => Promise<void>;
    send: (record: { topic: string, messages: Message[] }) => Promise<unknown>;
  };
  getAccessTokenForConnection(connection: Connection): Promise<Token>;
  getTransactionSources(type: 'account' | 'card', accessToken: string): Promise<unknown[]>;
  getTransactions(token: string, source: Source, from: Date, to: Date): Promise<Transaction[]>;
  getBalance(id: string, type: 'account' | 'card', accessToken: string): Promise<number>;
  fetchWithRetry(url: string, options: RequestInit): Promise<Response>;
  publishTransactions(transactions: { source: Source, transactions: Transaction[] }): Promise<void>;
  updateTransactionSources(connection: Connection): Promise<void>;
}

function setup() {
  const service = new TruelayerService();
  const internal = service as unknown as Internals;
  const connect = mock.method(internal.producer, 'connect', async () => {});
  const send = mock.method(internal.producer, 'send', async () => []);
  const update = mock.method(ConnectionModel, 'findOneAndUpdate', () => query(null));
  const sent = () => send.mock.calls.map((call) => {
    const record = call.arguments[0] as { topic: string, messages: Message[] };
    return {
      topic: record.topic,
      messages: record.messages.map((message) => ({
        key: message.key,
        value: JSON.parse(message.value),
      })),
    };
  });
  return {
    service, internal, connect, send, update, sent,
  };
}

const source = (overrides: Partial<Source> = {}): Source => ({
  account_id: 'acc-1',
  name: 'Current Account',
  connection_name: 'test-connection',
  type: 'account',
  sub_type: 'TRANSACTION',
  provider: 'Fake Bank',
  currency: 'GBP',
  ...overrides,
});

const API = 'https://api.example.test';
const ACCOUNTS_URL = `${API}/data/v1/accounts`;

const authHeader = (init?: RequestInit) => (init?.headers as Record<string, string>).Authorization;
const requestBody = (init?: RequestInit) => JSON.parse(init?.body as string);

// A fake TrueLayer data API: transactions and balances keyed by account or card ID
function bankAPI(data: {
  cleared?: Record<string, Transaction[]>,
  pending?: Record<string, Transaction[]>,
  balances?: Record<string, { current: number, available?: number }>,
} = {}) {
  return (url: URL) => {
    const match = url.pathname.match(
      /^\/data\/v1\/(accounts|cards)\/([^/]+)\/(transactions|transactions\/pending|balance)$/,
    );
    if (!match) return text(`Unexpected ${url.pathname}`, 404);
    const [, , id, what] = match;
    if (what === 'balance') return json({ results: [data.balances?.[id] ?? { current: 0 }] });
    const list = what === 'transactions' ? data.cleared : data.pending;
    return json({ results: list?.[id] ?? [] });
  };
}

// Runs the fake clock until the promise settles, for code that waits between retries
async function settleWithFakeTimers<T>(promise: Promise<T>): Promise<T> {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  while (!settled) {
    // eslint-disable-next-line no-await-in-loop
    await flush();
    mock.timers.tick(60 * 1000);
  }
  return promise;
}

afterEach(() => {
  mock.restoreAll();
  mock.timers.reset();
});

describe('getAuthURL', () => {
  test('points at the TrueLayer auth page with the client settings and a signed state', () => {
    const { service } = setup();
    const authURL = new URL(service.getAuthURL('test-connection', 'https://app.example.test/done'));

    assert.equal(authURL.origin, 'https://auth.example.test');
    const params = authURL.searchParams;
    assert.equal(params.get('response_type'), 'code');
    assert.equal(params.get('client_id'), 'fake-client-id');
    assert.equal(params.get('redirect_uri'), 'https://app.example.test/truelayer/redirect');
    assert.equal(params.get('providers'), 'uk-cs-mock');
    const scopes = params.get('scope')?.split(' ');
    ['info', 'accounts', 'balance', 'cards', 'transactions', 'offline_access'].forEach((scope) => {
      assert.ok(scopes?.includes(scope), `missing scope ${scope}`);
    });

    const state = jwt.verify(params.get('state') as string, 'fake-state-secret') as jwt.JwtPayload;
    assert.equal(state.name, 'test-connection');
    assert.equal(state.url, 'https://app.example.test/done');
    assert.equal((state.exp as number) - (state.iat as number), 300);
  });

  const required: [string, () => { obj: Record<string, unknown>, key: string }][] = [
    ['TRUELAYER_STATE_SECRET', () => ({ obj: config.truelayer.state, key: 'secret' })],
    ['TRUELAYER_CLIENT_ID', () => ({ obj: config.truelayer, key: 'clientID' })],
    ['TRUELAYER_REDIRECT_URI', () => ({ obj: config.truelayer, key: 'redirectURI' })],
  ];
  required.forEach(([variable, setting]) => {
    test(`fails when ${variable} is not set`, () => {
      const { service } = setup();
      const { obj, key } = setting();
      const saved = obj[key];
      obj[key] = undefined;
      try {
        assert.throws(() => service.getAuthURL('a', 'b'), new RegExp(variable));
      } finally {
        obj[key] = saved;
      }
    });
  });
});

describe('decodeState', () => {
  test('reads back the name and URL from a state made by getAuthURL', () => {
    const { service } = setup();
    const state = new URL(service.getAuthURL('test-connection', 'https://app.example.test/done'))
      .searchParams.get('state') as string;
    const decoded = service.decodeState(state);
    assert.equal(decoded.name, 'test-connection');
    assert.equal(decoded.url, 'https://app.example.test/done');
  });

  test('rejects a state signed with another secret', () => {
    const { service } = setup();
    const state = jwt.sign({ name: 'a', url: 'b' }, 'some-other-secret');
    assert.throws(() => service.decodeState(state), /invalid signature/);
  });

  test('rejects an expired state', () => {
    const { service } = setup();
    const state = jwt.sign(
      { name: 'a', url: 'b', exp: Math.floor(Date.now() / 1000) - 10 },
      'fake-state-secret',
    );
    assert.throws(() => service.decodeState(state), /jwt expired/);
  });

  test('rejects a state without a name and URL', () => {
    const { service } = setup();
    assert.throws(
      () => service.decodeState(jwt.sign({ name: 'a' }, 'fake-state-secret')),
      /Invalid state/,
    );
    assert.throws(
      () => service.decodeState(jwt.sign({ name: 1, url: 'b' }, 'fake-state-secret')),
      /Invalid state/,
    );
  });

  test('rejects something that is not a JWT', () => {
    const { service } = setup();
    assert.throws(() => service.decodeState('not-a-jwt'), /jwt malformed/);
  });

  test('fails when TRUELAYER_STATE_SECRET is not set', () => {
    const { service } = setup();
    const saved = config.truelayer.state.secret;
    config.truelayer.state.secret = undefined;
    try {
      assert.throws(() => service.decodeState('x'), /TRUELAYER_STATE_SECRET/);
    } finally {
      config.truelayer.state.secret = saved;
    }
  });
});

describe('createConnection', () => {
  const tokenResponse = () => json({
    access_token: 'new-access-token',
    refresh_token: 'new-refresh-token',
    expires_in: 3600,
    token_type: 'Bearer',
  });

  function connectAPI(overrides: Record<string, () => Response> = {}) {
    const routes: Record<string, () => Response> = {
      '/connect/token': tokenResponse,
      '/data/v1/me': () => json({ results: [fakeMetadata()] }),
      '/data/v1/info': () => json({ results: [{ full_name: 'Test User' }] }),
      '/data/v1/accounts': () => json({ results: [fakeAccount()] }),
      '/data/v1/cards': () => json({ results: [fakeCard()] }),
      ...overrides,
    };
    return (url: URL) => (routes[url.pathname] ?? (() => text('Not found', 404)))();
  }

  test('exchanges the code, fetches the details and saves the connection', async () => {
    const { service, update } = setup();
    const fetchMock = mockFetch(connectAPI());
    const findOne = mock.method(ConnectionModel, 'findOne', () => query(null));
    const queued = mock.method(service, 'queueTransactionsForConnectionWayBack', async () => {});

    const before = Date.now();
    const connection = await service.createConnection('test-connection', 'fake-code');
    const after = Date.now();

    const tokenCall = fetchMock.mock.calls[0].arguments;
    assert.equal(tokenCall[0], 'https://auth.example.test/connect/token');
    assert.equal(tokenCall[1]?.method, 'POST');
    assert.deepEqual(requestBody(tokenCall[1]), {
      client_id: 'fake-client-id',
      client_secret: 'fake-client-secret',
      code: 'fake-code',
      grant_type: 'authorization_code',
      redirect_uri: 'https://app.example.test/truelayer/redirect',
    });
    fetchMock.mock.calls.slice(1).forEach((call) => {
      assert.equal(authHeader(call.arguments[1]), 'Bearer new-access-token');
    });
    assert.deepEqual(
      fetchedURLs(fetchMock).map((url) => url.pathname),
      ['/connect/token', '/data/v1/me', '/data/v1/info', '/data/v1/accounts', '/data/v1/cards'],
    );
    assert.deepEqual(findOne.mock.calls[0].arguments, [{ connection_name: 'test-connection' }]);

    assert.equal(update.mock.callCount(), 1);
    const [filter, saved, options] = update.mock.calls[0].arguments as unknown as
      [object, Omit<Connection, 'connection_name'>, object];
    assert.deepEqual(filter, { connection_name: 'test-connection' });
    assert.deepEqual(options, { upsert: true });
    assert.equal(saved.full_name, 'Test User');
    assert.deepEqual(saved.metadata, fakeMetadata());
    assert.deepEqual(saved.accounts.map((a) => a.lunch_money_name), ['Current Account']);
    assert.deepEqual(saved.cards.map((c) => c.lunch_money_name), ['Credit Card']);

    // Tokens are stored encrypted
    assert.notEqual(saved.access_token.token, 'new-access-token');
    assert.equal(await decrypt(saved.access_token.token), 'new-access-token');
    assert.equal(await decrypt(saved.refresh_token.token), 'new-refresh-token');
    const accessExpiry = saved.access_token.expires_in.getTime();
    assert.ok(accessExpiry >= before + 3600 * 1000 && accessExpiry <= after + 3600 * 1000);
    const refreshExpiry = saved.refresh_token.expires_in.getTime();
    assert.ok(refreshExpiry >= before + 90 * DAY && refreshExpiry <= after + 90 * DAY);

    assert.equal(connection.connection_name, 'test-connection');
    assert.equal(connection.access_token.token, saved.access_token.token);
    assert.equal(queued.mock.callCount(), 1);
    assert.equal(queued.mock.calls[0].arguments[0], connection);
  });

  test('a reconnection keeps the names the accounts were synced under', async () => {
    const { service, update } = setup();
    mockFetch(connectAPI({
      '/data/v1/accounts': () => json({
        results: [fakeAccount({ account_id: 'acc-new', display_name: 'BANK A/C' })],
      }),
    }));
    const savedAccount = fakeAccount({ lunch_money_name: 'Current Account' });
    const previous = {
      accounts: [{ ...savedAccount, toObject: () => savedAccount }],
      cards: [],
    };
    mock.method(ConnectionModel, 'findOne', () => query(previous));
    mock.method(service, 'queueTransactionsForConnectionWayBack', async () => {});

    await service.createConnection('test-connection', 'fake-code');

    const saved = update.mock.calls[0].arguments[1] as unknown as Connection;
    assert.equal(saved.accounts[0].account_id, 'acc-new');
    assert.equal(saved.accounts[0].display_name, 'BANK A/C');
    assert.equal(saved.accounts[0].lunch_money_name, 'Current Account');
  });

  test('a provider without cards (501) is saved with no cards', async () => {
    const { service, update } = setup();
    mockFetch(connectAPI({ '/data/v1/cards': () => text('Not implemented', 501) }));
    mock.method(ConnectionModel, 'findOne', () => query(null));
    mock.method(service, 'queueTransactionsForConnectionWayBack', async () => {});

    await service.createConnection('test-connection', 'fake-code');

    const saved = update.mock.calls[0].arguments[1] as unknown as Connection;
    assert.deepEqual(saved.cards, []);
    assert.equal(saved.accounts.length, 1);
  });

  test('a rejected code fails without saving anything', async () => {
    const { service, update } = setup();
    mockFetch(connectAPI({
      '/connect/token': () => json({ error: 'invalid_grant' }, 400),
    }));
    const queued = mock.method(service, 'queueTransactionsForConnectionWayBack', async () => {});

    await assert.rejects(
      service.createConnection('test-connection', 'bad-code'),
      /An error occurred when fetching tokens\n.*invalid_grant/,
    );
    assert.equal(update.mock.callCount(), 0);
    assert.equal(queued.mock.callCount(), 0);
  });

  test('a failure syncing the first transactions is logged, not thrown', async () => {
    const { service } = setup();
    mockFetch(connectAPI());
    mock.method(ConnectionModel, 'findOne', () => query(null));
    mock.method(
      service,
      'queueTransactionsForConnectionWayBack',
      async () => { throw new Error('sync failed'); },
    );
    const errors = mock.method(logger, 'error', () => logger);

    const connection = await service.createConnection('test-connection', 'fake-code');
    await flush();

    assert.equal(connection.connection_name, 'test-connection');
    const logged = errors.mock.calls.map((call) => String(call.arguments[0]));
    assert.ok(logged.some((line) => line.includes('new connection test-connection')));
    assert.ok(logged.some((line) => line.includes('sync failed')));
  });
});

describe('getAccessTokenForConnection', () => {
  test('uses the saved access token while it is valid', async () => {
    const { internal, update } = setup();
    const fetchMock = mockFetch(() => text('should not be called', 500));
    const connection = await fakeConnection();

    const token = await internal.getAccessTokenForConnection(connection);

    assert.equal(token.token, 'fake-access-token');
    assert.equal(token.expires_in, connection.access_token.expires_in);
    assert.equal(fetchMock.mock.callCount(), 0);
    assert.equal(update.mock.callCount(), 0);
  });

  test('refreshes an access token that expires in under 30 seconds and saves it', async () => {
    const { internal, update } = setup();
    const fetchMock = mockFetch(() => json({ access_token: 'refreshed-access-token', expires_in: 3600 }));
    const connection = await fakeConnection({
      access_token: {
        token: await encrypt('old-access-token'),
        expires_in: new Date(Date.now() + 20 * 1000),
      },
    });

    const before = Date.now();
    const token = await internal.getAccessTokenForConnection(connection);

    assert.equal(token.token, 'refreshed-access-token');
    assert.ok(token.expires_in.getTime() >= before + 3600 * 1000);

    const [url, init] = fetchMock.mock.calls[0].arguments;
    assert.equal(url, 'https://auth.example.test/connect/token');
    assert.equal(init?.method, 'POST');
    assert.deepEqual(requestBody(init), {
      client_id: 'fake-client-id',
      client_secret: 'fake-client-secret',
      grant_type: 'refresh_token',
      refresh_token: 'fake-refresh-token',
    });

    assert.equal(update.mock.callCount(), 1);
    const [filter, change] = update.mock.calls[0].arguments as unknown as
      [object, { access_token: Token }];
    assert.deepEqual(filter, { connection_name: 'test-connection' });
    assert.equal(await decrypt(change.access_token.token), 'refreshed-access-token');
    assert.equal(change.access_token.expires_in.getTime(), token.expires_in.getTime());
    // No new refresh token came back, so the saved one is left alone
    assert.ok(!('refresh_token' in change));
  });

  test('saves a new refresh token from the refresh, encrypted, keeping its expiry', async () => {
    const { internal, update } = setup();
    mockFetch(() => json({
      access_token: 'refreshed-access-token',
      refresh_token: 'rotated-refresh-token',
      expires_in: 3600,
    }));
    const connection = await fakeConnection({
      access_token: { token: await encrypt('old'), expires_in: new Date(Date.now() - MINUTE) },
    });

    const token = await internal.getAccessTokenForConnection(connection);

    assert.equal(token.token, 'refreshed-access-token');
    assert.equal(update.mock.callCount(), 1);
    const [filter, change] = update.mock.calls[0].arguments as unknown as
      [object, { access_token: Token, refresh_token: Token }];
    assert.deepEqual(filter, { connection_name: 'test-connection' });
    assert.equal(await decrypt(change.access_token.token), 'refreshed-access-token');
    assert.notEqual(change.refresh_token.token, 'rotated-refresh-token');
    assert.equal(await decrypt(change.refresh_token.token), 'rotated-refresh-token');
    assert.equal(
      change.refresh_token.expires_in.getTime(),
      connection.refresh_token.expires_in.getTime(),
    );
  });

  test('uses the refresh token expiry from the refresh when it gives one', async () => {
    const { internal, update } = setup();
    mockFetch(() => json({
      access_token: 'refreshed-access-token',
      refresh_token: 'rotated-refresh-token',
      expires_in: 3600,
      refresh_token_expires_in: 30 * 24 * 3600,
    }));
    const connection = await fakeConnection({
      access_token: { token: await encrypt('old'), expires_in: new Date(Date.now() - MINUTE) },
    });

    const before = Date.now();
    await internal.getAccessTokenForConnection(connection);
    const after = Date.now();

    const change = update.mock.calls[0].arguments[1] as unknown as { refresh_token: Token };
    const expiry = change.refresh_token.expires_in.getTime();
    assert.ok(expiry >= before + 30 * DAY && expiry <= after + 30 * DAY);
  });

  test('refreshes an access token that has already expired', async () => {
    const { internal } = setup();
    mockFetch(() => json({ access_token: 'refreshed-access-token', expires_in: 3600 }));
    const connection = await fakeConnection({
      access_token: { token: await encrypt('old'), expires_in: new Date(Date.now() - DAY) },
    });
    assert.equal((await internal.getAccessTokenForConnection(connection)).token, 'refreshed-access-token');
  });

  test('fails when both tokens have expired, without calling TrueLayer', async () => {
    const { internal, update } = setup();
    const fetchMock = mockFetch(() => json({}));
    const connection = await fakeConnection({
      access_token: { token: await encrypt('old'), expires_in: new Date(Date.now() - MINUTE) },
      refresh_token: { token: await encrypt('old'), expires_in: new Date(Date.now() + 10 * 1000) },
    });

    await assert.rejects(
      internal.getAccessTokenForConnection(connection),
      /Cannot get access token for test-connection/,
    );
    assert.equal(fetchMock.mock.callCount(), 0);
    assert.equal(update.mock.callCount(), 0);
  });

  test('fails when TrueLayer refuses the refresh token, without saving', async () => {
    const { internal, update } = setup();
    mockFetch(() => json({ error: 'invalid_grant' }, 400));
    const connection = await fakeConnection({
      access_token: { token: await encrypt('old'), expires_in: new Date(Date.now() - MINUTE) },
    });

    await assert.rejects(
      internal.getAccessTokenForConnection(connection),
      /An error occurred when fetching access token/,
    );
    assert.equal(update.mock.callCount(), 0);
  });
});

describe('getTransactionSources', () => {
  test('returns the accounts, using the access token', async () => {
    const { internal } = setup();
    const fetchMock = mockFetch(() => json({ results: [fakeAccount()] }));

    const accounts = await internal.getTransactionSources('account', 'fake-access-token');

    assert.deepEqual(accounts, [JSON.parse(JSON.stringify(fakeAccount()))]);
    const [url, init] = fetchMock.mock.calls[0].arguments;
    assert.equal(url, ACCOUNTS_URL);
    assert.equal(authHeader(init), 'Bearer fake-access-token');
  });

  test('asks for cards at the cards endpoint', async () => {
    const { internal } = setup();
    const fetchMock = mockFetch(() => json({ results: [] }));
    assert.deepEqual(await internal.getTransactionSources('card', 'fake-access-token'), []);
    assert.equal(fetchMock.mock.calls[0].arguments[0], `${API}/data/v1/cards`);
  });

  test('returns none when the provider does not support them (501)', async () => {
    const { internal } = setup();
    mockFetch(() => json({ error: 'endpoint_not_supported' }, 501));
    assert.deepEqual(await internal.getTransactionSources('card', 'fake-access-token'), []);
  });

  test('fails on other errors, with the response body in the message', async () => {
    const { internal } = setup();
    mockFetch(() => json({ error: 'invalid_token' }, 401));
    await assert.rejects(
      internal.getTransactionSources('account', 'fake-access-token'),
      /An error occurred when fetching accounts\n.*invalid_token/,
    );
  });

  test('fails clearly when a 200 response is not JSON', async () => {
    const { internal } = setup();
    mockFetch(() => text('<html>\n  <body>Maintenance</body>\n</html>', 200));
    await assert.rejects(
      internal.getTransactionSources('account', 'fake-access-token'),
      { message: 'Expected JSON for accounts but got: <html> <body>Maintenance</body> </html>' },
    );
  });
});

describe('getTransactions', () => {
  const from = new Date('2026-06-01T00:00:00Z');
  const to = new Date('2026-06-02T00:00:00Z');

  test('fetches pending and cleared transactions for the window and marks each', async () => {
    const { internal } = setup();
    const fetchMock = mockFetch(bankAPI({
      pending: { 'acc-1': [{ description: 'Coffee', amount: -3 }] },
      cleared: { 'acc-1': [{ description: 'Rent', amount: -900 }, { description: 'Pay', amount: 2000 }] },
    }));

    const transactions = await internal.getTransactions('fake-access-token', source(), from, to);

    assert.deepEqual(transactions, [
      { description: 'Coffee', amount: -3, status: 'pending' },
      { description: 'Rent', amount: -900, status: 'cleared' },
      { description: 'Pay', amount: 2000, status: 'cleared' },
    ]);
    const urls = fetchedURLs(fetchMock);
    assert.deepEqual(
      urls.map((url) => url.pathname).sort(),
      ['/data/v1/accounts/acc-1/transactions', '/data/v1/accounts/acc-1/transactions/pending'],
    );
    urls.forEach((url) => {
      assert.equal(url.searchParams.get('from'), '2026-06-01T00:00:00.000Z');
      assert.equal(url.searchParams.get('to'), '2026-06-02T00:00:00.000Z');
    });
    fetchMock.mock.calls.forEach((call) => {
      assert.equal(authHeader(call.arguments[1]), 'Bearer fake-access-token');
    });
  });

  test('uses the card endpoints for cards', async () => {
    const { internal } = setup();
    const fetchMock = mockFetch(bankAPI());
    await internal.getTransactions('t', source({ type: 'card', account_id: 'card-1' }), from, to);
    assert.deepEqual(
      fetchedURLs(fetchMock).map((url) => url.pathname).sort(),
      ['/data/v1/cards/card-1/transactions', '/data/v1/cards/card-1/transactions/pending'],
    );
  });

  test('treats a response with no results as no transactions', async () => {
    const { internal } = setup();
    mockFetch(() => json({}));
    assert.deepEqual(await internal.getTransactions('t', source(), from, to), []);
  });

  test('fails when either list fails', async () => {
    const { internal } = setup();
    mockFetch((url) => (url.pathname.endsWith('/pending')
      ? json({ error: 'internal' }, 400)
      : json({ results: [] })));
    await assert.rejects(
      internal.getTransactions('t', source(), from, to),
      /An error occurred when fetching pending transactions for test-connection\|Current Account/,
    );
  });
});

describe('getBalance', () => {
  test('returns the current balance of an account, bypassing the cache', async () => {
    const { internal } = setup();
    const fetchMock = mockFetch(() => json({ results: [{ current: 123.45, available: 100 }] }));

    assert.equal(await internal.getBalance('acc-1', 'account', 'fake-access-token'), 123.45);

    const [url] = fetchedURLs(fetchMock);
    assert.equal(url.pathname, '/data/v1/accounts/acc-1/balance');
    assert.ok(!Number.isNaN(Date.parse(url.searchParams.get('t') as string)));
    assert.equal(authHeader(fetchMock.mock.calls[0].arguments[1]), 'Bearer fake-access-token');
  });

  test('flips the sign for a card that reports a negative available balance', async () => {
    const { internal } = setup();
    const fetchMock = mockFetch(() => json({ results: [{ current: -250, available: -1750 }] }));
    assert.equal(await internal.getBalance('card-1', 'card', 't'), 250);
    assert.equal(fetchedURLs(fetchMock)[0].pathname, '/data/v1/cards/card-1/balance');
  });

  test('keeps the sign for a card with a positive or missing available balance', async () => {
    const { internal } = setup();
    mockFetch(() => json({ results: [{ current: 250, available: 1750 }] }));
    assert.equal(await internal.getBalance('card-1', 'card', 't'), 250);
    mock.restoreAll();
    mockFetch(() => json({ results: [{ current: 250 }] }));
    assert.equal(await internal.getBalance('card-1', 'card', 't'), 250);
  });

  test('never flips the sign for an overdrawn account', async () => {
    const { internal } = setup();
    mockFetch(() => json({ results: [{ current: -50, available: -50 }] }));
    assert.equal(await internal.getBalance('acc-1', 'account', 't'), -50);
  });

  test('fails on an error response', async () => {
    const { internal } = setup();
    mockFetch(() => json({ error: 'account_not_found' }, 404));
    await assert.rejects(
      internal.getBalance('acc-1', 'account', 't'),
      /fetching balance for account with ID acc-1\n.*account_not_found/,
    );
  });
});

describe('fetchWithRetry', () => {
  const statuses = (...codes: (number | Error)[]) => {
    let call = 0;
    return () => {
      const next = codes[Math.min(call, codes.length - 1)];
      call += 1;
      if (next instanceof Error) throw next;
      return next === 200 ? json({ results: [] }) : text(`status ${next}`, next);
    };
  };

  test('passes the request through and returns the first good response', async () => {
    const { internal } = setup();
    const fetchMock = mockFetch(statuses(200));
    const options = { method: 'GET', headers: { Accept: 'application/json' } };
    const response = await internal.fetchWithRetry(ACCOUNTS_URL, options);
    assert.equal(response.status, 200);
    assert.equal(fetchMock.mock.callCount(), 1);
    assert.deepEqual(fetchMock.mock.calls[0].arguments, [ACCOUNTS_URL, options]);
  });

  [400, 401, 403, 404, 501].forEach((status) => {
    test(`does not retry a ${status}`, async () => {
      const { internal } = setup();
      const fetchMock = mockFetch(statuses(status, 200));
      const response = await internal.fetchWithRetry(ACCOUNTS_URL, {});
      assert.equal(response.status, status);
      assert.equal(fetchMock.mock.callCount(), 1);
    });
  });

  test('waits a second after a rate limit (429) and then tries again', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const { internal } = setup();
    const fetchMock = mockFetch(statuses(429, 200));

    const pending = internal.fetchWithRetry(ACCOUNTS_URL, {});
    await flush();
    assert.equal(fetchMock.mock.callCount(), 1);
    mock.timers.tick(999);
    await flush();
    assert.equal(fetchMock.mock.callCount(), 1);
    mock.timers.tick(1);
    await flush();
    assert.equal(fetchMock.mock.callCount(), 2);
    assert.equal((await pending).status, 200);
  });

  test('retries server errors and network errors with growing waits', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const { internal } = setup();
    const fetchMock = mockFetch(statuses(500, new TypeError('fetch failed'), 502, 503, 200));
    const warnings = mock.method(logger, 'warn', () => logger);

    const response = await settleWithFakeTimers(internal.fetchWithRetry(ACCOUNTS_URL, {}));

    assert.equal(response.status, 200);
    assert.equal(fetchMock.mock.callCount(), 5);
    const lines = warnings.mock.calls.map((call) => String(call.arguments[0]));
    assert.deepEqual(lines.map((line) => line.match(/Retrying in (\d+)ms/)?.[1]), ['1000', '2000', '4000', '8000']);
    assert.match(lines[1], /network error: fetch failed/);
    assert.match(lines[0], /\/data\/v1\/accounts/);
  });

  test('gives up after 8 attempts, with waits capped at a minute', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const { internal } = setup();
    const fetchMock = mockFetch(statuses(503));
    const warnings = mock.method(logger, 'warn', () => logger);

    await assert.rejects(
      settleWithFakeTimers(internal.fetchWithRetry(ACCOUNTS_URL, {})),
      { message: 'Gave up /data/v1/accounts after 8 attempts: status 503' },
    );
    assert.equal(fetchMock.mock.callCount(), 8);
    assert.deepEqual(
      warnings.mock.calls.map((call) => String(call.arguments[0]).match(/Retrying in (\d+)ms/)?.[1]),
      ['1000', '2000', '4000', '8000', '16000', '32000', '60000'],
    );
  });
});

describe('publishTransactions', () => {
  test('skips a source with no transactions and no balance', async () => {
    const { internal, connect, send } = setup();
    await internal.publishTransactions({ source: source(), transactions: [] });
    assert.equal(connect.mock.callCount(), 0);
    assert.equal(send.mock.callCount(), 0);
  });

  test('sends a balance update even with no transactions, including a zero balance', async () => {
    const { internal, sent } = setup();
    await internal.publishTransactions({ source: source({ balance: 0 }), transactions: [] });
    assert.equal(sent().length, 1);
    assert.equal(sent()[0].messages[0].value.source.balance, 0);
  });

  test('sends the source and transactions to the transactions topic, keyed by source', async () => {
    const { internal, connect, sent } = setup();
    const transactions = [{ description: 'Coffee', amount: -3, status: 'cleared' as const }];
    await internal.publishTransactions({ source: source(), transactions });

    assert.equal(connect.mock.callCount(), 1);
    assert.deepEqual(sent(), [{
      topic: 'test-transactions',
      messages: [{
        key: 'test-connection|Current Account|account|TRANSACTION|GBP',
        value: { source: source(), transactions },
      }],
    }]);
  });

  test('fails when Kafka does', async () => {
    const { internal, send } = setup();
    send.mock.mockImplementation(async () => { throw new Error('broker down'); });
    await assert.rejects(
      internal.publishTransactions({ source: source({ balance: 1 }), transactions: [] }),
      /broker down/,
    );
  });
});

describe('queueTransactions', () => {
  test('syncs each source since the last sync, without balances when nothing is new', async () => {
    const { service, send, update } = setup();
    const connection = await fakeConnection();
    mock.method(ConnectionModel, 'find', () => query([connection]));
    const fetchMock = mockFetch(bankAPI());

    await service.queueTransactions();

    const urls = fetchedURLs(fetchMock);
    assert.deepEqual(urls.map((url) => url.pathname).sort(), [
      '/data/v1/accounts/acc-1/transactions',
      '/data/v1/accounts/acc-1/transactions/pending',
      '/data/v1/cards/card-1/transactions',
      '/data/v1/cards/card-1/transactions/pending',
    ]);
    urls.forEach((url) => assert.equal(url.searchParams.get('from'), '2026-06-01T12:00:00.000Z'));
    fetchMock.mock.calls.forEach((call) => {
      assert.equal(authHeader(call.arguments[1]), 'Bearer fake-access-token');
    });
    assert.equal(send.mock.callCount(), 0);

    // last_synced moves on once, to the time every source was synced up to
    assert.equal(update.mock.callCount(), 1);
    const [filter, change] = update.mock.calls[0].arguments as unknown as
      [object, { last_synced: Date }];
    assert.deepEqual(filter, { connection_name: 'test-connection' });
    assert.ok(Date.now() - change.last_synced.getTime() < MINUTE);
    urls.forEach((url) => assert.equal(url.searchParams.get('to'), change.last_synced.toISOString()));
  });

  test('last_synced stays put when any source fails, so it is tried again next time', async () => {
    const { service, send, update } = setup();
    const connection = await fakeConnection();
    mock.method(ConnectionModel, 'find', () => query([connection]));
    const bank = bankAPI({ cleared: { 'acc-1': [{ description: 'Pay', amount: 10 }] } });
    mockFetch((url) => (url.pathname.startsWith('/data/v1/cards/')
      ? json({ error: 'internal' }, 400)
      : bank(url)));

    await assert.rejects(service.queueTransactions(), /internal/);
    // Let the account that is still going finish
    for (let i = 0; i < 50 && send.mock.callCount() === 0; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await flush();
    }
    await flush();

    // The account that worked was still sent, but the sync time did not move
    assert.equal(send.mock.callCount(), 1);
    assert.equal(update.mock.callCount(), 0);
  });

  test('sends new transactions with the current balance of their source', async () => {
    const { service, sent } = setup();
    const connection = await fakeConnection({
      accounts: [fakeAccount({ lunch_money_name: 'Main Account' })],
    });
    mock.method(ConnectionModel, 'find', () => query([connection]));
    const fetchMock = mockFetch(bankAPI({
      cleared: { 'card-1': [{ description: 'Shop', amount: -20 }] },
      balances: { 'card-1': { current: -500, available: -1500 } },
    }));

    await service.queueTransactions();

    const balanceCalls = fetchedURLs(fetchMock).filter((url) => url.pathname.endsWith('/balance'));
    assert.deepEqual(balanceCalls.map((url) => url.pathname), ['/data/v1/cards/card-1/balance']);
    assert.deepEqual(sent().map((record) => record.messages[0]), [{
      key: 'test-connection|Credit Card|card|CREDIT|GBP',
      value: {
        source: source({
          account_id: 'card-1',
          name: 'Credit Card',
          type: 'card',
          sub_type: 'CREDIT',
          balance: 500,
        }),
        transactions: [{ description: 'Shop', amount: -20, status: 'cleared' }],
      },
    }]);
  });

  test('sources are named by their Lunch Money name', async () => {
    const { service, sent } = setup();
    const connection = await fakeConnection({
      accounts: [fakeAccount({ display_name: 'BANK A/C', lunch_money_name: 'Main Account' })],
      cards: [],
    });
    mock.method(ConnectionModel, 'find', () => query([connection]));
    mockFetch(bankAPI({ cleared: { 'acc-1': [{ description: 'Pay', amount: 10 }] } }));

    await service.queueTransactions();

    assert.equal(sent()[0].messages[0].key, 'test-connection|Main Account|account|TRANSACTION|GBP');
  });

  test('sources carry their Lunch Money ID when they have one', async () => {
    const { service, sent } = setup();
    const connection = await fakeConnection({
      accounts: [
        fakeAccount({ lunch_money_id: 'fake-lm-id' }),
        fakeAccount({ account_id: 'acc-2', display_name: 'Savings' }),
      ],
      cards: [],
    });
    mock.method(ConnectionModel, 'find', () => query([connection]));
    mockFetch(bankAPI({
      cleared: {
        'acc-1': [{ description: 'Pay', amount: 10 }],
        'acc-2': [{ description: 'Interest', amount: 1 }],
      },
    }));

    await service.queueTransactions();

    const byAccount = Object.fromEntries(sent().map((record) => [
      record.messages[0].value.source.account_id,
      record.messages[0].value.source,
    ]));
    assert.equal(byAccount['acc-1'].lunch_money_id, 'fake-lm-id');
    assert.equal('lunch_money_id' in byAccount['acc-2'], false);
  });

  test('fails when a connection cannot be synced', async () => {
    const { service } = setup();
    const connection = await fakeConnection();
    mock.method(ConnectionModel, 'find', () => query([connection]));
    mockFetch(() => json({ error: 'invalid_token' }, 401));
    await assert.rejects(service.queueTransactions(), /invalid_token/);
  });

  test('logs how many connections it is syncing', async () => {
    const { service } = setup();
    const one = [await fakeConnection({ accounts: [], cards: [] })];
    const two = [...one, await fakeConnection({ connection_name: 'second', accounts: [], cards: [] })];
    const find = mock.method(ConnectionModel, 'find', () => query(one));
    const info = mock.method(logger, 'info', () => logger);
    const queueing = () => info.mock.calls
      .map((call) => String(call.arguments[0]))
      .filter((line) => line.startsWith('Queueing transactions for '));

    await service.queueTransactions();
    find.mock.mockImplementation(() => query(two));
    await service.queueTransactions();

    assert.deepEqual(queueing().filter((line) => !line.includes(' since ')), [
      'Queueing transactions for 1 connection',
      'Queueing transactions for 2 connections',
    ]);
  });

  test('does nothing without connections', async () => {
    const { service, send } = setup();
    mock.method(ConnectionModel, 'find', () => query([]));
    const fetchMock = mockFetch(bankAPI());
    await service.queueTransactions();
    assert.equal(fetchMock.mock.callCount(), 0);
    assert.equal(send.mock.callCount(), 0);
  });
});

describe('way-back syncs', () => {
  const assertWayBackWindow = (urls: URL[]) => {
    const transactionURLs = urls.filter((url) => url.pathname.includes('/transactions'));
    assert.ok(transactionURLs.length > 0);
    transactionURLs.forEach((url) => {
      const from = Date.parse(url.searchParams.get('from') as string);
      assert.ok(Math.abs(Date.now() - 30 * DAY - from) < MINUTE, `from ${url.searchParams.get('from')}`);
    });
  };

  test('queueTransactionsWayBack refreshes the sources, then syncs 30 days with balances', async () => {
    const { service, sent, update } = setup();
    const connection = await fakeConnection({ cards: [] });
    mock.method(ConnectionModel, 'find', () => query([connection]));
    const findOne = mock.method(ConnectionModel, 'findOne', () => query(connection));
    const fetchMock = mockFetch((url) => {
      if (url.pathname === '/data/v1/accounts') return json({ results: [fakeAccount()] });
      if (url.pathname === '/data/v1/cards') return json({ error: 'not_supported' }, 501);
      return bankAPI({ balances: { 'acc-1': { current: 42 } } })(url);
    });

    await service.queueTransactionsWayBack();

    const paths = fetchedURLs(fetchMock).map((url) => url.pathname);
    assert.deepEqual(paths.slice(0, 2), ['/data/v1/accounts', '/data/v1/cards']);
    assert.ok(paths.includes('/data/v1/accounts/acc-1/balance'));
    assertWayBackWindow(fetchedURLs(fetchMock));

    // Balance is sent even with no transactions
    assert.equal(sent().length, 1);
    assert.equal(sent()[0].messages[0].value.source.balance, 42);
    assert.deepEqual(sent()[0].messages[0].value.transactions, []);

    const [filter, change] = update.mock.calls[0].arguments as unknown as
      [object, { accounts: unknown[], cards: unknown[] }];
    assert.deepEqual(filter, { connection_name: 'test-connection' });
    assert.equal(change.accounts.length, 1);
    assert.deepEqual(change.cards, []);
    assert.deepEqual(findOne.mock.calls[0].arguments, [{ connection_name: 'test-connection' }]);
  });

  test('queueTransactionsWayBack syncs the refreshed lists, read back from the database', async () => {
    const { service, sent } = setup();
    const connection = await fakeConnection({ cards: [] });
    const refreshed = await fakeConnection({
      accounts: [fakeAccount({ account_id: 'acc-2', display_name: 'Savings' })],
      cards: [],
    });
    mock.method(ConnectionModel, 'find', () => query([connection]));
    mock.method(ConnectionModel, 'findOne', () => query(refreshed));
    mockFetch((url) => {
      if (url.pathname === '/data/v1/accounts') {
        return json({ results: [fakeAccount({ account_id: 'acc-2', display_name: 'Savings' })] });
      }
      if (url.pathname === '/data/v1/cards') return json({ results: [] });
      return bankAPI()(url);
    });

    await service.queueTransactionsWayBack();

    assert.deepEqual(sent().map((record) => record.messages[0].value.source.account_id), ['acc-2']);
  });

  test('queueTransactionsWayBack still syncs every connection when one cannot refresh', async () => {
    const { service, sent } = setup();
    const expired = await fakeConnection({
      connection_name: 'expired-connection',
      access_token: { token: await encrypt('expired-token'), expires_in: new Date(Date.now() + DAY) },
      accounts: [fakeAccount({ account_id: 'acc-old' })],
      cards: [],
    });
    const working = await fakeConnection({ cards: [] });
    const connections = [expired, working];
    mock.method(ConnectionModel, 'find', () => query(connections));
    mock.method(ConnectionModel, 'findOne', (filter: { connection_name: string }) => query(
      connections.find((c) => c.connection_name === filter.connection_name),
    ));
    const errors = mock.method(logger, 'error', () => logger);
    mockFetch((url, init) => {
      if (url.pathname === '/data/v1/accounts' || url.pathname === '/data/v1/cards') {
        return authHeader(init) === 'Bearer expired-token'
          ? json({ error: 'access_denied' }, 403)
          : json({ results: url.pathname.endsWith('accounts') ? [fakeAccount()] : [] });
      }
      return bankAPI()(url);
    });

    await service.queueTransactionsWayBack();

    // Both sync, the one that could not refresh with the list it had
    assert.deepEqual(
      sent().map((record) => record.messages[0].value.source.account_id).sort(),
      ['acc-1', 'acc-old'],
    );
    const logged = errors.mock.calls.map((call) => String(call.arguments[0]));
    assert.ok(logged.some((line) => line.includes('expired-connection')));
    assert.ok(logged.some((line) => line.includes('access_denied')));
  });

  test('queueTransactionsForConnectionNameWayBack syncs 30 days for that connection', async () => {
    const { service, sent } = setup();
    const connection = await fakeConnection({ cards: [] });
    const find = mock.method(ConnectionModel, 'find', () => query([connection]));
    const fetchMock = mockFetch(bankAPI({ balances: { 'acc-1': { current: 7 } } }));

    assert.equal(await service.queueTransactionsForConnectionNameWayBack('test-connection'), true);

    assert.deepEqual(find.mock.calls[0].arguments, [{ connection_name: 'test-connection' }]);
    assertWayBackWindow(fetchedURLs(fetchMock));
    assert.equal(sent()[0].messages[0].value.source.balance, 7);
  });

  test('queueTransactionsForConnectionNameWayBack says so for an unknown name', async () => {
    const { service, send } = setup();
    mock.method(ConnectionModel, 'find', () => query([]));
    const fetchMock = mockFetch(bankAPI());
    assert.equal(await service.queueTransactionsForConnectionNameWayBack('unknown'), false);
    assert.equal(fetchMock.mock.callCount(), 0);
    assert.equal(send.mock.callCount(), 0);
  });

  test('way-back syncs say their pending transactions are all of them since the window start', async () => {
    const { service, sent } = setup();
    const connection = await fakeConnection({ cards: [] });
    mock.method(ConnectionModel, 'find', () => query([connection]));
    const fetchMock = mockFetch(bankAPI({ pending: { 'acc-1': [{ description: 'Hold', amount: -5 }] } }));

    await service.queueTransactionsForConnectionNameWayBack('test-connection');

    const { value } = sent()[0].messages[0];
    const from = fetchedURLs(fetchMock)
      .find((url) => url.pathname.endsWith('/pending'))?.searchParams.get('from');
    assert.equal(value.all_pending_since, from);
    assert.deepEqual(value.transactions, [{ description: 'Hold', amount: -5, status: 'pending' }]);
  });

  test('regular syncs do not say their pending transactions are complete', async () => {
    const { service, sent } = setup();
    const connection = await fakeConnection({ cards: [] });
    mock.method(ConnectionModel, 'find', () => query([connection]));
    mockFetch(bankAPI({ pending: { 'acc-1': [{ description: 'Hold', amount: -5 }] } }));

    await service.queueTransactions();

    assert.equal(sent().length, 1);
    assert.equal('all_pending_since' in sent()[0].messages[0].value, false);
  });

  test('queueTransactionsForConnectionWayBack syncs 30 days with balances', async () => {
    const { service, sent } = setup();
    const connection = await fakeConnection();
    const fetchMock = mockFetch(bankAPI());
    await service.queueTransactionsForConnectionWayBack(connection);
    assertWayBackWindow(fetchedURLs(fetchMock));
    assert.equal(sent().length, 2);
  });
});

describe('updateTransactionSources', () => {
  test('saves the fetched accounts and cards, keeping their Lunch Money names', async () => {
    const { internal, update } = setup();
    const savedCard = fakeCard({ lunch_money_name: 'Old Card Name' });
    const connection = await fakeConnection({
      accounts: [],
      cards: [{ ...savedCard, toObject: () => savedCard } as typeof savedCard],
    });
    const fetchMock = mockFetch((url) => {
      if (url.pathname === '/data/v1/accounts') {
        return json({ results: [fakeAccount({ account_id: 'acc-2', display_name: 'Savings' })] });
      }
      return json({ results: [fakeCard({ account_id: 'card-9', display_name: 'New Card Name' })] });
    });

    await internal.updateTransactionSources(connection);

    fetchMock.mock.calls.forEach((call) => {
      assert.equal(authHeader(call.arguments[1]), 'Bearer fake-access-token');
    });
    const [filter, change] = update.mock.calls[0].arguments as unknown as
      [object, Pick<Connection, 'accounts' | 'cards'>];
    assert.deepEqual(filter, { connection_name: 'test-connection' });
    assert.deepEqual(change.accounts.map((a) => [a.account_id, a.lunch_money_name]), [['acc-2', 'Savings']]);
    assert.deepEqual(change.cards.map((c) => [c.account_id, c.lunch_money_name]), [['card-9', 'Old Card Name']]);
  });

  test('saves a Lunch Money ID for each account, keeping the ones already saved', async () => {
    const { internal, update } = setup();
    const savedCard = fakeCard({ lunch_money_id: 'saved-card-id' });
    const connection = await fakeConnection({
      accounts: [],
      cards: [{ ...savedCard, toObject: () => savedCard } as typeof savedCard],
    });
    mockFetch((url) => (url.pathname === '/data/v1/accounts'
      ? json({ results: [fakeAccount({ account_id: 'acc-2' })] })
      : json({ results: [fakeCard({ account_id: 'card-9' })] })));

    await internal.updateTransactionSources(connection);

    const [, change] = update.mock.calls[0].arguments as unknown as
      [object, Pick<Connection, 'accounts' | 'cards'>];
    assert.match(change.accounts[0].lunch_money_id ?? '', /^[0-9a-f-]{36}$/);
    assert.equal(change.cards[0].lunch_money_id, 'saved-card-id');
  });

  test('saves nothing when the accounts cannot be fetched', async () => {
    const { internal, update } = setup();
    mockFetch(() => json({ error: 'invalid_token' }, 401));
    await assert.rejects(internal.updateTransactionSources(await fakeConnection()), /invalid_token/);
    assert.equal(update.mock.callCount(), 0);
  });
});

describe('connections in the database', () => {
  test('getConnections returns every saved connection', async () => {
    const { service } = setup();
    const connections = [await fakeConnection(), await fakeConnection({ connection_name: 'second' })];
    const find = mock.method(ConnectionModel, 'find', () => query(connections));
    assert.equal(await service.getConnections(), connections);
    assert.deepEqual(find.mock.calls[0].arguments, [{}]);
  });

  test('deleteConnection deletes by name', async () => {
    const { service } = setup();
    const deleteOne = mock.method(ConnectionModel, 'deleteOne', () => query({ deletedCount: 1 }));
    await service.deleteConnection('test-connection');
    assert.deepEqual(deleteOne.mock.calls[0].arguments, [{ connection_name: 'test-connection' }]);
  });

  test('deleteConnection fails when the database does', async () => {
    const { service } = setup();
    mock.method(ConnectionModel, 'deleteOne', () => ({
      exec: async () => { throw new Error('db down'); },
    }));
    await assert.rejects(service.deleteConnection('test-connection'), /db down/);
  });
});
