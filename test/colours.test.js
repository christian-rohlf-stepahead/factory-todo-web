import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { createServer } from '../src/server.js';
import { listenUnixServer, unixRequest, createUnixFetch, startFakeApi } from './helpers/unixHttp.js';

// Pins I-27 (Coloured entries) in the web app, driving the real page and
// script inside jsdom against a fake API: the add form's Colour field and
// its palette, the colour sent on add and on a card's colour change, the
// card's stripe marker, and closing the palette unchanged. Rendering (the
// stripe's look, phone width) is checked in a real browser in
// e2e/colours.spec.js.

const FAKE_API_URL = 'http://todo-api.internal:3000';
const NAMES = ['None', 'Red', 'Orange', 'Yellow', 'Green', 'Blue', 'Purple'];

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

function todo(overrides) {
  return { id: 't1', title: 'Pack lunch', completed: false, due: null, priority: 'normal', tags: [], note: '', groupId: 'default-group', groupName: 'General', color: null, ...overrides };
}

async function openPage(t, initialTasks, onWrite = () => null) {
  const tasks = initialTasks.map((task) => ({ ...task }));
  const api = await startFakeApi(async ({ method, url, body }) => {
    if (method === 'GET' && url === '/tasks') return { status: 200, body: tasks };
    const answer = onWrite({ method, url, body });
    if (answer) return answer;
    if (method === 'POST' && url === '/tasks') {
      const created = todo({ id: `n${tasks.length}`, title: body.title, color: body.color ?? null });
      tasks.push(created);
      return { status: 201, body: created };
    }
    if (method === 'PATCH') {
      const task = tasks.find((x) => url === `/tasks/${x.id}`);
      Object.assign(task, body);
      return { status: 200, body: task };
    }
    throw new Error(`unexpected ${method} ${url}`);
  });
  t.after(api.close);
  const web = await listenUnixServer(await createServer({ apiUrl: FAKE_API_URL, agent: api.agent }));
  t.after(web.close);

  const html = (await unixRequest(web.socketPath, { path: '/' })).text;
  const js = (await unixRequest(web.socketPath, { path: '/app.js' })).text;
  const dom = new JSDOM(html, { url: 'http://todo-web.local/', runScripts: 'dangerously', pretendToBeVisual: true });
  dom.window.fetch = createUnixFetch(web.socketPath);
  dom.window.eval(js);
  dom.window.document.dispatchEvent(new dom.window.Event('DOMContentLoaded'));
  await flush();
  return { dom, document: dom.window.document, api };
}

function pick(document, name) {
  document.querySelector(`#colour-palette .colour-swatch[title="${name}"]`).click();
}

function rowOf(document, id) {
  return document.querySelector(`#todo-list li[data-id="${id}"]`);
}

test('the add form has a Colour field between Due date and Add, showing no colour', async (t) => {
  const { document } = await openPage(t, []);
  const form = document.getElementById('add-form');
  const button = document.getElementById('add-colour-btn');
  assert.equal(document.querySelector('label[for="add-colour-btn"]').textContent, 'Colour');
  assert.equal(button.dataset.colour, '');
  assert.equal(button.title, 'Colour: None');
  assert.equal(button.getAttribute('aria-label'), 'Colour: None');
  const order = [...form.querySelectorAll('#due-input, #add-colour-btn, button[type="submit"]')].map((el) => el.id || 'add');
  assert.deepEqual(order, ['due-input', 'add-colour-btn', 'add']);
});

test('the Colour button opens a palette of exactly None and six colours, each named', async (t) => {
  const { document } = await openPage(t, []);
  const palette = document.getElementById('colour-palette');
  assert.equal(palette.hidden, true);
  document.getElementById('add-colour-btn').click();
  assert.equal(palette.hidden, false);
  const swatches = [...palette.querySelectorAll('.colour-swatch')];
  assert.deepEqual(swatches.map((s) => s.title), NAMES);
  assert.deepEqual(swatches.map((s) => s.getAttribute('aria-label')), NAMES);
  assert.deepEqual(swatches.map((s) => s.dataset.colour), ['', 'red', 'orange', 'yellow', 'green', 'blue', 'purple']);
  assert.equal(document.getElementById('add-colour-btn').getAttribute('aria-expanded'), 'true');
});

test('adding with blue picked sends the colour, stripes the new card and resets the field; without a pick no colour is sent', async (t) => {
  const { document, api } = await openPage(t, []);
  document.getElementById('title-input').value = 'Water plants';
  document.getElementById('add-form').requestSubmit();
  await flush();
  assert.deepEqual(api.received.find((r) => r.method === 'POST').body, { title: 'Water plants' });
  assert.equal(rowOf(document, 'n0').dataset.colour, undefined);

  document.getElementById('add-colour-btn').click();
  pick(document, 'Blue');
  assert.equal(document.getElementById('colour-palette').hidden, true);
  assert.equal(document.getElementById('add-colour-btn').dataset.colour, 'blue');
  assert.equal(document.getElementById('add-colour-btn').title, 'Colour: Blue');
  document.getElementById('title-input').value = 'Pack lunch';
  document.getElementById('add-form').requestSubmit();
  await flush();
  assert.deepEqual(api.received.filter((r) => r.method === 'POST')[1].body, { title: 'Pack lunch', color: 'blue' });
  assert.equal(rowOf(document, 'n1').dataset.colour, 'blue');
  assert.equal(document.getElementById('add-colour-btn').dataset.colour, '');
});

test("a card's colour button shows its colour, saves a pick at once, and None clears it", async (t) => {
  const { document, api } = await openPage(t, [todo({ id: 'a' }), todo({ id: 'b', title: 'Call Mum', color: 'purple' })]);
  assert.equal(rowOf(document, 'a').dataset.colour, undefined);
  assert.equal(rowOf(document, 'a').querySelector('.colour-btn').dataset.colour, '');
  assert.equal(rowOf(document, 'b').dataset.colour, 'purple');
  assert.equal(rowOf(document, 'b').querySelector('.colour-btn').title, 'Colour: Purple');

  // In front of the group selector.
  const button = rowOf(document, 'a').querySelector('.colour-btn');
  assert.equal(button.nextElementSibling, rowOf(document, 'a').querySelector('.group-edit'));

  button.click();
  pick(document, 'Green');
  await flush();
  assert.deepEqual(api.received.at(-1), { method: 'PATCH', url: '/tasks/a', body: { color: 'green' } });
  assert.equal(rowOf(document, 'a').dataset.colour, 'green');
  assert.equal(button.dataset.colour, 'green');

  button.click();
  assert.equal(document.querySelector('#colour-palette .colour-swatch[title="Green"]').getAttribute('aria-pressed'), 'true');
  pick(document, 'None');
  await flush();
  assert.deepEqual(api.received.at(-1), { method: 'PATCH', url: '/tasks/a', body: { color: null } });
  assert.equal(rowOf(document, 'a').dataset.colour, undefined);
});

test('a press outside the open palette closes it and changes nothing', async (t) => {
  const { dom, document, api } = await openPage(t, [todo({ id: 'a', color: 'green' })]);
  const before = api.received.length;
  rowOf(document, 'a').querySelector('.colour-btn').click();
  assert.equal(document.getElementById('colour-palette').hidden, false);
  document.querySelector('h1').dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true }));
  assert.equal(document.getElementById('colour-palette').hidden, true);
  await flush();
  assert.equal(api.received.length, before);
  assert.equal(rowOf(document, 'a').dataset.colour, 'green');
});

test('colour leaves the section and order alone, and an overdue coloured todo keeps its overdue look', async (t) => {
  const overdue = todo({ id: 'o', title: 'Renew permit', due: '2020-01-01', color: 'blue' });
  const { document } = await openPage(t, [todo({ id: 'a' }), overdue, todo({ id: 'c', title: 'Call Mum' })]);
  const restIds = () => [...document.querySelectorAll('#rest-section li')].map((li) => li.dataset.id);
  assert.deepEqual(restIds(), ['a', 'c']);
  const li = rowOf(document, 'o');
  assert.equal(li.closest('section').id, 'attention-section');
  assert.ok(li.classList.contains('overdue'));
  assert.equal(li.querySelector('.badge-overdue').textContent, 'Overdue');
  assert.equal(li.dataset.colour, 'blue');

  rowOf(document, 'a').querySelector('.colour-btn').click();
  pick(document, 'Red');
  await flush();
  assert.deepEqual(restIds(), ['a', 'c']);
});

test('a todo from an API that has no colour field shows no stripe', async (t) => {
  const old = todo({ id: 'x' });
  delete old.color;
  const { document } = await openPage(t, [old]);
  assert.equal(rowOf(document, 'x').dataset.colour, undefined);
  assert.equal(rowOf(document, 'x').querySelector('.colour-btn').dataset.colour, '');
});

test('the stylesheet draws a stripe only for the six colours', () => {
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  for (const colour of ['red', 'orange', 'yellow', 'green', 'blue', 'purple']) {
    assert.match(css, new RegExp(`\\.todo-row\\[data-colour='${colour}'\\]`));
    assert.match(css, new RegExp(`--color-todo-${colour}:`));
  }
  assert.match(css, /inset 4px 0 0 0 var\(--todo-colour\)/);
});
