import { test, expect, type Page } from '@playwright/test';

/**
 * Tasks page — the hold control, and the way back off a hold.
 *
 * A Task the person sets aside is not work: the queue walks past it. The row
 * says so, and the same place in the row gives the way back — holding is one
 * click and releasing is the next, so a Task taken off hold is queue work again
 * without a second control to find.
 */
const AT = new Date().toISOString();

function task(id: string, title: string, status = 'pending', on_hold = 0): any {
  return {
    id, workspace: '/w/site', title, description: '', status,
    attempts: 0, max_attempts: 3, created_at: AT, started_at: null,
    completed_at: status === 'completed' ? AT : null, updated_at: AT,
    position: 0, on_hold,
  };
}

async function mockTasks(page: Page, rows: any[]) {
  await page.route('**/api/**', async (route) => {
    const p = new URL(route.request().url()).pathname;
    const id = p.match(/\/tasks\/([^/]+)\/(hold|unhold)$/)?.[1];
    if (p === '/api/auth/status') return route.fulfill({ json: { authed: true, authRequired: false } });
    if (p === '/api/sessions') return route.fulfill({ json: { sessions: [], executor: 'host' } });
    if (p === '/api/models') return route.fulfill({ json: { models: [{ id: 'm', name: 'Model' }], providers: {} } });
    if (p === '/api/features/flags') return route.fulfill({ json: { subagent: { enabled: false }, understory: { enabled: false } } });
    if (/\/tasks\/[^/]+\/hold$/.test(p)) {
      const row = rows.find((r) => r.id === id);
      const held = { ...row, on_hold: 1 };
      rows[rows.findIndex((r) => r.id === id)] = held;
      return route.fulfill({ json: held });
    }
    if (/\/tasks\/[^/]+\/unhold$/.test(p)) {
      const row = rows.find((r) => r.id === id);
      // What releasing a hold comes back as: not held, and back on the queue.
      const back = { ...row, on_hold: 0, status: row.status === 'completed' ? 'completed' : 'pending' };
      rows[rows.findIndex((r) => r.id === id)] = back;
      return route.fulfill({ json: back });
    }
    if (p.endsWith('/tasks')) {
      if (route.request().method() === 'GET') return route.fulfill({ json: rows });
      return route.fulfill({ json: rows[0] });
    }
    if (p.endsWith('/queue/status')) return route.fulfill({ json: { running: false } });
    if (p.endsWith('/attempts')) return route.fulfill({ json: [] });
    if (p.endsWith('/instructions')) return route.fulfill({ json: { text: '' } });
    return route.continue();
  });
  await page.addInitScript(() => {
    localStorage.setItem('pithagoras.setup', 'done');
  });
}

/** Per row: whether it says it is held, and which of the two controls it carries. */
const holdOf = async (page: Page) =>
  await page.evaluate(() =>
    Array.from(document.querySelectorAll('li[data-task-id]')).map((li) => ({
      id: li.getAttribute('data-task-id'),
      held: (li.textContent ?? '').includes('On hold'),
      hold: li.querySelectorAll('button[aria-label="Put on hold"]').length,
      unhold: li.querySelectorAll('button[aria-label="Take off hold"]').length,
    })),
  );

test('a Task offers the hold control, and holding it says so in the row', async ({ page }) => {
  const rows = [
    task('t0', 'Set aside', 'pending', 1),
    task('t1', 'Working', 'pending', 0),
    task('t2', 'Finished', 'completed', 0),
  ];
  await mockTasks(page, rows);
  await page.clock.install();
  await page.goto('/projects/Foo/tasks');

  await expect(page.locator('li[data-task-id]')).toHaveCount(2, { timeout: 10000 });

  // The held row says it is held and offers the way off; an ordinary row offers
  // the way on.
  await expect(await holdOf(page)).toEqual([
    { id: 't0', held: true, hold: 0, unhold: 1 },
    { id: 't1', held: false, hold: 1, unhold: 0 },
  ]);

  // Pressing hold on the ordinary Task asks the server to hold it, and the row
  // takes the held look with the control turned into the way off.
  await page.locator('li[data-task-id="t1"]').getByRole('button', { name: 'Put on hold' }).click();
  await expect.poll(
    () => page.evaluate(() => {
      const li = document.querySelector('li[data-task-id="t1"]');
      return li ? [(li.textContent ?? '').includes('On hold'), li.querySelectorAll('button[aria-label="Take off hold"]').length] : null;
    }),
    { timeout: 10000 },
  ).toEqual([true, 1]);

  // A finished Task is not held, so it offers neither half of the control: the
  // queue never takes a completed one, and there is nothing to let go.
  await page.getByRole('button', { name: /Completed/ }).click();
  await expect(await holdOf(page)).toEqual([{ id: 't2', held: false, hold: 0, unhold: 0 }]);
});

test("taking a Task off hold is the same control's other half, and puts it back on the queue", async ({ page }) => {
  const rows = [task('t0', 'Stopped and held', 'stopped', 1)];
  await mockTasks(page, rows);
  await page.clock.install();
  await page.goto('/projects/Foo/tasks');

  await expect(page.locator('li[data-task-id]')).toHaveCount(1, { timeout: 10000 });
  // Held, and read as what it is: stopped, with the hold beside it.
  await expect(await holdOf(page)).toEqual([{ id: 't0', held: true, hold: 0, unhold: 1 }]);

  await page.getByRole('button', { name: 'Take off hold' }).first().click();
  await expect.poll(
    () => page.evaluate(() => {
      const li = document.querySelector('li[data-task-id="t0"]');
      return li ? [(li.textContent ?? '').includes('On hold'), li.querySelectorAll('button[aria-label="Put on hold"]').length] : null;
    }),
    { timeout: 10000 },
  ).toEqual([false, 1]);
});
