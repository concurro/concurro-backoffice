import { test, expect } from '@playwright/test';
import { BrowserStack } from './stack.mjs';

test.describe.configure({ mode: 'serial' });
test.setTimeout(45_000);
let stack;

test.beforeAll(async () => { test.setTimeout(300_000); stack = new BrowserStack(); await stack.start(); });
test.afterAll(async () => { await stack?.stop(); });
test.beforeEach(async () => { await stack.reset(); });

/** Follow GitHub's actual redirects through the accounts binary. */
async function signIn(page, role = 'writer', next = '/tasks/acme/issues/7') {
  stack.role = role;
  await page.goto(`${stack.url}/signin?next=${encodeURIComponent(next)}`);
  await page.getByRole('link', { name: 'Continue with GitHub' }).click();
  await expect(page).toHaveURL(new RegExp(`${next.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
  await expect(page.getByRole('button', { name: 'User menu' })).toBeVisible();
}

test('B1 signs in through OAuth and lands on next with the GitHub login', async ({ page }) => {
  await signIn(page);
  await page.getByRole('button', { name: 'User menu' }).click();
  await expect(page.getByRole('menu').getByText('@writer')).toBeVisible();
});

test('B2 sign-out shows its receipt status and reload remains signed out', async ({ page }) => {
  await signIn(page);
  await page.getByRole('button', { name: 'User menu' }).click();
  const statusResponse = page.waitForResponse((response) => response.url().includes('/auth/logout-status'));
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/concurro\/signin\?logout=/);
  await expect(page.getByText('Signed out locally')).toBeVisible();
  const { remote } = await (await statusResponse).json();
  expect(['pending', 'revoked', 'unknown']).toContain(remote);
  await expect(page.getByText(new RegExp(`GitHub access-token cleanup: ${remote}`))).toBeVisible();
  await expect.poll(async () => (await (await page.request.get(`${stack.url}/auth/logout-status`)).json()).remote).toBe('revoked');
  await page.reload();
  await expect(page.getByText('GitHub access-token cleanup: revoked')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Continue with GitHub' })).toBeVisible();
  await page.goto(`${stack.url}/tasks/acme/issues/7`);
  await expect(page).toHaveURL(/\/concurro\/signin\?/);
});

test('B3 reader sees task summary without commands and receives a live change', async ({ page }) => {
  await signIn(page, 'reader');
  await expect(page.getByRole('heading', { name: 'Browser fixture task' })).toBeVisible();
  await expect(page.getByRole('toolbar', { name: 'Task commands' })).toHaveCount(0);
  await expect(page.getByText('Blocked', { exact: true })).toHaveCount(0);
  await expect.poll(() => stack.events.size).toBeGreaterThan(0);
  stack.change('blocked');
  await expect(page.getByText('Blocked', { exact: true }).first()).toBeVisible();
});

test('B4 writer stop sends a valid proof and 503 says nothing was recorded', async ({ page }) => {
  await signIn(page);
  await page.getByRole('toolbar', { name: 'Task commands' }).getByRole('button', { name: 'Stop', exact: true }).click();
  await page.getByRole('button', { name: 'Stop task', exact: true }).last().click();
  await expect.poll(() => stack.requests.length).toBe(1);
  expect(stack.requests[0].claims.actor).toEqual({ id: 42, login: 'writer' });
  expect(stack.requests[0].claims.content.issue).toEqual({ repository_id: 8, number: 7 });
  expect(stack.requests[0].claims.content.kind).toBe('stop');
  await stack.stopTask();
  await page.getByRole('toolbar', { name: 'Task commands' }).getByRole('button', { name: 'Stop', exact: true }).click();
  const refused = page.waitForResponse((response) => response.url().endsWith('/commands') && response.status() === 503);
  await page.getByRole('button', { name: 'Stop task', exact: true }).last().click();
  await refused;
  await expect(page.getByText(/nothing was recorded/i)).toBeVisible();
  expect(stack.requests).toHaveLength(1);
  await stack.restoreTask();
});

test('B5 credential lifecycle, stale revision, outage and Sponsor setup', async ({ page }) => {
  await signIn(page, 'writer', '/me/credentials');
  await expect(page.getByRole('heading', { name: 'My credentials' })).toBeVisible();
  await page.getByRole('button', { name: 'Set up Sponsor' }).click();
  await expect(page.getByText('concurro-relay --server relay.example:7443')).toBeVisible();
  await page.getByRole('button', { name: 'Close' }).last().click();

  await page.getByRole('button', { name: 'Add credential' }).first().click();
  await page.getByRole('dialog', { name: 'Add credential' }).getByLabel('Name').fill('Browser key');
  await page.getByRole('dialog', { name: 'Add credential' }).getByLabel('Type').selectOption('openai_api');
  await page.getByRole('dialog', { name: 'Add credential' }).locator('input[type=password]').fill('synthetic-key');
  await page.getByRole('dialog', { name: 'Add credential' }).getByRole('button', { name: 'Add', exact: true }).click();
  const row = page.locator('.entry').filter({ hasText: 'Browser key' });
  await expect(row).toBeVisible();
  expect(stack.vaultCalls.find((call) => call.method === 'POST' && call.path === '/credentials')?.auth).toBe('Bearer user-writer');

  await row.getByRole('button', { name: 'Actions for Browser key' }).click();
  await page.getByRole('menuitem', { name: 'Edit' }).click();
  await page.getByRole('dialog', { name: 'Edit Browser key' }).getByLabel('Name').fill('Renamed key');
  await page.getByRole('dialog', { name: 'Edit Browser key' }).getByRole('button', { name: 'Save' }).click();
  const renamed = page.locator('.entry').filter({ hasText: 'Renamed key' });
  await expect(renamed).toBeVisible();
  await renamed.getByRole('switch', { name: 'Use Renamed key' }).click();
  await expect(renamed.getByRole('switch', { name: 'Use Renamed key' })).toHaveAttribute('aria-checked', 'false');

  await renamed.getByRole('button', { name: /Reorder Renamed key/ }).press('ArrowUp');
  await expect(page.getByRole('status').filter({ hasText: /Renamed key is now/ })).toBeVisible();
  await renamed.getByRole('button', { name: 'Actions for Renamed key' }).click();
  await page.getByRole('menuitem', { name: 'Replace token' }).click();
  await page.getByRole('dialog', { name: 'Replace token for Renamed key' }).locator('input[type=password]').fill('replacement-key');
  await page.getByRole('dialog', { name: 'Replace token for Renamed key' }).getByRole('button', { name: 'Replace token' }).click();
  await expect.poll(() => stack.vaultCalls.filter((call) => call.path.endsWith('/secret')).length).toBe(1);

  stack.stale = true;
  await renamed.getByRole('switch', { name: 'Use Renamed key' }).click();
  await expect(page.getByText(/list was reloaded; try again/i)).toBeVisible();
  stack.stale = false;
  stack.vaultDown = true;
  await renamed.getByRole('button', { name: 'Actions for Renamed key' }).click();
  await page.getByRole('menuitem', { name: 'Edit' }).click();
  await page.getByRole('dialog', { name: 'Edit Renamed key' }).getByLabel('Name').fill('Kept form');
  await page.getByRole('dialog', { name: 'Edit Renamed key' }).getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('dialog', { name: 'Edit Renamed key' })).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Edit Renamed key' }).getByLabel('Name')).toHaveValue('Kept form');
  await expect(page.getByText(/Outcome unknown/i)).toBeVisible();
  stack.vaultDown = false;
  await page.getByRole('dialog', { name: 'Edit Renamed key' }).getByRole('button', { name: 'Cancel' }).click();

  await renamed.getByRole('button', { name: 'Actions for Renamed key' }).click();
  await page.getByRole('menuitem', { name: 'Remove' }).click();
  await page.getByRole('dialog', { name: 'Remove Renamed key?' }).getByRole('button', { name: 'Remove credential' }).click();
  await expect(renamed).toHaveCount(0);
});
