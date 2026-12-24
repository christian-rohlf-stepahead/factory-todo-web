import { test, expect } from '@playwright/test';

// Pins I-27 (Coloured entries) against the deployed app: the add form's
// Colour field and palette, the stripe on a card's left edge, changing and
// clearing a todo's colour in place, and that the colour survives a reload,
// leaves the overdue look alone and works at phone width. The behaviour
// that needs no real browser is also pinned in test/colours.test.js.

const COLOUR_NAMES = ['None', 'Red', 'Orange', 'Yellow', 'Green', 'Blue', 'Purple'];

// Every todo these tests add is deleted afterwards, so specs that count the
// seeded todos of a fresh deployment are not thrown off.
const createdTitles = new Set();

function uniqueTitle(label) {
  const title = `${label} (${Date.now()}-${Math.floor(Math.random() * 1000)})`;
  createdTitles.add(title);
  return title;
}

test.afterEach(async ({ request }) => {
  const res = await request.get('/api/tasks');
  for (const task of await res.json()) {
    if (createdTitles.has(task.title)) await request.delete(`/api/tasks/${task.id}`);
  }
});

function row(page, title) {
  return page.locator('#todo-list li', { hasText: title });
}

function swatch(page, name) {
  return page.locator(`#colour-palette .colour-swatch[title="${name}"]`);
}

// The stripe is an inset shadow on the card's left edge.
async function stripeColour(li) {
  return li.evaluate((el) => {
    const shadow = getComputedStyle(el).boxShadow;
    const match = shadow.match(/(rgba?\([^)]*\)|oklch\([^)]*\)|color\([^)]*\))\s+4px 0px 0px 0px inset|inset\s+4px 0px 0px 0px\s+(rgba?\([^)]*\)|oklch\([^)]*\)|color\([^)]*\))/);
    return match ? match[1] || match[2] : null;
  });
}

async function cssColour(page, name) {
  return page.evaluate((colour) => {
    const probe = document.createElement('div');
    probe.className = 'todo-row';
    probe.dataset.colour = colour;
    document.body.append(probe);
    const shadow = getComputedStyle(probe).boxShadow;
    probe.remove();
    const match = shadow.match(/(rgba?\([^)]*\)|oklch\([^)]*\)|color\([^)]*\))\s+4px 0px 0px 0px inset|inset\s+4px 0px 0px 0px\s+(rgba?\([^)]*\)|oklch\([^)]*\)|color\([^)]*\))/);
    return match ? match[1] || match[2] : null;
  }, name);
}

async function addTodo(page, title, colourName) {
  await page.locator('#title-input').fill(title);
  if (colourName) {
    await page.locator('#add-colour-btn').click();
    await swatch(page, colourName).click();
  }
  await page.locator('#add-form button[type="submit"]').click();
  await expect(row(page, title)).toBeVisible();
  return row(page, title);
}

test('AC1-AC3: the add form has a Colour field, an empty dashed circle opening a palette of seven named choices', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('label[for="add-colour-btn"]')).toHaveText('Colour');
  const button = page.locator('#add-colour-btn');
  await expect(button).toHaveAttribute('data-colour', '');
  await expect(button).toHaveAttribute('title', 'Colour: None');
  expect(await button.evaluate((el) => getComputedStyle(el).borderStyle)).toBe('dashed');

  await button.click();
  const swatches = page.locator('#colour-palette .colour-swatch');
  await expect(page.locator('#colour-palette')).toBeVisible();
  await expect(swatches).toHaveCount(7);
  for (let i = 0; i < COLOUR_NAMES.length; i++) {
    await expect(swatches.nth(i)).toHaveAttribute('title', COLOUR_NAMES[i]);
    await expect(swatches.nth(i)).toHaveAttribute('aria-label', COLOUR_NAMES[i]);
  }
});

test('AC4-AC6: a todo added without a colour has no stripe; one added blue has a blue stripe and the field resets', async ({ page }) => {
  await page.goto('/');
  const plain = await addTodo(page, uniqueTitle('Colourless add'));
  expect(await stripeColour(plain)).toBeNull();
  await expect(plain.locator('.colour-btn')).toHaveAttribute('data-colour', '');

  const blue = await addTodo(page, uniqueTitle('Blue add'), 'Blue');
  expect(await stripeColour(blue)).toBe(await cssColour(page, 'blue'));
  await expect(blue.locator('.colour-btn')).toHaveAttribute('data-colour', 'blue');
  await expect(page.locator('#add-colour-btn')).toHaveAttribute('data-colour', '');
});

test('AC7-AC11: a card\'s colour button sets green, survives a reload, clears with None, and closes unchanged on an outside click', async ({ page }) => {
  await page.goto('/');
  const title = uniqueTitle('Row colour');
  let li = await addTodo(page, title);
  const button = li.locator('.colour-btn');

  await button.click();
  await swatch(page, 'Green').click();
  await expect(page.locator('#colour-palette')).toBeHidden();
  await expect(button).toHaveAttribute('data-colour', 'green');
  expect(await stripeColour(li)).toBe(await cssColour(page, 'green'));

  await page.reload();
  li = row(page, title);
  await expect(li.locator('.colour-btn')).toHaveAttribute('data-colour', 'green');
  expect(await stripeColour(li)).toBe(await cssColour(page, 'green'));

  await li.locator('.colour-btn').click();
  await expect(page.locator('#colour-palette')).toBeVisible();
  await page.locator('h1').click();
  await expect(page.locator('#colour-palette')).toBeHidden();
  await expect(li.locator('.colour-btn')).toHaveAttribute('data-colour', 'green');

  await li.locator('.colour-btn').click();
  await swatch(page, 'None').click();
  await expect(li.locator('.colour-btn')).toHaveAttribute('data-colour', '');
  expect(await stripeColour(li)).toBeNull();
  await page.reload();
  expect(await stripeColour(row(page, title))).toBeNull();
});

test('AC13/AC14: an overdue todo keeps its overdue look next to a blue stripe; a completed todo keeps its stripe', async ({ page, request }) => {
  const title = uniqueTitle('Overdue blue');
  const created = await request.post('/api/tasks', { data: { title, due: '2020-01-01', color: 'blue' } });
  expect(created.status()).toBe(201);
  const done = uniqueTitle('Done purple');
  const doneRes = await request.post('/api/tasks', { data: { title: done, color: 'purple' } });
  await request.patch(`/api/tasks/${(await doneRes.json()).id}`, { data: { completed: true } });

  await page.goto('/');
  const li = row(page, title);
  await expect(li).toHaveClass(/overdue/);
  await expect(li.locator('.badge-overdue')).toHaveText('Overdue');
  expect(await stripeColour(li)).toBe(await cssColour(page, 'blue'));
  expect(await stripeColour(row(page, done))).toBe(await cssColour(page, 'purple'));
});

test('AC15: at 390 pixels wide the colour button can be tapped and the whole palette is on screen', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, baseURL: test.info().project.use.baseURL });
  const page = await context.newPage();
  await page.goto('/');
  const title = uniqueTitle('Phone colour');
  await page.locator('#title-input').fill(title);
  await page.locator('#add-form button[type="submit"]').click();
  const li = row(page, title);
  await li.locator('.colour-btn').tap();
  const box = await page.locator('#colour-palette').boundingBox();
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  expect(box.y + box.height).toBeLessThanOrEqual(844);
  await swatch(page, 'Orange').tap();
  await expect(li.locator('.colour-btn')).toHaveAttribute('data-colour', 'orange');
  expect(await stripeColour(li)).toBe(await cssColour(page, 'orange'));

  await page.locator('#add-colour-btn').tap();
  const addBox = await page.locator('#colour-palette').boundingBox();
  expect(addBox.y).toBeGreaterThanOrEqual(0);
  expect(addBox.y + addBox.height).toBeLessThanOrEqual(844);
  expect(addBox.x + addBox.width).toBeLessThanOrEqual(390);
  await context.close();
});
