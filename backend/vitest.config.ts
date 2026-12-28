import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts', 'src/**/__tests__/*.test.ts'],
    globalSetup: ['src/__tests__/standInBundle.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts', 'src/**/__tests__/**', 'src/index.ts'],
    },
    // As the image and the LXC unit start the server: what Node's permission model refuses
    // there has to fail here as well. One test makes a named pipe with a child process, and
    // coverage is read through the inspector, so a run for coverage goes without all this.
    execArgv: process.argv.some((arg) => arg.startsWith('--coverage'))
      ? []
      : ['--permission', '--allow-fs-read=*', '--allow-fs-write=*', '--allow-child-process'],
    testTimeout: 10_000,
    restoreMocks: true,
  },
});
