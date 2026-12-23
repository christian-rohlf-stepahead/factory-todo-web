import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createServer } from '../src/server.js';
import { listenUnixServer, unixRequest, createUnixFetch, startFakeApi } from './helpers/unixHttp.js';

// I-26: every group change made on the page shows at once everywhere on it
// (row badges, every row's move list, the add-form picker), and a refused
// move or add shows the API's reason instead of a broken row. Driven the
// same way as test/groups.test.js: the real frontend inside jsdom against a
// fake API.

const FAKE_API_URL = 'http://todo-api.internal:3000';
const GENERAL = { id: 'g-general', name: 'General', isDefault: true };
const WORK = { id: 'g-work', name: 'Work', isDefault: false };

function task(id, title, group) {
  return { id, title, completed: false, due: null, priority: 'normal', tags: [], note: '', groupId: group.id, groupName: group.name };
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

async function openPage(t, handler, { tasks = [], groups = [GENERAL, WORK] } = {}) {
  const api = await startFakeApi(async (req) => {
    if (req.method === 'GET' && req.url === '/tasks') return { status: 200, body: tasks };
    const answer = await handler(req);
    if (!answer) throw new Error(`unexpected request: ${req.method} ${req.url}`);
    return answer;
  }, { groups });
  t.after(api.close);
  const web = await listenUnixServer(await createServer({ apiUrl: FAKE_API_URL, agent: api.agent }));
  t.after(web.close);
  const htmlRes = await unixRequest(web.socketPath, { path: '/' });
  const jsRes = await unixRequest(web.socketPath, { path: '/app.js' });
  const dom = new JSDOM(htmlRes.text, { url: 'http://todo-web.local/', runScripts: 'dangerously', pretendToBeVisual: true });
  dom.window.fetch = createUnixFetch(web.socketPath);
  dom.window.eval(jsRes.text);
  dom.window.document.dispatchEvent(new dom.window.Event('DOMContentLoaded'));
  await flush();
  return { dom, document: dom.window.document, api };
}

const optionNames = (select) => [...select.options].map((o) => o.textContent);
const row = (document, id) => document.querySelector(`#todo-list li[data-id="${id}"]`);

function change(dom, el, value) {
  el.value = value;
  el.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
}

test('AC18/AC19/AC20: renaming a group updates every row of that group, every move list, the picker and the chips', async (t) => {
  const tasks = [task('t1', 'Buy milk', WORK), task('t2', 'File report', GENERAL)];
  const { dom, document } = await openPage(
    t,
    async ({ method, url, body }) =>
      method === 'PATCH' && url === `/groups/${WORK.id}` ? { status: 200, body: { ...WORK, name: body.name } } : null,
    { tasks },
  );
  change(dom, document.querySelector(`[data-group-id="${WORK.id}"] .group-name-input`), 'Office');
  await flush();

  assert.equal(row(document, 't1').querySelector('.badge-group').textContent, 'Office');
  assert.equal(row(document, 't2').querySelector('.badge-group').textContent, 'General');
  for (const id of ['t1', 't2']) {
    const names = optionNames(row(document, id).querySelector('.group-edit'));
    assert.ok(names.includes('Office') && !names.includes('Work'), names.join());
  }
  assert.equal(row(document, 't1').querySelector('.group-edit').value, WORK.id);
  assert.ok(optionNames(document.getElementById('group-select')).includes('Office'));
  assert.equal(document.querySelector(`#group-filters button[data-group="${WORK.id}"]`).textContent, 'Office');
});

test('AC21/AC22: making another group default selects it in the picker, and an untouched add lands in it', async (t) => {
  const { dom, document, api } = await openPage(t, async ({ method, url, body }) => {
    if (method === 'PATCH' && url === `/groups/${WORK.id}`) return { status: 200, body: { ...WORK, isDefault: true } };
    if (method === 'POST' && url === '/tasks') {
      return { status: 201, body: task('n1', body.title, body.groupId === GENERAL.id ? GENERAL : WORK) };
    }
    return null;
  });
  const picker = document.getElementById('group-select');
  change(dom, picker, GENERAL.id);
  document.querySelector(`[data-group-id="${WORK.id}"] .group-default-btn`).dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  await flush();
  assert.equal(picker.value, WORK.id);

  document.getElementById('title-input').value = 'Water plants';
  document.getElementById('add-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await flush();
  const post = api.received.find((r) => r.method === 'POST' && r.url === '/tasks');
  assert.notEqual(post.body.groupId, GENERAL.id);
  assert.equal(row(document, 'n1').querySelector('.badge-group').textContent, 'Work');
});

test('AC23/AC24: creating a group adds it to every move list, deleting one removes it from all', async (t) => {
  const tasks = [task('t1', 'Buy milk', WORK), task('t2', 'File report', GENERAL)];
  const HOME = { id: 'g-home', name: 'Home', isDefault: false };
  const { dom, document } = await openPage(
    t,
    async ({ method, url }) => {
      if (method === 'POST' && url === '/groups') return { status: 201, body: HOME };
      if (method === 'DELETE' && url === `/groups/${HOME.id}`) return { status: 204 };
      return null;
    },
    { tasks },
  );
  document.getElementById('new-group-name').value = 'Home';
  document.getElementById('new-group-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await flush();
  for (const id of ['t1', 't2']) assert.ok(optionNames(row(document, id).querySelector('.group-edit')).includes('Home'));

  document.querySelector(`[data-group-id="${HOME.id}"] .group-delete-btn`).dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  await flush();
  for (const id of ['t1', 't2']) assert.ok(!optionNames(row(document, id).querySelector('.group-edit')).includes('Home'));
});

test('AC25/AC26/AC29: a refused move keeps the row intact with its group, shows the reason, and the next successful move clears it', async (t) => {
  const tasks = [task('t1', 'Buy milk', GENERAL)];
  let refuse = true;
  const { dom, document } = await openPage(
    t,
    async ({ method, url, body }) => {
      if (method !== 'PATCH' || url !== '/tasks/t1') return null;
      if (refuse) return { status: 400, body: { error: `"groupId" must be an existing group's id.` } };
      return { status: 200, body: { ...tasks[0], groupId: body.groupId, groupName: 'General' } };
    },
    { tasks },
  );
  const li = row(document, 't1');
  change(dom, li.querySelector('.group-edit'), WORK.id);
  await flush();

  assert.equal(row(document, 't1'), li);
  assert.match(li.textContent, /Buy milk/);
  assert.equal(li.querySelector('.badge-group').textContent, 'General');
  assert.equal(li.querySelector('.group-edit').value, GENERAL.id);
  assert.equal(li.querySelector('.move-error').textContent, `"groupId" must be an existing group's id.`);
  assert.equal(document.querySelectorAll('#todo-list li').length, 1);

  refuse = false;
  change(dom, li.querySelector('.group-edit'), GENERAL.id);
  await flush();
  assert.equal(li.querySelector('.move-error'), null);
});

test('AC27/AC28/AC29: a refused add adds no row, keeps the title, shows the reason by the form, and the next successful add clears it', async (t) => {
  let refuse = true;
  const { dom, document } = await openPage(t, async ({ method, url, body }) => {
    if (method !== 'POST' || url !== '/tasks') return null;
    if (refuse) return { status: 400, body: { error: 'No such group.' } };
    return { status: 201, body: task('n1', body.title, GENERAL) };
  });
  change(dom, document.getElementById('group-select'), WORK.id);
  const title = document.getElementById('title-input');
  title.value = 'Plan offsite';
  document.getElementById('add-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await flush();

  assert.equal(document.querySelectorAll('#todo-list li').length, 0);
  assert.equal(title.value, 'Plan offsite');
  const error = document.querySelector('#add-form .add-error');
  assert.equal(error?.textContent, 'No such group.');

  refuse = false;
  document.getElementById('add-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await flush();
  assert.equal(document.querySelectorAll('#todo-list li').length, 1);
  assert.equal(document.querySelector('#add-form .add-error'), null);
});
