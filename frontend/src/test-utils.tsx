/* eslint-disable import/no-extraneous-dependencies */
import * as React from 'react';
import { render, RenderOptions } from '@testing-library/react';
import { ChakraProvider, theme } from '@chakra-ui/react';
import { Connection } from './services/truelayer';

function AllProviders({ children }: { children?: React.ReactNode }) {
  return <ChakraProvider theme={theme}>{children}</ChakraProvider>;
}

const customRender = (
  ui: React.ReactElement,
  options?: RenderOptions,
) => render(ui, { wrapper: AllProviders, ...options });

export { customRender as render };

export const MINUTE = 60 * 1000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export function makeConnection(overrides: Partial<Connection> = {}): Connection {
  return {
    name: 'Fake Test Account',
    last_synced: Date.now() - 2 * HOUR,
    expires_at: Date.now() + 10 * DAY,
    provider: {
      name: 'Mock Bank',
      logo_url: 'https://logos.example.test/mock-bank.png',
    },
    ...overrides,
  };
}

/** A minimal stand-in for the parts of a fetch Response the app uses. */
export function mockResponse(status: number, body?: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  } as unknown as Response;
}

export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * Replaces window.location with a plain, writable object so tests can read
 * origin/pathname and observe the redirect assignment. Returns a restore function.
 */
export function mockWindowLocation(origin = 'https://frontend.example.test', pathname = '/') {
  const original = window.location;
  Object.defineProperty(window, 'location', {
    configurable: true,
    writable: true,
    value: { origin, pathname, href: `${origin}${pathname}` },
  });
  return () => {
    Object.defineProperty(window, 'location', {
      configurable: true,
      writable: true,
      value: original,
    });
  };
}
