import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createServer } from '../src/server.js';
import { listenUnixServer, unixRequest, createUnixFetch, startFakeApi } from './helpers/unixHttp.js';

// Pins I-20 W3 (Surface groups in the web app), per the recorded answers to
// Q3 (groups join the existing overdue/tag filter row as chips, plus a
// per-row badge and an add-form picker) and Q4 (a single "Groups" panel for
// create/rename/delete/set-default). These drive the real frontend (served
// by the web server) and its own script inside jsdom, the same way
// test/frontend.test.js does, so they run with neither a browser nor a
// deployed environment. AC31 (spec)/AC7 (this item) — the cross-repo check
// that a group created in one surface is usable from the other — needs a
// real deployment and is pinned separately in e2e/groups.spec.js.
//
// Neither Q3 nor Q4's mocks (r1/layout-chips.html, r1/manage-modal.html)
// commit to exact element ids, so this suite fixes a concrete contract for
// the build to meet, following this project's own naming conventions
// (see concerns.json): a `#group-select` picker in the add form; a
// `.badge-group` badge and a `.group-edit` move control per todo row; a
// `#group-filters` chip row (one `button[data-group="<id>"]` per group); and
// a `#groups-btn` that opens `#groups-panel`, listing each group as
// `[data-group-id="<id>"]` with a `.group-name-input` to rename, a
// `.group-default-btn` to set it default (reflected via aria-pressed), a
// `.group-delete-btn` to delete it, a `.group-error` for an inline refusal,
// and a `#new-group-form` (submitted via its own `button[type="submit"]`,
// the same shape as `#add-form`) with a `#new-group-name` field to create one.
//
// Choosing a group other than the preselected default must appear in the
// POST /tasks body as "groupId" (pinned below); whether the client also
// sends "groupId" when the default is left unchanged is left to the build
// (see concerns.json) precisely so the exact-body assertions in
// frontend.test.js, redesign.test.js, layout.test.js, animations.test.js and
// incremental-render.test.js keep pinning an add that doesn't touch groups.

const FAKE_API_URL = 'http://todo-api.internal:3000';

const GENERAL = { id: 'g-general', name: 'General', isDefault: true };
const WORK = { id: 'g-work', name: 'Work', isDefault: false };

async function startWebServer({ agent } = {}) {
  const server = await createServer({ apiUrl: FAKE_API_URL, agent });
  return listenUnixServer(server);
}

function flush(times = 10) {
  return new Promise((resolve) => {
    let i = 0;
    const tick = () => {
      i += 1;
      if (i >= times) resolve();
      else setImmediate(tick);
    };
    tick();
  });
}

async function loadPage(webSocketPath) {
  const htmlRes = await unixRequest(webSocketPath, { path: '/' });
  const jsRes = await unixRequest(webSocketPath, { path: '/app.js' });
  const dom = new JSDOM(htmlRes.text, {
    url: 'http://todo-web.local/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
  });
  dom.window.fetch = createUnixFetch(webSocketPath);
  dom.window.eval(jsRes.text);
  dom.window.document.dispatchEvent(new dom.window.Event('DOMContentLoaded'));
  await flush();
  return dom;
}

function isoDateOffset(days) {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function parseRequestUrl(url) {
  const [pathname, search] = url.split('?');
  return { pathname, params: new URLSearchParams(search || '') };
}

function openGroupsPanel(document, dom) {
  const openBtn = document.getElementById('groups-btn');
  assert.ok(openBtn, 'expected a "Groups" control to open the management panel');
  openBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
}

test("AC1: the add-form's group picker lists every group and preselects the current default group", async (t) => {
  const api = await startFakeApi(
    async ({ method, url }) => {
      if (method === 'GET' && url === '/tasks') return { status: 200, body: [] };
      throw new Error(`unexpected request: ${method} ${url}`);
    },
    { groups: [GENERAL, WORK] },
  );
  t.after(api.close);
  const web = await startWebServer({ agent: api.agent });
  t.after(web.close);

  const dom = await loadPage(web.socketPath);
  const { document } = dom.window;

  const groupSelect = document.querySelector('#group-select');
  assert.ok(groupSelect, 'expected a #group-select group picker in the add form');
  const optionValues = [...groupSelect.options].map((option) => option.value).sort();
  assert.deepEqual(optionValues, [GENERAL.id, WORK.id].sort(), 'expected the picker to list every group');
  assert.equal(groupSelect.value, GENERAL.id, 'expected the picker to preselect the current default group');
});

test('AC1: choosing a different group in the add form assigns the created todo to that group', async (t) => {
  const created = {
    id: 'new1',
    title: 'Plan offsite',
    completed: false,
    due: null,
    priority: 'normal',
    tags: [],
    groupId: WORK.id,
    groupName: WORK.name,
  };
  const api = await startFakeApi(
    async ({ method, url, body }) => {
      if (method === 'GET' && url === '/tasks') return { status: 200, body: [] };
      if (method === 'POST' && url === '/tasks') {
        assert.equal(body.groupId, WORK.id, "expected the POST body to carry the chosen group's id");
        return { status: 201, body: created };
      }
      throw new Error(`unexpected request: ${method} ${url}`);
    },
    { groups: [GENERAL, WORK] },
  );
  t.after(api.close);
  const web = await startWebServer({ agent: api.agent });
  t.after(web.close);

  const dom = await loadPage(web.socketPath);
  const { document } = dom.window;

  const groupSelect = document.querySelector('#group-select');
  assert.ok(groupSelect, 'expected a #group-select group picker in the add form');
  groupSelect.value = WORK.id;
  groupSelect.dispatchEvent(new dom.window.Event('change'));

  document.querySelector('#title-input').value = 'Plan offsite';
  document.querySelector('#add-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await flush();

  const item = document.querySelector('#todo-list li[data-id="new1"]');
  assert.ok(item, 'expected the newly added todo to appear in the list');
  assert.match(item.textContent, new RegExp(WORK.name), 'expected the new row to show the chosen group');
});

test("AC2: every todo row shows its group, from the task's groupName", async (t) => {
  const taskA = {
    id: 't1',
    title: 'Buy milk',
    completed: false,
    due: null,
    priority: 'normal',
    tags: [],
    groupId: GENERAL.id,
    groupName: GENERAL.name,
  };
  const taskB = {
    id: 't2',
    title: 'File report',
    completed: false,
    due: null,
    priority: 'normal',
    tags: [],
    groupId: WORK.id,
    groupName: WORK.name,
  };
  const api = await startFakeApi(
    async ({ method, url }) => {
      if (method === 'GET' && url === '/tasks') return { status: 200, body: [taskA, taskB] };
      throw new Error(`unexpected request: ${method} ${url}`);
    },
    { groups: [GENERAL, WORK] },
  );
  t.after(api.close);
  const web = await startWebServer({ agent: api.agent });
  t.after(web.close);

  const dom = await loadPage(web.socketPath);
  const { document } = dom.window;

  const rowA = document.querySelector('#todo-list li[data-id="t1"]');
  const rowB = document.querySelector('#todo-list li[data-id="t2"]');
  assert.ok(rowA && rowB, 'expected both todos to be rendered');

  const badgeA = rowA.querySelector('.badge-group');
  const badgeB = rowB.querySelector('.badge-group');
  assert.ok(badgeA, 'expected a group badge on the first row');
  assert.ok(badgeB, 'expected a group badge on the second row');
  assert.equal(badgeA.textContent.trim(), GENERAL.name);
  assert.equal(badgeB.textContent.trim(), WORK.name);
});

test("AC3: moving a todo to another group via its row control updates the row, matching what GET /tasks returns afterward", async (t) => {
  let current = {
    id: 't1',
    title: 'Buy milk',
    completed: false,
    due: null,
    priority: 'normal',
    tags: [],
    groupId: GENERAL.id,
    groupName: GENERAL.name,
  };
  const api = await startFakeApi(
    async ({ method, url, body }) => {
      if (method === 'GET' && url === '/tasks') return { status: 200, body: [current] };
      if (method === 'PATCH' && url === '/tasks/t1') {
        assert.equal(body.groupId, WORK.id, "expected the move control to PATCH the chosen group's id");
        current = { ...current, groupId: WORK.id, groupName: WORK.name };
        return { status: 200, body: current };
      }
      throw new Error(`unexpected request: ${method} ${url}`);
    },
    { groups: [GENERAL, WORK] },
  );
  t.after(api.close);
  const web = await startWebServer({ agent: api.agent });
  t.after(web.close);

  const dom = await loadPage(web.socketPath);
  const { document } = dom.window;

  const row = document.querySelector('#todo-list li[data-id="t1"]');
  assert.ok(row, 'expected the todo to be rendered');
  const moveControl = row.querySelector('.group-edit');
  assert.ok(moveControl, 'expected a per-row control to move the todo to another group');
  assert.equal(moveControl.value, GENERAL.id, "expected the control to start on the todo's current group");

  moveControl.value = WORK.id;
  moveControl.dispatchEvent(new dom.window.Event('change'));
  await flush();

  const updatedRow = document.querySelector('#todo-list li[data-id="t1"]');
  assert.ok(updatedRow, 'expected the todo to still be in the list');
  assert.match(updatedRow.textContent, new RegExp(WORK.name), 'expected the row to show the new group');

  const res = await unixRequest(web.socketPath, { path: '/api/tasks' });
  assert.deepEqual(res.json(), [current], 'expected a later GET /tasks to reflect the same group move');
});

test('AC4: the Groups panel lists every group and lets a person create a new one', async (t) => {
  const created = { id: 'g-home', name: 'Home', isDefault: false };
  const api = await startFakeApi(
    async ({ method, url, body }) => {
      if (method === 'GET' && url === '/tasks') return { status: 200, body: [] };
      if (method === 'POST' && url === '/groups') {
        assert.equal(body.name, 'Home');
        return { status: 201, body: created };
      }
      throw new Error(`unexpected request: ${method} ${url}`);
    },
    { groups: [GENERAL, WORK] },
  );
  t.after(api.close);
  const web = await startWebServer({ agent: api.agent });
  t.after(web.close);

  const dom = await loadPage(web.socketPath);
  const { document } = dom.window;

  openGroupsPanel(document, dom);
  await flush();

  const panel = document.getElementById('groups-panel');
  assert.ok(panel, 'expected a Groups panel');
  assert.equal(panel.hidden, false, 'expected the panel to be visible after opening it');
  for (const group of [GENERAL, WORK]) {
    assert.ok(panel.querySelector(`[data-group-id="${group.id}"]`), `expected the panel to list ${group.name}`);
  }

  const nameInput = document.getElementById('new-group-name');
  assert.ok(nameInput, 'expected a field to name a new group');
  nameInput.value = 'Home';
  document.getElementById('new-group-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await flush();

  assert.ok(
    panel.querySelector(`[data-group-id="${created.id}"]`),
    'expected the newly created group to appear in the panel',
  );
});

test('AC4: renaming a group from the Groups panel saves the new name', async (t) => {
  const renamed = { ...WORK, name: 'Errands' };
  const api = await startFakeApi(
    async ({ method, url, body }) => {
      if (method === 'GET' && url === '/tasks') return { status: 200, body: [] };
      if (method === 'PATCH' && url === `/groups/${WORK.id}`) {
        assert.equal(body.name, 'Errands');
        return { status: 200, body: renamed };
      }
      throw new Error(`unexpected request: ${method} ${url}`);
    },
    { groups: [GENERAL, WORK] },
  );
  t.after(api.close);
  const web = await startWebServer({ agent: api.agent });
  t.after(web.close);

  const dom = await loadPage(web.socketPath);
  const { document } = dom.window;

  openGroupsPanel(document, dom);
  await flush();

  const row = document.querySelector(`[data-group-id="${WORK.id}"]`);
  assert.ok(row, 'expected the group to be listed in the panel');
  const nameInput = row.querySelector('.group-name-input');
  assert.ok(nameInput, 'expected a rename field on the group row');
  nameInput.value = 'Errands';
  nameInput.dispatchEvent(new dom.window.Event('change'));
  await flush();

  assert.match(
    document.querySelector(`[data-group-id="${WORK.id}"]`).textContent,
    /Errands/,
    'expected the panel to show the renamed group',
  );
});

test('AC4: marking a group as default from the Groups panel sets it as the default', async (t) => {
  const newDefault = { ...WORK, isDefault: true };
  const api = await startFakeApi(
    async ({ method, url, body }) => {
      if (method === 'GET' && url === '/tasks') return { status: 200, body: [] };
      if (method === 'PATCH' && url === `/groups/${WORK.id}`) {
        assert.deepEqual(body, { isDefault: true });
        return { status: 200, body: newDefault };
      }
      throw new Error(`unexpected request: ${method} ${url}`);
    },
    { groups: [GENERAL, WORK] },
  );
  t.after(api.close);
  const web = await startWebServer({ agent: api.agent });
  t.after(web.close);

  const dom = await loadPage(web.socketPath);
  const { document } = dom.window;

  openGroupsPanel(document, dom);
  await flush();

  const row = document.querySelector(`[data-group-id="${WORK.id}"]`);
  assert.ok(row, 'expected the group to be listed in the panel');
  const defaultBtn = row.querySelector('.group-default-btn');
  assert.ok(defaultBtn, 'expected a "set as default" control on the group row');
  defaultBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  await flush();

  assert.equal(
    document.querySelector(`[data-group-id="${WORK.id}"] .group-default-btn`).getAttribute('aria-pressed'),
    'true',
    'expected the panel to mark the newly default group',
  );
  assert.equal(
    document.querySelector(`[data-group-id="${GENERAL.id}"] .group-default-btn`).getAttribute('aria-pressed'),
    'false',
    'expected the previous default to no longer be marked default',
  );
});

test('AC4: deleting an empty, non-default group from the Groups panel removes it from the panel', async (t) => {
  const api = await startFakeApi(
    async ({ method, url }) => {
      if (method === 'GET' && url === '/tasks') return { status: 200, body: [] };
      if (method === 'DELETE' && url === `/groups/${WORK.id}`) return { status: 204, body: undefined };
      throw new Error(`unexpected request: ${method} ${url}`);
    },
    { groups: [GENERAL, WORK] },
  );
  t.after(api.close);
  const web = await startWebServer({ agent: api.agent });
  t.after(web.close);

  const dom = await loadPage(web.socketPath);
  const { document } = dom.window;

  openGroupsPanel(document, dom);
  await flush();

  const row = document.querySelector(`[data-group-id="${WORK.id}"]`);
  assert.ok(row, 'expected the group to be listed in the panel');
  const deleteBtn = row.querySelector('.group-delete-btn');
  assert.ok(deleteBtn, 'expected a delete control on the group row');
  deleteBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  await flush();

  assert.equal(
    document.querySelector(`[data-group-id="${WORK.id}"]`),
    null,
    'expected the deleted group to be removed from the panel',
  );
});

test('AC5: a group filter chip narrows the visible todos to one group at a time', async (t) => {
  const home = {
    id: 'h1',
    title: 'Buy milk',
    completed: false,
    due: null,
    priority: 'normal',
    tags: [],
    groupId: GENERAL.id,
    groupName: GENERAL.name,
  };
  const work = {
    id: 'w1',
    title: 'File report',
    completed: false,
    due: null,
    priority: 'normal',
    tags: [],
    groupId: WORK.id,
    groupName: WORK.name,
  };
  const api = await startFakeApi(
    async ({ method, url }) => {
      const { pathname, params } = parseRequestUrl(url);
      assert.equal(method, 'GET');
      assert.equal(pathname, '/tasks');
      if (params.get('group') === WORK.id) return { status: 200, body: [work] };
      if (!params.has('group')) return { status: 200, body: [home, work] };
      throw new Error(`unexpected query: ${url}`);
    },
    { groups: [GENERAL, WORK] },
  );
  t.after(api.close);
  const web = await startWebServer({ agent: api.agent });
  t.after(web.close);

  const dom = await loadPage(web.socketPath);
  const { document } = dom.window;
  assert.equal(document.querySelectorAll('#todo-list li').length, 2, 'expected both todos before filtering');

  const chip = document.querySelector(`#group-filters button[data-group="${WORK.id}"]`);
  assert.ok(chip, 'expected a filter chip for the "Work" group');
  assert.equal(chip.getAttribute('aria-pressed'), 'false', 'expected the group filter to start inactive');

  chip.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  await flush();

  const ids = [...document.querySelectorAll('#todo-list li')].map((li) => li.dataset.id);
  assert.deepEqual(ids, ['w1'], 'expected the list to narrow to only the "Work" group\'s todos');
  assert.equal(chip.getAttribute('aria-pressed'), 'true', 'expected the active group filter to be marked pressed');
});

test('AC5: the group filter combines with the existing tag and overdue filters', async (t) => {
  const match = {
    id: 'm1',
    title: 'Renew permit',
    completed: false,
    due: isoDateOffset(-2),
    priority: 'normal',
    tags: ['errands'],
    groupId: WORK.id,
    groupName: WORK.name,
  };
  const other = {
    id: 'o1',
    title: 'Water plants',
    completed: false,
    due: null,
    priority: 'normal',
    tags: [],
    groupId: GENERAL.id,
    groupName: GENERAL.name,
  };
  const api = await startFakeApi(
    async ({ method, url }) => {
      const { pathname, params } = parseRequestUrl(url);
      assert.equal(method, 'GET');
      assert.equal(pathname, '/tasks');
      if (!params.has('group') && !params.has('tag') && !params.has('overdue')) {
        return { status: 200, body: [match, other] };
      }
      if (params.get('group') === WORK.id && !params.has('tag') && !params.has('overdue')) {
        return { status: 200, body: [match] };
      }
      if (params.get('group') === WORK.id && params.get('tag') === 'errands' && !params.has('overdue')) {
        return { status: 200, body: [match] };
      }
      if (params.get('group') === WORK.id && params.get('tag') === 'errands' && params.get('overdue') === 'true') {
        return { status: 200, body: [match] };
      }
      throw new Error(`unexpected query: ${url}`);
    },
    { groups: [GENERAL, WORK] },
  );
  t.after(api.close);
  const web = await startWebServer({ agent: api.agent });
  t.after(web.close);

  const dom = await loadPage(web.socketPath);
  const { document } = dom.window;

  document
    .querySelector(`#group-filters button[data-group="${WORK.id}"]`)
    .dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  await flush();
  document
    .querySelector('#tag-filters button[data-tag="errands"]')
    .dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  await flush();
  document.querySelector('#filter-overdue').dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  await flush();

  const ids = [...document.querySelectorAll('#todo-list li')].map((li) => li.dataset.id);
  assert.deepEqual(ids, ['m1'], 'expected the group filter to combine with the tag and overdue filters');
});

test("AC6: deleting a group that still has todos shows the API's refusal message in the panel instead of silently doing nothing", async (t) => {
  const refusal = 'Cannot delete group "Work": it still has 2 todo(s). Move them out first.';
  const api = await startFakeApi(
    async ({ method, url }) => {
      if (method === 'GET' && url === '/tasks') return { status: 200, body: [] };
      if (method === 'DELETE' && url === `/groups/${WORK.id}`) return { status: 409, body: { error: refusal } };
      throw new Error(`unexpected request: ${method} ${url}`);
    },
    { groups: [GENERAL, WORK] },
  );
  t.after(api.close);
  const web = await startWebServer({ agent: api.agent });
  t.after(web.close);

  const dom = await loadPage(web.socketPath);
  const { document } = dom.window;

  openGroupsPanel(document, dom);
  await flush();

  const row = document.querySelector(`[data-group-id="${WORK.id}"]`);
  assert.ok(row, 'expected the group to be listed in the panel');
  row.querySelector('.group-delete-btn').dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  await flush();

  assert.ok(
    document.querySelector(`[data-group-id="${WORK.id}"]`),
    'expected the group to remain in the panel since the delete was refused',
  );
  const errorEl = document.querySelector('#groups-panel .group-error');
  assert.ok(errorEl, 'expected an inline error element in the panel');
  assert.match(errorEl.textContent, new RegExp(refusal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test("AC6: deleting the current default group shows the API's refusal message in the panel instead of silently doing nothing", async (t) => {
  const refusal = 'Cannot delete group "General": it is the current default group.';
  const api = await startFakeApi(
    async ({ method, url }) => {
      if (method === 'GET' && url === '/tasks') return { status: 200, body: [] };
      if (method === 'DELETE' && url === `/groups/${GENERAL.id}`) return { status: 409, body: { error: refusal } };
      throw new Error(`unexpected request: ${method} ${url}`);
    },
    { groups: [GENERAL, WORK] },
  );
  t.after(api.close);
  const web = await startWebServer({ agent: api.agent });
  t.after(web.close);

  const dom = await loadPage(web.socketPath);
  const { document } = dom.window;

  openGroupsPanel(document, dom);
  await flush();

  const row = document.querySelector(`[data-group-id="${GENERAL.id}"]`);
  assert.ok(row, 'expected the group to be listed in the panel');
  row.querySelector('.group-delete-btn').dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  await flush();

  assert.ok(
    document.querySelector(`[data-group-id="${GENERAL.id}"]`),
    'expected the default group to remain in the panel since the delete was refused',
  );
  const errorEl = document.querySelector('#groups-panel .group-error');
  assert.ok(errorEl, 'expected an inline error element in the panel');
  assert.match(errorEl.textContent, new RegExp(refusal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});
