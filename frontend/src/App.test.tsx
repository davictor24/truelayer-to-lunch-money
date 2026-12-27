import * as React from 'react';
import {
  render, screen, waitFor, within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import App from './App';
import { Connection } from './services/truelayer';
import {
  makeConnection, mockResponse, mockWindowLocation, deferred, HOUR, DAY,
} from './test-utils';

type Handler = (url: string) => Response | Promise<Response>;

let fetchMock: jest.Mock;
let handlers: Record<string, Handler>;
let restoreLocation: () => void;

const ORIGIN = 'https://frontend.example.test';
const PATHNAME = '/';
const AUTH_URL = 'https://auth.example.test/authorize?state=fake-state';

const apiPath = (url: string) => {
  const marker = '/truelayer';
  return url.slice(url.indexOf(marker) + marker.length).split('?')[0];
};

const queryOf = (url: string) => new URLSearchParams(url.slice(url.indexOf('?') + 1));

/** All fetch calls made with a given method and API path (path without query). */
const callsTo = (method: string, path: string) => fetchMock.mock.calls
  .filter(([url, init]) => (init?.method ?? 'GET') === method && apiPath(url) === path)
  .map(([url]) => url as string);

const fakeConnections = (): Connection[] => [
  makeConnection({
    name: 'Fake Current Account',
    last_synced: Date.now() - 2 * HOUR,
    expires_at: Date.now() + 20 * DAY,
    provider: { name: 'Mock Bank', logo_url: 'https://logos.example.test/mock.png' },
  }),
  makeConnection({
    name: 'Tester’s Pretend Pot',
    last_synced: Date.now() - 3 * DAY,
    expires_at: Date.now() - 1 * DAY,
    provider: { name: 'Sample Building Society', logo_url: 'https://logos.example.test/sample.png' },
  }),
];

/** Serves GET /connections from a mutable list so refetches see changes. */
const serveConnections = (list: Connection[]) => {
  handlers['GET /connections'] = () => mockResponse(200, list.map((c) => ({ ...c })));
};

beforeEach(() => {
  window.localStorage.clear();
  handlers = {};
  fetchMock = jest.fn((url: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${apiPath(url)}`;
    const handler = handlers[key];
    if (!handler) {
      return Promise.reject(new Error(`Unexpected request: ${key}`));
    }
    return Promise.resolve(handler(url));
  });
  global.fetch = fetchMock;
  restoreLocation = mockWindowLocation(ORIGIN, PATHNAME);
});

afterEach(() => {
  restoreLocation();
  jest.restoreAllMocks();
});

const renderApp = async (connections: Connection[] | null = fakeConnections()) => {
  if (connections) serveConnections(connections);
  const user = userEvent.setup();
  const utils = render(<App />);
  return { user, ...utils };
};

const renderAppWithList = async (connections = fakeConnections()) => {
  const utils = await renderApp(connections);
  await screen.findByText(connections[0].name);
  return utils;
};

const openDetails = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
  await user.click(screen.getByText(name));
  return screen.findByRole('dialog');
};

const dialogGone = () => waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

describe('loading connections', () => {
  it('fetches connections once on load and lists them', async () => {
    await renderApp();

    expect(await screen.findByText('Fake Current Account')).toBeInTheDocument();
    expect(screen.getByText('Tester’s Pretend Pot')).toBeInTheDocument();
    expect(screen.getByText('2 hours ago')).toBeInTheDocument();
    expect(screen.getByText('3 days ago')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Mock Bank' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Sample Building Society' })).toBeInTheDocument();
    expect(screen.getByText('Expired')).toBeInTheDocument();
    expect(screen.queryByText(/^Expires in/)).not.toBeInTheDocument();
    expect(screen.queryByText('No connections')).not.toBeInTheDocument();
    expect(callsTo('GET', '/connections')).toHaveLength(1);
  });

  it('shows a loading toast, then a success toast', async () => {
    const pending = deferred<Response>();
    handlers['GET /connections'] = () => pending.promise;
    await renderApp(null);

    expect(await screen.findByText('Fetching connections...')).toBeInTheDocument();

    pending.resolve(mockResponse(200, fakeConnections()));

    expect(await screen.findByText('Connections fetched successfully')).toBeInTheDocument();
    expect(await screen.findByText('Fake Current Account')).toBeInTheDocument();
  });

  it('shows "No connections" when there are none', async () => {
    await renderApp([]);

    expect(await screen.findByText('Connections fetched successfully')).toBeInTheDocument();
    expect(screen.getByText('No connections')).toBeInTheDocument();
  });

  it('shows an error toast and a load error, not the empty state, when the API fails', async () => {
    handlers['GET /connections'] = () => mockResponse(500, { error: 'boom' });
    await renderApp(null);

    expect(await screen.findByText('An error occurred')).toBeInTheDocument();
    expect(screen.getByText('Failed to get connections')).toBeInTheDocument();
    expect(await screen.findByText("Couldn't load connections")).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(screen.queryByText('No connections')).not.toBeInTheDocument();
  });

  it('loads the list again with Try again', async () => {
    handlers['GET /connections'] = () => mockResponse(500);
    const { user } = await renderApp(null);
    await screen.findByText("Couldn't load connections");

    serveConnections(fakeConnections());
    await user.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await screen.findByText('Fake Current Account')).toBeInTheDocument();
    expect(screen.queryByText("Couldn't load connections")).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    expect(callsTo('GET', '/connections')).toHaveLength(2);
  });

  it('keeps showing the load error when Try again fails too', async () => {
    handlers['GET /connections'] = () => mockResponse(500);
    const { user } = await renderApp(null);
    await screen.findByText("Couldn't load connections");

    await user.click(screen.getByRole('button', { name: 'Try again' }));

    await waitFor(() => expect(callsTo('GET', '/connections')).toHaveLength(2));
    await waitFor(() => expect(screen.getAllByText('Failed to get connections')).toHaveLength(2));
    expect(screen.getByText("Couldn't load connections")).toBeInTheDocument();
    expect(screen.queryByText('No connections')).not.toBeInTheDocument();
  });

  it('shows the network error message when the request cannot be made', async () => {
    handlers['GET /connections'] = () => Promise.reject(new TypeError('Failed to fetch'));
    await renderApp(null);

    expect(await screen.findByText('An error occurred')).toBeInTheDocument();
    expect(screen.getByText('Failed to fetch')).toBeInTheDocument();
    expect(await screen.findByText("Couldn't load connections")).toBeInTheDocument();
    expect(screen.queryByText('No connections')).not.toBeInTheDocument();
  });

  it('shows expiry details, including expired ones, when a connection is opened', async () => {
    const { user } = await renderAppWithList();

    let dialog = await openDetails(user, 'Fake Current Account');
    expect(dialog).toHaveTextContent('Last synced: 2 hours ago');
    expect(dialog).toHaveTextContent('Expires: in 20 days');
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    await dialogGone();

    dialog = await openDetails(user, 'Tester’s Pretend Pot');
    expect(dialog).toHaveTextContent('Last synced: 3 days ago');
    expect(dialog).toHaveTextContent('Expires: a day ago');
  });
});

describe('adding a connection', () => {
  const openAddDialog = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByRole('button', { name: 'Add connection' }));
    return screen.findByRole('dialog');
  };

  it('only enables Next once a name is typed', async () => {
    const { user } = await renderAppWithList();
    const dialog = await openAddDialog(user);

    expect(within(dialog).getByText('New bank connection')).toBeInTheDocument();
    const input = within(dialog).getByPlaceholderText("Name e.g. 'My Monzo account'");
    const next = within(dialog).getByRole('button', { name: 'Next' });
    expect(input).toHaveFocus();
    expect(next).toBeDisabled();

    await user.type(input, 'Fake New Account');
    expect(next).toBeEnabled();

    await user.clear(input);
    expect(next).toBeDisabled();
  });

  it('does not enable Next for a name of only spaces', async () => {
    const { user } = await renderAppWithList();
    const dialog = await openAddDialog(user);
    const input = within(dialog).getByRole('textbox');
    const next = within(dialog).getByRole('button', { name: 'Next' });

    await user.type(input, '   ');
    expect(next).toBeDisabled();

    await user.type(input, 'Fake');
    expect(next).toBeEnabled();
  });

  it('trims spaces from the name it sends', async () => {
    handlers['GET /auth'] = () => mockResponse(200, { authURL: AUTH_URL });
    const { user } = await renderAppWithList();
    const dialog = await openAddDialog(user);

    await user.type(within(dialog).getByRole('textbox'), '  Fake New Account  ');
    await user.click(within(dialog).getByRole('button', { name: 'Next' }));

    await waitFor(() => expect(callsTo('GET', '/auth')).toHaveLength(1));
    expect(queryOf(callsTo('GET', '/auth')[0]).get('name')).toBe('Fake New Account');
  });

  it('requests an auth URL for the name and redirects to it', async () => {
    handlers['GET /auth'] = () => mockResponse(200, { authURL: AUTH_URL });
    const { user } = await renderAppWithList();
    const dialog = await openAddDialog(user);

    await user.type(within(dialog).getByRole('textbox'), 'Fake New Account');
    await user.click(within(dialog).getByRole('button', { name: 'Next' }));

    await waitFor(() => expect(window.location).toBe(AUTH_URL));
    const [authCall] = callsTo('GET', '/auth');
    const query = queryOf(authCall);
    expect(query.get('name')).toBe('Fake New Account');
    expect(query.get('url')).toBe(`${ORIGIN}${PATHNAME}`);
    expect(callsTo('GET', '/auth')).toHaveLength(1);
    expect(await screen.findByText('You will be redirected to TrueLayer')).toBeInTheDocument();
    await dialogGone();
  });

  it('encodes names with apostrophes and curly quotes', async () => {
    handlers['GET /auth'] = () => mockResponse(200, { authURL: AUTH_URL });
    const { user } = await renderAppWithList();
    const dialog = await openAddDialog(user);
    const name = 'Tester’s “Fake” & Co\'s Pot';

    await user.type(within(dialog).getByRole('textbox'), name);
    await user.click(within(dialog).getByRole('button', { name: 'Next' }));

    await waitFor(() => expect(callsTo('GET', '/auth')).toHaveLength(1));
    const [authCall] = callsTo('GET', '/auth');
    expect(queryOf(authCall).get('name')).toBe(name);
    expect(authCall).toContain('Tester%E2%80%99s+%E2%80%9CFake%E2%80%9D+%26+Co%27s+Pot');
  });

  it('shows a loading toast while the auth URL is fetched', async () => {
    const pending = deferred<Response>();
    handlers['GET /auth'] = () => pending.promise;
    const { user } = await renderAppWithList();
    const dialog = await openAddDialog(user);

    await user.type(within(dialog).getByRole('textbox'), 'Fake New Account');
    await user.click(within(dialog).getByRole('button', { name: 'Next' }));

    expect(await screen.findByText('Please wait')).toBeInTheDocument();
    expect(screen.getByText('Preparing to connect...')).toBeInTheDocument();
    expect(window.location).not.toBe(AUTH_URL);

    pending.resolve(mockResponse(200, { authURL: AUTH_URL }));
    await waitFor(() => expect(window.location).toBe(AUTH_URL));
  });

  it.each([
    ['the API fails', () => mockResponse(500), 'Failed to get authentication URL'],
    ['no auth URL comes back', () => mockResponse(200, {}), 'Invalid authentication URL'],
    ['the network fails', () => Promise.reject(new TypeError('Failed to fetch')), 'Failed to fetch'],
  ])('shows an error and does not redirect when %s', async (_label, handler, message) => {
    handlers['GET /auth'] = handler;
    const { user } = await renderAppWithList();
    const dialog = await openAddDialog(user);

    await user.type(within(dialog).getByRole('textbox'), 'Fake New Account');
    await user.click(within(dialog).getByRole('button', { name: 'Next' }));

    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.getByText('An error occurred')).toBeInTheDocument();
    expect(typeof window.location).toBe('object');
  });

  it('can be cancelled, and starts empty when reopened', async () => {
    const { user } = await renderAppWithList();
    let dialog = await openAddDialog(user);
    await user.type(within(dialog).getByRole('textbox'), 'Abandoned Fake Name');

    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    await dialogGone();
    expect(callsTo('GET', '/auth')).toHaveLength(0);

    dialog = await openAddDialog(user);
    expect(within(dialog).getByRole('textbox')).toHaveValue('');
    expect(within(dialog).getByRole('button', { name: 'Next' })).toBeDisabled();
  });

  it('re-authenticates an existing connection from its details', async () => {
    handlers['GET /auth'] = () => mockResponse(200, { authURL: AUTH_URL });
    const { user } = await renderAppWithList();
    const dialog = await openDetails(user, 'Tester’s Pretend Pot');

    await user.click(within(dialog).getByRole('button', { name: 'Authenticate' }));

    await waitFor(() => expect(window.location).toBe(AUTH_URL));
    const [authCall] = callsTo('GET', '/auth');
    expect(queryOf(authCall).get('name')).toBe('Tester’s Pretend Pot');
  });
});

describe('disconnecting', () => {
  const confirmDisconnect = async (
    user: ReturnType<typeof userEvent.setup>,
    dialog: HTMLElement,
  ) => {
    await user.click(within(dialog).getByRole('button', { name: 'Disconnect' }));
    const confirm = await screen.findByRole('alertdialog');
    await user.click(within(confirm).getByRole('button', { name: 'Disconnect' }));
  };

  it('does nothing until the disconnect is confirmed', async () => {
    const { user } = await renderAppWithList();
    const dialog = await openDetails(user, 'Fake Current Account');

    await user.click(within(dialog).getByRole('button', { name: 'Disconnect' }));
    const confirm = await screen.findByRole('alertdialog');
    expect(confirm).toHaveTextContent('Disconnect Fake Current Account?');
    await user.click(within(confirm).getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(0);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.queryByText('Disconnecting...')).not.toBeInTheDocument();
  });

  it('deletes the connection once confirmed and refreshes the list', async () => {
    const list = fakeConnections();
    handlers['DELETE /connections/Tester%E2%80%99s%20Pretend%20Pot'] = () => {
      list.splice(1, 1);
      return mockResponse(204);
    };
    const { user } = await renderAppWithList(list);
    const dialog = await openDetails(user, 'Tester’s Pretend Pot');

    await confirmDisconnect(user, dialog);

    expect(await screen.findByText('Disconnected successfully')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('Tester’s Pretend Pot')).not.toBeInTheDocument());
    expect(screen.getByText('Fake Current Account')).toBeInTheDocument();
    expect(callsTo('DELETE', '/connections/Tester%E2%80%99s%20Pretend%20Pot')).toHaveLength(1);
    expect(callsTo('GET', '/connections')).toHaveLength(2);
    await dialogGone();
  });

  it('encodes apostrophes in the name', async () => {
    const list = [makeConnection({ name: "Tester's Fake Saver" })];
    handlers['DELETE /connections/Tester%27s%20Fake%20Saver'] = () => {
      list.pop();
      return mockResponse(204);
    };
    const { user } = await renderAppWithList(list);
    const dialog = await openDetails(user, "Tester's Fake Saver");

    await confirmDisconnect(user, dialog);

    expect(await screen.findByText('No connections')).toBeInTheDocument();
    expect(callsTo('DELETE', '/connections/Tester%27s%20Fake%20Saver')).toHaveLength(1);
  });

  it('shows "No connections" after removing the last one', async () => {
    const list = [makeConnection({ name: 'Only Fake Account' })];
    handlers['DELETE /connections/Only%20Fake%20Account'] = () => {
      list.pop();
      return mockResponse(204);
    };
    const { user } = await renderAppWithList(list);
    const dialog = await openDetails(user, 'Only Fake Account');

    await confirmDisconnect(user, dialog);

    expect(await screen.findByText('No connections')).toBeInTheDocument();
  });

  it('shows a loading toast while disconnecting', async () => {
    const list = fakeConnections();
    const pending = deferred<Response>();
    handlers['DELETE /connections/Fake%20Current%20Account'] = () => pending.promise;
    const { user } = await renderAppWithList(list);
    const dialog = await openDetails(user, 'Fake Current Account');

    await confirmDisconnect(user, dialog);

    expect(await screen.findByText('Disconnecting...')).toBeInTheDocument();
    list.splice(0, 1);
    pending.resolve(mockResponse(204));
    await waitFor(() => expect(screen.queryByText('Fake Current Account')).not.toBeInTheDocument());
    expect(screen.getByText('Disconnected successfully')).toBeInTheDocument();
  });

  it('shows the error, keeps the connection and does not refetch on failure', async () => {
    handlers['DELETE /connections/Fake%20Current%20Account'] = () => mockResponse(500);
    const { user } = await renderAppWithList();
    const dialog = await openDetails(user, 'Fake Current Account');

    await confirmDisconnect(user, dialog);

    expect(await screen.findByText("Failed to disconnect 'Fake Current Account'")).toBeInTheDocument();
    await dialogGone();
    expect(screen.getByText('An error occurred')).toBeInTheDocument();
    expect(screen.getByText('Fake Current Account')).toBeInTheDocument();
    expect(callsTo('GET', '/connections')).toHaveLength(1);
  });
});

describe('syncing one connection', () => {
  it('syncs the opened connection and shows the new sync time', async () => {
    const list = fakeConnections();
    const pending = deferred<Response>();
    handlers['POST /connections/sync/Tester%E2%80%99s%20Pretend%20Pot'] = () => pending.promise;
    const { user } = await renderAppWithList(list);
    const dialog = await openDetails(user, 'Tester’s Pretend Pot');

    await user.click(within(dialog).getByRole('button', { name: 'Sync' }));

    await dialogGone();
    expect(await screen.findByText('Syncing...')).toBeInTheDocument();
    expect(callsTo('POST', '/connections/sync/Tester%E2%80%99s%20Pretend%20Pot')).toHaveLength(1);

    list[1].last_synced = Date.now();
    pending.resolve(mockResponse(204));

    expect(await screen.findByText('a few seconds ago')).toBeInTheDocument();
    expect(screen.getByText('Sync successful')).toBeInTheDocument();
    expect(screen.queryByText('3 days ago')).not.toBeInTheDocument();
    expect(callsTo('GET', '/connections')).toHaveLength(2);
  });

  it.each([
    ['the API fails', () => mockResponse(500), "Failed to sync 'Fake Current Account'"],
    ['the network fails', () => Promise.reject(new TypeError('Failed to fetch')), 'Failed to fetch'],
  ])('shows a failure toast with the error and does not refetch when %s', async (_label, handler, message) => {
    handlers['POST /connections/sync/Fake%20Current%20Account'] = handler;
    const { user } = await renderAppWithList();
    const dialog = await openDetails(user, 'Fake Current Account');

    await user.click(within(dialog).getByRole('button', { name: 'Sync' }));

    expect(await screen.findByText('Sync failed')).toBeInTheDocument();
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(screen.queryByText('Something went wrong')).not.toBeInTheDocument();
    await dialogGone();
    expect(screen.getByText('2 hours ago')).toBeInTheDocument();
    expect(callsTo('GET', '/connections')).toHaveLength(1);
  });
});

describe('refreshing after an action', () => {
  it('shows an error when the refresh fails', async () => {
    handlers['POST /connections/sync'] = () => {
      handlers['GET /connections'] = () => mockResponse(500);
      return mockResponse(204);
    };
    const { user } = await renderAppWithList();

    await user.click(screen.getByRole('button', { name: 'Sync all connections' }));

    expect(await screen.findByText('Sync successful')).toBeInTheDocument();
    expect(await screen.findByText('Failed to get connections')).toBeInTheDocument();
    expect(screen.getByText('An error occurred')).toBeInTheDocument();
    expect(await screen.findByText("Couldn't load connections")).toBeInTheDocument();
    expect(screen.queryByText('Fake Current Account')).not.toBeInTheDocument();
    expect(callsTo('GET', '/connections')).toHaveLength(2);
  });
});

describe('sync in progress', () => {
  const syncAllButton = () => screen.getByRole('button', { name: 'Sync all connections' });

  const syncButtonFor = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
    const dialog = await openDetails(user, name);
    // While loading, the name starts with the spinner label
    const button = within(dialog).getByRole('button', { name: /Sync$/ });
    return { dialog, button };
  };

  const closeDetails = async (user: ReturnType<typeof userEvent.setup>, dialog: HTMLElement) => {
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    await dialogGone();
  };

  it.each([
    ['succeeds', () => mockResponse(204)],
    ['fails', () => mockResponse(500)],
  ])('disables every sync while syncing all, until it %s', async (_label, finish) => {
    const pending = deferred<Response>();
    handlers['POST /connections/sync'] = () => pending.promise;
    const { user } = await renderAppWithList();

    await user.click(syncAllButton());

    await waitFor(() => expect(syncAllButton()).toBeDisabled());
    let { dialog, button } = await syncButtonFor(user, 'Fake Current Account');
    expect(button).toBeDisabled();
    await closeDetails(user, dialog);
    expect(callsTo('POST', '/connections/sync')).toHaveLength(1);

    pending.resolve(finish());

    await waitFor(() => expect(syncAllButton()).toBeEnabled());
    ({ dialog, button } = await syncButtonFor(user, 'Fake Current Account'));
    expect(button).toBeEnabled();
  });

  it.each([
    ['succeeds', () => mockResponse(204)],
    ['fails', () => mockResponse(500)],
  ])('disables that sync and sync all while syncing one, until it %s', async (_label, finish) => {
    const pending = deferred<Response>();
    handlers['POST /connections/sync/Fake%20Current%20Account'] = () => pending.promise;
    const { user } = await renderAppWithList();

    let { dialog, button } = await syncButtonFor(user, 'Fake Current Account');
    await user.click(button);
    await dialogGone();

    expect(syncAllButton()).toBeDisabled();
    ({ dialog, button } = await syncButtonFor(user, 'Fake Current Account'));
    expect(button).toBeDisabled();
    await closeDetails(user, dialog);
    ({ dialog, button } = await syncButtonFor(user, 'Tester’s Pretend Pot'));
    expect(button).toBeEnabled();
    await closeDetails(user, dialog);
    expect(callsTo('POST', '/connections/sync/Fake%20Current%20Account')).toHaveLength(1);

    pending.resolve(finish());

    await waitFor(() => expect(syncAllButton()).toBeEnabled());
    ({ dialog, button } = await syncButtonFor(user, 'Fake Current Account'));
    expect(button).toBeEnabled();
  });
});

describe('syncing all connections', () => {
  it('syncs everything, shows progress, then refreshes the list', async () => {
    const list = fakeConnections();
    const pending = deferred<Response>();
    handlers['POST /connections/sync'] = () => pending.promise;
    const { user } = await renderAppWithList(list);

    await user.click(screen.getByRole('button', { name: 'Sync all connections' }));

    expect(await screen.findByText('Syncing all connections...')).toBeInTheDocument();
    expect(callsTo('POST', '/connections/sync')).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([url]) => /\/sync\/./.test(url))).toHaveLength(0);

    list.forEach((c, i) => { list[i] = { ...c, last_synced: Date.now() }; });
    pending.resolve(mockResponse(204));

    // The refresh lands after the success toast, so wait for it first
    await waitFor(() => expect(screen.getAllByText('a few seconds ago')).toHaveLength(2));
    expect(screen.getByText('Sync successful')).toBeInTheDocument();
    expect(callsTo('GET', '/connections')).toHaveLength(2);
  });

  it('works when there are no connections yet', async () => {
    const list: Connection[] = [];
    handlers['POST /connections/sync'] = () => {
      list.push(makeConnection({ name: 'Freshly Synced Fake' }));
      return mockResponse(204);
    };
    const { user } = await renderApp(list);
    // "No connections" shows before the first fetch lands, so wait for that instead
    await screen.findByText('Connections fetched successfully');

    await user.click(screen.getByRole('button', { name: 'Sync all connections' }));

    expect(await screen.findByText('Freshly Synced Fake')).toBeInTheDocument();
    expect(screen.getByText('Sync successful')).toBeInTheDocument();
    expect(callsTo('POST', '/connections/sync')).toHaveLength(1);
  });

  it.each([
    ['the API fails', () => mockResponse(500), 'Failed to sync all connections'],
    ['the network fails', () => Promise.reject(new TypeError('Failed to fetch')), 'Failed to fetch'],
  ])('shows a failure toast with the error and does not refetch when %s', async (_label, handler, message) => {
    handlers['POST /connections/sync'] = handler;
    const { user } = await renderAppWithList();

    await user.click(screen.getByRole('button', { name: 'Sync all connections' }));

    expect(await screen.findByText('Sync failed')).toBeInTheDocument();
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(screen.queryByText('Something went wrong')).not.toBeInTheDocument();
    expect(callsTo('GET', '/connections')).toHaveLength(1);
  });
});

describe('colour mode', () => {
  it('switches between light and dark mode', async () => {
    const { user } = await renderAppWithList();

    await user.click(screen.getByRole('button', { name: 'Switch to dark mode' }));
    expect(screen.getByRole('button', { name: 'Switch to light mode' })).toBeInTheDocument();
    expect(document.documentElement).toHaveAttribute('data-theme', 'dark');

    await user.click(screen.getByRole('button', { name: 'Switch to light mode' }));
    expect(screen.getByRole('button', { name: 'Switch to dark mode' })).toBeInTheDocument();
    expect(document.documentElement).toHaveAttribute('data-theme', 'light');
  });
});
