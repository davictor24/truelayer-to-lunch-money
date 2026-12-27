import {
  afterEach, describe, mock, test,
} from 'node:test';
import assert from 'node:assert/strict';
import type { NextFunction, Request, Response } from 'express';
import { fakeConnection } from '../testing/helpers';
import truelayerService from '../services/truelayer';
import {
  auth,
  deleteConnection,
  getConnections,
  queueTransactionsForConnectionNameWayBack,
  queueTransactionsWayBack,
  redirect,
} from './truelayer';

// A stand-in for Express's response that records what the handler did
function fakeResponse() {
  const recorded: {
    status?: number,
    body?: unknown,
    json?: unknown,
    headers: Record<string, string>,
  } = { headers: {} };
  const res = {
    status(code: number) { recorded.status = code; return res; },
    send(body?: unknown) { recorded.body = body; return res; },
    json(body: unknown) { recorded.json = body; return res; },
    set(name: string, value: string) { recorded.headers[name] = value; return res; },
  };
  return { res: res as unknown as Response, recorded };
}

type Handler = (req: Request, res: Response, next: NextFunction) => Promise<void>;

async function call(
  handler: Handler,
  req: { query?: Record<string, unknown>, params?: Record<string, string> },
) {
  const { res, recorded } = fakeResponse();
  const next = mock.fn();
  await handler(
    { query: {}, params: {}, ...req } as unknown as Request,
    res,
    next as unknown as NextFunction,
  );
  return { recorded, next };
}

afterEach(() => mock.restoreAll());

describe('auth', () => {
  const invalidNames: [string, Record<string, unknown>][] = [
    ['missing', { url: 'https://app.example.test' }],
    ['empty', { name: '', url: 'https://app.example.test' }],
    ['repeated', { name: ['a', 'b'], url: 'https://app.example.test' }],
  ];
  invalidNames.forEach(([what, query]) => {
    test(`400 for a ${what} name`, async () => {
      const getAuthURL = mock.method(truelayerService, 'getAuthURL', () => 'unused');
      const { recorded, next } = await call(auth, { query });
      assert.equal(recorded.status, 400);
      assert.equal(recorded.body, 'Invalid connection name');
      assert.equal(getAuthURL.mock.callCount(), 0);
      assert.equal(next.mock.callCount(), 0);
    });
  });

  test('400 for a missing or repeated URL', async () => {
    const getAuthURL = mock.method(truelayerService, 'getAuthURL', () => 'unused');
    const missing = await call(auth, { query: { name: 'test-connection' } });
    assert.equal(missing.recorded.status, 400);
    assert.equal(missing.recorded.body, 'Invalid URL parameter');
    const repeated = await call(auth, { query: { name: 'test-connection', url: ['a', 'b'] } });
    assert.equal(repeated.recorded.status, 400);
    assert.equal(getAuthURL.mock.callCount(), 0);
  });

  ['', 'b', '/done', 'app.example.test/done', 'data:text/html,hi', 'ftp://app.example.test/']
    .forEach((url) => {
      test(`400 for a URL that is not an absolute web address: "${url}"`, async () => {
        const getAuthURL = mock.method(truelayerService, 'getAuthURL', () => 'unused');
        const { recorded, next } = await call(auth, { query: { name: 'test-connection', url } });
        assert.equal(recorded.status, 400);
        assert.equal(recorded.body, 'Invalid URL parameter');
        assert.equal(getAuthURL.mock.callCount(), 0);
        assert.equal(next.mock.callCount(), 0);
      });
    });

  test('accepts an http URL', async () => {
    mock.method(truelayerService, 'getAuthURL', () => 'https://auth.example.test/?x=1');
    const { recorded } = await call(auth, {
      query: { name: 'test-connection', url: 'http://localhost:3000/' },
    });
    assert.deepEqual(recorded.json, { authURL: 'https://auth.example.test/?x=1' });
  });

  test('returns the auth URL for the name and URL', async () => {
    const getAuthURL = mock.method(truelayerService, 'getAuthURL', () => 'https://auth.example.test/?x=1');
    const { recorded, next } = await call(auth, {
      query: { name: 'test-connection', url: 'https://app.example.test/done' },
    });
    assert.deepEqual(recorded.json, { authURL: 'https://auth.example.test/?x=1' });
    assert.equal(recorded.status, undefined);
    assert.deepEqual(getAuthURL.mock.calls[0].arguments, ['test-connection', 'https://app.example.test/done']);
    assert.equal(next.mock.callCount(), 0);
  });

  test('passes a configuration error to next', async () => {
    const error = new Error('TRUELAYER_CLIENT_ID environment variable not specified');
    mock.method(truelayerService, 'getAuthURL', () => { throw error; });
    const { recorded, next } = await call(auth, {
      query: { name: 'a', url: 'https://app.example.test/done' },
    });
    assert.deepEqual(next.mock.calls[0].arguments, [error]);
    assert.equal(recorded.json, undefined);
  });
});

describe('redirect', () => {
  test('400 for a missing code', async () => {
    const { recorded } = await call(redirect, { query: { state: 'fake-state' } });
    assert.equal(recorded.status, 400);
    assert.equal(recorded.body, 'Invalid code parameter');
  });

  test('400 for a missing state', async () => {
    const { recorded } = await call(redirect, { query: { code: 'fake-code' } });
    assert.equal(recorded.status, 400);
    assert.equal(recorded.body, 'Invalid state parameter');
  });

  test('creates the connection and sends the user back to where they came from', async () => {
    const decodeState = mock.method(
      truelayerService,
      'decodeState',
      () => ({ name: 'test-connection', url: 'https://app.example.test/done' }),
    );
    const create = mock.method(truelayerService, 'createConnection', async () => fakeConnection());

    const { recorded, next } = await call(redirect, {
      query: { code: 'fake-code', state: 'fake-state' },
    });

    assert.deepEqual(decodeState.mock.calls[0].arguments, ['fake-state']);
    assert.deepEqual(create.mock.calls[0].arguments, ['test-connection', 'fake-code']);
    // A temporary redirect, so browsers do not cache it
    assert.equal(recorded.status, 302);
    assert.equal(recorded.headers.Location, 'https://app.example.test/done');
    assert.equal(next.mock.callCount(), 0);
  });

  test('passes a bad state to next without creating a connection', async () => {
    const error = new Error('invalid signature');
    mock.method(truelayerService, 'decodeState', () => { throw error; });
    const create = mock.method(truelayerService, 'createConnection', async () => fakeConnection());

    const { recorded, next } = await call(redirect, { query: { code: 'c', state: 's' } });

    assert.deepEqual(next.mock.calls[0].arguments, [error]);
    assert.equal(create.mock.callCount(), 0);
    assert.equal(recorded.status, undefined);
  });

  test('passes a failed connection to next without redirecting', async () => {
    const error = new Error('An error occurred when fetching tokens');
    mock.method(truelayerService, 'decodeState', () => ({ name: 'a', url: 'b' }));
    mock.method(truelayerService, 'createConnection', async () => { throw error; });

    const { recorded, next } = await call(redirect, { query: { code: 'c', state: 's' } });

    assert.deepEqual(next.mock.calls[0].arguments, [error]);
    assert.deepEqual(recorded.headers, {});
  });
});

describe('getConnections', () => {
  test('lists each connection with its sync times and provider', async () => {
    const connection = await fakeConnection({
      last_synced: new Date('2026-06-01T12:00:00Z'),
    });
    connection.refresh_token.expires_in = new Date('2026-08-30T12:00:00Z');
    mock.method(truelayerService, 'getConnections', async () => [connection]);

    const { recorded, next } = await call(getConnections, {});

    assert.deepEqual(recorded.json, [{
      name: 'test-connection',
      last_synced: Date.parse('2026-06-01T12:00:00Z'),
      expires_at: Date.parse('2026-08-30T12:00:00Z'),
      provider: { name: 'Fake Bank', logo_url: 'https://example.test/logo.svg' },
    }]);
    // Tokens are never sent
    assert.ok(!JSON.stringify(recorded.json).includes('token'));
    assert.equal(next.mock.callCount(), 0);
  });

  test('passes a database error to next', async () => {
    const error = new Error('db down');
    mock.method(truelayerService, 'getConnections', async () => { throw error; });
    const { recorded, next } = await call(getConnections, {});
    assert.deepEqual(next.mock.calls[0].arguments, [error]);
    assert.equal(recorded.json, undefined);
  });
});

describe('deleteConnection', () => {
  test('deletes the named connection and answers 204', async () => {
    const del = mock.method(truelayerService, 'deleteConnection', async () => {});
    const { recorded } = await call(deleteConnection, { params: { name: 'test-connection' } });
    assert.deepEqual(del.mock.calls[0].arguments, ['test-connection']);
    assert.equal(recorded.status, 204);
  });

  test('passes an error to next', async () => {
    const error = new Error('db down');
    mock.method(truelayerService, 'deleteConnection', async () => { throw error; });
    const { recorded, next } = await call(deleteConnection, { params: { name: 'x' } });
    assert.deepEqual(next.mock.calls[0].arguments, [error]);
    assert.equal(recorded.status, undefined);
  });
});

describe('queueTransactionsForConnectionNameWayBack', () => {
  test('syncs the named connection and answers 204', async () => {
    const queue = mock.method(
      truelayerService,
      'queueTransactionsForConnectionNameWayBack',
      async () => true,
    );
    const { recorded } = await call(
      queueTransactionsForConnectionNameWayBack,
      { params: { name: 'test-connection' } },
    );
    assert.deepEqual(queue.mock.calls[0].arguments, ['test-connection']);
    assert.equal(recorded.status, 204);
  });

  test('404 for a connection that does not exist', async () => {
    mock.method(
      truelayerService,
      'queueTransactionsForConnectionNameWayBack',
      async () => false,
    );
    const { recorded, next } = await call(
      queueTransactionsForConnectionNameWayBack,
      { params: { name: 'unknown' } },
    );
    assert.equal(recorded.status, 404);
    assert.equal(recorded.body, 'Connection not found');
    assert.equal(next.mock.callCount(), 0);
  });

  test('passes an error to next', async () => {
    const error = new Error('Cannot get access token for test-connection');
    mock.method(
      truelayerService,
      'queueTransactionsForConnectionNameWayBack',
      async () => { throw error; },
    );
    const { recorded, next } = await call(
      queueTransactionsForConnectionNameWayBack,
      { params: { name: 'test-connection' } },
    );
    assert.deepEqual(next.mock.calls[0].arguments, [error]);
    assert.equal(recorded.status, undefined);
  });
});

describe('queueTransactionsWayBack', () => {
  test('syncs every connection and answers 204', async () => {
    const queue = mock.method(truelayerService, 'queueTransactionsWayBack', async () => {});
    const { recorded } = await call(queueTransactionsWayBack, {});
    assert.equal(queue.mock.callCount(), 1);
    assert.equal(recorded.status, 204);
  });

  test('passes an error to next', async () => {
    const error = new Error('broker down');
    mock.method(truelayerService, 'queueTransactionsWayBack', async () => { throw error; });
    const { recorded, next } = await call(queueTransactionsWayBack, {});
    assert.deepEqual(next.mock.calls[0].arguments, [error]);
    assert.equal(recorded.status, undefined);
  });
});
