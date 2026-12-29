import { expect, test } from '@playwright/test';
import { as, monitorRequest, PASSWORD, registerAccount } from './support';

const PAGES = ['/', '/monitors', '/incidents', '/recovery', '/analytics', '/alerts', '/status-pages', '/maintenance', '/activity', '/team', '/settings'];
const VIEWPORTS = [
  { name: 'mobile', width: 390, height: 844 },
  { name: 'tablet', width: 820, height: 1180 },
  { name: 'desktop', width: 1440, height: 900 },
];

/** Every page renders without page-level horizontal overflow; on small screens navigation moves into a menu. */
for (const vp of VIEWPORTS) {
  test(`layout holds on ${vp.name} (${vp.width}px)`, async ({ browser, request }) => {
    const owner = await registerAccount(request, `layout-${vp.name}`);
    const m = await as(request, owner).post('/api/monitors', monitorRequest(`Layout API with a fairly long descriptive name ${Date.now()}`));
    await as(request, owner).post(`/api/monitors/${(await m.json()).id}/pause`);
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
    const page = await ctx.newPage();
    await page.goto('/login');
    await page.getByLabel('E-mail', { exact: true }).fill(owner.email);
    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();

    for (const path of PAGES) {
      await page.goto(path);
      await expect(page.locator('h1').first()).toBeVisible();
      await page.waitForLoadState('networkidle');
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow, `${path} overflows horizontally by ${overflow}px`).toBeLessThanOrEqual(1);
    }

    const menu = page.getByRole('button', { name: 'Open menu' });
    if (vp.width < 1024) {
      await expect(menu).toBeVisible();
      await menu.click();
      await page.getByRole('link', { name: 'Incidents' }).click();
      await expect(page.getByRole('heading', { name: 'Incidents', exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Close menu' })).toHaveCount(0);
    } else {
      await expect(menu).toBeHidden();
    }
    await ctx.close();
  });
}
