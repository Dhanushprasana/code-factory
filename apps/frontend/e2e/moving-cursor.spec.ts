import { expect, test } from '@playwright/test';
import { attachMovingCursor, moveCursorAndClick } from './playwright-cursor';

test.describe('Frontend Moving Cursor Overlay', () => {
  test.beforeEach(async ({ page }) => {
    await attachMovingCursor(page);
  });

  test('renders moving cursor overlay and tracks clicks in headless Chromium', async ({ page }) => {
    await page.setContent(`
      <!doctype html>
      <html>
        <body>
          <main>
            <h1>ForgeBench FE</h1>
            <button id="inspect-btn" onclick="document.getElementById('status').textContent = 'Inspected'">
              Inspect FE
            </button>
            <p id="status">Idle</p>
          </main>
        </body>
      </html>
    `);

    const cursor = page.locator('#forgebench-ai-cursor');
    await expect(cursor).toBeAttached();

    const button = page.locator('#inspect-btn');
    await moveCursorAndClick(page, button, 'Inspect FE');

    await expect(page.locator('#status')).toHaveText('Inspected');
    await expect(page.locator('#forgebench-ai-cursor-badge')).toHaveText('Inspect FE');
  });
});
