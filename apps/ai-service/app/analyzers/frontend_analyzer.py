from __future__ import annotations

import functools
import http.server
import json
import os
import re
import socketserver
import threading
from pathlib import Path
from typing import Any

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
"""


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

    for elem in interactive_elements[:6]:
        role = elem.get("role") or elem.get("tag") or "element"
        label = elem.get("text") or elem.get("aria_label") or elem.get("selector")
        scenarios.append({
            "name": f"Interact with {role}: {label}"[:100],
            "test_file_suggestion": f"{fe_path.rstrip('/')}/e2e/interactions.spec.ts" if fe_path != "." else "e2e/interactions.spec.ts",
            "route": routes[0],
            "selector": elem.get("selector"),
            "steps": [
                f"Move visual cursor to {elem.get('selector')}",
                f"Click or fill {role} ({label})",
                "Assert expected UI state update without runtime errors",
            ],
        })
    return scenarios


def analyze_frontend_with_playwright_sync(
    root: Path,
    targets: list[dict[str, Any]],
    *,
    base_url: str | None = None,
    max_elements: int = 20,
) -> dict[str, Any]:
    """Launch headless Chromium via Playwright with moving cursor overlay to inspect FE targets."""
    if not targets:
        return {
            "has_frontend": False,
            "runtime_status": "skipped",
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
    target_url = base_url
    if not target_url and primary.get("static_entry_dir"):
        serve_dir = (root / primary["static_entry_dir"]).resolve()
        if serve_dir.is_dir() and (serve_dir / "index.html").is_file():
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

            page.goto(target_url, wait_until="domcontentloaded", timeout=15_000)
            page_title = page.title()

            landmarks = page.evaluate(
                """() => Array.from(document.querySelectorAll('header, nav, main, footer, h1, h2'))
                .slice(0, 20)
                .map(el => `${el.tagName.toLowerCase()}:${(el.textContent || '').trim().slice(0, 40)}`)"""
            )

            elements = page.evaluate(
                """(limit) => {
                  const nodes = Array.from(document.querySelectorAll(
                    'a[href], button, input, select, textarea, [role="button"], [role="tab"], [data-testid]'
                  ));
                  return nodes.slice(0, limit).map((el, idx) => {
                    const rect = el.getBoundingClientRect();
                    const testId = el.getAttribute('data-testid');
                    const id = el.id;
                    const tag = el.tagName.toLowerCase();
                    const selector = testId
                      ? `[data-testid="${testId}"]`
                      : id
                        ? `#${id}`
                        : `${tag}:nth-of-type(${idx + 1})`;
                    return {
                      tag,
                      role: el.getAttribute('role') || tag,
                      text: (el.textContent || '').trim().slice(0, 60),
                      aria_label: el.getAttribute('aria-label') || '',
                      selector,
                      x: Math.round(rect.left + rect.width / 2),
                      y: Math.round(rect.top + rect.height / 2),
                      visible: rect.width > 0 && rect.height > 0,
                    };
                  });
                }""",
                max_elements,
            )

            for elem in elements:
                interactive_elements.append(elem)
                if elem.get("visible"):
                    x = elem["x"]
                    y = elem["y"]
                    label = elem.get("text") or elem.get("aria_label") or elem.get("tag")
                    page.mouse.move(x, y, steps=6)
                    page.evaluate(
                        "([cx, cy, lbl]) => window.__forgebenchCursor?.moveTo(cx, cy, lbl)",
                        [x, y, label],
                    )
                    cursor_trace.append({
                        "action": "move",
                        "selector": elem["selector"],
                        "x": x,
                        "y": y,
                        "label": label,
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

    return {
        "has_frontend": True,
        "runtime_status": runtime_status,
        "inspected_url": target_url,
        "page_title": page_title,
        "landmarks": landmarks,
        "targets": targets,
        "cursor_enabled": True,
        "cursor_trace": cursor_trace,
        "interactive_elements": interactive_elements,
        "console_errors": console_errors[:25],
        "page_errors": page_errors[:25],
        "recommended_playwright_scenarios": _build_recommended_scenarios(primary, interactive_elements),
        "warnings": warnings,
    }
