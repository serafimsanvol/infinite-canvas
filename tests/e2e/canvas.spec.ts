import { expect, test, type Page } from '@playwright/test';
import { Redis } from 'ioredis';

const REDIS_URL = process.env.REDIS_TEST_URL ?? 'redis://127.0.0.1:6379/15';

let redis: Redis;

test.beforeAll(() => {
  redis = new Redis(REDIS_URL);
});

test.beforeEach(async () => {
  await redis.flushdb();
});

test.afterAll(async () => {
  await redis.quit();
});

async function waitForLive(page: Page): Promise<void> {
  await expect(page.locator('#sse-status')).toHaveAttribute('data-state', 'connected');
  await expect(page.locator('#sse-label')).toHaveText('Live');
}

async function readCanvasRgb(
  page: Page,
  cssX: number,
  cssY: number,
): Promise<[number, number, number]> {
  return page.evaluate(
    ({ x, y }) => {
      const el = document.getElementById('canvas');
      if (!(el instanceof HTMLCanvasElement)) {
        throw new Error('Missing #canvas element');
      }
      const ctx = el.getContext('2d');
      if (!ctx) {
        throw new Error('Missing 2D canvas context');
      }
      const dpr = window.devicePixelRatio || 1;
      const sample = ctx.getImageData(Math.round(x * dpr), Math.round(y * dpr), 1, 1).data;
      return [sample[0] ?? 0, sample[1] ?? 0, sample[2] ?? 0];
    },
    { x: cssX, y: cssY },
  );
}

test.describe('Infinite Canvas E2E', () => {
  test('paints a pixel and persists it across page reloads', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto('/#0,0,10');
    await waitForLive(page);

    // Select Color 5 (#E50000 -> RGB 229, 0, 0).
    await page.getByRole('radio', { name: 'Color 5 (#E50000)' }).click();

    // At camera (0, 0, zoom=10) on 1280x720, world pixel (0, 0) spans CSS [640..650, 360..370].
    const pixelResponse = page.waitForResponse(
      (res) => res.url().endsWith('/api/pixels') && res.request().method() === 'POST',
    );
    await page.mouse.click(645, 365);
    const res = await pixelResponse;
    expect(res.status()).toBe(200);

    await expect.poll(() => readCanvasRgb(page, 645, 365)).toEqual([229, 0, 0]);

    // Reload and verify the pixel is fetched from Redis and re-rendered.
    await page.reload();
    await waitForLive(page);
    await expect.poll(() => readCanvasRgb(page, 645, 365)).toEqual([229, 0, 0]);
  });

  test('broadcasts painted pixels live to another browser session via SSE', async ({ browser }) => {
    const contextA = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const contextB = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const pageA = await contextA.newPage();
    const pageB = await contextB.newPage();

    try {
      await Promise.all([pageA.goto('/#0,0,10'), pageB.goto('/#0,0,10')]);
      await Promise.all([waitForLive(pageA), waitForLive(pageB)]);

      await expect.poll(() => readCanvasRgb(pageB, 645, 365)).toEqual([255, 255, 255]);

      // Select Color 12 (#0083C7 -> RGB 0, 131, 199) in Tab A and paint world (0, 0).
      await pageA.getByRole('radio', { name: 'Color 12 (#0083C7)' }).click();
      const postPromise = pageA.waitForResponse(
        (res) => res.url().endsWith('/api/pixels') && res.request().method() === 'POST',
      );
      await pageA.mouse.click(645, 365);
      expect((await postPromise).status()).toBe(200);

      // Tab B receives the live SSE pixel update without reloading.
      await expect.poll(() => readCanvasRgb(pageB, 645, 365)).toEqual([0, 131, 199]);
    } finally {
      await Promise.all([contextA.close(), contextB.close()]);
    }
  });

  test('shows cooldown feedback and rolls back optimistic pixel on 429 rejection', async ({
    browser,
  }) => {
    // Two tabs sharing one browser context share the same signed player_id cookie.
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const tab1 = await context.newPage();
    const tab2 = await context.newPage();

    try {
      await tab1.goto('/#0,0,10');
      await waitForLive(tab1);
      await tab2.goto('/#0,0,10');
      await waitForLive(tab2);

      // Tab 1 paints world (0, 0) -> succeeds and starts Redis cooldown for this player_id.
      await tab1.getByRole('radio', { name: 'Color 5 (#E50000)' }).click();
      const firstPost = tab1.waitForResponse(
        (res) => res.url().endsWith('/api/pixels') && res.request().method() === 'POST',
      );
      await tab1.mouse.click(645, 365);
      expect((await firstPost).status()).toBe(200);
      await expect(tab1.locator('#cooldown')).toContainText('Cooldown');

      // Tab 2 has no local cooldown active, so clicking world (1, 0) at (655, 365) paints
      // optimistically and hits real server 429 -> must roll back to white and show error cooldown.
      await tab2.getByRole('radio', { name: 'Color 10 (#02BE01)' }).click();
      const rejectedPost = tab2.waitForResponse(
        (res) => res.url().endsWith('/api/pixels') && res.request().method() === 'POST',
      );
      await tab2.mouse.click(655, 365);
      expect((await rejectedPost).status()).toBe(429);

      await expect(tab2.locator('#cooldown')).toContainText('Cooldown');
      await expect(tab2.locator('#cooldown')).toHaveClass(/cooldown--error/);
      await expect.poll(() => readCanvasRgb(tab2, 655, 365)).toEqual([255, 255, 255]);
    } finally {
      await context.close();
    }
  });

  test('supports jump-to-coords, wheel zoom, drag pan, and restores #x,y,z on reload', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto('/');
    await waitForLive(page);

    // Jump to negative X and positive Y coordinates.
    await page.locator('#jump-x').fill('-200');
    await page.locator('#jump-y').fill('150');
    await page.locator('#jump-form button[type="submit"]').click();

    await expect(page).toHaveURL(/#-200,150,10$/);
    await expect(page.locator('#coords')).toHaveText('(-200, 150)');

    // Zoom in via wheel over canvas center.
    await page.mouse.move(640, 360);
    await page.mouse.wheel(0, -200);
    await expect.poll(() => page.locator('#zoom').textContent()).not.toBe('10×');

    // Drag canvas right-to-left (pans camera X toward positive direction).
    await page.mouse.move(640, 360);
    await page.mouse.down();
    await page.mouse.move(500, 320, { steps: 6 });
    await page.mouse.up();

    // Wait for debounced URL hash update after pan + zoom.
    await expect.poll(() => page.evaluate(() => window.location.hash)).not.toBe('#-200,150,10');

    const savedHash = await page.evaluate(() => window.location.hash);
    const savedZoom = await page.locator('#zoom').textContent();
    const savedJumpX = await page.locator('#jump-x').inputValue();
    const savedJumpY = await page.locator('#jump-y').inputValue();

    // Reload and confirm camera state restores from #x,y,z.
    await page.reload();
    await waitForLive(page);

    await expect.poll(() => page.evaluate(() => window.location.hash)).toBe(savedHash);
    await expect(page.locator('#zoom')).toHaveText(savedZoom ?? '');
    await expect(page.locator('#jump-x')).toHaveValue(savedJumpX);
    await expect(page.locator('#jump-y')).toHaveValue(savedJumpY);
  });
});
