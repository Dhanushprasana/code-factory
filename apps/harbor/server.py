from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

app = FastAPI(title="ForgeBench Harbor Runner", version="0.1.0")
JOBS_ROOT = Path(os.getenv("HARBOR_JOBS_ROOT", "/workspace/storage/harbor-jobs"))


@app.on_event("startup")
def _mark_stale_jobs_failed_on_startup() -> None:
    if not JOBS_ROOT.is_dir():
        return
    finished_at = datetime.now(timezone.utc).isoformat()
    for status_path in JOBS_ROOT.glob("*/status.json"):
        try:
            data = json.loads(status_path.read_text(encoding="utf-8"))
        except Exception:
            continue
        if isinstance(data, dict) and data.get("status") in ("running", "queued"):
            data["status"] = "failed"
            data["finished_at"] = finished_at
            data["error"] = "Harbor service restarted while job was in progress."
            try:
                status_path.write_text(json.dumps(data), encoding="utf-8")
            except Exception:
                pass


class RunJobRequest(BaseModel):
    job_id: str = Field(min_length=1, max_length=128)
    job_yaml: str = Field(min_length=1, max_length=100_000)
    env: dict[str, str] = Field(default_factory=dict)


def _safe_job_dir(job_id: str) -> Path:
    if not re.fullmatch(r"[a-zA-Z0-9_-]+", job_id):
        raise HTTPException(status_code=400, detail="Invalid job_id.")
    return JOBS_ROOT / job_id


def _resolve_package_ids(job_dir: Path) -> list[str]:
    found: list[str] = []
    seen: set[str] = set()

    def add(pkg_id: str | None) -> None:
        if isinstance(pkg_id, str):
            trimmed = pkg_id.strip()
            if trimmed and trimmed not in seen:
                seen.add(trimmed)
                found.append(trimmed)

    meta_path = job_dir / "meta.json"
    if meta_path.is_file():
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8", errors="replace"))
            if isinstance(meta.get("packages"), list):
                for item in meta["packages"]:
                    if isinstance(item, dict):
                        add(item.get("packageId"))
            add(meta.get("packageId"))
        except Exception:
            pass

    yaml_path = job_dir / "job.yaml"
    if yaml_path.is_file():
        yaml_text = yaml_path.read_text(encoding="utf-8", errors="replace")
        for match in re.finditer(r"harbor-packages/([^\s]+)", yaml_text):
            add(match.group(1))

    return found


def _match_trial_package_id(trial_name: str, package_ids: list[str]) -> str | None:
    for pkg_id in package_ids:
        if trial_name == pkg_id or trial_name.startswith(f"{pkg_id}__") or pkg_id in trial_name:
            return pkg_id
    if len(package_ids) == 1:
        return package_ids[0]
    return None


def _resolve_package_repo(package_id: str | None) -> Path | None:
    if not package_id:
        return None
    repo_dir = Path(f"/workspace/storage/harbor-packages/{package_id}/environment/repo")
    return repo_dir if repo_dir.is_dir() else None


def _find_trial_container(trial_name: str) -> str | None:
    try:
        proc = subprocess.run(
            ["docker", "ps", "-a", "--format", "{{.Names}}"],
            capture_output=True,
            text=True,
            timeout=10,
        )
        if proc.returncode != 0:
            return None
        needle = trial_name.lower()
        for line in proc.stdout.splitlines():
            name = line.strip()
            if name and needle in name.lower():
                return name
    except Exception:
        return None
    return None


def _is_job_running(job_dir: Path) -> bool:
    status_path = job_dir / "status.json"
    if not status_path.is_file():
        return False
    try:
        data = json.loads(status_path.read_text(encoding="utf-8", errors="replace"))
        return data.get("status") == "running"
    except Exception:
        return False


def _capture_single_trial_diff(
    trial_dir: Path,
    baseline_repo: Path | None,
    allow_cp_fallback: bool = True,
) -> str:
    trial_diff_path = trial_dir / "agent_diff.patch"
    if trial_diff_path.is_file():
        existing = trial_diff_path.read_text(encoding="utf-8", errors="replace")
        if existing.strip():
            return existing

    container_name = _find_trial_container(trial_dir.name) or f"{trial_dir.name.lower()}__env-main-1"
    git_checked = False
    try:
        proc = subprocess.run(
            [
                "docker", "exec", container_name, "sh", "-c",
                (
                    "if [ -d /workspace/.git ]; then "
                    "echo '__GIT_OK__'; "
                    "FIRST=$(git -C /workspace rev-list --max-parents=0 HEAD 2>/dev/null | head -n 1); "
                    "if [ -n \"$FIRST\" ]; then git -C /workspace diff \"$FIRST\"; else git -C /workspace diff; fi; "
                    "fi"
                ),
            ],
            capture_output=True,
            text=True,
            timeout=10,
        )
        if proc.returncode == 0 and "__GIT_OK__" in proc.stdout:
            git_checked = True
            diff_output = proc.stdout.replace("__GIT_OK__\n", "", 1).replace("__GIT_OK__", "", 1)
            if diff_output.strip():
                trial_diff_path.write_text(diff_output, encoding="utf-8")
                return diff_output
            return ""
    except Exception:
        pass

    if not git_checked and allow_cp_fallback and baseline_repo is not None:
        tmp_dir = Path(tempfile.mkdtemp(prefix="harbor-diff-"))
        try:
            ws_copy = tmp_dir / "workspace"
            cp_proc = subprocess.run(
                ["docker", "cp", f"{container_name}:/workspace", str(ws_copy)],
                capture_output=True,
                text=True,
                timeout=30,
            )
            if cp_proc.returncode == 0 and ws_copy.is_dir():
                diff_proc = subprocess.run(
                    [
                        "diff", "-ruN",
                        "--exclude=node_modules",
                        "--exclude=.git",
                        "--exclude=dist",
                        "--exclude=build",
                        "--exclude=__pycache__",
                        "--exclude=.venv",
                        "--exclude=.next",
                        "--exclude=coverage",
                        str(baseline_repo),
                        str(ws_copy),
                    ],
                    capture_output=True,
                    text=True,
                    timeout=30,
                )
                if diff_proc.returncode in (0, 1) and diff_proc.stdout.strip():
                    normalized = diff_proc.stdout.replace(f"{baseline_repo}/", "a/").replace(f"{ws_copy}/", "b/")
                    trial_diff_path.write_text(normalized, encoding="utf-8")
                    return normalized
        except Exception:
            pass
        finally:
            shutil.rmtree(tmp_dir, ignore_errors=True)

    return ""


def _capture_all_trial_diffs(job_dir: Path) -> tuple[str, dict[str, str]]:
    runs_dir = job_dir / "runs"
    package_diffs: dict[str, str] = {}
    package_ids = _resolve_package_ids(job_dir)
    allow_cp_fallback = not _is_job_running(job_dir)

    if runs_dir.is_dir():
        for run_dir in sorted(runs_dir.iterdir(), key=lambda p: p.name):
            if not run_dir.is_dir():
                continue
            for trial_dir in sorted(run_dir.iterdir(), key=lambda p: p.name):
                if not trial_dir.is_dir():
                    continue
                pkg_id = _match_trial_package_id(trial_dir.name, package_ids)
                baseline_repo = _resolve_package_repo(pkg_id)
                diff_text = _capture_single_trial_diff(
                    trial_dir,
                    baseline_repo,
                    allow_cp_fallback=allow_cp_fallback,
                )
                if diff_text.strip():
                    key = pkg_id or trial_dir.name
                    package_diffs[key] = diff_text

    diff_path = job_dir / "agent_diff.patch"
    if package_diffs:
        first_or_combined = next(iter(package_diffs.values()))
        if not diff_path.is_file() or not diff_path.read_text(encoding="utf-8", errors="replace").strip():
            diff_path.write_text(first_or_combined, encoding="utf-8")
        return first_or_combined, package_diffs

    if diff_path.is_file():
        existing = diff_path.read_text(encoding="utf-8", errors="replace")
        if existing.strip():
            return existing, package_diffs

    return "", package_diffs


def _capture_trial_git_diff(job_dir: Path) -> str:
    git_diff, _ = _capture_all_trial_diffs(job_dir)
    return git_diff


def _execute_harbor(job_id: str, job_dir: Path, yaml_path: Path, extra_env: dict[str, str]) -> None:
    status_path = job_dir / "status.json"
    started_at = datetime.now(timezone.utc).isoformat()
    status_path.write_text(
        json.dumps({"job_id": job_id, "status": "running", "started_at": started_at}),
        encoding="utf-8",
    )

    proc_env = {**os.environ, **{k: v for k, v in extra_env.items() if isinstance(k, str) and isinstance(v, str)}}
    log_path = job_dir / "runner.log"
    try:
        with log_path.open("w", encoding="utf-8") as log_file:
            proc = subprocess.run(
                ["harbor", "run", "--config", str(yaml_path)],
                cwd=str(job_dir),
                env=proc_env,
                stdout=log_file,
                stderr=subprocess.STDOUT,
                text=True,
            )
        finished_at = datetime.now(timezone.utc).isoformat()
        _capture_trial_git_diff(job_dir)
        status_path.write_text(
            json.dumps({
                "job_id": job_id,
                "status": "completed" if proc.returncode == 0 else "failed",
                "exit_code": proc.returncode,
                "started_at": started_at,
                "finished_at": finished_at,
            }),
            encoding="utf-8",
        )
    except Exception as exc:
        finished_at = datetime.now(timezone.utc).isoformat()
        _capture_trial_git_diff(job_dir)
        status_path.write_text(
            json.dumps({
                "job_id": job_id,
                "status": "failed",
                "error": str(exc),
                "started_at": started_at,
                "finished_at": finished_at,
            }),
            encoding="utf-8",
        )


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok", "service": "forgebench-harbor"}


@app.post("/run")
def start_run(request: RunJobRequest) -> dict[str, Any]:
    job_dir = _safe_job_dir(request.job_id)
    job_dir.mkdir(parents=True, exist_ok=True)
    yaml_path = job_dir / "job.yaml"
    yaml_path.write_text(request.job_yaml, encoding="utf-8")

    thread = threading.Thread(
        target=_execute_harbor,
        args=(request.job_id, job_dir, yaml_path, request.env),
        daemon=True,
    )
    thread.start()
    return {"job_id": request.job_id, "status": "running"}


def _find_trial_container_for_job(job_dir: Path) -> tuple[str | None, str | None]:
    package_ids = _resolve_package_ids(job_dir)
    runs_dir = job_dir / "runs"
    if runs_dir.is_dir():
        for run_dir in runs_dir.iterdir():
            if not run_dir.is_dir():
                continue
            for trial_dir in run_dir.iterdir():
                if trial_dir.is_dir():
                    found = _find_trial_container(trial_dir.name)
                    if found:
                        return found, _match_trial_package_id(trial_dir.name, package_ids)

    for pkg_id in package_ids:
        if len(pkg_id) >= 12:
            found = _find_trial_container(pkg_id[:24])
            if found:
                return found, pkg_id
    return None, None


@app.get("/runs/{job_id}/diff")
def get_run_diff(job_id: str) -> dict[str, Any]:
    job_dir = _safe_job_dir(job_id)
    if not job_dir.is_dir():
        raise HTTPException(status_code=404, detail="Harbor job not found.")
    git_diff, package_diffs = _capture_all_trial_diffs(job_dir)
    return {"job_id": job_id, "git_diff": git_diff, "package_diffs": package_diffs}


@app.get("/runs/{job_id}/live-logs")
def get_run_live_logs(job_id: str) -> dict[str, Any]:
    job_dir = _safe_job_dir(job_id)
    if not job_dir.is_dir():
        raise HTTPException(status_code=404, detail="Harbor job not found.")

    container_name, active_package_id = _find_trial_container_for_job(job_dir)
    live_files: list[dict[str, Any]] = []
    if not container_name:
        return {"job_id": job_id, "container_name": None, "package_id": None, "files": live_files}

    # Capture container stdout/stderr + live /logs files inside the running trial container
    try:
        dlogs = subprocess.run(
            ["docker", "logs", "--tail", "200", container_name],
            capture_output=True,
            text=True,
            timeout=3,
        )
        combined = (dlogs.stdout or "") + (dlogs.stderr or "")
        if combined.strip():
            live_files.append({
                "path": "live/docker-logs.txt",
                "size": len(combined.encode("utf-8", errors="replace")),
                "content": combined,
            })
    except Exception:
        pass

    try:
        probe = subprocess.run(
            [
                "docker", "exec", container_name, "sh", "-c",
                "for f in /logs/verifier/test-stdout.txt /logs/verifier/test-stderr.txt /logs/verifier/reward.txt /logs/agent/*.jsonl /logs/agent/*.txt /logs/agent/*.err; do "
                "[ -f \"$f\" ] && echo \"__FILE__:$f\" && tail -c 163840 \"$f\" && echo \"\"; "
                "done",
            ],
            capture_output=True,
            text=True,
            timeout=3,
        )
        if probe.returncode == 0 and probe.stdout:
            current_path: str | None = None
            chunks: list[str] = []
            for line in probe.stdout.splitlines(keepends=True):
                if line.startswith("__FILE__:"):
                    if current_path is not None:
                        text = "".join(chunks)
                        live_files.append({
                            "path": f"live{current_path}",
                            "size": len(text.encode("utf-8", errors="replace")),
                            "content": text,
                        })
                    current_path = line[len("__FILE__:"):].strip()
                    chunks = []
                else:
                    chunks.append(line)
            if current_path is not None:
                text = "".join(chunks)
                live_files.append({
                    "path": f"live{current_path}",
                    "size": len(text.encode("utf-8", errors="replace")),
                    "content": text,
                })
    except Exception:
        pass

    return {
        "job_id": job_id,
        "container_name": container_name,
        "package_id": active_package_id,
        "files": live_files,
    }
