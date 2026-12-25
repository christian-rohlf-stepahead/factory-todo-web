// Keeps the rendered list in sync with a local copy of the tasks, updated
// from each mutating call's own response, rather than re-fetching the whole
// list after every change.
let tasks = [];
let sort = '';
let tagFilter = null;
let overdueFilter = false;
let groupFilter = null;

// The full group list (each `{ id, name, isDefault }`), kept locally and
// updated from each mutating call's own response, the same way `tasks` is.
let groups = [];
let defaultGroupId = null;

// Every tag ever seen in an unfiltered response, so the tag chips offered
// don't shrink to just the active filter's own tag once one is applied.
const knownTags = [];

// Rows mid-fade-out after a delete: still in the DOM (so the exit animation
// can finish) but no longer in `tasks`, so renderTasks's cleanup pass must
// not rip them out before their timer below does.
const exitingIds = new Set();

// Bumped by every write to `tasks` (an add, edit, delete, or a fresh
// loadTasks() load), and compared against by loadTasks() once its GET
// resolves. init() starts loadGroups() and loadTasks() together, and against
// a large deployed list that GET can take a while — long enough for a user
// to add and then delete a row before it returns. Applying that response
// then would overwrite `tasks` with the pre-add snapshot it was issued
// against, silently dropping the just-added (or resurrecting the
// just-deleted) row out from under its own exit animation. Discarding a
// response that's gone stale this way, rather than racing it against
// whichever mutation's own render ran last, keeps the outcome the same
// regardless of the order responses actually arrive in.
let tasksVersion = 0;

const ROW_ANIMATION_MS = 200;

// A todo's optional colour (I-27): the API's `color` is one of these values,
// or null for no colour. The empty value stands for "None" in the palette.
const COLOURS = [
  { value: '', name: 'None' },
  { value: 'red', name: 'Red' },
  { value: 'orange', name: 'Orange' },
  { value: 'yellow', name: 'Yellow' },
  { value: 'green', name: 'Green' },
  { value: 'blue', name: 'Blue' },
  { value: 'purple', name: 'Purple' },
];

// The colour picked in the add form; '' until someone picks one.
let addColour = '';

function colourName(value) {
  return (COLOURS.find((colour) => colour.value === (value || '')) || COLOURS[0]).name;
}

// Shows `value` on a round colour button: filled with the colour, or an
// empty dashed circle for none, and named for hover and screen readers.
function setColourButton(button, value) {
  button.dataset.colour = value || '';
  const label = `Colour: ${colourName(value)}`;
  button.setAttribute('aria-label', label);
  button.title = label;
}

// One palette serves every colour button. `onPick` gets the picked value
// ('' for none); clicking anywhere else, or Escape, closes it unchanged.
let paletteAnchor = null;
let paletteOnPick = null;

function paletteElement() {
  const palette = document.getElementById('colour-palette');
  if (!palette.children.length) {
    for (const colour of COLOURS) {
      const swatch = document.createElement('button');
      swatch.type = 'button';
      swatch.className = 'colour-swatch';
      swatch.dataset.colour = colour.value;
      swatch.title = colour.name;
      swatch.setAttribute('aria-label', colour.name);
      swatch.addEventListener('click', () => {
        const onPick = paletteOnPick;
        closePalette();
        onPick?.(colour.value);
      });
      palette.appendChild(swatch);
    }
  }
  return palette;
}

function openPalette(anchor, current, onPick) {
  const palette = paletteElement();
  if (paletteAnchor === anchor) {
    closePalette();
    return;
  }
  closePalette();
  paletteAnchor = anchor;
  paletteOnPick = onPick;
  anchor.setAttribute('aria-expanded', 'true');
  for (const swatch of palette.children) {
    swatch.setAttribute('aria-pressed', String(swatch.dataset.colour === (current || '')));
  }
  palette.hidden = false;
  positionPalette();
}

// Keeps the palette next to its button and wholly on screen: below the
// button when there is room, above it otherwise (the phone composer sits at
// the bottom of the screen), and never past either side.
function positionPalette() {
  if (!paletteAnchor) return;
  const palette = document.getElementById('colour-palette');
  const margin = 8;
  const rect = paletteAnchor.getBoundingClientRect();
  const width = palette.offsetWidth;
  const height = palette.offsetHeight;
  const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
  const viewportHeight = window.innerHeight;
  let top = rect.bottom + margin;
  if (top + height > viewportHeight - margin && rect.top - margin - height >= margin) {
    top = rect.top - margin - height;
  }
  const left = Math.max(margin, Math.min(rect.left + rect.width / 2 - width / 2, viewportWidth - width - margin));
  palette.style.top = `${Math.max(margin, top)}px`;
  palette.style.left = `${left}px`;
}

function closePalette() {
  const palette = document.getElementById('colour-palette');
  if (palette) palette.hidden = true;
  paletteAnchor?.setAttribute('aria-expanded', 'false');
  paletteAnchor = null;
  paletteOnPick = null;
}

function reducedMotionPreferred() {
  return typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function rowAnimationDelay() {
  return reducedMotionPreferred() ? 0 : ROW_ANIMATION_MS;
}

// Below 480px (styles.css) the composer becomes a bar fixed to the bottom of
// the screen, and the page reserves bottom padding so the list doesn't sit
// underneath it. That reserve was a fixed guess, so it silently fell out of
// sync — and started overlapping the last row, swallowing its clicks — once
// the composer grew a field (the group picker) tall enough to wrap onto an
// extra line. Measuring the composer's actual height here keeps the reserve
// correct regardless of how many fields or lines it wraps to.
function syncComposerSpacing() {
  if (typeof window.matchMedia !== 'function') return;
  const isFixedComposer = window.matchMedia('(max-width: 480px)').matches;
  const form = document.getElementById('add-form');
  document.body.style.paddingBottom = isFixedComposer ? `${form.offsetHeight + 16}px` : '';
}

function isOverdue(task) {
  if (task.completed || !task.due) return false;
  return task.due < todayDate();
}

function todayDate() {
  return new Date().toISOString().slice(0, 10);
}

// A todo "needs attention" (Q2) when it isn't done and is either overdue or
// high-priority; a done todo never needs attention even if overdue or
// high-priority, since it's already handled.
function needsAttention(task) {
  return !task.completed && (isOverdue(task) || task.priority === 'high');
}

function splitByAttention(list) {
  const attention = [];
  const rest = [];
  for (const task of list) (needsAttention(task) ? attention : rest).push(task);
  return { attention, rest };
}

// Each row keeps its field elements on `li._refs` so a later render can
// update an existing row's content in place (applyTask) instead of
// rebuilding it, which is what lets a mutation touch only the rows that
// actually changed.
function createTaskElement(task) {
  const li = document.createElement('li');
  li.dataset.id = task.id;
  li.className = 'todo-row';

  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.className = 'checkbox-input';
  checkbox.addEventListener('change', () => toggleDone(task.id, checkbox.checked));

  const info = document.createElement('div');
  info.className = 'flex min-w-0 flex-1 flex-col gap-1 text-sm';

  const titleRow = document.createElement('div');
  titleRow.className = 'flex flex-wrap items-center gap-2';

  const titleSpan = document.createElement('span');

  const priorityBadge = document.createElement('span');
  priorityBadge.className = 'badge';

  const groupBadge = document.createElement('span');
  groupBadge.className = 'badge badge-group';

  titleRow.append(titleSpan, priorityBadge, groupBadge);

  const metaSpan = document.createElement('span');
  metaSpan.className = 'text-muted-foreground';

  const noteInput = document.createElement('input');
  noteInput.type = 'text';
  noteInput.className = 'note-input input mt-1 text-xs';
  noteInput.placeholder = 'Add a note…';
  noteInput.addEventListener('change', () => changeNote(task.id, noteInput.value));

  info.append(titleRow, metaSpan, noteInput);

  const dueEdit = document.createElement('input');
  dueEdit.type = 'date';
  dueEdit.className = 'due-edit input h-8 w-36 shrink-0 text-xs';
  dueEdit.addEventListener('change', () => changeDue(task.id, dueEdit.value));

  const groupEdit = document.createElement('select');
  groupEdit.className = 'group-edit select h-8 w-28 shrink-0 text-xs';
  groupEdit.addEventListener('change', () => changeGroup(task.id, groupEdit.value));

  const colourBtn = document.createElement('button');
  colourBtn.type = 'button';
  colourBtn.className = 'colour-btn colour-edit';
  colourBtn.setAttribute('aria-haspopup', 'true');
  colourBtn.setAttribute('aria-expanded', 'false');
  colourBtn.addEventListener('click', () => {
    const current = tasks.find((t) => t.id === task.id)?.color;
    openPalette(colourBtn, current, (value) => changeColour(task.id, value));
  });

  const deleteBtn = document.createElement('button');
  deleteBtn.type = 'button';
  deleteBtn.className = 'delete-btn btn-ghost';
  deleteBtn.textContent = 'Delete';
  deleteBtn.addEventListener('click', () => deleteTask(task.id));

  li.append(checkbox, info, colourBtn, groupEdit, dueEdit, deleteBtn);

  li._refs = {
    checkbox,
    titleRow,
    titleSpan,
    priorityBadge,
    groupBadge,
    metaSpan,
    noteInput,
    dueEdit,
    groupEdit,
    colourBtn,
    overdueBadge: null,
    noteError: null,
    moveError: null,
  };
  applyTask(li, task);
  return li;
}

function applyTask(li, task) {
  const refs = li._refs;
  // Any update to a row's content (an edit, a toggle, a refetched sort)
  // means it is no longer "just entered" — clearing this here, rather than
  // on a timer, is what stops a later unrelated change from replaying the
  // entrance animation on a row that only just finished it.
  delete li.dataset.animate;
  li.classList.toggle('overdue', isOverdue(task));
  if (task.color) li.dataset.colour = task.color;
  else delete li.dataset.colour;
  setColourButton(refs.colourBtn, task.color);

  refs.checkbox.checked = task.completed;

  refs.titleSpan.className = task.completed
    ? 'font-medium text-muted-foreground line-through transition-colors'
    : 'font-medium text-foreground transition-colors';
  refs.titleSpan.textContent = task.title;

  refs.priorityBadge.textContent = task.priority;
  refs.groupBadge.textContent = task.groupName;

  populateGroupOptions(refs.groupEdit);
  // A group deleted elsewhere can still be this todo's group on the page
  // (until a reload); keep it offered so the move list never shows another
  // group than the one on the row.
  if (task.groupId && !groups.some((group) => group.id === task.groupId)) {
    const option = document.createElement('option');
    option.value = task.groupId;
    option.textContent = task.groupName;
    refs.groupEdit.appendChild(option);
  }
  refs.groupEdit.value = task.groupId;

  if (isOverdue(task)) {
    if (!refs.overdueBadge) {
      refs.overdueBadge = document.createElement('span');
      refs.overdueBadge.className = 'badge badge-overdue';
      refs.overdueBadge.textContent = 'Overdue';
      refs.titleRow.append(refs.overdueBadge);
    }
  } else if (refs.overdueBadge) {
    refs.overdueBadge.remove();
    refs.overdueBadge = null;
  }

  const tags = task.tags && task.tags.length ? task.tags.join(', ') : 'none';
  const due = task.due || 'none';
  refs.metaSpan.textContent = `tags: ${tags}, due: ${due}`;

  refs.dueEdit.value = task.due || '';
  refs.noteInput.value = task.note || '';
}

// Shows the API's refusal message on the row (a convention this feature
// introduces, since no note-refusal error display existed to follow) without
// touching `tasks`, so the field can be snapped back to the task's last
// accepted note alongside it.
function showNoteError(li, message) {
  const refs = li._refs;
  if (!refs.noteError) {
    refs.noteError = document.createElement('p');
    refs.noteError.className = 'note-error text-xs text-destructive';
    li.querySelector('.note-input').insertAdjacentElement('afterend', refs.noteError);
  }
  refs.noteError.textContent = message;
}

function clearNoteError(li) {
  const refs = li._refs;
  if (refs.noteError) {
    refs.noteError.remove();
    refs.noteError = null;
  }
}

// A refused move shows the API's reason under the row, in the same style as
// a refused note.
function showMoveError(li, message) {
  const refs = li._refs;
  if (!refs.moveError) {
    refs.moveError = document.createElement('p');
    refs.moveError.className = 'move-error text-xs text-destructive';
    refs.metaSpan.parentElement.append(refs.moveError);
  }
  refs.moveError.textContent = message;
}

function clearMoveError(li) {
  const refs = li._refs;
  if (refs.moveError) {
    refs.moveError.remove();
    refs.moveError = null;
  }
}

// A refused add shows the API's reason by the add form.
function showAddError(message) {
  let error = document.getElementById('add-error');
  if (!error) {
    error = document.createElement('p');
    error.id = 'add-error';
    error.className = 'add-error w-full text-xs text-destructive';
    document.getElementById('add-form').append(error);
  }
  error.textContent = message;
}

function clearAddError() {
  document.getElementById('add-error')?.remove();
}

async function errorMessage(res) {
  try {
    const body = await res.json();
    if (body && typeof body.error === 'string') return body.error;
  } catch {
    // Not JSON: fall through to the status line.
  }
  return `Request failed (${res.status})`;
}

function renderRows(listEl, rows) {
  const existingRows = new Map();
  for (const li of listEl.children) existingRows.set(li.dataset.id, li);

  const seenIds = new Set();
  for (const task of rows) {
    seenIds.add(task.id);
    let li = existingRows.get(task.id);
    if (li) applyTask(li, task);
    else li = createTaskElement(task);
    listEl.appendChild(li);
  }

  for (const [id, li] of existingRows) {
    if (!seenIds.has(id) && !exitingIds.has(id)) li.remove();
  }
}

function renderTasks() {
  const { attention, rest } = splitByAttention(tasks);
  renderRows(document.querySelector('#attention-section .todo-sublist'), attention);
  renderRows(document.querySelector('#rest-section .todo-sublist'), rest);
}

// Reuses each tag's existing button across reloads (only updating its
// pressed state) rather than rebuilding the row from scratch, so a button a
// caller already holds a reference to — e.g. one just clicked — stays the
// same element and keeps receiving later clicks.
function renderFilterChips() {
  const container = document.getElementById('tag-filters');
  const existingButtons = new Map();
  for (const button of container.children) existingButtons.set(button.dataset.tag, button);

  for (const tag of knownTags) {
    let button = existingButtons.get(tag);
    if (!button) {
      button = document.createElement('button');
      button.type = 'button';
      button.className = 'chip';
      button.dataset.tag = tag;
      button.textContent = `#${tag}`;
      container.appendChild(button);
    }
    button.setAttribute('aria-pressed', String(tagFilter === tag));
  }

  const overdueButton = document.getElementById('filter-overdue');
  overdueButton.setAttribute('aria-pressed', String(overdueFilter));

  renderGroupFilterChips();
}

// Mirrors renderFilterChips's tag-chip handling, but sourced from `groups`
// instead of `knownTags`, and removes a chip outright once its group no
// longer exists (a tag never disappears the same way, so the tag chips have
// no equivalent cleanup).
function renderGroupFilterChips() {
  const container = document.getElementById('group-filters');
  const existingButtons = new Map();
  for (const button of container.children) existingButtons.set(button.dataset.group, button);

  for (const group of groups) {
    let button = existingButtons.get(group.id);
    if (!button) {
      button = document.createElement('button');
      button.type = 'button';
      button.className = 'chip';
      button.dataset.group = group.id;
      container.appendChild(button);
    }
    button.textContent = group.name;
    button.setAttribute('aria-pressed', String(groupFilter === group.id));
    existingButtons.delete(group.id);
  }

  for (const button of existingButtons.values()) button.remove();
}

// Rebuilds a <select>'s options from the current `groups` list, used both by
// the add-form picker and by each row's move control.
function populateGroupOptions(selectEl) {
  selectEl.innerHTML = '';
  for (const group of groups) {
    const option = document.createElement('option');
    option.value = group.id;
    option.textContent = group.name;
    selectEl.appendChild(option);
  }
}

// Keeps the person's pick across group changes, unless `selectDefault` asks
// for the (new) default group to be selected instead.
function renderAddGroupSelect({ selectDefault = false } = {}) {
  const select = document.getElementById('group-select');
  const previous = select.value;
  populateGroupOptions(select);
  const keep = !selectDefault && groups.some((group) => group.id === previous);
  select.value = keep ? previous : defaultGroupId || '';
}

function renderGroupsPanel() {
  const container = document.getElementById('groups-list');
  container.innerHTML = '';
  for (const group of groups) container.appendChild(createGroupRow(group));
}

function createGroupRow(group) {
  const row = document.createElement('div');
  row.className = 'group-row';
  row.dataset.groupId = group.id;

  const nameLabel = document.createElement('span');
  nameLabel.className = 'font-medium';
  nameLabel.textContent = group.name;

  const nameInput = document.createElement('input');
  nameInput.type = 'text';
  nameInput.className = 'group-name-input input';
  nameInput.value = group.name;
  nameInput.addEventListener('change', () => renameGroup(group.id, nameInput.value));

  const defaultBtn = document.createElement('button');
  defaultBtn.type = 'button';
  defaultBtn.className = 'group-default-btn btn-ghost';
  defaultBtn.textContent = group.isDefault ? 'Default' : 'Set default';
  defaultBtn.setAttribute('aria-pressed', String(group.isDefault));
  defaultBtn.addEventListener('click', () => setDefaultGroup(group.id));

  const deleteBtn = document.createElement('button');
  deleteBtn.type = 'button';
  deleteBtn.className = 'group-delete-btn btn-ghost';
  deleteBtn.textContent = 'Delete';
  deleteBtn.addEventListener('click', () => deleteGroup(group.id));

  row.append(nameLabel, nameInput, defaultBtn, deleteBtn);
  return row;
}

// Shows the API's refusal message inline in the panel (AC6) rather than
// failing silently, following the same insert/remove convention as
// showNoteError/clearNoteError above.
function showGroupError(message) {
  clearGroupError();
  const panel = document.getElementById('groups-panel');
  const error = document.createElement('p');
  error.className = 'group-error';
  error.textContent = message;
  panel.querySelector('.modal-panel').insertBefore(error, document.getElementById('new-group-form'));
}

// Escape closes the panel exactly as its Close button does: clicking Close
// takes focus out of a group's name field first, which saves a typed rename
// via its change event, so blur it here too. Text in New group is left
// unsubmitted either way.
function closeGroupsPanel() {
  const panel = document.getElementById('groups-panel');
  if (panel.contains(document.activeElement)) document.activeElement.blur();
  panel.hidden = true;
}

function clearGroupError() {
  document.querySelector('#groups-panel .group-error')?.remove();
}

// Picks where focus should land once a row currently holding it is taken
// out of the tab order (mid delete-fade) or removed outright, so it never
// silently falls back to the page background.
function pickFocusTarget(li) {
  const next = li.nextElementSibling?.querySelector('button.delete-btn');
  if (next) return next;
  const prev = li.previousElementSibling?.querySelector('button.delete-btn');
  if (prev) return prev;
  return document.getElementById('title-input');
}

function beginExit(li) {
  exitingIds.add(li.dataset.id);
  li.dataset.animate = 'exit';
  li.setAttribute('aria-hidden', 'true');
  li.setAttribute('inert', '');
  if (li.contains(document.activeElement)) {
    pickFocusTarget(li)?.focus();
  }
}

function finishExit(li) {
  exitingIds.delete(li.dataset.id);
  li.remove();
}

function tasksUrl() {
  const params = new URLSearchParams();
  if (sort) params.set('sort', sort);
  if (tagFilter) params.set('tag', tagFilter);
  if (overdueFilter) params.set('overdue', 'true');
  if (groupFilter) params.set('group', groupFilter);
  const query = params.toString();
  return query ? `/api/tasks?${query}` : '/api/tasks';
}

function rememberTags(list) {
  // Only an unfiltered-by-tag response tells us the true tag universe; a
  // tag-filtered response would otherwise make the chip row shrink to just
  // the active tag.
  if (tagFilter) return;
  for (const task of list) {
    for (const tag of task.tags || []) {
      if (!knownTags.includes(tag)) knownTags.push(tag);
    }
  }
}

async function loadTasks() {
  const requestVersion = ++tasksVersion;
  const res = await fetch(tasksUrl());
  const freshTasks = await res.json();
  // A mutation (or a newer loadTasks() call, e.g. from a filter change)
  // landed while this request was in flight; its own render already shows
  // the current state, so applying this now-stale snapshot would undo it.
  if (tasksVersion !== requestVersion) return;
  tasks = freshTasks;
  rememberTags(tasks);
  renderFilterChips();
  renderTasks();
}

async function loadGroups() {
  const res = await fetch('/api/groups');
  groups = await res.json();
  defaultGroupId = groups.find((group) => group.isDefault)?.id || null;
  renderAddGroupSelect();
  renderFilterChips();
  renderGroupsPanel();
  renderTasks();
}

// Resolves to whether the todo was added; on a refusal no row is added and
// the API's reason is shown by the add form.
async function addTask(title, due, groupId, colour) {
  const payload = { title };
  if (due) payload.due = due;
  if (colour) payload.color = colour;
  // Omitted when the add-form's default preselection was left unchanged, so
  // the API's own default-group assignment applies — see test/groups.test.js
  // for why this keeps every pre-existing exact-body assertion pinning an
  // add that doesn't touch groups.
  if (groupId && groupId !== defaultGroupId) payload.groupId = groupId;
  const res = await fetch('/api/tasks', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    showAddError(await errorMessage(res));
    return false;
  }
  const created = await res.json();
  clearAddError();
  tasks.push(created);
  tasksVersion++;
  renderTasks();
  const newLi = document.querySelector(`#todo-list li[data-id="${created.id}"]`);
  if (newLi) newLi.dataset.animate = 'enter';
  return true;
}

async function changeGroup(id, groupId) {
  const res = await fetch(`/api/tasks/${id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ groupId }),
  });
  const li = document.querySelector(`#todo-list li[data-id="${id}"]`);
  if (!res.ok) {
    const message = await errorMessage(res);
    const task = tasks.find((t) => t.id === id);
    if (li && task) {
      applyTask(li, task);
      showMoveError(li, message);
    }
    return;
  }
  const updated = await res.json();
  tasks = tasks.map((task) => (task.id === id ? updated : task));
  tasksVersion++;
  if (li) clearMoveError(li);
  renderTasks();
}

async function changeColour(id, colour) {
  const res = await fetch(`/api/tasks/${id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ color: colour || null }),
  });
  const li = document.querySelector(`#todo-list li[data-id="${id}"]`);
  if (!res.ok) {
    if (li) showMoveError(li, await errorMessage(res));
    return;
  }
  const updated = await res.json();
  tasks = tasks.map((task) => (task.id === id ? updated : task));
  tasksVersion++;
  if (li) clearMoveError(li);
  renderTasks();
}

function setAddColour(value) {
  addColour = value || '';
  setColourButton(document.getElementById('add-colour-btn'), addColour);
}

async function createGroup(name) {
  const res = await fetch('/api/groups', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  const body = await res.json();
  if (!res.ok) {
    showGroupError(body.error);
    return;
  }
  clearGroupError();
  groups.push(body);
  renderAddGroupSelect();
  renderFilterChips();
  renderGroupsPanel();
  renderTasks();
}

async function renameGroup(id, name) {
  const res = await fetch(`/api/groups/${id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  const body = await res.json();
  if (!res.ok) {
    showGroupError(body.error);
    return;
  }
  clearGroupError();
  groups = groups.map((group) => (group.id === id ? body : group));
  tasks = tasks.map((task) => (task.groupId === id ? { ...task, groupName: body.name } : task));
  // A list fetched before the rename would bring the old name back.
  tasksVersion++;
  renderAddGroupSelect();
  renderFilterChips();
  renderGroupsPanel();
  renderTasks();
}

async function setDefaultGroup(id) {
  const res = await fetch(`/api/groups/${id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ isDefault: true }),
  });
  const body = await res.json();
  if (!res.ok) {
    showGroupError(body.error);
    return;
  }
  clearGroupError();
  groups = groups.map((group) => ({ ...group, isDefault: group.id === id }));
  defaultGroupId = id;
  renderAddGroupSelect({ selectDefault: true });
  renderFilterChips();
  renderGroupsPanel();
  renderTasks();
}

async function deleteGroup(id) {
  const res = await fetch(`/api/groups/${id}`, { method: 'DELETE' });
  if (!res.ok) {
    const body = await res.json();
    showGroupError(body.error);
    return;
  }
  clearGroupError();
  groups = groups.filter((group) => group.id !== id);
  renderAddGroupSelect();
  renderFilterChips();
  renderGroupsPanel();
  renderTasks();
}

async function changeDue(id, due) {
  const res = await fetch(`/api/tasks/${id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ due: due || null }),
  });
  const updated = await res.json();
  tasks = tasks.map((task) => (task.id === id ? updated : task));
  tasksVersion++;
  renderTasks();
}

async function changeNote(id, note) {
  const li = document.querySelector(`#todo-list li[data-id="${id}"]`);
  const res = await fetch(`/api/tasks/${id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ note }),
  });
  const body = await res.json();
  if (!res.ok) {
    const task = tasks.find((t) => t.id === id);
    if (li) {
      li._refs.noteInput.value = task ? task.note || '' : '';
      showNoteError(li, body.error);
    }
    return;
  }
  tasks = tasks.map((task) => (task.id === id ? body : task));
  tasksVersion++;
  if (li) clearNoteError(li);
  renderTasks();
}

async function toggleDone(id, completed) {
  const res = await fetch(`/api/tasks/${id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ completed }),
  });
  const updated = await res.json();
  tasks = tasks.map((task) => (task.id === id ? updated : task));
  tasksVersion++;
  renderTasks();
}

async function deleteTask(id) {
  const li = document.querySelector(`#todo-list li[data-id="${id}"]`);
  if (li) beginExit(li);
  await fetch(`/api/tasks/${id}`, { method: 'DELETE' });
  tasks = tasks.filter((task) => task.id !== id);
  tasksVersion++;
  if (li) setTimeout(() => finishExit(li), rowAnimationDelay());
  else renderTasks();
}

function init() {
  loadGroups();
  loadTasks();
  syncComposerSpacing();
  window.addEventListener('resize', syncComposerSpacing);
  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(syncComposerSpacing).observe(document.getElementById('add-form'));
  }
  document.getElementById('sort-select').addEventListener('change', (event) => {
    sort = event.target.value;
    loadTasks();
  });
  document.getElementById('filter-overdue').addEventListener('click', () => {
    overdueFilter = !overdueFilter;
    loadTasks();
  });
  document.getElementById('tag-filters').addEventListener('click', (event) => {
    const button = event.target.closest('button[data-tag]');
    if (!button) return;
    const { tag } = button.dataset;
    tagFilter = tagFilter === tag ? null : tag;
    loadTasks();
  });
  document.getElementById('group-filters').addEventListener('click', (event) => {
    const button = event.target.closest('button[data-group]');
    if (!button) return;
    const { group } = button.dataset;
    groupFilter = groupFilter === group ? null : group;
    loadTasks();
  });
  document.getElementById('add-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const input = document.getElementById('title-input');
    const dueInput = document.getElementById('due-input');
    const groupSelect = document.getElementById('group-select');
    const title = input.value;
    const due = dueInput.value;
    const groupId = groupSelect.value;
    const colour = addColour;
    input.value = '';
    dueInput.value = '';
    setAddColour('');
    addTask(title, due, groupId, colour).then((added) => {
      // Give a refused title (and date and colour) back, unless something
      // new was typed meanwhile.
      if (added || input.value !== '') return;
      input.value = title;
      if (dueInput.value === '') dueInput.value = due;
      if (addColour === '') setAddColour(colour);
    });
  });
  const addColourBtn = document.getElementById('add-colour-btn');
  addColourBtn.addEventListener('click', () => {
    openPalette(addColourBtn, addColour, setAddColour);
  });
  // A press anywhere outside the open palette (and its own button, which
  // toggles it) closes it without changing anything.
  document.addEventListener('pointerdown', (event) => {
    if (!paletteAnchor) return;
    const palette = document.getElementById('colour-palette');
    if (palette.contains(event.target) || paletteAnchor.contains(event.target)) return;
    closePalette();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (paletteAnchor) {
      const anchor = paletteAnchor;
      closePalette();
      anchor.focus();
      return;
    }
    if (!document.getElementById('groups-panel').hidden) closeGroupsPanel();
  });
  window.addEventListener('resize', positionPalette);
  window.addEventListener('scroll', positionPalette, true);
  document.getElementById('groups-btn').addEventListener('click', () => {
    document.getElementById('groups-panel').hidden = false;
  });
  document.getElementById('close-groups-btn').addEventListener('click', closeGroupsPanel);
  document.getElementById('new-group-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const input = document.getElementById('new-group-name');
    const name = input.value;
    input.value = '';
    createGroup(name);
  });
}

// `{ once: true }` guards against jsdom (used by the sandbox tests) firing
// DOMContentLoaded itself in addition to a test's own explicit dispatch.
document.addEventListener('DOMContentLoaded', init, { once: true });
