import * as React from 'react';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import ColorModeSwitcher from './ColorModeSwitcher';
import { render } from '../test-utils';

beforeEach(() => {
  window.localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
  document.documentElement.style.colorScheme = '';
  document.body.className = '';
});

it('starts in light mode and offers to switch to dark', () => {
  render(<ColorModeSwitcher />);
  expect(screen.getByRole('button', { name: 'Switch to dark mode' })).toBeInTheDocument();
});

it('toggles between dark and light mode', async () => {
  const user = userEvent.setup();
  render(<ColorModeSwitcher />);

  await user.click(screen.getByRole('button', { name: 'Switch to dark mode' }));

  expect(screen.getByRole('button', { name: 'Switch to light mode' })).toBeInTheDocument();
  expect(document.documentElement).toHaveAttribute('data-theme', 'dark');
  expect(document.body).toHaveClass('chakra-ui-dark');

  await user.click(screen.getByRole('button', { name: 'Switch to light mode' }));

  expect(screen.getByRole('button', { name: 'Switch to dark mode' })).toBeInTheDocument();
  expect(document.documentElement).toHaveAttribute('data-theme', 'light');
  expect(document.body).toHaveClass('chakra-ui-light');
});

it('remembers the chosen mode', async () => {
  const user = userEvent.setup();
  const { unmount } = render(<ColorModeSwitcher />);

  await user.click(screen.getByRole('button', { name: 'Switch to dark mode' }));
  expect(window.localStorage.getItem('chakra-ui-color-mode')).toBe('dark');
  unmount();

  render(<ColorModeSwitcher />);
  expect(screen.getByRole('button', { name: 'Switch to light mode' })).toBeInTheDocument();
});

it('passes extra props through to the button', () => {
  render(<ColorModeSwitcher data-testid="switcher" isDisabled />);
  expect(screen.getByTestId('switcher')).toBeDisabled();
});
