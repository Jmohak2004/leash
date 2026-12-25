import { expect, it, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sqliteChallenges } from '../../server/challenges.js';
import { memoryChallenges } from '../../sdk/challenges.js';

const cleanup = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()();
});

function database() {
  const dir = mkdtempSync(join(tmpdir(), 'leash-store-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return () => {
    const store = sqliteChallenges(join(dir, 'merchant.sqlite'));
    cleanup.push(() => store.close());
    return store;
  };
}

it.each(['memory', 'sqlite'])('%s respects capacity, expiry and single-use signatures', type => {
  const store = type === 'memory' ? memoryChallenges() : database()();
  expect(store.issue('a', 'quote', 100, 1)).toBe(true);
  expect(store.issue('b', 'quote', 100, 1)).toBe(false);
  expect(store.matches('a', 'other price', 10)).toBe(false);
  expect(store.claim('a', 'other price', 'sig', 10, 100)).toBe(false);
  expect(store.claim('a', 'quote', 'sig', 10, 100)).toBe(true);
  expect(store.issue('b', 'quote', 100, 1)).toBe(true);
  expect(store.claim('b', 'quote', 'sig', 20, 100)).toBe(false);
  expect(store.matches('b', 'quote', 99)).toBe(true);
  expect(store.claim('b', 'quote', 'another', 100, 100)).toBe(false);
  store.prune(100);
  expect(store.issue('c', 'quote', 150, 1)).toBe(true);
});

it('survives restart and permits only one writer to redeem a pending quote', () => {
  const open = database();
  const original = open();
  original.issue('ref', 'terms', 100, 1);
  cleanup.pop()();
  const a = open(), b = open();
  expect(a.matches('ref', 'terms', 1)).toBe(true);
  expect(b.matches('ref', 'terms', 1)).toBe(true);
  expect(a.claim('ref', 'terms', 'payment', 2, 100)).toBe(true);
  expect(b.claim('ref', 'terms', 'other', 2, 100)).toBe(false);
  expect(open().matches('ref', 'terms', 3)).toBe(false);
});
