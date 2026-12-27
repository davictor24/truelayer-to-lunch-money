import * as React from 'react';
import {
  screen, waitFor, within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Connections, { expiryWarning } from './Connections';
import {
  render, makeConnection, HOUR, DAY, MINUTE,
} from '../test-utils';

const setup = (connections = [makeConnection()]) => {
  const props = {
    connections,
    connect: jest.fn(),
    disconnect: jest.fn(),
    sync: jest.fn(),
  };
  const user = userEvent.setup();
  const utils = render(<Connections {...props} />);
  return { ...props, user, ...utils };
};

const openConnection = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
  await user.click(screen.getByText(name));
  return screen.findByRole('dialog');
};

describe('connection list', () => {
  it('shows each connection name, provider and how long ago it synced', () => {
    setup([
      makeConnection({
        name: 'Fake Current Account',
        last_synced: Date.now() - 2 * HOUR,
        provider: { name: 'Mock Bank', logo_url: 'https://logos.example.test/mock.png' },
      }),
      makeConnection({
        name: 'Pretend Savings',
        last_synced: Date.now() - 3 * DAY,
        provider: { name: 'Sample Credit Union', logo_url: 'https://logos.example.test/sample.png' },
      }),
    ]);

    expect(screen.getByText('Fake Current Account')).toBeInTheDocument();
    expect(screen.getByText('Pretend Savings')).toBeInTheDocument();
    expect(screen.getByText('2 hours ago')).toBeInTheDocument();
    expect(screen.getByText('3 days ago')).toBeInTheDocument();
    // The provider is shown as an avatar (initials while the logo loads)
    expect(screen.getByRole('img', { name: 'Mock Bank' })).toHaveTextContent('MB');
    expect(screen.getByRole('img', { name: 'Sample Credit Union' })).toHaveTextContent('SU');
  });

  it('keeps the order it was given', () => {
    setup([
      makeConnection({ name: 'Zeta Fake' }),
      makeConnection({ name: 'Alpha Fake' }),
      makeConnection({ name: 'Mid Fake' }),
    ]);

    const names = screen.getAllByText(/ Fake$/).map((el) => el.textContent);
    expect(names).toEqual(['Zeta Fake', 'Alpha Fake', 'Mid Fake']);
  });

  it('shows "a few seconds ago" for a connection that just synced', () => {
    setup([makeConnection({ last_synced: Date.now() - 5000 })]);
    expect(screen.getByText('a few seconds ago')).toBeInTheDocument();
  });

  it('puts a divider between rows but not after the last one', () => {
    setup([
      makeConnection({ name: 'Fake One' }),
      makeConnection({ name: 'Fake Two' }),
      makeConnection({ name: 'Fake Three' }),
    ]);
    expect(screen.getAllByRole('separator')).toHaveLength(2);
  });

  it('does not open any dialog until a row is clicked', () => {
    setup();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('expiry badge', () => {
  // Midday local time, in a month with no clock changes
  const NOW = new Date(2026, 5, 15, 12).getTime();

  it.each([
    ['a minute ago', NOW - MINUTE, { label: 'Expired', color: 'red' }],
    ['right now', NOW, { label: 'Expired', color: 'red' }],
    ['later today', NOW + 11 * HOUR + 30 * MINUTE, { label: 'Expires today', color: 'orange' }],
    ['just after midnight', NOW + 12 * HOUR + 30 * MINUTE, { label: 'Expires in 1 day', color: 'orange' }],
    ['in 3 days', NOW + 3 * DAY, { label: 'Expires in 3 days', color: 'orange' }],
    ['in 7 days', NOW + 7 * DAY, { label: 'Expires in 7 days', color: 'orange' }],
    ['in 8 days', NOW + 8 * DAY, undefined],
    ['in 90 days', NOW + 90 * DAY, undefined],
  ])('for a connection that expires %s', (_label, expiresAt, expected) => {
    expect(expiryWarning(expiresAt, NOW)).toEqual(expected);
  });

  describe('on the list', () => {
    beforeEach(() => {
      jest.useFakeTimers();
      jest.setSystemTime(NOW);
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('shows a badge only for expired and soon to expire connections', () => {
      setup([
        makeConnection({ name: 'Fake Expired', expires_at: NOW - DAY }),
        makeConnection({ name: 'Fake Today', expires_at: NOW + 2 * HOUR }),
        makeConnection({ name: 'Fake Soon', expires_at: NOW + 3 * DAY }),
        makeConnection({ name: 'Fake Later', expires_at: NOW + 30 * DAY }),
      ]);

      expect(screen.getByText('Expired')).toBeInTheDocument();
      expect(screen.getByText('Expires today')).toBeInTheDocument();
      expect(screen.getByText('Expires in 3 days')).toBeInTheDocument();
      expect(screen.getAllByText(/^Expire/)).toHaveLength(3);
    });

    it('shows no badge when nothing expires soon', () => {
      setup([makeConnection({ expires_at: NOW + 8 * DAY })]);
      expect(screen.queryByText(/^Expire/)).not.toBeInTheDocument();
    });
  });
});

describe('connection details dialog', () => {
  it('shows the name, last synced and expiry for the clicked connection', async () => {
    const { user } = setup([
      makeConnection({ name: 'Fake One', last_synced: Date.now() - 2 * HOUR }),
      makeConnection({
        name: 'Fake Two',
        last_synced: Date.now() - 30 * MINUTE,
        expires_at: Date.now() + 10 * DAY,
      }),
    ]);

    const dialog = await openConnection(user, 'Fake Two');

    expect(within(dialog).getByRole('banner')).toHaveTextContent('Fake Two');
    expect(dialog).toHaveTextContent('Last synced: 30 minutes ago');
    expect(dialog).toHaveTextContent('Expires: in 10 days');
  });

  it('shows a soon-to-expire connection relative to now', async () => {
    const { user } = setup([makeConnection({ expires_at: Date.now() + 2 * HOUR })]);
    const dialog = await openConnection(user, 'Fake Test Account');
    expect(dialog).toHaveTextContent('Expires: in 2 hours');
  });

  it('shows an expired connection in the past tense', async () => {
    const { user } = setup([makeConnection({ expires_at: Date.now() - 3 * DAY })]);
    const dialog = await openConnection(user, 'Fake Test Account');
    expect(dialog).toHaveTextContent('Expires: 3 days ago');
  });

  it('offers Sync, Authenticate and Disconnect', async () => {
    const { user } = setup();
    const dialog = await openConnection(user, 'Fake Test Account');
    ['Sync', 'Authenticate', 'Disconnect'].forEach((name) => {
      expect(within(dialog).getByRole('button', { name })).toBeEnabled();
    });
  });

  it.each([
    ['Sync', 'sync'],
    ['Authenticate', 'connect'],
  ] as const)('%s calls %s with the connection name and closes the dialog', async (button, prop) => {
    const utils = setup([
      makeConnection({ name: 'Fake One' }),
      makeConnection({ name: "Tester’s 'Fake' Pot" }),
    ]);
    const dialog = await openConnection(utils.user, "Tester’s 'Fake' Pot");

    await utils.user.click(within(dialog).getByRole('button', { name: button }));

    expect(utils[prop]).toHaveBeenCalledTimes(1);
    expect(utils[prop]).toHaveBeenCalledWith("Tester’s 'Fake' Pot");
    ['sync', 'connect', 'disconnect']
      .filter((other) => other !== prop)
      .forEach((other) => expect(utils[other as typeof prop]).not.toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('closes with the close button without calling anything', async () => {
    const {
      user, sync, connect, disconnect,
    } = setup();
    const dialog = await openConnection(user, 'Fake Test Account');

    await user.click(within(dialog).getByRole('button', { name: 'Close' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(sync).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
    expect(disconnect).not.toHaveBeenCalled();
  });

  it('closes with Escape', async () => {
    const { user } = setup();
    await openConnection(user, 'Fake Test Account');

    await user.keyboard('{Escape}');

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('stays open when the overlay is clicked', async () => {
    const { user } = setup();
    const dialog = await openConnection(user, 'Fake Test Account');

    // The content container sits behind the dialog and receives overlay clicks
    // eslint-disable-next-line testing-library/no-node-access
    const overlayContainer = dialog.parentElement as HTMLElement;
    await user.click(overlayContainer);

    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });
});

describe('sync in progress', () => {
  const syncButton = async (props: { syncing?: string[]; syncingAll?: boolean }) => {
    const user = userEvent.setup();
    render(
      <Connections
        connections={[makeConnection({ name: 'Fake One' }), makeConnection({ name: 'Fake Two' })]}
        connect={jest.fn()}
        disconnect={jest.fn()}
        sync={jest.fn()}
        {...props}
      />,
    );
    const dialog = await openConnection(user, 'Fake One');
    // While loading, the name starts with the spinner label
    return within(dialog).getByRole('button', { name: /Sync$/ });
  };

  it('shows Sync as loading and disabled while that connection syncs', async () => {
    const button = await syncButton({ syncing: ['Fake One'] });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('data-loading');
  });

  it('shows Sync as loading and disabled while all connections sync', async () => {
    const button = await syncButton({ syncingAll: true });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('data-loading');
  });

  it('leaves Sync enabled while another connection syncs', async () => {
    const button = await syncButton({ syncing: ['Fake Two'] });
    expect(button).toBeEnabled();
    expect(button).not.toHaveAttribute('data-loading');
  });
});

describe('disconnecting', () => {
  const name = "Tester’s 'Fake' Pot";

  const askToDisconnect = async () => {
    const utils = setup([makeConnection({ name: 'Fake One' }), makeConnection({ name })]);
    const dialog = await openConnection(utils.user, name);
    await utils.user.click(within(dialog).getByRole('button', { name: 'Disconnect' }));
    const confirm = await screen.findByRole('alertdialog');
    return { ...utils, dialog, confirm };
  };

  it('asks first, with Cancel focused', async () => {
    const { confirm, disconnect } = await askToDisconnect();

    expect(within(confirm).getByRole('banner')).toHaveTextContent(`Disconnect ${name}?`);
    expect(within(confirm).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    expect(within(confirm).getByRole('button', { name: 'Disconnect' })).toBeInTheDocument();
    expect(disconnect).not.toHaveBeenCalled();
  });

  it('disconnects on confirm and closes both dialogs', async () => {
    const {
      user, confirm, disconnect, sync, connect,
    } = await askToDisconnect();

    await user.click(within(confirm).getByRole('button', { name: 'Disconnect' }));

    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(disconnect).toHaveBeenCalledWith(name);
    expect(sync).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('does nothing on Cancel and goes back to the details', async () => {
    const { user, confirm, disconnect } = await askToDisconnect();

    await user.click(within(confirm).getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(screen.getByRole('dialog')).toHaveTextContent(name);
    expect(disconnect).not.toHaveBeenCalled();
  });

  it('does nothing on Escape', async () => {
    const { user, disconnect } = await askToDisconnect();

    await user.keyboard('{Escape}');

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(disconnect).not.toHaveBeenCalled();
  });
});
