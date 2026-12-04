import type { Locator, Page } from '@playwright/test';

export async function attachMovingCursor(page: Page): Promise<void> {
  await page.addInitScript(() => {
    if ((window as any).__forgebenchCursorInstalled) return;
    (window as any).__forgebenchCursorInstalled = true;

    const ensure = () => {
      if (!document.body) return null;
      let cursor = document.getElementById('forgebench-ai-cursor');
      if (cursor) return cursor;
      const style = document.createElement('style');
      style.textContent = `
        #forgebench-ai-cursor {
          position: fixed; top: 0; left: 0; z-index: 2147483647;
          pointer-events: none;
          transform: translate3d(-100px, -100px, 0);
          transition: transform 220ms cubic-bezier(0.22, 1, 0.36, 1);
        }
        #forgebench-ai-cursor-badge {
          margin-left: 14px; margin-top: -4px; padding: 2px 7px;
          border-radius: 9999px; background: rgba(15, 23, 42, 0.9);
          color: #f8fafc; font: 600 10px/1.3 sans-serif;
          border: 1px solid rgba(56, 189, 248, 0.45);
        }
      `;
      document.head?.appendChild(style);
      cursor = document.createElement('div');
      cursor.id = 'forgebench-ai-cursor';
      cursor.innerHTML =
        '<svg width="20" height="20" viewBox="0 0 24 24" fill="none">' +
        '<path d="M4 3L19.5 11.5L12.2 13.6L9.5 20.5L4 3Z" fill="#0f172a" stroke="#38bdf8" stroke-width="1.8" stroke-linejoin="round"/>' +
        '</svg><div id="forgebench-ai-cursor-badge">Playwright</div>';
      document.body.appendChild(cursor);
      return cursor;
    };

    const moveTo = (x: number, y: number, label?: string) => {
      const el = ensure();
      if (!el) return;
      el.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
      const badge = document.getElementById('forgebench-ai-cursor-badge');
      if (badge && label) badge.textContent = label.slice(0, 28);
    };

    (window as any).__forgebenchCursor = { moveTo };
    document.addEventListener('mousemove', (e) => moveTo(e.clientX, e.clientY), { passive: true });
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', ensure, { once: true });
    } else {
      ensure();
    }
  });
}

export async function moveCursorAndClick(page: Page, locator: Locator, label?: string): Promise<void> {
  const box = await locator.boundingBox();
  if (box) {
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y, { steps: 10 });
    await page.evaluate(
      ([cx, cy, text]) => (window as any).__forgebenchCursor?.moveTo(cx, cy, text),
      [x, y, label ?? 'Click'] as const,
    );
  }
  await locator.click();
}
