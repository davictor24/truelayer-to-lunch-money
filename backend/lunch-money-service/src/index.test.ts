import {
  afterEach, beforeEach, describe, mock, test,
} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import config from './config';
import logger from './utils/logger';
import lunchMoneyService from './services/lunchMoney';

logger.silent = true;

let servers: http.Server[] = [];
let listenPorts: unknown[] = [];

const flush = () => new Promise((resolve) => { setImmediate(resolve); });

// index.ts starts everything on import, so load it fresh with start() and listen() mocked.
// listen() is redirected to a random port on loopback so routes can be called for real.
const loadIndex = async (): Promise<string> => {
  let ready!: () => void;
  const listening = new Promise<void>((resolve) => { ready = resolve; });
  mock.method(express.application, 'listen', function listen(
    this: http.RequestListener,
    port: unknown,
    callback: () => void,
  ) {
    listenPorts.push(port);
    const server = http.createServer(this);
    servers.push(server);
    return server.listen(0, '127.0.0.1', () => { callback(); ready(); });
  });
  delete require.cache[require.resolve('./index')];
  // eslint-disable-next-line global-require
  require('./index');
  await listening;
  const { port } = servers[servers.length - 1].address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
};

let start: ReturnType<typeof mock.method>;
let exit: ReturnType<typeof mock.method>;

beforeEach(() => {
  start = mock.method(lunchMoneyService, 'start', async () => {});
  exit = mock.method(process, 'exit', () => undefined as never);
});

afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise((resolve) => { s.close(resolve); })));
  servers = [];
  listenPorts = [];
  mock.restoreAll();
});

describe('index', () => {
  test('starts the service and listens on the configured port', async () => {
    const info = mock.method(logger, 'info', () => logger);
    await loadIndex();
    assert.equal(start.mock.callCount(), 1);
    assert.deepEqual(listenPorts, [config.port]);
    assert.ok(info.mock.calls.some((c) => String(c.arguments[0]) === `Server started at port ${config.port}`));
    assert.equal(exit.mock.callCount(), 0);
  });

  test('GET / answers OK', async () => {
    const origin = await loadIndex();
    const response = await fetch(`${origin}/`);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'OK');
  });

  test('GET /healthz is 200 when the consumer is healthy', async () => {
    mock.method(lunchMoneyService, 'isHealthy', () => true);
    const origin = await loadIndex();
    assert.equal((await fetch(`${origin}/healthz`)).status, 200);
  });

  test('GET /healthz is 503 when the consumer is not healthy', async () => {
    mock.method(lunchMoneyService, 'isHealthy', () => false);
    const origin = await loadIndex();
    assert.equal((await fetch(`${origin}/healthz`)).status, 503);
  });

  test('GET /healthz follows the consumer state on every call', async () => {
    let healthy = false;
    mock.method(lunchMoneyService, 'isHealthy', () => healthy);
    const origin = await loadIndex();
    assert.equal((await fetch(`${origin}/healthz`)).status, 503);
    healthy = true;
    assert.equal((await fetch(`${origin}/healthz`)).status, 200);
  });

  test('exits with 1 and logs the stack when start fails', async () => {
    const error = mock.method(logger, 'error', () => logger);
    start.mock.mockImplementation(async () => { throw new Error('categories unavailable'); });
    await loadIndex();
    await flush();
    assert.deepEqual(exit.mock.calls.map((c) => c.arguments), [[1]]);
    assert.match(String(error.mock.calls[0].arguments[0]), /^Failed to start: Error: categories unavailable\n\s+at /);
  });

  test('a non-Error start failure is logged as a string', async () => {
    const error = mock.method(logger, 'error', () => logger);
    // eslint-disable-next-line prefer-promise-reject-errors
    start.mock.mockImplementation(() => Promise.reject('no token'));
    await loadIndex();
    await flush();
    assert.equal(error.mock.calls[0].arguments[0], 'Failed to start: no token');
    assert.equal(exit.mock.callCount(), 1);
  });
});
