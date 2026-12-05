from __future__ import annotations

import json
import sys
from pathlib import Path
from types import SimpleNamespace

from app.analyzers.frontend_analyzer import (
    MOVING_CURSOR_INIT_SCRIPT,
    PLAYWRIGHT_CURSOR_HELPER_TS,
    analyze_frontend_with_playwright_sync,
    build_live_playwright_preview,
    detect_frontend_targets,
)
from app.analyzers.repository_analyzer import analyze_repository
from app.reference_factory import _with_playwright_cursor_helper


def _create_sample_fe_repo(tmp_path: Path) -> Path:
    fe_dir = tmp_path / "frontend"
    (fe_dir / "src").mkdir(parents=True)
    (fe_dir / "dist").mkdir(parents=True)
    (fe_dir / "package.json").write_text(
        json.dumps({
            "name": "sample-fe",
            "scripts": {"dev": "vite", "build": "vite build"},
            "dependencies": {"react": "^19.0.0", "react-dom": "^19.0.0"},
            "devDependencies": {"vite": "^6.0.0"},
        }),
        encoding="utf-8",
    )
    (fe_dir / "src" / "App.tsx").write_text(
        'export function App() { return <Route path="/dashboard" />; }\n',
        encoding="utf-8",
    )
    (fe_dir / "dist" / "index.html").write_text(
        "<!doctype html><html><body><main><h1>Dashboard</h1>"
        "<button id='run-btn'>Run</button></main></body></html>",
        encoding="utf-8",
    )
    return tmp_path


def test_detect_frontend_targets_finds_fe_folder_and_routes(tmp_path: Path) -> None:
    repo_root = _create_sample_fe_repo(tmp_path)
    targets = detect_frontend_targets(repo_root)

    assert len(targets) == 1
    target = targets[0]
    assert target["relative_path"] == "frontend"
    assert "React" in target["frameworks"]
    assert "Vite" in target["frameworks"]
    assert target["dev_command"] == "npm run dev"
    assert target["static_entry_dir"] == "frontend/dist"
    assert "/dashboard" in target["routes"]


def test_analyze_frontend_with_playwright_records_cursor_trace(tmp_path: Path, monkeypatch) -> None:
    repo_root = _create_sample_fe_repo(tmp_path)
    targets = detect_frontend_targets(repo_root)

    init_scripts: list[str] = []
    mouse_moves: list[tuple[float, float]] = []
    eval_calls: list[tuple[str, object]] = []

    class FakeMouse:
        def move(self, x: float, y: float, steps: int = 1) -> None:
            mouse_moves.append((x, y))

        def click(self, x: float, y: float) -> None:
            return None

    class FakePage:
        mouse = FakeMouse()

        def wait_for_timeout(self, ms: int) -> None:
            return None

        def add_init_script(self, script: str) -> None:
            init_scripts.append(script)

        def on(self, event: str, handler) -> None:
            return None

        def goto(self, url: str, wait_until: str = "load", timeout: int = 10000) -> None:
            assert url.startswith("http://127.0.0.1:")

        def title(self) -> str:
            return "Sample FE"

        def evaluate(self, script: str, arg=None):
            eval_calls.append((script, arg))
            if "document.querySelectorAll('header" in script:
                return ["main:Dashboard", "h1:Dashboard"]
            if "document.querySelectorAll('a[href]')" in script:
                return ["/settings"]
            if "getBoundingClientRect" in script:
                return [{
                    "tag": "button",
                    "role": "button",
                    "text": "Run",
                    "aria_label": "",
                    "selector": "#run-btn",
                    "x": 120,
                    "y": 64,
                    "visible": True,
                }]
            return None

    class FakeContext:
        def new_page(self) -> FakePage:
            return FakePage()

        def close(self) -> None:
            return None

    class FakeBrowser:
        def new_context(self, **kwargs) -> FakeContext:
            return FakeContext()

        def close(self) -> None:
            return None

    class FakeChromium:
        def launch(self, headless: bool = True, args=None) -> FakeBrowser:
            assert headless is True
            return FakeBrowser()

    class FakePlaywrightCM:
        def __enter__(self):
            return SimpleNamespace(chromium=FakeChromium())

        def __exit__(self, exc_type, exc, tb):
            return False

    fake_sync_api = SimpleNamespace(sync_playwright=lambda: FakePlaywrightCM())
    monkeypatch.setitem(sys.modules, "playwright", SimpleNamespace(sync_api=fake_sync_api))
    monkeypatch.setitem(sys.modules, "playwright.sync_api", fake_sync_api)

    result = analyze_frontend_with_playwright_sync(repo_root, targets)

    assert result["has_frontend"] is True
    assert result["runtime_status"] == "completed"
    assert result["dom_crawler_enabled"] is True
    assert result["cursor_enabled"] is True
    assert result["page_title"] == "Sample FE"
    assert MOVING_CURSOR_INIT_SCRIPT in init_scripts
    assert len(result["crawled_pages"]) >= 2
    assert [p["path"] for p in result["crawled_pages"]] == ["/", "/dashboard", "/settings"]
    assert mouse_moves[0] == (120, 64)
    assert result["cursor_trace"][0] == {
        "page_path": "/",
        "action": "click",
        "selector": "#run-btn",
        "x": 120,
        "y": 64,
        "label": "Click: Run",
    }
    assert any("interactions.spec.ts" in s["test_file_suggestion"] for s in result["recommended_playwright_scenarios"])


def test_analyze_repository_surfaces_frontend_analysis(tmp_path: Path) -> None:
    repo_root = _create_sample_fe_repo(tmp_path)
    result = analyze_repository(
        repository_path=str(repo_root),
        repository_id="repo-fe",
        snapshot_id="snap-fe",
        commit_sha="deadbeef",
        ecosystem="node",
    )

    fe_summary = result["summary"]["frontend_analysis"]
    fe_report = result["report"]["frontend_analysis"]
    assert fe_summary["has_frontend"] is True
    assert fe_summary["cursor_enabled"] is True
    assert fe_report["targets"][0]["relative_path"] == "frontend"
    assert len(fe_report["recommended_playwright_scenarios"]) >= 1


def test_with_playwright_cursor_helper_bundles_helper_for_spec_tests() -> None:
    tests = [{
        "repository_id": "repo-1",
        "file_path": "frontend/e2e/dashboard.spec.ts",
        "test_type": "feature",
        "purpose": "Verify dashboard rendering",
        "content": "import { test, expect } from '@playwright/test';\n",
    }]
    bundled = _with_playwright_cursor_helper(tests)
    paths = [item["file_path"] for item in bundled]
    assert "frontend/e2e/dashboard.spec.ts" in paths
    assert "frontend/e2e/playwright-cursor.ts" in paths
    helper = next(item for item in bundled if item["file_path"] == "frontend/e2e/playwright-cursor.ts")
    assert helper["content"] == PLAYWRIGHT_CURSOR_HELPER_TS


def test_with_playwright_cursor_helper_ignores_jest_specs_and_supports_multiple_dirs() -> None:
    jest_only = [{
        "repository_id": "repo-be",
        "file_path": "apps/backend/src/tasks/tasks.service.spec.ts",
        "test_type": "unit",
        "purpose": "Jest unit test",
        "content": "import { Test } from '@nestjs/testing';\ndescribe('TasksService', () => {});\n",
    }]
    assert _with_playwright_cursor_helper(jest_only) == jest_only

    multi_pw = [
        {
            "repository_id": "repo-fe",
            "file_path": "frontend/e2e/home.spec.ts",
            "test_type": "feature",
            "purpose": "Home E2E",
            "content": "import { test, expect } from '@playwright/test';\n",
        },
        {
            "repository_id": "repo-fe",
            "file_path": "frontend/e2e/auth/login.spec.ts",
            "test_type": "feature",
            "purpose": "Login E2E",
            "content": "import { test, expect } from '@playwright/test';\n",
        },
    ]
    bundled = _with_playwright_cursor_helper(multi_pw)
    paths = [item["file_path"] for item in bundled]
    assert "frontend/e2e/playwright-cursor.ts" in paths
    assert "frontend/e2e/auth/playwright-cursor.ts" in paths


def test_build_live_playwright_preview_handles_actions_and_modal_steps() -> None:
    preview = build_live_playwright_preview(
        "demo-app",
        [{"path": "/", "title": "Home"}],
        [
            {"page_path": "/", "action": "fill", "selector": "#search", "value": "agents", "label": "Fill: agents"},
            {"page_path": "/", "action": "select", "selector": "#role", "label": "Select: Role"},
            {"page_path": "/", "action": "move", "selector": "a[href='/docs']", "label": "Docs"},
            {"page_path": "/modal", "action": "click", "selector": "#confirm", "label": "Click: Confirm"},
        ],
    )
    assert "PLAYWRIGHT_BASE_URL" in preview
    assert "moveCursorAndFill(page, page.locator('#search').first(), 'agents', 'Fill: agents')" in preview
    assert "page.locator('#role').first().selectOption({ index: 1 })" in preview
    assert "moveCursor(page, page.locator('a[href=\\'/docs\\']').first(), 'Docs')" in preview
    assert "moveCursorAndClick(page, page.locator('#confirm').first(), 'Click: Confirm')" in preview


def test_build_live_playwright_preview_renders_empty_and_invalid_validation_steps() -> None:
    preview = build_live_playwright_preview(
        "demo-app",
        [{"path": "/signup", "title": "Sign Up"}],
        [
            {
                "page_path": "/signup",
                "action": "validate_empty",
                "selector": "#email",
                "label": "Validate empty: Email",
                "invalid_observed": True,
            },
            {
                "page_path": "/signup",
                "action": "validate_invalid",
                "selector": "#email",
                "value": "invalid-email",
                "label": "Validate invalid: Email",
                "invalid_observed": True,
            },
            {
                "page_path": "/signup",
                "action": "fill",
                "selector": "#email",
                "value": "alex@example.com",
                "label": "Fill: alex@example.com",
            },
        ],
    )
    assert "moveCursorAndFill(page, page.locator('#email').first(), '', 'Validate empty: Email')" in preview
    assert "moveCursorAndFill(page, page.locator('#email').first(), 'invalid-email', 'Validate invalid: Email')" in preview
    assert "el.getAttribute('aria-invalid') === 'true' || !el.validity.valid" in preview
    assert "moveCursorAndFill(page, page.locator('#email').first(), 'alex@example.com', 'Fill: alex@example.com')" in preview
