import { test, expect } from '@playwright/test';

// Pins AC7 (spec AC31): a group created via the web app is selectable from
// the CLI's web terminal, and vice versa, since both read the same deployed
// API. Follows the same two-URL pattern as terminal.spec.js (FACTORY_URL_
// TODO_CLI for the terminal) and web.spec.js (the default baseURL, FACTORY_
// URL_TODO_WEB, for the web app). The rest of groups' web-app behaviour
// (picker, badge, per-row move, filter chips, the Groups panel itself) is
// pinned in the sandbox instead, in test/groups.test.js, since it needs
// neither a browser nor a deployed environment.
//
// See test/groups.test.js's header comment for the #groups-btn/#groups-panel/
// #new-group-form/#new-group-name contract this test drives in the web app.

test("AC7: a group created via the web app is selectable from the CLI's web terminal", async ({ page }) => {
  const name = `WebGroup ${Date.now()}`;

  await page.goto('/');
  await page.locator('#groups-btn').click();
  await page.locator('#new-group-name').fill(name);
  await page.locator('#new-group-form button[type="submit"]').click();
  await expect(page.locator('#groups-panel')).toContainText(name);

  await page.goto(process.env.FACTORY_URL_TODO_CLI);
  await page.locator('#command').fill('group list');
  await page.locator('#command-form button[type="submit"]').click();
  await expect(page.locator('#output')).toContainText(name);
});

test("AC7: a group created via the CLI's web terminal is selectable from the web app", async ({ page }) => {
  const name = `TerminalGroup ${Date.now()}`;

  await page.goto(process.env.FACTORY_URL_TODO_CLI);
  await page.locator('#command').fill(`group add ${name}`);
  await page.locator('#command-form button[type="submit"]').click();
  await expect(page.locator('#output')).toContainText(name);

  await page.goto('/');
  await page.locator('#groups-btn').click();
  await expect(page.locator('#groups-panel')).toContainText(name);
  await expect(page.locator('#group-select')).toContainText(name);
});
