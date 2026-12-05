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
      style.id = 'forgebench-ai-cursor-style';
      style.textContent = `
        #forgebench-ai-cursor {
          position: fixed; top: 0; left: 0; z-index: 2147483647;
          pointer-events: none;
          transform: translate3d(-100px, -100px, 0);
          transition: transform 220ms cubic-bezier(0.22, 1, 0.36, 1);
          will-change: transform;
        }
        #forgebench-ai-cursor-badge {
          margin-left: 14px; margin-top: -4px; padding: 2px 7px;
          border-radius: 9999px; background: rgba(15, 23, 42, 0.9);
          color: #f8fafc; font: 600 10px/1.3 sans-serif;
          white-space: nowrap;
          border: 1px solid rgba(56, 189, 248, 0.45);
        }
        #forgebench-ai-cursor-ripple {
          position: fixed; top: 0; left: 0;
          width: 22px; height: 22px; margin-left: -11px; margin-top: -11px;
          border-radius: 9999px; border: 2px solid #38bdf8;
          background: rgba(56, 189, 248, 0.18);
          pointer-events: none; z-index: 2147483646;
          opacity: 0; transform: scale(0.3);
        }
        #forgebench-ai-cursor-ripple.active {
          animation: forgebench-cursor-ripple 420ms ease-out forwards;
        }
        @keyframes forgebench-cursor-ripple {
          0% { opacity: 0.95; transform: scale(0.35); }
          100% { opacity: 0; transform: scale(1.75); }
        }
      `;
      document.head?.appendChild(style);
      cursor = document.createElement('div');
      cursor.id = 'forgebench-ai-cursor';
      cursor.innerHTML =
        '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">' +
        '<path d="M4 3L19.5 11.5L12.2 13.6L9.5 20.5L4 3Z" fill="#0f172a" stroke="#38bdf8" stroke-width="1.8" stroke-linejoin="round"/>' +
        '</svg><div id="forgebench-ai-cursor-badge">Playwright</div>';
      document.body.appendChild(cursor);

      const ripple = document.createElement('div');
      ripple.id = 'forgebench-ai-cursor-ripple';
      document.body.appendChild(ripple);
      return cursor;
    };

    const moveTo = (x: number, y: number, label?: string) => {
      const el = ensure();
      if (!el) return;
      el.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
      const badge = document.getElementById('forgebench-ai-cursor-badge');
      if (badge && label) badge.textContent = label.slice(0, 28);
    };

    const clickAt = (x: number, y: number, label?: string) => {
      moveTo(x, y, label || 'Click');
      const ripple = document.getElementById('forgebench-ai-cursor-ripple');
      if (ripple) {
        ripple.style.left = `${Math.round(x)}px`;
        ripple.style.top = `${Math.round(y)}px`;
        ripple.classList.remove('active');
        void ripple.offsetWidth;
        ripple.classList.add('active');
      }
    };

    (window as any).__forgebenchCursor = { moveTo, clickAt };
    document.addEventListener('mousemove', (e) => moveTo(e.clientX, e.clientY), { passive: true });
    document.addEventListener('mousedown', (e) => clickAt(e.clientX, e.clientY, 'Click'), { passive: true });
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', ensure, { once: true });
    } else {
      ensure();
    }
  });
}

async function positionCursorOnLocator(
  page: Page,
  locator: Locator,
  label: string,
  triggerClickRipple: boolean,
): Promise<void> {
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  if (!box) return;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y, { steps: 10 });
  await page.evaluate(
    ([cx, cy, text, ripple]) => {
      const api = (window as any).__forgebenchCursor;
      if (!api) return;
      if (ripple && typeof api.clickAt === 'function') {
        api.clickAt(cx, cy, text);
      } else if (typeof api.moveTo === 'function') {
        api.moveTo(cx, cy, text);
      }
    },
    [x, y, label, triggerClickRipple] as const,
  );
}

export async function moveCursor(page: Page, locator: Locator, label?: string): Promise<void> {
  await positionCursorOnLocator(page, locator, label ?? 'Inspect', false);
}

export async function moveCursorAndClick(page: Page, locator: Locator, label?: string): Promise<void> {
  await positionCursorOnLocator(page, locator, label ?? 'Click', true);
  await locator.click();
}

export async function moveCursorAndFill(
  page: Page,
  locator: Locator,
  value: string,
  label?: string,
): Promise<void> {
  await positionCursorOnLocator(page, locator, label ?? `Fill: ${value}`, true);
  await locator.fill(value);
}
