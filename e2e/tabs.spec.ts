import { test, expect, type Page } from '@playwright/test';

const stats = async (page: Page) => (await page.request.get('/stats')).json() as Promise<{ opened: number; live: number }>;

async function openTab(context: import('@playwright/test').BrowserContext, lock: boolean, crash = false): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`/?lock=${lock ? 1 : 0}&crash=${crash ? 1 : 0}`);
  await page.waitForFunction(() => (window as any).ready === true);
  return page;
}

test.beforeEach(async ({ request }) => {
  await request.get('/reset');
});

test('two tabs share one WebSocket and both receive server events', async ({ context }) => {
  const a = await openTab(context, false);
  const b = await openTab(context, false);
  await a.waitForTimeout(500);

  expect((await stats(a)).live).toBe(1);
  const roles = await Promise.all([a, b].map((p) => p.evaluate(() => (window as any).ws.tabRole)));
  expect(roles.sort()).toEqual(['follower', 'leader']);

  await b.evaluate(() => (window as any).ws.send('ping', 'hello'));
  await expect.poll(() => a.evaluate(() => (window as any).echoes)).toEqual(['hello']);
  await expect.poll(() => b.evaluate(() => (window as any).echoes)).toEqual(['hello']);
});

test('with leaderLock a follower takes over within seconds of the leader tab crashing', async ({ context }) => {
  const a = await openTab(context, true, true);
  const b = await openTab(context, true, true);
  await a.waitForTimeout(500);

  const leader = (await a.evaluate(() => (window as any).ws.tabRole)) === 'leader' ? a : b;
  const follower = leader === a ? b : a;
  const t0 = Date.now();
  // The page never abdicates (crash=1) and leaderTimeout is 60s, so only the
  // lock the browser releases when the tab goes away can make failover fast.
  await leader.close();

  await expect.poll(() => follower.evaluate(() => (window as any).ws.tabRole), { timeout: 5000 }).toBe('leader');
  expect(Date.now() - t0).toBeLessThan(5000);
  await expect.poll(async () => (await stats(follower)).live, { timeout: 5000 }).toBe(1);
});
