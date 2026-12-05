import { expect, test } from '@playwright/test';
import { attachMovingCursor, moveCursor, moveCursorAndClick, moveCursorAndFill } from './playwright-cursor';

test.describe('Frontend Moving Cursor Overlay', () => {
  test.beforeEach(async ({ page }) => {
    await attachMovingCursor(page);
  });

  test('renders moving cursor overlay, ripple, fill, and click tracking in headless Chromium', async ({ page }) => {
    await page.setContent(`
      <!doctype html>
      <html>
        <body>
          <main>
            <h1>ForgeBench FE</h1>
            <input id="query-input" placeholder="Search" />
            <button id="inspect-btn" onclick="document.getElementById('status').textContent = 'Inspected: ' + document.getElementById('query-input').value">
              Inspect FE
            </button>
            <p id="status">Idle</p>
          </main>
        </body>
      </html>
    `);

    const cursor = page.locator('#forgebench-ai-cursor');
    await expect(cursor).toBeAttached();
    await expect(page.locator('#forgebench-ai-cursor-ripple')).toBeAttached();

    const input = page.locator('#query-input');
    await moveCursorAndFill(page, input, 'dashboard', 'Fill: dashboard');
    await expect(page.locator('#forgebench-ai-cursor-badge')).toHaveText('Fill: dashboard');

    const button = page.locator('#inspect-btn');
    await moveCursor(page, button, 'Hover Inspect');
    await expect(page.locator('#forgebench-ai-cursor-badge')).toHaveText('Hover Inspect');

    await moveCursorAndClick(page, button, 'Inspect FE');
    await expect(page.locator('#status')).toHaveText('Inspected: dashboard');
    await expect(page.locator('#forgebench-ai-cursor-badge')).toHaveText('Inspect FE');
  });
});
