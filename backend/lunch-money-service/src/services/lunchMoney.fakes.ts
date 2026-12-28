// Shared fakes for the Lunch Money service tests. Nothing here talks to a real
// network or Kafka: kafkajs consumers and global fetch are replaced with node:test mocks.
import { mock } from 'node:test';
import { Kafka } from 'kafkajs';
import type { Consumer, EachMessagePayload } from 'kafkajs';
import config from '../config';
import logger from '../utils/logger';
import { LunchMoneyService } from './lunchMoney';

export const API_ORIGIN = 'https://lunchmoney.invalid';
export const ACCESS_TOKEN = 'fake-token-for-tests';
export const TOPIC = 'fake-transactions-topic';

config.lunchMoney.apiOrigin = API_ORIGIN;
config.lunchMoney.accessToken = ACCESS_TOKEN;
config.kafka.topics.transactions = TOPIC;
logger.silent = true;

// Node 21 exposes fetch as a lazy getter, which mock.method refuses to mock.
// Make it a plain property so mock.method(globalThis, 'fetch', ...) works on every version.
Object.defineProperty(globalThis, 'fetch', {
  value: globalThis.fetch,
  writable: true,
  configurable: true,
  enumerable: true,
});

export interface Source {
  account_id: string;
  name: string;
  connection_name: string;
  type: string;
  sub_type: string;
  provider: string;
  balance?: number;
  currency: string;
  lunch_money_id?: string;
}

export interface Txn {
  timestamp: string;
  description: string;
  amount: number;
  currency: string;
  status: 'cleared' | 'pending';
  transaction_type: string;
  transaction_category: string;
  transaction_classification: string[];
  normalised_provider_transaction_id?: string;
  merchant_name?: string;
}

export interface Message {
  source: Source;
  transactions: Txn[];
  all_pending_since?: string;
}

// A transaction as the fake v2 API lists it
export interface Row {
  id: number;
  manual_account_id: number;
  date: string;
  external_id: string | null;
  is_split_parent?: boolean;
  split_parent_id?: number | null;
  is_group_parent?: boolean;
  group_parent_id?: number | null;
}

export interface Asset {
  type: string;
  subtype: string;
  name: string;
  display_name?: string;
  balance?: string;
  currency: string;
  institution_name: string;
  external_id?: string | null;
}

export interface LMTxn {
  date: string;
  amount: number | string;
  category_id?: number;
  payee: string;
  currency: string;
  manual_account_id: number;
  status: 'reviewed' | 'unreviewed';
  external_id?: string;
}

export interface LMTxns {
  transactions: LMTxn[];
  apply_rules: boolean;
  skip_duplicates: boolean;
  skip_balance_update: boolean;
}

export interface Target {
  id: number;
  key: string;
  isCash: boolean;
  pendingCategoryID?: number;
}

// The private surface of LunchMoneyService, so tests can call it without `any`.
export interface Internals {
  start(): Promise<void>;
  isHealthy(): boolean;
  processTransactions(transactions: Message): Promise<void>;
  transformTransactionSource(source: Source): Asset;
  transformTransactions(transactions: Message, target: Target): LMTxns[];
  transformTransaction(transaction: Txn, target: Target): LMTxn;
  shouldSkipDuplicates(transaction: LMTxn, target: Target): boolean;
  getPendingCategoryID(): Promise<number>;
  getAssets(): Promise<(Asset & { id: number })[]>;
  findAsset(asset: Asset, assetKey: string): Promise<(Asset & { id: number }) | undefined>;
  createAsset(asset: Asset): Promise<number>;
  updateAssetBalance(assetID: number, balance: string, assetKey: string): Promise<void>;
  insertTransactions(transactions: LMTxns): Promise<void>;
  listTransactions(target: Target): Promise<Row[]>;
  deleteTransactions(ids: number[]): Promise<void>;
  getKeyForAsset(asset: Asset): string;
  fetchJson(url: string, options: RequestInit, what: string): Promise<unknown>;
}

type Handler = (payload: unknown) => void;

export interface FakeConsumer {
  events: { GROUP_JOIN: string; DISCONNECT: string; STOP: string; CRASH: string };
  handlers: Map<string, Handler>;
  on: ReturnType<typeof mock.fn>;
  connect: ReturnType<typeof mock.fn>;
  subscribe: ReturnType<typeof mock.fn>;
  run: ReturnType<typeof mock.fn>;
  eachMessage?: (payload: EachMessagePayload) => Promise<void>;
}

export const createFakeConsumer = (): FakeConsumer => {
  const consumer: FakeConsumer = {
    events: {
      GROUP_JOIN: 'consumer.group_join',
      DISCONNECT: 'consumer.disconnect',
      STOP: 'consumer.stop',
      CRASH: 'consumer.crash',
    },
    handlers: new Map(),
    on: mock.fn((event: string, handler: Handler) => {
      consumer.handlers.set(event, handler);
      return () => {};
    }),
    connect: mock.fn(async () => {}),
    subscribe: mock.fn(async () => {}),
    run: mock.fn(async (options: { eachMessage: FakeConsumer['eachMessage'] }) => {
      consumer.eachMessage = options.eachMessage;
    }),
  };
  return consumer;
};

// Fakes only setTimeout. @types/node 20 only types the old array argument, but Node 21.2+
// reads an array as "fake every timer API" (setImmediate and Date too), so pass { apis }.
export const fakeSetTimeout = () => {
  (mock.timers as unknown as { enable(options: { apis: string[] }): void })
    .enable({ apis: ['setTimeout'] });
};

// Builds a fresh service whose kafkajs consumer is a fake. The mock on
// Kafka.prototype.consumer is restored straight away; the service keeps the fake.
export const createService = () => {
  const consumer = createFakeConsumer();
  const factory = mock.method(
    Kafka.prototype,
    'consumer',
    () => consumer as unknown as Consumer,
  );
  const service = new LunchMoneyService();
  const consumerArgs = factory.mock.calls[0]?.arguments;
  factory.mock.restore();
  return {
    service,
    internals: service as unknown as Internals,
    consumer,
    consumerArgs,
  };
};

export const jsonResponse = (
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
});

export const textResponse = (
  body: string,
  status: number,
  headers: Record<string, string> = {},
): Response => new Response(body, { status, headers: { 'content-type': 'text/html', ...headers } });

export interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string>;
  body?: unknown;
}

type Override = (call: Call) => Response | Promise<Response> | undefined;

// An in-memory stand-in for the parts of the Lunch Money v2 API the service uses.
export class FakeLunchMoney {
  categories: { id: number; name: string }[] = [];

  assets: (Asset & { id: number })[] = [];

  nextCategoryID = 900;

  nextAssetID = 500;

  insertResponse: unknown = { transactions: [{ id: 1 }], skipped_duplicates: [] };

  rows: Row[] = [];

  calls: Call[] = [];

  overrides: Override[] = [];

  fetchMock = mock.method(globalThis, 'fetch', (input: string | URL | Request, init?: RequestInit) => (
    this.handle(String(input), init ?? {})
  ));

  callsTo(method: string, path: string): Call[] {
    return this.calls.filter((c) => c.method === method && c.path === path);
  }

  restore() {
    this.fetchMock.mock.restore();
  }

  private async handle(url: string, init: RequestInit): Promise<Response> {
    const parsed = new URL(url);
    if (parsed.origin !== API_ORIGIN) {
      throw new Error(`Unexpected origin ${parsed.origin}`);
    }
    const call: Call = {
      method: init.method ?? 'GET',
      path: parsed.pathname,
      query: parsed.searchParams,
      headers: { ...(init.headers as Record<string, string>) },
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    this.calls.push(call);

    for (let i = 0; i < this.overrides.length; i += 1) {
      const response = this.overrides[i](call);
      if (response) {
        return response;
      }
    }

    const route = `${call.method} ${call.path}`;
    if (route === 'GET /v2/categories') {
      return jsonResponse({ categories: this.categories });
    }
    if (route === 'POST /v2/categories') {
      const id = this.nextCategoryID;
      this.nextCategoryID += 1;
      this.categories.push({ id, name: (call.body as { name: string }).name });
      return jsonResponse({ id, name: (call.body as { name: string }).name }, 201);
    }
    if (route === 'GET /v2/manual_accounts') {
      return jsonResponse({ manual_accounts: this.assets });
    }
    if (route === 'POST /v2/manual_accounts') {
      const id = this.nextAssetID;
      this.nextAssetID += 1;
      this.assets.push({ ...(call.body as Asset), id });
      return jsonResponse({ ...(call.body as Asset), id }, 201);
    }
    const assetMatch = /^\/v2\/manual_accounts\/(\d+)$/.exec(call.path);
    if (call.method === 'PUT' && assetMatch) {
      const id = Number(assetMatch[1]);
      return jsonResponse({ id, ...(call.body as object) });
    }
    if (route === 'POST /v2/transactions') {
      return jsonResponse(this.insertResponse, 201);
    }
    if (route === 'GET /v2/transactions') {
      const account = Number(call.query.get('manual_account_id'));
      const limit = Number(call.query.get('limit') ?? 1000);
      const offset = Number(call.query.get('offset') ?? 0);
      const matching = this.rows.filter((row) => row.manual_account_id === account);
      return jsonResponse({
        transactions: matching.slice(offset, offset + limit),
        has_more: offset + limit < matching.length,
      });
    }
    if (route === 'DELETE /v2/transactions') {
      const { ids } = call.body as { ids: number[] };
      const missing = ids.find((id) => !this.rows.some((row) => row.id === id));
      if (missing !== undefined) {
        return jsonResponse({ message: 'Not Found', errors: [{ errMsg: `No transaction ${missing}` }] }, 404);
      }
      this.rows = this.rows.filter((row) => !ids.includes(row.id));
      return new Response(null, { status: 204 });
    }
    return jsonResponse({ error: 'not found' }, 404);
  }
}

export const source = (overrides: Partial<Source> = {}): Source => ({
  account_id: 'fake-account-1',
  name: 'Everyday Account',
  connection_name: 'Test Bank',
  type: 'ACCOUNT',
  sub_type: 'TRANSACTION',
  provider: 'Test Provider',
  currency: 'GBP',
  ...overrides,
});

export const txn = (overrides: Partial<Txn> = {}): Txn => ({
  timestamp: '2024-05-10T12:00:00Z',
  description: 'COFFEE SHOP',
  amount: -3.5,
  currency: 'GBP',
  status: 'cleared',
  transaction_type: 'DEBIT',
  transaction_category: 'PURCHASE',
  transaction_classification: [],
  normalised_provider_transaction_id: 'fake-txn-1',
  ...overrides,
});

// Key of the asset that source() maps to.
export const DEFAULT_KEY = 'Test Bank|Everyday Account|cash|checking|gbp';

export const lmAsset = (id: number, overrides: Partial<Asset> = {}): Asset & { id: number } => ({
  id,
  type: 'cash',
  subtype: 'checking',
  name: 'Everyday Account',
  display_name: 'Everyday Account',
  balance: '10.0000',
  currency: 'gbp',
  institution_name: 'Test Bank',
  ...overrides,
});

// The account a message for source() goes to, with the Pending category at 42
export const target = (id = 7, isCash = true): Target => ({
  id, key: DEFAULT_KEY, isCash, pendingCategoryID: 42,
});
