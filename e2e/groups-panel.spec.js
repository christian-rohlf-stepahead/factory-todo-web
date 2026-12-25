import { test, expect } from '@playwright/test';

// Pins I-28 (the Groups panel stays usable with many groups) in a real
// browser: the panel fits the window at 1280x800 and 390x844 with 30 groups,
// only its list scrolls, its title, Close button, error and New group form
// stay put, it looks as before with 3 groups, and Escape closes it. Escape's
// behaviour is also pinned in the sandbox (test/groups-panel.test.js).
//
// The page's /api/groups and /api/tasks calls are answered by an in-memory
// fake here, so these tests neither depend on nor leave behind groups in the
// shared environment's data. The names are invented.

const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844 };
const NAMES = ['Garden', 'Travel', 'Errands', 'Books', 'Kitchen', 'Bills', 'Music', 'Fitness', 'Car', 'Gifts'];

async function fakeApi(page, count, { tasks = [] } = {}) {
  const store = {
    groups: Array.from({ length: count }, (_, i) => ({
      id: `g-${i + 1}`,
      name: i === 0 ? 'General' : `${NAMES[i % NAMES.length]} ${i + 1}`,
      isDefault: i === 0,
    })),
    nextId: count + 1,
    requests: [],
  };
  await page.route(/\/api\/groups(\/[^/?]+)?(\?.*)?$/, async (route) => {
    const req = route.request();
    const method = req.method();
    const id = new URL(req.url()).pathname.split('/')[3];
    store.requests.push({ method, id });
    const json = (status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (method === 'GET') return json(200, store.groups);
    if (method === 'POST') {
      const group = { id: `g-${store.nextId++}`, name: req.postDataJSON().name, isDefault: false };
      store.groups.push(group);
      return json(201, group);
    }
    const group = store.groups.find((g) => g.id === id);
    if (method === 'PATCH') {
      const body = req.postDataJSON();
      if (body.name !== undefined) group.name = body.name;
      if (body.isDefault) for (const g of store.groups) g.isDefault = g.id === id;
      return json(200, group);
    }
    if (method === 'DELETE') {
      if (group.isDefault) return json(409, { error: 'The default group cannot be deleted' });
      store.groups = store.groups.filter((g) => g.id !== id);
      return route.fulfill({ status: 204 });
    }
    return route.continue();
  });
  await page.route(/\/api\/tasks(\?.*)?$/, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(tasks) }),
  );
  return store;
}

async function openPanel(page, viewport, count, options) {
  await page.setViewportSize(viewport);
  const store = await fakeApi(page, count, options);
  await page.goto('/');
  await page.locator('#groups-btn').click();
  await expect(page.locator('#groups-panel')).toBeVisible();
  await expect(page.locator('#groups-list .group-row')).toHaveCount(count);
  return store;
}

const panel = (page) => page.locator('#groups-panel .modal-panel');
const list = (page) => page.locator('#groups-list');

async function box(locator) {
  return locator.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height };
  });
}

async function expectFullyInWindow(page, locator) {
  const b = await box(locator);
  const { width, height } = page.viewportSize();
  expect(b.top).toBeGreaterThanOrEqual(0);
  expect(b.left).toBeGreaterThanOrEqual(0);
  expect(b.bottom).toBeLessThanOrEqual(height);
  expect(b.right).toBeLessThanOrEqual(width);
}

async function fixedParts(page) {
  return Promise.all(
    [page.getByRole('heading', { name: 'Groups' }), page.locator('#close-groups-btn'), page.locator('#new-group-name'), page.locator('#new-group-form button[type="submit"]')].map(box),
  );
}

async function expectFixedPartsVisible(page) {
  for (const locator of [page.getByRole('heading', { name: 'Groups' }), page.locator('#close-groups-btn'), page.locator('#new-group-name'), page.locator('#new-group-form button[type="submit"]')]) {
    await expect(locator).toBeInViewport({ ratio: 1 });
    await expectFullyInWindow(page, locator);
  }
}

async function scrollListToEnd(page) {
  await list(page).evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
}

test('I-28 AC1-AC3: with 30 groups at 1280x800 the panel lies inside the window with title, Close and New group visible', async ({ page }) => {
  await openPanel(page, DESKTOP, 30);
  await expectFullyInWindow(page, panel(page));
  await expectFixedPartsVisible(page);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});

test('I-28 AC4: with 30 groups at 1280x800 Close hides the panel', async ({ page }) => {
  await openPanel(page, DESKTOP, 30);
  await page.locator('#close-groups-btn').click();
  await expect(page.locator('#groups-panel')).toBeHidden();
});

test('I-28 AC5: with 30 groups at 1280x800 adding a group shows it in the list and the Group picker', async ({ page }) => {
  await openPanel(page, DESKTOP, 30);
  await page.locator('#new-group-name').fill('Woodwork');
  await page.locator('#new-group-form button[type="submit"]').click();
  await expect(list(page)).toContainText('Woodwork');
  await expect(page.locator('#group-select')).toContainText('Woodwork');
});

test('I-28 AC6/AC7: scrolling the list brings the last group into view while the fixed parts stay put', async ({ page }) => {
  await openPanel(page, DESKTOP, 30);
  const before = await fixedParts(page);
  const last = page.locator('#groups-list .group-row').last();
  await expect(last).not.toBeInViewport({ ratio: 1 });
  await list(page).hover();
  await page.mouse.wheel(0, 5000);
  await expect(last).toBeInViewport({ ratio: 1 });
  expect(await fixedParts(page)).toEqual(before);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});

test('I-28 AC8: at the end of the list, rename, Set default and Delete each take effect', async ({ page }) => {
  await openPanel(page, DESKTOP, 30);
  await scrollListToEnd(page);
  const last = page.locator('#groups-list .group-row').last();
  const lastId = await last.getAttribute('data-group-id');
  await last.locator('.group-name-input').fill('Holidays');
  await last.locator('.group-name-input').press('Enter');
  await expect(page.locator(`[data-group-id="${lastId}"]`)).toContainText('Holidays');
  await page.locator(`[data-group-id="${lastId}"] .group-default-btn`).click();
  await expect(page.locator(`[data-group-id="${lastId}"] .group-default-btn`)).toHaveAttribute('aria-pressed', 'true');
  await page.locator('[data-group-id="g-29"] .group-delete-btn').click();
  await expect(page.locator('[data-group-id="g-29"]')).toHaveCount(0);
  await expect(page.locator('#groups-list .group-row')).toHaveCount(29);
});

test('I-28 AC9: refusing to delete the default group shows the message inside the window with New group visible', async ({ page }) => {
  await openPanel(page, DESKTOP, 30);
  await page.locator('[data-group-id="g-1"] .group-delete-btn').click();
  const error = page.locator('#groups-panel .group-error');
  await expect(error).toBeVisible();
  await expectFullyInWindow(page, error);
  await expectFullyInWindow(page, panel(page));
  await expectFixedPartsVisible(page);
});

test('I-28 AC10-AC13: with 30 groups at 390x844 the panel fits, nothing scrolls sideways, and Close, Add and the list work', async ({ page }) => {
  await openPanel(page, PHONE, 30);
  await expectFullyInWindow(page, panel(page));
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await expectFixedPartsVisible(page);

  const before = await fixedParts(page);
  await scrollListToEnd(page);
  await expect(page.locator('#groups-list .group-row').last()).toBeInViewport({ ratio: 1 });
  expect(await fixedParts(page)).toEqual(before);
  await expectFixedPartsVisible(page);

  await page.locator('#new-group-name').fill('Woodwork');
  await page.locator('#new-group-form button[type="submit"]').click();
  await expect(list(page)).toContainText('Woodwork');
  await expectFixedPartsVisible(page);

  await page.locator('#close-groups-btn').click();
  await expect(page.locator('#groups-panel')).toBeHidden();
});

test('I-28 AC14/AC15: with 3 groups at 1280x800 nothing scrolls, there is no gap, and the panel is centred and at most 448px wide', async ({ page }) => {
  await openPanel(page, DESKTOP, 3);
  const scroll = await list(page).evaluate((el) => ({ scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }));
  expect(scroll.scrollHeight).toBeLessThanOrEqual(scroll.clientHeight);
  const lastRow = await box(page.locator('#groups-list .group-row').last());
  const form = await box(page.locator('#new-group-form'));
  expect(form.top - lastRow.bottom).toBeLessThanOrEqual(16 + 1);
  const p = await box(panel(page));
  expect(p.width).toBeLessThanOrEqual(448);
  expect(Math.abs(p.left + p.width / 2 - DESKTOP.width / 2)).toBeLessThanOrEqual(1);
  expect(Math.abs(p.top + p.height / 2 - DESKTOP.height / 2)).toBeLessThanOrEqual(1);
});

test('I-28 AC16/AC19: Escape closes the panel and the Groups button opens it again', async ({ page }) => {
  await openPanel(page, DESKTOP, 30);
  await page.keyboard.press('Escape');
  await expect(page.locator('#groups-panel')).toBeHidden();
  await page.locator('#groups-btn').click();
  await expect(page.locator('#groups-panel')).toBeVisible();
});

test('I-28 AC17: Escape in New group with text typed closes the panel and adds nothing', async ({ page }) => {
  const store = await openPanel(page, DESKTOP, 3);
  await page.locator('#new-group-name').fill('Woodwork');
  await page.locator('#new-group-name').press('Escape');
  await expect(page.locator('#groups-panel')).toBeHidden();
  await page.waitForTimeout(300);
  expect(store.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
});

test("I-28 AC18: Escape in a group's name field closes the panel and keeps the typed rename, as Close does", async ({ page }) => {
  await openPanel(page, DESKTOP, 3);
  await page.locator('[data-group-id="g-2"] .group-name-input').fill('Holidays');
  await page.locator('[data-group-id="g-2"] .group-name-input').press('Escape');
  await expect(page.locator('#groups-panel')).toBeHidden();
  await expect(page.locator('#group-select')).toContainText('Holidays');
});

test('I-28 AC20: with the panel closed, Escape still closes a todo colour palette', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await fakeApi(page, 3, {
    tasks: [{ id: 't-1', title: 'Repot the fern', completed: false, priority: 'normal', tags: [], groupId: 'g-1', groupName: 'General', colour: '' }],
  });
  await page.goto('/');
  await page.locator('#todo-list li .colour-edit').first().click();
  await expect(page.locator('#colour-palette')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#colour-palette')).toBeHidden();
  await expect(page.locator('#groups-panel')).toBeHidden();
});
