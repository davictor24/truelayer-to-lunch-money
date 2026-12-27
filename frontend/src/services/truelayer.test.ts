import { TruelayerService } from './truelayer';
import {
  makeConnection, mockResponse, mockWindowLocation,
} from '../test-utils';

const API = 'https://api.example.test/truelayer';

let fetchMock: jest.Mock;
let restoreLocation: () => void;

beforeEach(() => {
  fetchMock = jest.fn();
  global.fetch = fetchMock;
  restoreLocation = mockWindowLocation('https://frontend.example.test', '/connections/');
});

afterEach(() => {
  restoreLocation();
});

const service = () => new TruelayerService(API);

describe('getConnections', () => {
  it('GETs /connections and returns the parsed body', async () => {
    const connections = [makeConnection(), makeConnection({ name: 'Other Fake Account' })];
    fetchMock.mockResolvedValue(mockResponse(200, connections));

    await expect(service().getConnections()).resolves.toEqual(connections);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(`${API}/connections`);
  });

  it.each([204, 400, 500, 502])('throws on status %i', async (status) => {
    fetchMock.mockResolvedValue(mockResponse(status, []));
    await expect(service().getConnections()).rejects.toThrow('Failed to get connections');
  });

  it('propagates network errors', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(service().getConnections()).rejects.toThrow('Failed to fetch');
  });
});

describe('connect', () => {
  const authURL = 'https://auth.example.test/authorize?state=fake';

  const calledURL = () => new URL(fetchMock.mock.calls[0][0]);

  it('requests an auth URL with the name and return URL, then redirects', async () => {
    fetchMock.mockResolvedValue(mockResponse(200, { authURL }));

    await service().connect('Fake Test Account');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = calledURL();
    expect(`${url.origin}${url.pathname}`).toBe(`${API}/auth`);
    expect(url.searchParams.get('name')).toBe('Fake Test Account');
    expect(url.searchParams.get('url')).toBe('https://frontend.example.test/connections/');
    // GET: no init / method passed
    expect(fetchMock.mock.calls[0][1]).toBeUndefined();
    expect(window.location).toBe(authURL);
  });

  it.each([
    ['spaces', 'Fake Joint Account'],
    ['apostrophes', "Tester's Fake Saver"],
    ['curly quotes', 'Tester’s “Fake” Pot'],
    ['reserved characters', 'Fake & Co = 100% #1 /x?'],
  ])('encodes names with %s so they round trip', async (_label, name) => {
    fetchMock.mockResolvedValue(mockResponse(200, { authURL }));

    await service().connect(name);

    const raw: string = fetchMock.mock.calls[0][0];
    const query = raw.slice(raw.indexOf('?') + 1);
    // Only the two expected params, and no raw reserved characters leaking through
    expect(query.split('&')).toHaveLength(2);
    expect(query).not.toMatch(/[ #?/’“”]/);
    expect(calledURL().searchParams.get('name')).toBe(name);
  });

  it('encodes curly quotes as UTF-8 percent escapes', async () => {
    fetchMock.mockResolvedValue(mockResponse(200, { authURL }));

    await service().connect('Tester’s Pot');

    expect(fetchMock.mock.calls[0][0]).toContain('name=Tester%E2%80%99s+Pot');
  });

  it.each([400, 401, 500])('throws and does not redirect on status %i', async (status) => {
    fetchMock.mockResolvedValue(mockResponse(status, { authURL }));

    await expect(service().connect('Fake Test Account'))
      .rejects.toThrow('Failed to get authentication URL');
    expect(window.location).not.toBe(authURL);
  });

  it.each([
    ['missing', {}],
    ['empty', { authURL: '' }],
  ])('throws when the auth URL is %s', async (_label, body) => {
    fetchMock.mockResolvedValue(mockResponse(200, body));

    await expect(service().connect('Fake Test Account'))
      .rejects.toThrow('Invalid authentication URL');
    expect(typeof window.location).toBe('object');
  });

  it('propagates network errors', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(service().connect('Fake Test Account')).rejects.toThrow('Failed to fetch');
  });
});

describe.each([
  ['disconnect', 'DELETE', '/connections/', 'Failed to disconnect'],
  ['sync', 'POST', '/connections/sync/', 'Failed to sync'],
] as const)('%s', (method, httpMethod, path, errorPrefix) => {
  const call = (name: string) => service()[method](name);

  it(`sends ${httpMethod} to ${path}<name>`, async () => {
    fetchMock.mockResolvedValue(mockResponse(204));

    await expect(call('FakeAccount')).resolves.toBeUndefined();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(`${API}${path}FakeAccount`, { method: httpMethod });
  });

  it.each([
    ['spaces', 'Fake Joint Account', 'Fake%20Joint%20Account'],
    ['apostrophes', "Tester's Saver", 'Tester%27s%20Saver'],
    ['curly quotes', 'Tester’s “Pot”', 'Tester%E2%80%99s%20%E2%80%9CPot%E2%80%9D'],
    ['RFC 3986 reserved marks', 'Fake (Old)! *x*', 'Fake%20%28Old%29%21%20%2Ax%2A'],
    ['slashes and query characters', 'a/b?c#d&e', 'a%2Fb%3Fc%23d%26e'],
  ])('encodes names with %s', async (_label, name, encoded) => {
    fetchMock.mockResolvedValue(mockResponse(204));

    await call(name);

    expect(fetchMock.mock.calls[0][0]).toBe(`${API}${path}${encoded}`);
    expect(decodeURIComponent(encoded)).toBe(name);
  });

  it.each([200, 404, 500])('throws a message naming the connection on status %i', async (status) => {
    fetchMock.mockResolvedValue(mockResponse(status));
    await expect(call('Fake Test Account')).rejects.toThrow(`${errorPrefix} 'Fake Test Account'`);
  });

  it('propagates network errors', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(call('Fake Test Account')).rejects.toThrow('Failed to fetch');
  });
});

describe('syncAll', () => {
  it('POSTs to /connections/sync', async () => {
    fetchMock.mockResolvedValue(mockResponse(204));

    await expect(service().syncAll()).resolves.toBeUndefined();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(`${API}/connections/sync`, { method: 'POST' });
  });

  it.each([200, 500])('throws on status %i', async (status) => {
    fetchMock.mockResolvedValue(mockResponse(status));
    await expect(service().syncAll()).rejects.toThrow('Failed to sync all connections');
  });

  it('propagates network errors', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(service().syncAll()).rejects.toThrow('Failed to fetch');
  });
});

describe('default service and config', () => {
  const originalEnv = { ...process.env };
  const setEnv = (nodeEnv: 'development' | 'production', origin?: string) => {
    process.env = {
      ...originalEnv,
      NODE_ENV: nodeEnv,
      REACT_APP_TRUELAYER_SERVICE_ORIGIN: origin,
    };
    if (origin === undefined) delete process.env.REACT_APP_TRUELAYER_SERVICE_ORIGIN;
  };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  // Re-import so config.ts is evaluated again with the current environment
  const loadDefaultService = async () => {
    jest.resetModules();
    const module = await import('./truelayer');
    return module.default;
  };

  it('uses the configured origin outside development', async () => {
    setEnv('production', 'https://service.example.test');
    fetchMock.mockResolvedValue(mockResponse(200, []));

    await (await loadDefaultService()).getConnections();

    expect(fetchMock).toHaveBeenCalledWith('https://service.example.test/truelayer/connections');
  });

  it.each([
    ['unset', undefined],
    ['empty', ''],
  ])('uses the same origin outside development when the origin is %s', async (_label, origin) => {
    setEnv('production', origin);
    fetchMock.mockResolvedValue(mockResponse(200, []));

    await (await loadDefaultService()).getConnections();

    expect(fetchMock).toHaveBeenCalledWith('/truelayer/connections');
  });

  it('uses localhost:8080 in development', async () => {
    setEnv('development', 'https://service.example.test');
    fetchMock.mockResolvedValue(mockResponse(200, []));

    await (await loadDefaultService()).getConnections();

    expect(fetchMock).toHaveBeenCalledWith('http://localhost:8080/truelayer/connections');
  });
});
