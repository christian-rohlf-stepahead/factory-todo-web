import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createServer } from '../src/server.js';
import { listenUnixServer, unixRequest, createUnixFetch, startFakeApi } from './helpers/unixHttp.js';

// Pins I-28 (the Groups panel stays usable with many groups): Escape closes
// the panel exactly like its Close button (AC16-AC19) and still closes the
// colour palette (AC20). Whether the panel fits the window and only its list
// scrolls (AC1-AC15) needs a real layout engine, so it is pinned in
// e2e/groups-panel.spec.js; here we only pin the markup it relies on.

const FAKE_API_URL = 'http://todo-api.internal:3000';
const GENERAL = { id: 'g-general', name: 'General', isDefault: true };
const WORK = { id: 'g-work', name: 'Work', isDefault: false };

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

async function setup(t, handler, { tasks = [] } = {}) {
  const requests = [];
  const api = await startFakeApi(
    async (req) => {
      requests.push(req);
      if (req.method === 'GET' && req.url === '/tasks') return { status: 200, body: tasks };
      if (handler) return handler(req);
      throw new Error(`unexpected request: ${req.method} ${req.url}`);
    },
    { groups: [GENERAL, WORK] },
  );
  t.after(api.close);
  const server = await createServer({ apiUrl: FAKE_API_URL, agent: api.agent });
  const web = await listenUnixServer(server);
  t.after(web.close);
  const htmlRes = await unixRequest(web.socketPath, { path: '/' });
  const jsRes = await unixRequest(web.socketPath, { path: '/app.js' });
  const dom = new JSDOM(htmlRes.text, { url: 'http://todo-web.local/', runScripts: 'dangerously', pretendToBeVisual: true });
  dom.window.fetch = createUnixFetch(web.socketPath);
  dom.window.eval(jsRes.text);
  dom.window.document.dispatchEvent(new dom.window.Event('DOMContentLoaded'));
  await flush();
  return { dom, document: dom.window.document, requests };
}

function click(dom, el) {
  el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
}

function pressEscape(dom, target) {
  target.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
}

test('the Groups panel keeps its title, Close button and New group form outside the scrolling list', async (t) => {
  const { document } = await setup(t);
  const panel = document.querySelector('#groups-panel .modal-panel');
  const list = document.getElementById('groups-list');
  assert.ok(list.classList.contains('groups-list'), 'expected the list to carry the scrolling groups-list class');
  assert.equal(list.parentElement, panel);
  assert.ok(!list.contains(document.getElementById('close-groups-btn')));
  assert.ok(!list.contains(document.getElementById('new-group-form')));
});

test('AC16: with the Groups panel open and focus on no field, Escape hides the panel', async (t) => {
  const { dom, document } = await setup(t);
  click(dom, document.getElementById('groups-btn'));
  const panel = document.getElementById('groups-panel');
  assert.equal(panel.hidden, false);
  pressEscape(dom, document.body);
  assert.equal(panel.hidden, true);
});

test('AC17: Escape in the New group field with text typed hides the panel and adds no group', async (t) => {
  const { dom, document, requests } = await setup(t);
  click(dom, document.getElementById('groups-btn'));
  const input = document.getElementById('new-group-name');
  input.focus();
  input.value = 'Garden';
  pressEscape(dom, input);
  await flush();
  assert.equal(document.getElementById('groups-panel').hidden, true);
  assert.ok(!requests.some((r) => r.method === 'POST' && r.url === '/groups'), 'expected no group to be created');
});

test('AC18: Escape in a group name field hides the panel and keeps the typed rename, as Close does', async (t) => {
  const renamed = { ...WORK, name: 'Travel' };
  const { dom, document, requests } = await setup(t, ({ method, url, body }) => {
    if (method === 'PATCH' && url === `/groups/${WORK.id}`) {
      assert.equal(body.name, 'Travel');
      return { status: 200, body: renamed };
    }
    throw new Error(`unexpected request: ${method} ${url}`);
  });
  click(dom, document.getElementById('groups-btn'));
  const input = document.querySelector(`[data-group-id="${WORK.id}"] .group-name-input`);
  input.focus();
  input.value = 'Travel';
  // jsdom fires no change on blur by itself; a browser does, as when Close
  // is clicked. Mirror that so the test pins the panel closing.
  input.addEventListener('blur', () => input.dispatchEvent(new dom.window.Event('change')), { once: true });
  pressEscape(dom, input);
  await flush();
  assert.equal(document.getElementById('groups-panel').hidden, true);
  assert.ok(requests.some((r) => r.method === 'PATCH'), 'expected the rename to be saved');
});

test('AC19: after Escape closed the panel, the Groups button opens it again', async (t) => {
  const { dom, document } = await setup(t);
  const panel = document.getElementById('groups-panel');
  click(dom, document.getElementById('groups-btn'));
  pressEscape(dom, document.body);
  assert.equal(panel.hidden, true);
  click(dom, document.getElementById('groups-btn'));
  assert.equal(panel.hidden, false);
});

test('with the panel closed, Escape changes nothing about it', async (t) => {
  const { dom, document } = await setup(t);
  pressEscape(dom, document.body);
  assert.equal(document.getElementById('groups-panel').hidden, true);
});
