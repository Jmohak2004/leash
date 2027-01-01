import { expect, it } from 'vitest';
import { simulate, initial } from '../../src/simulator.js';

it('keeps approvals separate from automatic spend', () => {
  const pending = simulate(initial, 'report');
  expect(simulate(pending, 'approve')).toMatchObject({ balance: 700, spent: 0, pending: false });
  expect(simulate(pending, 'deny')).toMatchObject({ balance: 1000, pending: false });
});

it('denying a report keeps the budget and balance', () => {
  const pending = simulate(initial, 'report');
  expect(simulate(pending, 'deny')).toMatchObject({ balance: 1000, spent: 0, pending: false, frozen: false });
});

it('freezes when a quote exceeds the daily automatic budget', () => {
  let s = initial;
  for (let i = 0; i < 5; i++) s = simulate(s, 'quote');
  expect(s).toMatchObject({ balance: 500, spent: 500, frozen: false });
  expect(simulate(s, 'quote')).toMatchObject({ balance: 500, spent: 500, frozen: true });
});

it('reports an insufficient balance for an approved report', () => {
  const pending = simulate({ ...initial, balance: 200 }, 'report');
  const out = simulate(pending, 'approve');
  expect(out).toMatchObject({ balance: 200, pending: true, frozen: false });
  expect(out.message).toMatch(/Insufficient balance/);
});

it('freezes on the sixth quote and blocks further spending until reset', () => {
  const frozen = Array(6).fill('quote').reduce(simulate, initial);
  expect(frozen).toMatchObject({ frozen: true, balance: 500 });
  expect(simulate(frozen, 'quote').balance).toBe(500);
  expect(simulate(frozen, 'reset')).toEqual(initial);
  expect(simulate(initial, 'attack')).toMatchObject({ frozen: true, balance: 1000 });
});
