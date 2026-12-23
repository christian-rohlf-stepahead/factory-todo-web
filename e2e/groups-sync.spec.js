import { test, expect } from '@playwright/test';

// I-26: group changes made on the page show at once everywhere on it, and a
// move or add the API refuses shows the API's reason instead of a broken
// row. Data is set up and cleaned up through the web app's own /api proxy
// (the same requests another tab would send); the default group is put back
// afterwards so the other specs see the deployment as they expect.

const stamp = () => `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

async function api(request, method, path, data) {
  const res = await request.fetch(`/api${path}`, { method, data });
  const text = await res.text();
  return { status: res.status(), body: text ? JSON.parse(text) : null };
}

async function setup(request) {
  const created = { groups: [], tasks: [] };
  const groups = (await api(request, 'GET', '/groups')).body;
  const originalDefault = groups.find((g) => g.isDefault);
  return {
    originalDefault,
    async group(name) {
      const { body } = await api(request, 'POST', '/groups', { name });
      created.groups.push(body.id);
      return body;
    },
    async todo(title, groupId) {
      const { body } = await api(request, 'POST', '/tasks', { title, groupId });
      created.tasks.push(body.id);
      return body;
    },
    track(kind, id) {
      created[kind].push(id);
    },
    async cleanup() {
      if (originalDefault) await api(request, 'PATCH', `/groups/${originalDefault.id}`, { isDefault: true });
      for (const id of created.tasks) await api(request, 'DELETE', `/tasks/${id}`);
      for (const id of created.groups) await api(request, 'DELETE', `/groups/${id}`);
    },
  };
}

const row = (page, title) => page.locator('#todo-list li', { hasText: title });
const optionTexts = (select) => select.evaluate((el) => [...el.options].map((o) => o.textContent));
const choose = (select, value) =>
  select.evaluate((el, v) => {
    el.value = v;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, value);

test('AC18/AC19/AC20: renaming a group shows the new name on its todos, in every move list, the picker and the chips', async ({ page, request }) => {
  const data = await setup(request);
  try {
    const group = await data.group(`Rename me ${stamp()}`);
    const title = `Todo in a renamed group ${stamp()}`;
    await data.todo(title, group.id);
    const newName = `Renamed ${stamp()}`;

    await page.goto('/');
    await expect(row(page, title).locator('.badge-group')).toHaveText(group.name);
    await page.locator('#groups-btn').click();
    const input = page.locator(`[data-group-id="${group.id}"] .group-name-input`);
    await input.fill(newName);
    await input.dispatchEvent('change');
    await expect(page.locator(`#groups-list [data-group-id="${group.id}"]`)).toContainText(newName);
    await page.locator('#close-groups-btn').click();

    await expect(row(page, title).locator('.badge-group')).toHaveText(newName);
    for (const select of await page.locator('#todo-list li .group-edit').all()) {
      const names = await optionTexts(select);
      expect(names).toContain(newName);
      expect(names).not.toContain(group.name);
    }
    expect(await optionTexts(page.locator('#group-select'))).toContain(newName);
    await expect(page.locator('#group-filters')).toContainText(newName);
  } finally {
    await data.cleanup();
  }
});

test('AC21/AC22: making another group default selects it in the picker, and an untouched add lands in it', async ({ page, request }) => {
  const data = await setup(request);
  try {
    const group = await data.group(`New default ${stamp()}`);
    await page.goto('/');
    await page.locator('#groups-btn').click();
    await page.locator(`[data-group-id="${group.id}"] .group-default-btn`).click();
    await expect(page.locator(`[data-group-id="${group.id}"] .group-default-btn`)).toHaveAttribute('aria-pressed', 'true');
    await page.locator('#close-groups-btn').click();
    await expect(page.locator('#group-select')).toHaveValue(group.id);

    const title = `Added to the new default ${stamp()}`;
    await page.locator('#title-input').fill(title);
    await page.locator('#add-form button[type="submit"]').click();
    await expect(row(page, title).locator('.badge-group')).toHaveText(group.name);
    const added = (await api(request, 'GET', '/tasks')).body.find((t) => t.title === title);
    if (added) data.track('tasks', added.id);
  } finally {
    await data.cleanup();
  }
});

test('AC23/AC24: a created group appears in every move list, a deleted one leaves them all', async ({ page, request }) => {
  const data = await setup(request);
  try {
    const title = `Todo with a move list ${stamp()}`;
    await data.todo(title);
    const name = `Fresh group ${stamp()}`;

    await page.goto('/');
    await expect(row(page, title)).toBeVisible();
    await page.locator('#groups-btn').click();
    await page.locator('#new-group-name').fill(name);
    await page.locator('#new-group-form button[type="submit"]').click();
    await expect(page.locator('#groups-list')).toContainText(name);
    const created = (await api(request, 'GET', '/groups')).body.find((g) => g.name === name);
    data.track('groups', created.id);

    for (const select of await page.locator('#todo-list li .group-edit').all()) {
      expect(await optionTexts(select)).toContain(name);
    }

    await page.locator(`[data-group-id="${created.id}"] .group-delete-btn`).click();
    await expect(page.locator('#groups-list')).not.toContainText(name);
    for (const select of await page.locator('#todo-list li .group-edit').all()) {
      expect(await optionTexts(select)).not.toContain(name);
    }
  } finally {
    await data.cleanup();
  }
});

test('AC25/AC26/AC29: a move into a group deleted in another tab keeps the row and shows the reason; the next move clears it', async ({ page, request }) => {
  const data = await setup(request);
  try {
    const home = await data.group(`Home ${stamp()}`);
    const doomed = await data.group(`Deleted elsewhere ${stamp()}`);
    const title = `Todo moved into a deleted group ${stamp()}`;
    await data.todo(title, home.id);

    await page.goto('/');
    const li = row(page, title);
    await expect(li.locator('.badge-group')).toHaveText(home.name);
    expect((await api(request, 'DELETE', `/groups/${doomed.id}`)).status).toBe(204);

    await choose(li.locator('.group-edit'), doomed.id);
    await expect(li.locator('.move-error')).not.toBeEmpty();
    await expect(li).toContainText(title);
    await expect(li.locator('.badge-group')).toHaveText(home.name);
    await expect(li.locator('.group-edit')).toHaveValue(home.id);

    await choose(li.locator('.group-edit'), data.originalDefault.id);
    await expect(li.locator('.badge-group')).toHaveText(data.originalDefault.name);
    await expect(li.locator('.move-error')).toHaveCount(0);
  } finally {
    await data.cleanup();
  }
});

test('AC27/AC28/AC29: an add into a group deleted in another tab adds no row, keeps the title and shows the reason; the next add clears it', async ({ page, request }) => {
  const data = await setup(request);
  try {
    const doomed = await data.group(`Deleted before adding ${stamp()}`);
    const title = `Refused todo ${stamp()}`;

    await page.goto('/');
    await choose(page.locator('#group-select'), doomed.id);
    expect((await api(request, 'DELETE', `/groups/${doomed.id}`)).status).toBe(204);
    const rowsBefore = await page.locator('#todo-list li').count();

    await page.locator('#title-input').fill(title);
    await page.locator('#add-form button[type="submit"]').click();
    await expect(page.locator('#add-form .add-error')).not.toBeEmpty();
    await expect(page.locator('#title-input')).toHaveValue(title);
    await expect(page.locator('#todo-list li')).toHaveCount(rowsBefore);
    for (const text of await page.locator('#todo-list li').allTextContents()) expect(text.trim()).not.toBe('');

    await choose(page.locator('#group-select'), data.originalDefault.id);
    await page.locator('#add-form button[type="submit"]').click();
    await expect(row(page, title)).toBeVisible();
    await expect(page.locator('#add-form .add-error')).toHaveCount(0);
    const added = (await api(request, 'GET', '/tasks')).body.find((t) => t.title === title);
    if (added) data.track('tasks', added.id);
  } finally {
    await data.cleanup();
  }
});
