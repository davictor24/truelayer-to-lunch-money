import './env';
import { mock } from 'node:test';
import logger from '../utils/logger';
import { encrypt } from '../utils/encryption';
import type { Connection } from '../schemas/connection';
import type { Account } from '../schemas/account';
import type { Card } from '../schemas/card';

logger.silent = true;

export const MINUTE = 60 * 1000;
export const DAY = 24 * 60 * MINUTE;

export const json = (body: unknown, status = 200): Response => new Response(
  JSON.stringify(body),
  { status, headers: { 'content-type': 'application/json' } },
);

export const text = (body: string, status: number): Response => new Response(
  body,
  { status, headers: { 'content-type': 'text/html' } },
);

export type FetchHandler = (url: URL, init?: RequestInit) => Response | Promise<Response>;

// Node 21 exposes fetch as a lazy getter, which mock.method refuses to mock.
// Make it a plain property so mock.method(globalThis, 'fetch', ...) works on every version.
Object.defineProperty(globalThis, 'fetch', {
  value: globalThis.fetch,
  writable: true,
  configurable: true,
  enumerable: true,
});

// Replaces the global fetch. Each call gets the parsed URL and the request options.
export function mockFetch(handler: FetchHandler) {
  return mock.method(
    globalThis,
    'fetch',
    async (input: string, init?: RequestInit) => handler(new URL(input), init),
  );
}

export function fetchedURLs(fetchMock: ReturnType<typeof mockFetch>): URL[] {
  return fetchMock.mock.calls.map((call) => new URL(call.arguments[0] as string));
}

// What a mongoose query returns, for mocking model methods
export const query = <T>(value: T) => ({ exec: async () => value });

// Lets pending promise callbacks run
export const flush = () => new Promise((resolve) => { setImmediate(resolve); });

export const fakeAccount = (overrides: Partial<Account> = {}): Account => ({
  account_id: 'acc-1',
  account_type: 'TRANSACTION',
  account_number: { sort_code: '000000', number: '00000001', swift_bic: 'FAKEGB00' },
  currency: 'GBP',
  display_name: 'Current Account',
  update_timestamp: new Date('2026-01-01T00:00:00Z'),
  ...overrides,
});

export const fakeCard = (overrides: Partial<Card> = {}): Card => ({
  account_id: 'card-1',
  card_network: 'VISA',
  card_type: 'CREDIT',
  currency: 'GBP',
  display_name: 'Credit Card',
  partial_card_number: '0000',
  update_timestamp: new Date('2026-01-01T00:00:00Z'),
  ...overrides,
});

export const fakeMetadata = () => ({
  client_id: 'fake-client-id',
  credentials_id: 'fake-credentials-id',
  consent_status: 'Authorised',
  provider: {
    display_name: 'Fake Bank',
    logo_uri: 'https://example.test/logo.svg',
    provider_id: 'fake-bank',
  },
  privacy_policy: 'Feb2021',
});

export async function fakeConnection(overrides: Partial<Connection> = {}): Promise<Connection> {
  return {
    connection_name: 'test-connection',
    full_name: 'Test User',
    access_token: {
      token: await encrypt('fake-access-token'),
      expires_in: new Date(Date.now() + 60 * MINUTE),
    },
    refresh_token: {
      token: await encrypt('fake-refresh-token'),
      expires_in: new Date(Date.now() + 60 * DAY),
    },
    metadata: fakeMetadata(),
    accounts: [fakeAccount()],
    cards: [fakeCard()],
    last_synced: new Date('2026-06-01T12:00:00Z'),
    ...overrides,
  };
}
