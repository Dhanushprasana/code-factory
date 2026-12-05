from __future__ import annotations

from collections import deque
import base64
import functools
import http.server
import json
import os
import re
import shutil
import socketserver
import subprocess
import tempfile
import threading
from pathlib import Path
from typing import Any
from urllib.parse import urljoin, urlparse

FRONTEND_DEPENDENCIES = {
    "react": "React",
    "react-dom": "React",
    "next": "Next.js",
    "vue": "Vue",
    "nuxt": "Nuxt",
    "@angular/core": "Angular",
    "svelte": "Svelte",
    "@sveltejs/kit": "SvelteKit",
    "solid-js": "SolidJS",
    "astro": "Astro",
    "@remix-run/react": "Remix",
    "preact": "Preact",
    "vite": "Vite",
}

FRONTEND_DIR_HINTS = {
    "frontend",
    "client",
    "web",
    "ui",
    "app",
    "apps/frontend",
    "apps/web",
    "apps/client",
    "apps/ui",
    "packages/web",
    "packages/ui",
    "packages/frontend",
}

PLAYWRIGHT_CONFIG_NAMES = (
    "playwright.config.ts",
    "playwright.config.js",
    "playwright.config.mjs",
    "playwright.config.cjs",
)

ROUTE_PATTERNS = (
    re.compile(r"""<Route\b[^>]*\bpath\s*=\s*["']([^"']+)["']"""),
    re.compile(r"""\bpath\s*:\s*["'](/[^"']*)["']"""),
    re.compile(r"""\bnavigate\(\s*["'](/[^"']*)["']"""),
    re.compile(r"""\bto\s*=\s*["'](/[^"']*)["']"""),
)

MOVING_CURSOR_INIT_SCRIPT = r"""
(() => {
  if (window.__forgebenchCursorInstalled) return;
  window.__forgebenchCursorInstalled = true;

  const ensureCursorElements = () => {
    if (!document.body) return null;
    let container = document.getElementById('forgebench-ai-cursor');
    if (container) return container;

    const style = document.createElement('style');
    style.id = 'forgebench-ai-cursor-style';
    style.textContent = `
      #forgebench-ai-cursor {
        position: fixed;
        top: 0;
        left: 0;
        z-index: 2147483647;
        pointer-events: none;
        transform: translate3d(-100px, -100px, 0);
        transition: transform 220ms cubic-bezier(0.22, 1, 0.36, 1);
        will-change: transform;
      }
      #forgebench-ai-cursor-badge {
        margin-left: 14px;
        margin-top: -4px;
        padding: 2px 7px;
        border-radius: 9999px;
        background: rgba(15, 23, 42, 0.9);
        color: #f8fafc;
        font: 600 10px/1.3 ui-sans-serif, system-ui, -apple-system, sans-serif;
        letter-spacing: 0.02em;
        white-space: nowrap;
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.25);
        border: 1px solid rgba(56, 189, 248, 0.45);
      }
      #forgebench-ai-cursor-ripple {
        position: fixed;
        top: 0;
        left: 0;
        width: 22px;
        height: 22px;
        margin-left: -11px;
        margin-top: -11px;
        border-radius: 9999px;
        border: 2px solid #38bdf8;
        background: rgba(56, 189, 248, 0.18);
        pointer-events: none;
        z-index: 2147483646;
        opacity: 0;
        transform: scale(0.3);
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

    container = document.createElement('div');
    container.id = 'forgebench-ai-cursor';
    container.innerHTML = `
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="M4 3L19.5 11.5L12.2 13.6L9.5 20.5L4 3Z" fill="#0f172a" stroke="#38bdf8" stroke-width="1.8" stroke-linejoin="round"/>
      </svg>
      <div id="forgebench-ai-cursor-badge">Playwright</div>
    `;
    document.body.appendChild(container);

    const ripple = document.createElement('div');
    ripple.id = 'forgebench-ai-cursor-ripple';
    document.body.appendChild(ripple);
    return container;
  };

  const moveTo = (x, y, label) => {
    const el = ensureCursorElements();
    if (!el) return;
    el.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
    if (label) {
      const badge = document.getElementById('forgebench-ai-cursor-badge');
      if (badge) badge.textContent = String(label).slice(0, 28);
    }
  };

  const clickAt = (x, y, label) => {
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

  window.__forgebenchCursor = { moveTo, clickAt };

  document.addEventListener('mousemove', (e) => moveTo(e.clientX, e.clientY), { passive: true });
  document.addEventListener('mousedown', (e) => clickAt(e.clientX, e.clientY, 'Click'), { passive: true });
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', ensureCursorElements, { once: true });
  } else {
    ensureCursorElements();
  }
})();
"""

PLAYWRIGHT_CURSOR_HELPER_TS = """import type { Locator, Page } from '@playwright/test';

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
"""


LIVE_FE_ANALYSIS_STATE: dict[str, dict[str, Any]] = {}
MAX_LIVE_FE_STATES = 20
MAX_REPLAY_FRAMES = 200


def get_live_fe_analysis_state(operation_id: str) -> dict[str, Any] | None:
    return LIVE_FE_ANALYSIS_STATE.get(operation_id)


def _update_live_state(operation_id: str | None, **fields: Any) -> None:
    if not operation_id:
        return
    if operation_id not in LIVE_FE_ANALYSIS_STATE and len(LIVE_FE_ANALYSIS_STATE) >= MAX_LIVE_FE_STATES:
        oldest_key = next(iter(LIVE_FE_ANALYSIS_STATE))
        LIVE_FE_ANALYSIS_STATE.pop(oldest_key, None)
    entry = LIVE_FE_ANALYSIS_STATE.setdefault(operation_id, {
        "operation_id": operation_id,
        "available": True,
        "status": "initializing",
        "current_path": "/",
        "screenshot_b64": None,
        "cursor": None,
        "viewport": {"width": 1280, "height": 800},
        "cursor_trace": [],
        "crawled_pages": [],
        "generated_test_preview": "",
        "frames": [],
    })
    entry.update(fields)
    screenshot_b64 = fields.get("screenshot_b64")
    if isinstance(screenshot_b64, str) and screenshot_b64:
        frames = entry.setdefault("frames", [])
        if len(frames) < MAX_REPLAY_FRAMES:
            trace = fields.get("cursor_trace")
            step_index = len(trace) - 1 if isinstance(trace, list) and trace else -1
            frames.append({
                "index": len(frames),
                "page_path": fields.get("current_path") or entry.get("current_path") or "/",
                "screenshot_b64": screenshot_b64,
                "cursor": fields.get("cursor"),
                "step_index": step_index,
            })


def build_live_playwright_preview(
    fe_name: str,
    crawled_pages: list[dict[str, Any]],
    cursor_trace: list[dict[str, Any]],
) -> str:
    lines = [
        "import { expect, test } from '@playwright/test';",
        "import { attachMovingCursor, moveCursor, moveCursorAndClick, moveCursorAndFill } from './playwright-cursor';",
        "",
        "const BASE_URL = process.env.PLAYWRIGHT_BASE_URL ?? 'http://127.0.0.1:4173';",
        "",
        f"test.describe('{fe_name} FE E2E', () => {{",
        "  test.beforeEach(async ({ page }) => {",
        "    await attachMovingCursor(page);",
        "  });",
        "",
    ]
    pages_to_render = crawled_pages or [{"path": "/", "title": fe_name}]
    for pg in pages_to_render:
        path = pg.get("path") or "/"
        modal_path = f"{path.rstrip('/')}/modal" if path != "/" else "/modal"
        steps = [s for s in cursor_trace if s.get("page_path", "/") in {path, modal_path}]
        lines.append(f"  test('crawls and interacts on {path}', async ({{ page }}) => {{")
        lines.append(f"    await page.goto(new URL('{path}', BASE_URL).toString());")
        lines.append("    await expect(page.locator('body')).toBeVisible();")
        for step in steps:
            sel = str(step.get("selector", "")).replace("'", "\\'")
            lbl = str(step.get("label", "element")).replace("'", "\\'")
            action = step.get("action")
            if action == "fill":
                val = str(step.get("value", "Sample input")).replace("'", "\\'")
                lines.append(f"    await moveCursorAndFill(page, page.locator('{sel}').first(), '{val}', '{lbl}');")
            elif action == "validate_empty":
                lines.append(f"    await moveCursorAndFill(page, page.locator('{sel}').first(), '', '{lbl}');")
                lines.append(f"    await page.locator('{sel}').first().blur();")
                if step.get("invalid_observed"):
                    lines.append(
                        f"    expect(await page.locator('{sel}').first().evaluate((el: HTMLInputElement) => "
                        "el.getAttribute('aria-invalid') === 'true' || !el.validity.valid)).toBe(true);"
                    )
            elif action == "validate_invalid":
                val = str(step.get("value", "invalid")).replace("'", "\\'")
                lines.append(f"    await moveCursorAndFill(page, page.locator('{sel}').first(), '{val}', '{lbl}');")
                lines.append(f"    await page.locator('{sel}').first().blur();")
                if step.get("invalid_observed"):
                    lines.append(
                        f"    expect(await page.locator('{sel}').first().evaluate((el: HTMLInputElement) => "
                        "el.getAttribute('aria-invalid') === 'true' || !el.validity.valid)).toBe(true);"
                    )
            elif action == "select":
                lines.append(f"    await moveCursor(page, page.locator('{sel}').first(), '{lbl}');")
                lines.append(f"    await page.locator('{sel}').first().selectOption({{ index: 1 }});")
            elif action == "click":
                lines.append(f"    await moveCursorAndClick(page, page.locator('{sel}').first(), '{lbl}');")
            else:
                lines.append(f"    await moveCursor(page, page.locator('{sel}').first(), '{lbl}');")
        lines.append("  });")
        lines.append("")
    lines.append("});")
    return "\n".join(lines)


def _relative_posix(path: Path, root: Path) -> str:
    return path.relative_to(root).as_posix()


def _detect_package_manager(pkg_dir: Path, pkg_data: dict[str, Any]) -> str:
    pm = pkg_data.get("packageManager")
    if isinstance(pm, str) and "@" in pm:
        return pm.split("@", 1)[0].strip()
    if (pkg_dir / "pnpm-lock.yaml").is_file():
        return "pnpm"
    if (pkg_dir / "yarn.lock").is_file():
        return "yarn"
    return "npm"


def _extract_routes_from_files(pkg_dir: Path, root: Path) -> list[str]:
    routes: set[str] = set()
    for ext in ("*.tsx", "*.jsx", "*.ts", "*.js", "*.vue", "*.svelte"):
        for file_path in pkg_dir.rglob(ext):
            if "node_modules" in file_path.parts or "dist" in file_path.parts or "build" in file_path.parts:
                continue
            try:
                text = file_path.read_text(encoding="utf-8", errors="ignore")
            except OSError:
                continue
            for pattern in ROUTE_PATTERNS:
                for match in pattern.findall(text):
                    if match.startswith("/"):
                        routes.add(match)
            if len(routes) >= 40:
                break
    # Next.js App Router / Pages Router conventions
    for app_dir_name in ("app", "src/app"):
        app_dir = pkg_dir / app_dir_name
        if app_dir.is_dir():
            for page_file in app_dir.rglob("page.*"):
                rel = page_file.parent.relative_to(app_dir).as_posix()
                routes.add("/" if rel == "." else f"/{rel}")
    return sorted(routes)[:40]


def detect_frontend_targets(root: Path, files: list[Path] | None = None) -> list[dict[str, Any]]:
    """Detect frontend codebases or folders inside a repository."""
    targets: list[dict[str, Any]] = []
    seen_dirs: set[Path] = set()

    pkg_files = sorted(root.rglob("package.json"))
    for pkg_file in pkg_files:
        if any(part in {"node_modules", "dist", "build", ".next", ".turbo"} for part in pkg_file.parts):
            continue
        pkg_dir = pkg_file.parent
        try:
            pkg_data = json.loads(pkg_file.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue

        deps: dict[str, Any] = {}
        for section in ("dependencies", "devDependencies", "peerDependencies"):
            section_val = pkg_data.get(section)
            if isinstance(section_val, dict):
                deps.update(section_val)

        frameworks: list[str] = []
        for dep_name, label in FRONTEND_DEPENDENCIES.items():
            if dep_name in deps and label not in frameworks:
                frameworks.append(label)

        rel_dir = "." if pkg_dir == root else _relative_posix(pkg_dir, root)
        is_fe_dir_hint = rel_dir.lower() in FRONTEND_DIR_HINTS or pkg_dir.name.lower() in {
            "frontend", "client", "web", "ui",
        }
        has_index_html = (pkg_dir / "index.html").is_file() or (pkg_dir / "public" / "index.html").is_file()

        if not frameworks and not (is_fe_dir_hint and has_index_html):
            continue

        seen_dirs.add(pkg_dir)
        scripts = pkg_data.get("scripts") if isinstance(pkg_data.get("scripts"), dict) else {}
        pm = _detect_package_manager(pkg_dir, pkg_data)
        playwright_configs = [
            name for name in PLAYWRIGHT_CONFIG_NAMES if (pkg_dir / name).is_file()
        ]
        static_build_dir = None
        for candidate in ("dist", "build", "out", ".next"):
            if (pkg_dir / candidate / "index.html").is_file():
                static_build_dir = _relative_posix(pkg_dir / candidate, root)
                break
        if static_build_dir is None and (pkg_dir / "index.html").is_file():
            static_build_dir = rel_dir

        targets.append({
            "relative_path": rel_dir,
            "name": pkg_data.get("name") or pkg_dir.name,
            "frameworks": frameworks or ["Static HTML/JS"],
            "package_manager": pm,
            "dev_command": f"{pm} run dev" if "dev" in scripts else None,
            "build_command": f"{pm} run build" if "build" in scripts else None,
            "preview_command": f"{pm} run preview" if "preview" in scripts else None,
            "has_playwright": "@playwright/test" in deps or "playwright" in deps or bool(playwright_configs),
            "playwright_configs": playwright_configs,
            "static_entry_dir": static_build_dir,
            "routes": _extract_routes_from_files(pkg_dir, root),
        })

    # Fallback: standalone HTML frontend folder without package.json
    if not targets:
        candidate_dirs = [root] + [root / hint for hint in FRONTEND_DIR_HINTS if (root / hint).is_dir()]
        for candidate in candidate_dirs:
            if candidate in seen_dirs:
                continue
            if (candidate / "index.html").is_file():
                rel_dir = "." if candidate == root else _relative_posix(candidate, root)
                targets.append({
                    "relative_path": rel_dir,
                    "name": candidate.name,
                    "frameworks": ["Static HTML"],
                    "package_manager": "none",
                    "dev_command": None,
                    "build_command": None,
                    "preview_command": None,
                    "has_playwright": False,
                    "playwright_configs": [],
                    "static_entry_dir": rel_dir,
                    "routes": ["/"],
                })
                break

    return targets


class _QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        return


def _start_static_server(directory: Path) -> tuple[socketserver.TCPServer, int]:
    handler = functools.partial(_QuietHandler, directory=str(directory))
    server = socketserver.TCPServer(("127.0.0.1", 0), handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, port


def _is_raw_bundler_html(html_path: Path) -> bool:
    try:
        text = html_path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return False
    return bool(re.search(r'<script[^>]+src=["\']/?src/[^"\']+\.(ts|tsx|jsx|vue|svelte)["\']', text, re.I))


def _build_fe_in_temp_dir(pkg_dir: Path, primary: dict[str, Any]) -> tuple[Path | None, tempfile.TemporaryDirectory[str] | None]:
    """Build an unbuilt FE project (e.g. Vite/React) in a temp dir since repo storage may be read-only."""
    if not shutil.which("npm") or not (pkg_dir / "package.json").is_file():
        return None, None
    tmp_dir = tempfile.TemporaryDirectory(prefix="forgebench-fe-")
    work_dir = Path(tmp_dir.name) / "app"
    try:
        shutil.copytree(
            pkg_dir,
            work_dir,
            ignore=shutil.ignore_patterns(".git", "node_modules", ".next", ".turbo", "dist", "build"),
        )
        subprocess.run(
            ["npm", "install", "--no-audit", "--no-fund"],
            cwd=str(work_dir),
            capture_output=True,
            text=True,
            timeout=120,
            check=True,
        )
        if primary.get("build_command"):
            subprocess.run(
                ["npm", "run", "build"],
                cwd=str(work_dir),
                capture_output=True,
                text=True,
                timeout=120,
                check=True,
            )
        for candidate in ("dist", "build", "out"):
            candidate_dir = work_dir / candidate
            if (candidate_dir / "index.html").is_file():
                return candidate_dir, tmp_dir
    except Exception:
        tmp_dir.cleanup()
        return None, None
    tmp_dir.cleanup()
    return None, None


def _build_recommended_scenarios(
    target: dict[str, Any],
    interactive_elements: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    scenarios: list[dict[str, Any]] = []
    routes = target.get("routes") or ["/"]
    fe_path = target.get("relative_path", ".")
    scenarios.append({
        "name": f"Render & smoke check ({fe_path})",
        "test_file_suggestion": f"{fe_path.rstrip('/')}/e2e/smoke.spec.ts" if fe_path != "." else "e2e/smoke.spec.ts",
        "route": routes[0],
        "steps": [
            f"Navigate to {routes[0]} in headless Chromium with moving cursor attached",
            "Verify page loads without uncaught console/page errors",
            "Verify primary landmark/root container is visible",
        ],
    })

    for elem in interactive_elements:
        role = elem.get("role") or elem.get("tag") or "element"
        tag = elem.get("tag") or "element"
        page_path = elem.get("page_path") or routes[0]
        label = elem.get("text") or elem.get("aria_label") or elem.get("placeholder") or elem.get("selector")
        action_step = (
            (
                f"Test empty/invalid validation on {role} ({label}), then fill valid input"
                if (elem.get("required") or elem.get("input_type") in {"email", "number", "url"})
                else f"Fill or select {role} ({label})"
            )
            if tag in {"input", "textarea", "select"}
            else f"Click {role} ({label})"
        )
        scenarios.append({
            "name": f"[{page_path}] Interact with {role}: {label}"[:110],
            "test_file_suggestion": f"{fe_path.rstrip('/')}/e2e/interactions.spec.ts" if fe_path != "." else "e2e/interactions.spec.ts",
            "route": page_path,
            "selector": elem.get("selector"),
            "steps": [
                f"Navigate/open view {page_path} with moving cursor attached",
                f"Move visual cursor to {elem.get('selector')}",
                action_step,
                "Assert expected UI state update without runtime errors",
            ],
        })
    return scenarios


def analyze_frontend_with_playwright_sync(
    root: Path,
    targets: list[dict[str, Any]],
    *,
    base_url: str | None = None,
    max_elements: int = 500,
    max_pages: int = 50,
    operation_id: str | None = None,
) -> dict[str, Any]:
    """Launch headless Chromium DOM crawler via Playwright with moving cursor overlay to inspect FE targets."""
    if not targets:
        return {
            "has_frontend": False,
            "runtime_status": "skipped",
            "dom_crawler_enabled": False,
            "crawled_pages": [],
            "targets": [],
            "cursor_enabled": False,
            "cursor_trace": [],
            "interactive_elements": [],
            "console_errors": [],
            "page_errors": [],
            "recommended_playwright_scenarios": [],
            "warnings": [],
        }

    primary = targets[0]
    warnings: list[str] = []
    interactive_elements: list[dict[str, Any]] = []
    cursor_trace: list[dict[str, Any]] = []
    crawled_pages: list[dict[str, Any]] = []
    console_errors: list[str] = []
    page_errors: list[str] = []
    page_title = ""
    landmarks: list[str] = []
    runtime_status = "static_only"

    try:
        from playwright.sync_api import sync_playwright  # type: ignore[import-not-found]
    except Exception:
        warnings.append(
            "Playwright Python package is not installed; returning static FE analysis and Playwright test recommendations."
        )
        return {
            "has_frontend": True,
            "runtime_status": "unavailable",
            "dom_crawler_enabled": True,
            "crawled_pages": [],
            "targets": targets,
            "cursor_enabled": True,
            "cursor_trace": [],
            "interactive_elements": [],
            "console_errors": [],
            "page_errors": [],
            "recommended_playwright_scenarios": _build_recommended_scenarios(primary, []),
            "warnings": warnings,
        }

    server: socketserver.TCPServer | None = None
    temp_build_dir: tempfile.TemporaryDirectory[str] | None = None
    target_url = base_url
    if not target_url and primary.get("static_entry_dir"):
        serve_dir = (root / primary["static_entry_dir"]).resolve()
        if serve_dir.is_dir() and (serve_dir / "index.html").is_file():
            if _is_raw_bundler_html(serve_dir / "index.html"):
                _update_live_state(
                    operation_id,
                    status="building",
                    current_path="/",
                    generated_test_preview=build_live_playwright_preview(primary.get("name", "app"), [], []),
                )
                fe_pkg_dir = (root / primary.get("relative_path", ".")).resolve()
                built_dir, temp_build_dir = _build_fe_in_temp_dir(fe_pkg_dir, primary)
                if built_dir is not None:
                    serve_dir = built_dir
            server, port = _start_static_server(serve_dir)
            target_url = f"http://127.0.0.1:{port}/"

    if not target_url:
        warnings.append(
            "No running FE URL or built index.html was available for headless Chromium inspection; "
            "returning static FE detection and Playwright test recommendations."
        )
        return {
            "has_frontend": True,
            "runtime_status": "no_entry_url",
            "dom_crawler_enabled": True,
            "crawled_pages": [],
            "targets": targets,
            "cursor_enabled": True,
            "cursor_trace": [],
            "interactive_elements": [],
            "console_errors": [],
            "page_errors": [],
            "recommended_playwright_scenarios": _build_recommended_scenarios(primary, []),
            "warnings": warnings,
        }

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(
                headless=True,
                args=["--no-sandbox", "--disable-dev-shm-usage"],
            )
            context = browser.new_context(viewport={"width": 1280, "height": 800})
            page = context.new_page()
            page.add_init_script(MOVING_CURSOR_INIT_SCRIPT)
            page.on(
                "console",
                lambda msg: console_errors.append(msg.text) if msg.type == "error" else None,
            )
            page.on("pageerror", lambda err: page_errors.append(str(err)))

            origin = f"{urlparse(target_url).scheme}://{urlparse(target_url).netloc}"
            seed_routes = ["/"] + [
                route for route in (primary.get("routes") or [])
                if isinstance(route, str) and route.startswith("/") and ":" not in route and "*" not in route
            ]
            queue: deque[str] = deque(dict.fromkeys(seed_routes))
            visited_paths: set[str] = set()

            while queue and len(crawled_pages) < max_pages:
                current_path = queue.popleft()
                if current_path in visited_paths:
                    continue
                visited_paths.add(current_path)
                crawl_url = urljoin(target_url, current_path.lstrip("/")) if current_path != "/" else target_url

                page.goto(crawl_url, wait_until="domcontentloaded", timeout=15_000)
                current_title = page.title()
                if not page_title:
                    page_title = current_title
                try:
                    initial_shot = base64.b64encode(page.screenshot(type="jpeg", quality=60)).decode("ascii")
                except Exception:
                    initial_shot = None
                _update_live_state(
                    operation_id,
                    status="crawling",
                    current_path=current_path,
                    screenshot_b64=initial_shot,
                    crawled_pages=list(crawled_pages),
                    cursor_trace=list(cursor_trace),
                    generated_test_preview=build_live_playwright_preview(
                        primary.get("name", "app"),
                        [*crawled_pages, {"path": current_path, "title": current_title}],
                        cursor_trace,
                    ),
                )

                page_landmarks = page.evaluate(
                    """() => Array.from(document.querySelectorAll('header, nav, main, footer, h1, h2'))
                    .slice(0, 20)
                    .map(el => `${el.tagName.toLowerCase()}:${(el.textContent || '').trim().slice(0, 40)}`)"""
                )
                if not landmarks:
                    landmarks = page_landmarks

                discovered_hrefs = page.evaluate(
                    """() => Array.from(document.querySelectorAll('a[href]'))
                    .map(a => a.getAttribute('href') || '')
                    .filter(Boolean)
                    .slice(0, 50)"""
                )
                links_found: list[str] = []
                for href in discovered_hrefs:
                    parsed = urlparse(urljoin(crawl_url, href))
                    if f"{parsed.scheme}://{parsed.netloc}" == origin:
                        norm_path = parsed.path or "/"
                        links_found.append(norm_path)
                        if norm_path not in visited_paths and norm_path not in queue:
                            queue.append(norm_path)

                extract_elements_js = """(limit) => {
                  const nodes = Array.from(document.querySelectorAll(
                    'a[href], button, input, select, textarea, [role="button"], [role="tab"], [role="checkbox"], [data-testid]'
                  ));
                  const tagCounts = Object.create(null);
                  return nodes.slice(0, limit).map((el) => {
                    const rect = el.getBoundingClientRect();
                    const testId = el.getAttribute('data-testid');
                    const id = el.id;
                    const tag = el.tagName.toLowerCase();
                    const tagIdx = tagCounts[tag] || 0;
                    tagCounts[tag] = tagIdx + 1;
                    const nameAttr = el.getAttribute('name') || '';
                    const text = (el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 60);
                    const ariaLabel = el.getAttribute('aria-label') || '';
                    const placeholder = el.getAttribute('placeholder') || '';
                    const safeText = text.replace(/"/g, '\\\\"');
                    const selector = testId
                      ? `[data-testid="${testId}"]`
                      : id
                        ? `#${id}`
                        : (tag === 'button' && safeText && safeText.length <= 32)
                          ? `button:has-text("${safeText}")`
                          : (placeholder)
                            ? `${tag}[placeholder="${placeholder.replace(/"/g, '\\\\"')}"]`
                            : (ariaLabel)
                              ? `[aria-label="${ariaLabel.replace(/"/g, '\\\\"')}"]`
                              : (nameAttr)
                                ? `${tag}[name="${nameAttr.replace(/"/g, '\\\\"')}"]`
                                : `${tag} >> nth=${tagIdx}`;
                    return {
                      tag,
                      input_type: (el.getAttribute('type') || 'text').toLowerCase(),
                      role: el.getAttribute('role') || tag,
                      text,
                      aria_label: ariaLabel,
                      placeholder,
                      in_nav: Boolean(el.closest('nav, aside')),
                      in_modal: Boolean(el.closest('[role="dialog"], [aria-modal="true"], dialog[open], .modal, [class*="modal" i]')),
                      required: Boolean(el.required || el.getAttribute('aria-required') === 'true'),
                      selector,
                      x: Math.round(rect.left + rect.width / 2),
                      y: Math.round(rect.top + rect.height / 2),
                      visible: rect.width > 0 && rect.height > 0,
                    };
                  });
                }"""
                elements = page.evaluate(extract_elements_js, max_elements)

                seen_spa_views: set[str] = {
                    "|".join(f"{e['selector']}:{e.get('text', '')}" for e in elements[:12])
                }
                seen_modal_sigs: set[str] = set()
                seen_elem_keys: set[tuple[str, str]] = set()
                destructive_words = ("delete", "remove", "clear", "reset", "logout", "sign out", "destroy")
                modal_close_words = ("close", "cancel", "dismiss", "×")

                def _sample_input_value(elem: dict[str, Any]) -> str:
                    itype = elem.get("input_type", "text")
                    hint = f"{elem.get('placeholder', '')} {elem.get('aria_label', '')}".lower()
                    if itype == "email" or "email" in hint:
                        return "alex@example.com"
                    if itype == "number":
                        return "3"
                    if itype == "date":
                        return "2026-12-31"
                    if "search" in hint or itype == "search":
                        return "design"
                    return "Review Playwright E2E"

                def _scroll_and_coords(
                    selector: str,
                    fallback_x: int,
                    fallback_y: int,
                ) -> tuple[int, int] | None:
                    cx, cy = fallback_x, fallback_y
                    if hasattr(page, "locator"):
                        try:
                            loc = page.locator(selector).first
                            if not loc.is_visible():
                                return None
                            loc.scroll_into_view_if_needed(timeout=1500)
                            box = loc.bounding_box()
                            if not box or box["width"] <= 0 or box["height"] <= 0:
                                return None
                            cx = round(box["x"] + box["width"] / 2)
                            cy = round(box["y"] + box["height"] / 2)
                        except Exception:
                            return None
                    return max(0, min(1279, int(cx))), max(0, min(799, int(cy)))

                def _interact_with_element(
                    elem: dict[str, Any],
                    view_path: str,
                    view_title: str,
                    *,
                    allow_modal_check: bool = True,
                ) -> None:
                    elem_key = (view_path, elem["selector"])
                    if elem_key not in seen_elem_keys:
                        seen_elem_keys.add(elem_key)
                        interactive_elements.append({"page_path": view_path, **elem})
                    if not elem.get("visible"):
                        return

                    coords = _scroll_and_coords(elem["selector"], elem["x"], elem["y"])
                    if coords is None:
                        return
                    x, y = coords
                    tag = elem.get("tag", "")
                    itype = elem.get("input_type", "text")
                    label = elem.get("text") or elem.get("aria_label") or elem.get("placeholder") or tag
                    action = "move"
                    filled_val = None

                    page.mouse.move(x, y, steps=16)
                    if tag in {"input", "textarea"} and itype not in {"hidden", "submit", "button", "file"}:
                        if itype in {"checkbox", "radio"}:
                            action = "click"
                            label = f"Toggle: {label}"
                            page.evaluate(
                                "([cx, cy, lbl]) => window.__forgebenchCursor?.clickAt(cx, cy, lbl)",
                                [x, y, label],
                            )
                            page.mouse.click(x, y)
                        else:
                            if hasattr(page, "locator") and (
                                elem.get("required") or itype in {"email", "url", "number"}
                            ):
                                try:
                                    loc = page.locator(elem["selector"]).first
                                    empty_lbl = f"Validate empty: {label}"
                                    page.evaluate(
                                        "([cx, cy, lbl]) => window.__forgebenchCursor?.clickAt(cx, cy, lbl)",
                                        [x, y, empty_lbl],
                                    )
                                    loc.fill("", timeout=1500)
                                    loc.blur(timeout=1500)
                                    empty_invalid = bool(
                                        loc.evaluate(
                                            "el => el.getAttribute('aria-invalid') === 'true' || "
                                            "(typeof el.validity === 'object' && !el.validity.valid)"
                                        )
                                    )
                                    page.wait_for_timeout(250)
                                    empty_entry: dict[str, Any] = {
                                        "page_path": view_path,
                                        "action": "validate_empty",
                                        "selector": elem["selector"],
                                        "x": x,
                                        "y": y,
                                        "label": empty_lbl,
                                        "invalid_observed": empty_invalid,
                                    }
                                    cursor_trace.append(empty_entry)
                                    if operation_id:
                                        try:
                                            empty_shot = base64.b64encode(
                                                page.screenshot(type="jpeg", quality=55)
                                            ).decode("ascii")
                                        except Exception:
                                            empty_shot = None
                                        _update_live_state(
                                            operation_id,
                                            status="crawling",
                                            current_path=view_path,
                                            screenshot_b64=empty_shot,
                                            cursor=empty_entry,
                                            cursor_trace=list(cursor_trace),
                                            generated_test_preview=build_live_playwright_preview(
                                                primary.get("name", "app"),
                                                [*crawled_pages, {"path": view_path, "title": view_title}],
                                                cursor_trace,
                                            ),
                                        )
                                    if itype == "email":
                                        inv_lbl = f"Validate invalid: {label}"
                                        page.evaluate(
                                            "([cx, cy, lbl]) => window.__forgebenchCursor?.clickAt(cx, cy, lbl)",
                                            [x, y, inv_lbl],
                                        )
                                        loc.fill("invalid-email", timeout=1500)
                                        loc.blur(timeout=1500)
                                        email_invalid = bool(
                                            loc.evaluate(
                                                "el => el.getAttribute('aria-invalid') === 'true' || "
                                                "(typeof el.validity === 'object' && !el.validity.valid)"
                                            )
                                        )
                                        page.wait_for_timeout(250)
                                        inv_entry: dict[str, Any] = {
                                            "page_path": view_path,
                                            "action": "validate_invalid",
                                            "selector": elem["selector"],
                                            "x": x,
                                            "y": y,
                                            "label": inv_lbl,
                                            "value": "invalid-email",
                                            "invalid_observed": email_invalid,
                                        }
                                        cursor_trace.append(inv_entry)
                                        if operation_id:
                                            try:
                                                inv_shot = base64.b64encode(
                                                    page.screenshot(type="jpeg", quality=55)
                                                ).decode("ascii")
                                            except Exception:
                                                inv_shot = None
                                            _update_live_state(
                                                operation_id,
                                                status="crawling",
                                                current_path=view_path,
                                                screenshot_b64=inv_shot,
                                                cursor=inv_entry,
                                                cursor_trace=list(cursor_trace),
                                                generated_test_preview=build_live_playwright_preview(
                                                    primary.get("name", "app"),
                                                    [*crawled_pages, {"path": view_path, "title": view_title}],
                                                    cursor_trace,
                                                ),
                                            )
                                except Exception:
                                    pass
                            filled_val = _sample_input_value(elem)
                            action = "fill"
                            label = f"Fill: {filled_val}"
                            page.evaluate(
                                "([cx, cy, lbl]) => window.__forgebenchCursor?.clickAt(cx, cy, lbl)",
                                [x, y, label],
                            )
                            page.mouse.click(x, y)
                            try:
                                page.locator(elem["selector"]).first.fill(filled_val, timeout=2000)
                            except Exception:
                                try:
                                    page.keyboard.type(filled_val)
                                except Exception:
                                    pass
                    elif tag == "select":
                        action = "select"
                        label = f"Select: {label}"
                        page.evaluate(
                            "([cx, cy, lbl]) => window.__forgebenchCursor?.clickAt(cx, cy, lbl)",
                            [x, y, label],
                        )
                        try:
                            page.locator(elem["selector"]).first.select_option(index=1, timeout=1500)
                        except Exception:
                            try:
                                page.mouse.click(x, y)
                            except Exception:
                                pass
                    elif (
                        (tag == "button" or elem.get("role") in {"tab", "button"})
                        and not elem.get("in_nav")
                        and not any(
                            w in f"{elem.get('text') or ''} {elem.get('aria_label') or ''}".lower()
                            for w in destructive_words
                        )
                    ):
                        action = "click"
                        label = f"Click: {label}"
                        page.evaluate(
                            "([cx, cy, lbl]) => window.__forgebenchCursor?.clickAt(cx, cy, lbl)",
                            [x, y, label],
                        )
                        try:
                            page.mouse.click(x, y)
                        except Exception:
                            pass
                    else:
                        page.evaluate(
                            "([cx, cy, lbl]) => window.__forgebenchCursor?.moveTo(cx, cy, lbl)",
                            [x, y, label],
                        )

                    page.wait_for_timeout(550)
                    trace_entry: dict[str, Any] = {
                        "page_path": view_path,
                        "action": action,
                        "selector": elem["selector"],
                        "x": x,
                        "y": y,
                        "label": label,
                    }
                    if filled_val is not None:
                        trace_entry["value"] = filled_val
                    cursor_trace.append(trace_entry)
                    if operation_id:
                        try:
                            shot = base64.b64encode(page.screenshot(type="jpeg", quality=55)).decode("ascii")
                        except Exception:
                            shot = None
                        _update_live_state(
                            operation_id,
                            status="crawling",
                            current_path=view_path,
                            screenshot_b64=shot,
                            cursor=trace_entry,
                            cursor_trace=list(cursor_trace),
                            generated_test_preview=build_live_playwright_preview(
                                primary.get("name", "app"),
                                [*crawled_pages, {"path": view_path, "title": view_title}],
                                cursor_trace,
                            ),
                        )

                    if allow_modal_check and action == "click":
                        _handle_open_modal_if_any(view_path, view_title)

                def _handle_open_modal_if_any(view_path: str, view_title: str) -> None:
                    try:
                        current_dom = page.evaluate(extract_elements_js, max_elements)
                    except Exception:
                        return
                    if not isinstance(current_dom, list):
                        return
                    modal_elems = [e for e in current_dom if e.get("in_modal") and e.get("visible")]
                    if not modal_elems:
                        return
                    modal_sig = "|".join(f"{e['selector']}:{e.get('text', '')}" for e in modal_elems)
                    if modal_sig in seen_modal_sigs:
                        return
                    seen_modal_sigs.add(modal_sig)
                    modal_path = f"{view_path.rstrip('/')}/modal" if view_path != "/" else "/modal"

                    close_btns = [
                        e for e in modal_elems
                        if any(w in (e.get("text") or e.get("aria_label") or "").lower() for w in modal_close_words)
                    ]
                    primary_modal_elems = [e for e in modal_elems if e not in close_btns]
                    for m_elem in primary_modal_elems:
                        _interact_with_element(m_elem, modal_path, f"{view_title} · Modal", allow_modal_check=False)
                    for c_elem in close_btns[:1]:
                        _interact_with_element(c_elem, modal_path, f"{view_title} · Modal", allow_modal_check=False)

                def _visit_elements(elems: list[dict[str, Any]], view_path: str, view_title: str) -> None:
                    # Prioritize modal elements first if a modal is already open
                    ordered = sorted(elems, key=lambda e: 0 if e.get("in_modal") else 1)
                    for elem in ordered:
                        _interact_with_element(elem, view_path, view_title, allow_modal_check=True)

                _visit_elements(elements, current_path, current_title)

                # Smart SPA DOM Crawler: click every safe navigation/tab button to uncover hidden SPA views
                nav_candidates = [
                    e for e in elements
                    if e.get("visible")
                    and e.get("tag") in {"button", "a"}
                    and (e.get("in_nav") or e.get("role") in {"tab", "button"})
                    and not any(
                        w in f"{e.get('text') or ''} {e.get('aria_label') or ''}".lower()
                        for w in destructive_words
                    )
                ]
                for nav_btn in nav_candidates:
                    if len(crawled_pages) >= max_pages:
                        break
                    try:
                        nav_coords = _scroll_and_coords(nav_btn["selector"], nav_btn["x"], nav_btn["y"])
                        if nav_coords is None:
                            continue
                        bx, by = nav_coords
                        blabel = nav_btn.get("text") or nav_btn.get("aria_label") or "tab"
                        page.mouse.move(bx, by, steps=10)
                        page.evaluate(
                            "([cx, cy, lbl]) => window.__forgebenchCursor?.clickAt(cx, cy, lbl)",
                            [bx, by, f"Click: {blabel}"],
                        )
                        page.mouse.click(bx, by)
                        page.wait_for_timeout(450)
                        click_entry = {
                            "page_path": current_path,
                            "action": "click",
                            "selector": nav_btn["selector"],
                            "x": bx,
                            "y": by,
                            "label": f"Click: {blabel}",
                        }
                        cursor_trace.append(click_entry)
                        if operation_id:
                            try:
                                click_shot = base64.b64encode(page.screenshot(type="jpeg", quality=55)).decode("ascii")
                            except Exception:
                                click_shot = None
                            _update_live_state(
                                operation_id,
                                status="crawling",
                                current_path=current_path,
                                screenshot_b64=click_shot,
                                cursor=click_entry,
                                cursor_trace=list(cursor_trace),
                                generated_test_preview=build_live_playwright_preview(
                                    primary.get("name", "app"),
                                    [*crawled_pages, {"path": current_path, "title": current_title}],
                                    cursor_trace,
                                ),
                            )
                        new_elements = page.evaluate(extract_elements_js, max_elements)
                        view_sig = "|".join(f"{e['selector']}:{e.get('text', '')}" for e in new_elements[:12])
                        if view_sig and view_sig not in seen_spa_views:
                            seen_spa_views.add(view_sig)
                            slug = re.sub(r"[^a-z0-9]+", "-", blabel.lower()).strip("-") or "view"
                            spa_path = f"/{slug}"
                            spa_landmarks = page.evaluate(
                                """() => Array.from(document.querySelectorAll('header, nav, main, footer, h1, h2'))
                                .slice(0, 20)
                                .map(el => `${el.tagName.toLowerCase()}:${(el.textContent || '').trim().slice(0, 40)}`)"""
                            )
                            new_only = [
                                e for e in new_elements
                                if (current_path, e["selector"]) not in seen_elem_keys
                            ]
                            _visit_elements(new_only or new_elements, spa_path, blabel)
                            crawled_pages.append({
                                "path": spa_path,
                                "title": f"{current_title} · {blabel}",
                                "landmarks": spa_landmarks,
                                "interactive_count": len(new_elements),
                                "links_found": [],
                            })
                    except Exception:
                        continue

                crawled_pages.append({
                    "path": current_path,
                    "title": current_title,
                    "landmarks": page_landmarks,
                    "interactive_count": len(elements),
                    "links_found": sorted(set(links_found))[:20],
                })

            runtime_status = "completed"
            context.close()
            browser.close()
    except Exception as exc:
        runtime_status = "error"
        warnings.append(f"Headless Chromium FE inspection failed: {exc}")
    finally:
        if server is not None:
            server.shutdown()
            server.server_close()
        if temp_build_dir is not None:
            temp_build_dir.cleanup()

    generated_preview = build_live_playwright_preview(
        primary.get("name", "app"),
        crawled_pages,
        cursor_trace,
    )
    _update_live_state(
        operation_id,
        status=runtime_status,
        crawled_pages=crawled_pages,
        cursor_trace=cursor_trace,
        generated_test_preview=generated_preview,
    )

    return {
        "has_frontend": True,
        "runtime_status": runtime_status,
        "dom_crawler_enabled": True,
        "inspected_url": target_url,
        "page_title": page_title,
        "landmarks": landmarks,
        "crawled_pages": crawled_pages,
        "targets": targets,
        "cursor_enabled": True,
        "cursor_trace": cursor_trace,
        "interactive_elements": interactive_elements,
        "console_errors": console_errors[:25],
        "page_errors": page_errors[:25],
        "generated_playwright_preview": generated_preview,
        "recommended_playwright_scenarios": _build_recommended_scenarios(primary, interactive_elements),
        "warnings": warnings,
    }
