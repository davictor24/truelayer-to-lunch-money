/* eslint-disable import/no-extraneous-dependencies */
// jest-dom adds custom jest matchers for asserting on DOM nodes.
// allows you to do things like:
// expect(element).toHaveTextContent(/react/i)
// learn more: https://github.com/testing-library/jest-dom
import '@testing-library/jest-dom';
import { configure } from '@testing-library/dom';
import { act } from '@testing-library/react';

// @testing-library/react 13 configures its own nested copy of @testing-library/dom,
// but user-event 14 uses the top-level copy. Give that copy the same act() wrappers
// so user-event interactions are wrapped like RTL's own fireEvent.
type ActGlobal = typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
const actGlobal = globalThis as ActGlobal;

configure({
  asyncWrapper: async (cb) => {
    const previous = actGlobal.IS_REACT_ACT_ENVIRONMENT;
    actGlobal.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      const result = await cb();
      return result;
    } finally {
      actGlobal.IS_REACT_ACT_ENVIRONMENT = previous;
    }
  },
  eventWrapper: (cb) => {
    let result;
    act(() => {
      result = cb();
    });
    return result;
  },
});

// React 18.3 deprecates react-dom/test-utils act(), which @testing-library/react 13
// still uses internally. The warning is not actionable without a dependency upgrade.
/* eslint-disable no-console */
// Assigned directly rather than with jest.spyOn so jest.restoreAllMocks() in a test
// file does not undo it.
const originalError = console.error;
beforeAll(() => {
  console.error = (...args: unknown[]) => {
    if (typeof args[0] === 'string' && args[0].includes('ReactDOMTestUtils.act` is deprecated')) {
      return;
    }
    originalError(...args);
  };
});
afterAll(() => {
  console.error = originalError;
});
/* eslint-enable no-console */
