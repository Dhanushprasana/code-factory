from __future__ import annotations

import json
import os
import re
from pathlib import Path
from typing import Any

from fastapi import HTTPException
import httpx


DEFAULT_NEMOTRON_MODEL = "nvidia/nemotron-3.5-super-vl:free"
DEFAULT_OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1"
MAX_MANIFEST_FILES = 8
MAX_README_CHARS = 4000


def _find_readmes(root: Path) -> str:
    candidates = ["README.md", "readme.md", "README", "ReadMe.md"]
    for name in candidates:
        candidate = root / name
        if candidate.is_file():
            try:
                content = candidate.read_text(encoding="utf-8", errors="replace")
                return content[:MAX_README_CHARS]
            except Exception:
                continue
    return ""


def _find_manifests(root: Path) -> dict[str, str]:
    manifest_names = {
        "package.json",
        "pnpm-workspace.yaml",
        "pyproject.toml",
        "Cargo.toml",
        "go.mod",
        "pom.xml",
        "build.gradle",
        "docker-compose.yml",
        "docker-compose.yaml",
        "Dockerfile",
    }
    found: dict[str, str] = {}

    # Check root first
    for name in manifest_names:
        file_path = root / name
        if file_path.is_file():
            try:
                found[name] = file_path.read_text(encoding="utf-8", errors="replace")[:1500]
            except Exception:
                pass

    # Check immediate subdirectories (e.g. apps/backend/package.json)
    if len(found) < MAX_MANIFEST_FILES:
        try:
            for sub_dir in sorted(root.iterdir()):
                if sub_dir.is_dir() and sub_dir.name not in {".git", "node_modules", "dist", "build", ".venv", "__pycache__"}:
                    for name in manifest_names:
                        sub_file = sub_dir / name
                        if sub_file.is_file():
                            rel_key = f"{sub_dir.name}/{name}"
                            try:
                                found[rel_key] = sub_file.read_text(encoding="utf-8", errors="replace")[:1200]
                            except Exception:
                                pass
                        if len(found) >= MAX_MANIFEST_FILES:
                            break
        except Exception:
            pass

    return found


def _clean_markdown_response(text: str) -> str:
    stripped = text.strip()
    # If the LLM wrapped the entire response in ```markdown ... ```, unwrap it cleanly
    if stripped.startswith("```markdown") and stripped.endswith("```"):
        stripped = stripped[len("```markdown"): -3].strip()
    elif stripped.startswith("```md") and stripped.endswith("```"):
        stripped = stripped[len("```md"): -3].strip()
    elif stripped.startswith("```") and stripped.endswith("```"):
        stripped = stripped[3:-3].strip()
    return stripped


async def generate_repository_context_markdown(
    repository_path: str,
    summary: dict[str, Any] | None = None,
    report: dict[str, Any] | None = None,
    model: str | None = None,
    api_key: str | None = None,
    base_url: str | None = None,
    provider: str = "openrouter",
) -> dict[str, Any]:
    summary = summary or {}
    report = report or {}
    root = Path(repository_path).resolve()

    from app.task_factory import resolve_provider_settings

    normalized_provider = (
        provider if provider in {"openrouter", "antigravity", "ollama", "anthropic"} else "openrouter"
    )
    resolved_api_key, resolved_model, resolved_base_url = resolve_provider_settings(
        normalized_provider,  # type: ignore[arg-type]
        api_key_override=api_key,
        model_override=model,
        base_url_override=base_url,
    )
    api_key = resolved_api_key
    model = resolved_model
    base_url = resolved_base_url

    # 1. Harvest grounded repository evidence
    readme_snippet = _find_readmes(root)
    manifests = _find_manifests(root)

    # 2. Extract structured analysis facts
    frameworks = summary.get("frameworks", [])
    databases = summary.get("database", [])
    orms = summary.get("orm", [])
    languages = summary.get("languages", [])
    api_routes = summary.get("api_routes", []) or report.get("api_routes", [])
    database_entities = summary.get("database_entities", []) or report.get("database_entities", [])
    features = report.get("features", []) or []
    dependencies = report.get("dependencies", []) or []
    tests_summary = report.get("tests", {})

    # Compact lists for prompt
    routes_sample = [
        f"{r.get('method', 'GET')} {r.get('path', '')} (in {r.get('file_path', '')})"
        for r in api_routes[:35]
        if isinstance(r, dict)
    ]
    entities_sample = [
        f"{e.get('name', '')} (in {e.get('file_path', '')})"
        for e in database_entities[:30]
        if isinstance(e, dict)
    ]
    features_sample = [
        f"- {f.get('name', 'Feature')}: {f.get('description', '')} (paths: {', '.join(f.get('paths', [])[:3])})"
        for f in features[:15]
        if isinstance(f, dict)
    ]
    deps_sample = [
        f"{d.get('name', '')}@{d.get('version', '')}"
        for d in dependencies[:40]
        if isinstance(d, dict)
    ]

    manifest_snippets = "\n\n".join(
        f"--- File: {fname} ---\n{content}" for fname, content in manifests.items()
    )

    # 3. Formulate the Principal Software Architect prompt
    prompt = f"""You are a Principal Software Architect and Technical Writer analyzing a repository.
Your task is to synthesize all grounded static analysis signals, manifests, and documentation into a comprehensive, production-grade `REPO_CONTEXT.md` markdown file.

The target document must be rich, concrete, well-structured, and provide an immediate, deep understanding of the repository for engineers and AI coding agents.

### GROUNDED REPOSITORY EVIDENCE:
- Root directory: {root.name}
- Total files scanned: {summary.get('file_count', 'unknown')} (source files parsed: {summary.get('analyzed_source_file_count', 'unknown')})
- Detected languages: {', '.join(languages) if languages else 'Not detected'}
- Detected frameworks: {', '.join(frameworks) if frameworks else 'None detected'}
- Detected databases: {', '.join(databases) if databases else 'None'}
- Detected ORM: {', '.join(orms) if orms else 'None'}
- Key dependencies sample: {', '.join(deps_sample[:25])}
- Test framework info: {json.dumps(tests_summary)}

### DETECTED ROUTES / ENDPOINTS ({len(api_routes)} total):
{chr(10).join(routes_sample) if routes_sample else "No HTTP routes detected."}

### DETECTED DATA MODELS & ENTITIES ({len(database_entities)} total):
{chr(10).join(entities_sample) if entities_sample else "No database entities detected."}

### DETECTED CODE FEATURE AREAS:
{chr(10).join(features_sample) if features_sample else "None detected explicitly."}

### MANIFEST SAMPLES:
{manifest_snippets if manifest_snippets else "No manifest files found."}

### EXISTING README CONTENT (EXCERPT):
{readme_snippet if readme_snippet else "No existing README found."}

---

### INSTRUCTIONS FOR THE MARKDOWN OUTPUT:
Produce an exhaustive markdown document with the following specific sections:

# Repository Context: {root.name}

## 1. Executive Summary & Purpose
Explain clearly what this repository does, who it is for, and the primary business/domain problem it solves.

## 2. Tech Stack & Ecosystem Matrix
Present a clear Markdown table detailing the Tech Stack:
- Core Languages & Runtime
- Web & API Frameworks
- Database & Persistence
- Asynchronous Queues / Background Jobs
- AI / LLM Integrations
- Testing & Tooling

## 3. High-Level Architecture & System Design
- Describe the architectural style (e.g. Monorepo, Clean Architecture, Layered, Microservices).
- Provide a clear Mermaid graph diagram (`flowchart TD` or `graph TD`) depicting the core services, data stores, external APIs, and client interfaces.

## 4. Feature Inventory & Functional Breakdown
Group all capabilities into coherent functional modules (e.g., Ingestion, Analysis Engine, Task Generation, Storage, Web UI).
For EACH feature, include:
- **Capabilities & Purpose**: What it does.
- **Key Modules & Source Files**: Point to specific file paths detected above.
- **Interfaces**: Endpoints, events, or CLI commands.

## 5. Core Data Models & Schemas
Detail the data entities and schemas discovered, their relationships, and how persistence is structured.

## 6. Key Entry Points & Execution Flows
- HTTP API Controllers & Routes
- Background Worker Jobs & Queues
- CLI Scripts & Development Commands

## 7. Environment, Setup & Development Commands
List environment variables required and shell commands to install, build, test, and run the service.

Ensure the markdown is crisp, formatted with standard GitHub-flavored Markdown, with no placeholders or generic filler text.
Write the Markdown directly now:"""

    headers: dict[str, str] = {
        "content-type": "application/json",
    }
    is_anthropic = normalized_provider == "anthropic"
    provider_label = (
        "Anthropic"
        if is_anthropic
        else ("Antigravity" if normalized_provider == "antigravity" else normalized_provider.capitalize())
    )
    if api_key:
        if is_anthropic:
            headers["x-api-key"] = api_key
            headers["anthropic-version"] = "2023-06-01"
        else:
            headers["authorization"] = f"Bearer {api_key}"

    endpoint = f"{base_url.rstrip('/')}/messages" if is_anthropic else f"{base_url.rstrip('/')}/chat/completions"

    request_body: dict[str, Any] = {
        "model": model,
        "max_tokens": 6144,
        "messages": [{"role": "user", "content": prompt}],
    }
    if not is_anthropic:
        request_body["temperature"] = 0.2

    try:
        async with httpx.AsyncClient(
            timeout=httpx.Timeout(180.0, connect=15.0),
        ) as client:
            response = await client.post(
                endpoint,
                headers=headers,
                json=request_body,
            )
    except httpx.TimeoutException as error:
        raise HTTPException(
            status_code=504,
            detail=f"{provider_label} context generation timed out ({model}).",
        ) from error
    except httpx.RequestError as error:
        raise HTTPException(
            status_code=502,
            detail=f"Could not connect to {provider_label} for context generation.",
        ) from error

    if response.status_code in {401, 403}:
        key_hint = (
            "ANTHROPIC_API_KEY"
            if is_anthropic
            else ("ANTIGRAVITY_API_KEY (or GEMINI_API_KEY)" if normalized_provider == "antigravity" else "OPENROUTER_API_KEY")
        )
        raise HTTPException(
            status_code=503,
            detail=f"{provider_label} rejected the configured API key. Check {key_hint} in apps/backend/.env.",
        )
    if response.status_code == 429:
        raise HTTPException(
            status_code=503,
            detail=f"{provider_label} rate limit or usage quota reached. Check {provider_label} account.",
        )
    if not response.is_success:
        detail = response.text[:300]
        raise HTTPException(
            status_code=502,
            detail=f"{provider_label} returned HTTP {response.status_code}: {detail}",
        )

    data = response.json()
    if is_anthropic:
        content_blocks = data.get("content", [])
        raw_content = "".join(
            block.get("text", "")
            for block in content_blocks
            if isinstance(block, dict) and block.get("type") == "text"
        )
        if not raw_content:
            raise HTTPException(
                status_code=502,
                detail="Anthropic returned empty message content.",
            )
        usage = data.get("usage", {})
        input_tokens = usage.get("input_tokens")
        output_tokens = usage.get("output_tokens")
        tokens_used = (
            (input_tokens or 0) + (output_tokens or 0)
            if isinstance(input_tokens, int) or isinstance(output_tokens, int)
            else None
        )
    else:
        choices = data.get("choices", [])
        if not choices:
            raise HTTPException(
                status_code=502,
                detail=f"{provider_label} returned an empty choices array.",
            )

        raw_content = choices[0].get("message", {}).get("content", "")
        if not raw_content:
            raise HTTPException(
                status_code=502,
                detail=f"{provider_label} returned empty message content.",
            )
        usage = data.get("usage", {})
        tokens_used = usage.get("total_tokens", None)

    cleaned_markdown = _clean_markdown_response(raw_content)

    return {
        "context_markdown": cleaned_markdown,
        "model": model,
        "tokens_used": tokens_used,
    }
