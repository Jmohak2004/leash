import { defineConfig } from 'vite';

export default defineConfig({
  base: process.env.VITE_BASE || '/leash/',
  build: { target: 'es2022' },
});
