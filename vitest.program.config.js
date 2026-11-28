import { defineConfig } from 'vitest/config';

// Runs the compiled Rust program on a local solana-test-validator.
export default defineConfig({
  test: {
    include: ['tests/program/**/*.test.js'],
    environment: 'node',
    globalSetup: ['tests/program/validator-setup.js'],
    testTimeout: 90_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
});
