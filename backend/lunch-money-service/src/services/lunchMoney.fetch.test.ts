import {
  afterEach, beforeEach, describe, mock, test,
} from 'node:test';
import assert from 'node:assert/strict';
import logger from '../utils/logger';
import {
  API_ORIGIN, createService, fakeSetTimeout, jsonResponse, textResponse,
} from './lunchMoney.fakes';

const URL_UNDER_TEST = `${API_ORIGIN}/v2/manual_accounts`;
const OPTIONS: RequestInit = { method: 'GET', headers: { Authorization: 'Bearer fake' } };

const { internals: service } = createService();

const flush = () => new Promise((resolve) => { setImmediate(resolve); });

// Runs a promise to completion, firing every fake timer it schedules along the way.
const settle = async <T>(promise: Promise<T>): Promise<T> => {
  let done = false;
  promise.then(() => { done = true; }, () => { done = true; });
  while (!done) {
    // eslint-disable-next-line no-await-in-loop
    await flush();
    mock.timers.runAll();
  }
  return promise;
};

type Step = Response | Error;

// Each fetch call takes the next step; a step that is an Error makes fetch reject.
const fetchSequence = (steps: Step[]) => mock.method(globalThis, 'fetch', async () => {
  const step = steps.shift();
  if (!step) {
    throw new Error('fetch called more often than expected');
  }
  if (step instanceof Error) {
    throw step;
  }
  return step;
});

const retryDelays = (warn: ReturnType<typeof mock.method>) => warn.mock.calls.map((c) => {
  const match = /Retrying in (\S+)ms/.exec(String(c.arguments[0]));
  return match ? Number(match[1]) : undefined;
});

let warn: ReturnType<typeof mock.method>;

beforeEach(() => {
  fakeSetTimeout();
  warn = mock.method(logger, 'warn', () => logger);
});

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

describe('fetchJson success', () => {
  test('returns parsed JSON and passes url and options through', async () => {
    const fetchMock = fetchSequence([jsonResponse({ assets: [] })]);
    const body = await service.fetchJson(URL_UNDER_TEST, OPTIONS, 'fetching assets');
    assert.deepEqual(body, { assets: [] });
    assert.equal(fetchMock.mock.callCount(), 1);
    assert.equal(fetchMock.mock.calls[0].arguments[0], URL_UNDER_TEST);
    assert.equal(fetchMock.mock.calls[0].arguments[1], OPTIONS);
    assert.equal(warn.mock.callCount(), 0);
  });

  test('accepts any 2xx status', async () => {
    fetchSequence([jsonResponse({ ok: true }, 201)]);
    assert.deepEqual(await service.fetchJson(URL_UNDER_TEST, OPTIONS, 'x'), { ok: true });
  });

  test('an empty JSON body gives an empty object', async () => {
    fetchSequence([new Response('', { status: 200, headers: { 'content-type': 'application/json' } })]);
    assert.deepEqual(await service.fetchJson(URL_UNDER_TEST, OPTIONS, 'x'), {});
  });

  test('a 204 with no body and no content type is a success, not retried', async () => {
    const fetchMock = fetchSequence([new Response(null, { status: 204 })]);
    assert.deepEqual(await service.fetchJson(URL_UNDER_TEST, OPTIONS, 'x'), {});
    assert.equal(fetchMock.mock.callCount(), 1);
    assert.equal(warn.mock.callCount(), 0);
  });

  test('a 200 with an empty text/html body is a success, not retried', async () => {
    const fetchMock = fetchSequence([textResponse('', 200)]);
    assert.deepEqual(await service.fetchJson(URL_UNDER_TEST, OPTIONS, 'x'), {});
    assert.equal(fetchMock.mock.callCount(), 1);
    assert.equal(warn.mock.callCount(), 0);
  });
});

describe('fetchJson retries', () => {
  test('retries a 429 and then succeeds', async () => {
    const fetchMock = fetchSequence([
      textResponse('Too many requests', 429),
      jsonResponse({ ok: 1 }),
    ]);
    assert.deepEqual(await settle(service.fetchJson(URL_UNDER_TEST, OPTIONS, 'x')), { ok: 1 });
    assert.equal(fetchMock.mock.callCount(), 2);
    assert.match(String(warn.mock.calls[0].arguments[0]), /rate limited/);
  });

  test('a 429 waits until X-Ratelimit-Reset plus 100ms', async () => {
    mock.method(Date, 'now', () => 1_700_000_000_000);
    fetchSequence([
      textResponse('', 429, { 'X-Ratelimit-Reset': '1700000005' }),
      jsonResponse({ ok: 1 }),
    ]);
    await settle(service.fetchJson(URL_UNDER_TEST, OPTIONS, 'x'));
    assert.deepEqual(retryDelays(warn), [5100]);
  });

  test('a 429 whose reset time has passed waits 100ms', async () => {
    mock.method(Date, 'now', () => 1_700_000_010_000);
    fetchSequence([
      textResponse('', 429, { 'X-Ratelimit-Reset': '1700000005' }),
      jsonResponse({ ok: 1 }),
    ]);
    await settle(service.fetchJson(URL_UNDER_TEST, OPTIONS, 'x'));
    assert.deepEqual(retryDelays(warn), [100]);
  });

  ['soon', 'NaN', '9'.repeat(400)].forEach((reset) => {
    test(`a 429 with an unusable reset header "${reset.slice(0, 10)}" uses exponential backoff`, async () => {
      fetchSequence([
        textResponse('', 429, { 'X-Ratelimit-Reset': reset }),
        textResponse('', 429, { 'X-Ratelimit-Reset': reset }),
        jsonResponse({ ok: 1 }),
      ]);
      await settle(service.fetchJson(URL_UNDER_TEST, OPTIONS, 'x'));
      assert.deepEqual(retryDelays(warn), [1000, 2000]);
    });
  });

  test('a 429 without a reset header uses exponential backoff', async () => {
    fetchSequence([textResponse('', 429), textResponse('', 429), jsonResponse({ ok: 1 })]);
    await settle(service.fetchJson(URL_UNDER_TEST, OPTIONS, 'x'));
    assert.deepEqual(retryDelays(warn), [1000, 2000]);
  });

  [500, 502, 503, 504].forEach((status) => {
    test(`retries a ${status} and then succeeds`, async () => {
      const fetchMock = fetchSequence([textResponse('oops', status), jsonResponse({ ok: 1 })]);
      assert.deepEqual(await settle(service.fetchJson(URL_UNDER_TEST, OPTIONS, 'x')), { ok: 1 });
      assert.equal(fetchMock.mock.callCount(), 2);
      assert.match(String(warn.mock.calls[0].arguments[0]), new RegExp(`upstream ${status}: oops`));
    });
  });

  test('an HTML error page is retried and logged as a short single line', async () => {
    const page = `<!DOCTYPE html>\n<html>\n  <head><title>Application Error</title></head>\n${'x'.repeat(500)}</html>`;
    fetchSequence([textResponse(page, 503), jsonResponse({ ok: 1 })]);
    await settle(service.fetchJson(URL_UNDER_TEST, OPTIONS, 'x'));
    const message = String(warn.mock.calls[0].arguments[0]);
    assert.match(message, /upstream 503: <!DOCTYPE html> <html> <head><title>Application Error/);
    assert.doesNotMatch(message, /\n/);
    assert.ok(!message.includes('x'.repeat(201)));
  });

  test('a 200 HTML page is retried instead of parsed', async () => {
    fetchSequence([textResponse('<html>proxy</html>', 200), jsonResponse({ ok: 1 })]);
    assert.deepEqual(await settle(service.fetchJson(URL_UNDER_TEST, OPTIONS, 'x')), { ok: 1 });
    assert.match(String(warn.mock.calls[0].arguments[0]), /non-JSON response: <html>proxy<\/html>/);
  });

  test('a 200 without a content type is retried', async () => {
    const noType = new Response('{"ok":1}', { status: 200 });
    noType.headers.delete('content-type');
    fetchSequence([noType, jsonResponse({ ok: 2 })]);
    assert.deepEqual(await settle(service.fetchJson(URL_UNDER_TEST, OPTIONS, 'x')), { ok: 2 });
  });

  test('unparseable JSON is retried', async () => {
    fetchSequence([
      new Response('{"broken', { status: 200, headers: { 'content-type': 'application/json' } }),
      jsonResponse({ ok: 1 }),
    ]);
    assert.deepEqual(await settle(service.fetchJson(URL_UNDER_TEST, OPTIONS, 'x')), { ok: 1 });
    assert.match(String(warn.mock.calls[0].arguments[0]), /unparseable JSON: \{"broken/);
  });

  test('network errors are retried', async () => {
    const fetchMock = fetchSequence([
      new TypeError('fetch failed'),
      new Error('ECONNRESET'),
      jsonResponse({ ok: 1 }),
    ]);
    assert.deepEqual(await settle(service.fetchJson(URL_UNDER_TEST, OPTIONS, 'x')), { ok: 1 });
    assert.equal(fetchMock.mock.callCount(), 3);
    assert.match(String(warn.mock.calls[0].arguments[0]), /network error: fetch failed/);
    assert.match(String(warn.mock.calls[1].arguments[0]), /network error: ECONNRESET/);
  });

  test('a non-Error rejection is retried too', async () => {
    mock.method(globalThis, 'fetch', async () => {
      if (warn.mock.callCount() === 0) {
        // eslint-disable-next-line @typescript-eslint/no-throw-literal
        throw 'socket hang up';
      }
      return jsonResponse({ ok: 1 });
    });
    assert.deepEqual(await settle(service.fetchJson(URL_UNDER_TEST, OPTIONS, 'x')), { ok: 1 });
    assert.match(String(warn.mock.calls[0].arguments[0]), /network error: socket hang up/);
  });

  test('backoff doubles from one second and is capped at a minute', async () => {
    fetchSequence([
      ...Array.from({ length: 7 }, () => textResponse('', 503)),
      jsonResponse({ ok: 1 }),
    ]);
    await settle(service.fetchJson(URL_UNDER_TEST, OPTIONS, 'x'));
    assert.deepEqual(retryDelays(warn), [1000, 2000, 4000, 8000, 16000, 32000, 60000]);
    assert.match(String(warn.mock.calls[0].arguments[0]), /\(attempt 1\/8\)/);
    assert.match(String(warn.mock.calls[6].arguments[0]), /\(attempt 7\/8\)/);
  });

  test('really waits for the backoff before calling fetch again', async () => {
    const fetchMock = fetchSequence([textResponse('', 500), jsonResponse({ ok: 1 })]);
    const promise = service.fetchJson(URL_UNDER_TEST, OPTIONS, 'x');
    await flush();
    assert.equal(fetchMock.mock.callCount(), 1);
    mock.timers.tick(999);
    await flush();
    assert.equal(fetchMock.mock.callCount(), 1);
    mock.timers.tick(1);
    assert.deepEqual(await promise, { ok: 1 });
    assert.equal(fetchMock.mock.callCount(), 2);
  });
});

describe('fetchJson giving up', () => {
  test('gives up after 8 attempts with the last reason', async () => {
    const fetchMock = fetchSequence(Array.from({ length: 8 }, () => textResponse('down', 503)));
    await assert.rejects(
      settle(service.fetchJson(URL_UNDER_TEST, OPTIONS, 'fetching assets')),
      { message: 'Gave up fetching assets after 8 attempts: upstream 503: down' },
    );
    assert.equal(fetchMock.mock.callCount(), 8);
    assert.equal(warn.mock.callCount(), 7);
  });

  test('gives up on repeated network errors', async () => {
    fetchSequence(Array.from({ length: 8 }, () => new TypeError('fetch failed')));
    await assert.rejects(
      settle(service.fetchJson(URL_UNDER_TEST, OPTIONS, 'x')),
      { message: 'Gave up x after 8 attempts: network error: fetch failed' },
    );
  });

  test('gives up on repeated rate limits', async () => {
    fetchSequence(Array.from({ length: 8 }, () => textResponse('', 429)));
    await assert.rejects(
      settle(service.fetchJson(URL_UNDER_TEST, OPTIONS, 'x')),
      { message: 'Gave up x after 8 attempts: rate limited' },
    );
  });

  [400, 401, 403, 404, 409, 422].forEach((status) => {
    test(`a ${status} is not retried`, async () => {
      const fetchMock = fetchSequence([
        new Response('{"error":"bad thing"}', {
          status,
          headers: { 'content-type': 'application/json' },
        }),
      ]);
      await assert.rejects(
        service.fetchJson(URL_UNDER_TEST, OPTIONS, 'creating asset'),
        { message: `Error creating asset: ${status} {"error":"bad thing"}` },
      );
      assert.equal(fetchMock.mock.callCount(), 1);
      assert.equal(warn.mock.callCount(), 0);
    });
  });

  test('a 3xx is treated as a failure, not retried', async () => {
    const fetchMock = fetchSequence([textResponse('moved', 302)]);
    await assert.rejects(service.fetchJson(URL_UNDER_TEST, OPTIONS, 'x'), { message: 'Error x: 302 moved' });
    assert.equal(fetchMock.mock.callCount(), 1);
  });
});
