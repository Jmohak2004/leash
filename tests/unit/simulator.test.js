import { expect, it } from 'vitest';
import { simulate, initial } from '../../src/simulator.js';

it('keeps approvals separate from automatic spend', () => {
  const pending = simulate(initial, 'report');
  expect(simulate(pending, 'approve')).toMatchObject({ balance: 700, spent: 0, pending: false });
  expect(simulate(pending, 'deny')).toMatchObject({ balance: 1000, pending: false });
});

it('freezes on the sixth quote and blocks further spending until reset', () => {
  const frozen = Array(6).fill('quote').reduce(simulate, initial);
  expect(frozen).toMatchObject({ frozen: true, balance: 500 });
  expect(simulate(frozen, 'quote').balance).toBe(500);
  expect(simulate(frozen, 'reset')).toEqual(initial);
  expect(simulate(initial, 'attack')).toMatchObject({ frozen: true, balance: 1000 });
});
