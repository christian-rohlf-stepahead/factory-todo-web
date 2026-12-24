import { defineConfig } from '@playwright/test';

// Every spec shares one deployed environment, and most of them add todos.
// The few that check the fresh deployment's exactly-three seeded todos run
// first, in their own project, so they never race a spec running alongside
// them that has just added one; everything else runs after them.
const SEEDED = /three seeded todos/;

export default defineConfig({
  testDir: '.',
  testMatch: 'e2e/**/*.spec.js',
  reporter: [['junit', { outputFile: '/out/junit.xml' }]],
  outputDir: '/out/visuals',
  use: {
    baseURL: process.env.FACTORY_URL_TODO_WEB,
    screenshot: 'on',
    trace: 'retain-on-failure',
    video: 'off',
  },
  projects: [
    { name: 'seeded', grep: SEEDED },
    { name: 'rest', grepInvert: SEEDED, dependencies: ['seeded'] },
  ],
});
