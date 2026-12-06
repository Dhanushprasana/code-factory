# ForgeBench

ForgeBench is a repository-grounded coding benchmark studio. It turns real, commit-pinned GitHub repositories into isolated, reproducible benchmarks and evaluates AI coding agents separately on **new feature correctness** and **existing regression safety**.

---

## Core Idea

- **Real Codebases, Not Toy Problems:** Benchmarks are generated from actual GitHub repositories pinned to immutable commit SHAs.
- **Static Analysis First:** Snapshots are analyzed statically (overview, existing features, file tree, tests, and module map) without executing untrusted repository code.
- **Verified Reference Baselines:** Source-grounded tasks, reference patches, and feature/regression tests are generated, reviewed, and finalized into **Harbor benchmark packages**.
- **Isolated Agent Execution & Split Grading:** Multiple coding agents run in separate sandboxed Docker/Harbor containers and are graded independently on **New Feature Tests** vs. **Existing Regression Tests**, with live logs, git diffs, an in-browser IDE, and a project-scoped leaderboard.

---

## Architecture & Services

| Service | Stack | Port | Responsibility |
| --- | --- | --- | --- |
| `apps/frontend` | React, TypeScript, Vite | `5173` (`80` in container) | Benchmark Studio UI & in-browser IDE |
| `apps/backend` | NestJS, TypeORM, BullMQ | `4000` | REST API (`/api/v1`), PostgreSQL persistence, GitHub integration, Harbor orchestration |
| `apps/ai-service` | Python, FastAPI | `8000` | Bounded static repository analyzer & AI task/reference generation |
| `apps/validation-runner` | Python, Docker | `8010` (`validation-runner`), `8011` (`harbor-runner`) | Isolated validation & Harbor execution runner |
| `apps/harbor` | Python 3.12, Harbor CLI | `8020` | Harbor task execution & verifier service |
| `postgres` | `pgvector/pgvector:pg16` | `5432` | Relational & JSONB persistence |
| `redis` | `redis:7` | `6379` | BullMQ background job queues |
| `ollama` *(optional profile)* | `ollama/ollama` | `11434` | Local LLM inference endpoint |

---

## Pages & Technical Implementation

### 1. Overview (`/`)
- **UI & Purpose:** Workspace summary showing aggregate counts (projects, repositories, analyses, tasks, evaluations) and quick navigation across the pipeline.
- **Frontend:** `Overview` in [App.tsx](apps/frontend/src/App.tsx), scoped via `ProjectContext` (`apps/frontend/src/context/ProjectContext.tsx`).
- **Backend Implementation:** `GET /api/v1/dashboard` (`ProjectsController` → `ProjectsService`), aggregating counts from TypeORM repositories in PostgreSQL.

---

### 2. Projects (`/projects`)
- **UI & Purpose:** Create/manage benchmark projects, search GitHub repositories (or paste HTTPS URLs), inspect branches and recent commits, link repositories with explicit component roles, and clone immutable commit-pinned snapshots.
- **Frontend:** `Projects` in [App.tsx](apps/frontend/src/App.tsx).
- **Backend Implementation:**
  - `ProjectsController` (`/api/v1/projects`, `GET/POST/PATCH/DELETE`): Persists `ProjectEntity` (`projects` table).
  - `GitHubController` (`/api/v1/github/repositories`, `/branches`, `/commits`, `/install-url`): Uses `GitHubService` with `GITHUB_TOKEN` (for public repos) or GitHub App installation tokens (for allowlisted private repos).
  - `RepositoriesController` (`/api/v1/projects/:id/repositories`, `/snapshots`): Saves `RepositoryEntity` and `ProjectRepositoryEntity` (`project_repositories` links a project, repo, component role, branch, and full commit SHA). Cloning triggers `RepositoriesService`, which checks out the exact commit SHA into local artifact storage (`RepositorySnapshotEntity`), verifies `HEAD === selectedCommitSha`, and tracks snapshot readiness.

---

### 3. Repository Analysis (`/analysis`, `/analysis/:analysisId`)
- **UI & Purpose:**
  - Select a project repository and start a static snapshot analysis (**Analyze snapshot**).
  - View **Analysis history** directly on the page (full table when no report is open, plus a header **Analysis history** switcher). Switching projects or repositories automatically clears any stale open report from another project.
  - Inspect completed reports across 5 tabs: **Overview**, **Existing features**, **File structure**, **Tests**, and **Module map**, plus **Open in-browser IDE**.
- **Frontend:** `AnalysisPage` in [App.tsx](apps/frontend/src/App.tsx), [RepoAnalysisOverview.tsx](apps/frontend/src/components/RepoAnalysisOverview.tsx), [RepoModuleMap.tsx](apps/frontend/src/components/RepoModuleMap.tsx), and [TestCasesByFeatureAccordion.tsx](apps/frontend/src/components/TestCasesByFeatureAccordion.tsx).
- **Backend & AI Implementation:**
  - `AnalysisController` (`POST /api/v1/repositories/:id/analyze`, `GET /api/v1/repositories/:id/analyses`, `GET /api/v1/analyses/:id`, `/summary`, `/graph`, `/file`, `/file/raw`).
  - `AnalysisProcessor` consumes BullMQ jobs and calls `ai-service` (`apps/ai-service`) to statically scan the cloned snapshot (manifests, AST/symbol/import graph, directory tree, and test file discovery) without executing untrusted repo code.
  - Feature extraction (`POST /api/v1/analyses/:id/features`), context markdown generation (`POST /api/v1/analyses/:id/context`, `GET /context.md`), and optional baseline regression runs (`POST /api/v1/analyses/:id/regression`, `GET /regression/logs`, `GET /test-cases`) are persisted on `RepositoryAnalysisEntity` (`repository_analyses`).

---

### 4. Task Generator (`/tasks/new`)
- **UI & Purpose:** Select analyzed repository baselines, pick an LLM provider/model (OpenRouter or Ollama), review bounded source-context manifests, generate AI task suggestions, edit requirements/acceptance criteria, and save versioned task drafts.
- **Frontend:** `TaskGeneratorPage` in [App.tsx](apps/frontend/src/App.tsx).
- **Backend & AI Implementation:**
  - `TasksController`:
    - `GET /api/v1/projects/:id/task-context` — Bounded keyword/structure/static-graph context retrieval from analyzed snapshots.
    - `POST /api/v1/projects/:id/tasks/suggest` — Calls `ai-service` with the selected `llmConfigId` and context manifest; persists `TaskGenerationEntity` (`task_generation_runs`).
    - `POST /api/v1/projects/:id/tasks` — Saves `TaskEntity` (`tasks`) and an immutable `TaskVersionEntity` (`task_versions`) snapshot.

---

### 5. Task Library & Harbor Packaging (`/tasks`, `/tasks/:taskId`)
- **UI & Purpose:**
  - Browse/edit saved tasks scoped by project and inspect version history.
  - Generate reference solutions (implementation plan, repository patches, and new feature + regression tests), apply them to an isolated workspace copy, run validation, review/approve references, and **Finalize** approved tasks into **Harbor packages**.
- **Frontend:** `TaskLibraryPage` in [App.tsx](apps/frontend/src/App.tsx) and [ReferenceSolutionViewer.tsx](apps/frontend/src/components/ReferenceSolutionViewer.tsx).
- **Backend Implementation:**
  - `TasksController` & `TasksService`: `GET /api/v1/tasks`, `GET /api/v1/tasks/:id`, `GET /api/v1/tasks/:id/versions`, `PATCH /api/v1/tasks/:id`.
  - `ReferenceSolutionsService` & `ReferenceSolutionsProcessor`:
    - `POST /api/v1/tasks/:id/references/generate`, `GET /api/v1/tasks/:id/references`, `GET /api/v1/references/:id`, `/artifacts`.
    - `POST /api/v1/references/:id/apply` — Applies reference diffs onto an isolated workspace copy; `GET /api/v1/references/:id/workspace/{archive,tree,file,diff,file/raw}` serves the workspace and IDE.
    - `POST /api/v1/references/:id/validation/execute`, `GET /validation/logs`, `GET /test-cases` — Runs isolated setup/build/test validation via `validation-runner` (`:8010`).
    - `PATCH /api/v1/references/:id/review` — Records review status (`approved` / `rejected`).
  - `HarborPackageService`:
    - `POST /api/v1/tasks/:id/finalize` — Exports an approved task + reference tests + baseline snapshot into a Harbor-compatible package under `harbor-packages/`.
    - `GET /api/v1/harbor-packages`, `GET /api/v1/harbor-packages/:packageId`, `GET /api/v1/harbor-packages/:packageId/download`.

---

### 6. Agent Evaluation (`/benchmarks`)
- **UI & Purpose:**
  - Select finalized Harbor packages and ready coding agents (e.g., Antigravity, Gemini CLI, Claude Code, OpenAI Codex) and launch **Run Harbor evaluation**.
  - View each run as a card (`benchmark-agent-card`) with **Score (%)**, split **Feature tests** (`passed / total`, pass & fail counts), **Regression tests** (`passed / total`, pass & fail counts), **Duration**, **Model**, **Package**, status badge, error banner (if any), and **Open in IDE**.
  - Click any card to open **Harbor Run Details**.
- **Frontend:** `BenchmarksPage` in [App.tsx](apps/frontend/src/App.tsx) and [MultiSelectDropdown.tsx](apps/frontend/src/components/MultiSelectDropdown.tsx).
- **Backend Implementation:**
  - `HarborRunnerService` (`TasksController`):
    - `POST /api/v1/harbor/run` — Starts isolated Harbor jobs (`harbor-runner` `:8011` / `harbor` `:8020`) for each `(agent, package)` selection.
    - `GET /api/v1/harbor/runs` — Polled every 3s while runs are `queued` or `running`.
    - `GET /api/v1/harbor/runs/:jobId/test-cases` — Returns parsed `newFeatureTestCases` and `regressionTestCases` used to compute separate pass/fail counts on each card.

---

### 7. Harbor Run Details (`/benchmarks/harbor-runs/:jobId`, `/leaderboard/runs/:jobId`)
- **UI & Purpose:** Deep-dive view for a single Harbor run featuring summary KPI cards (**Status**, **Score**, **Duration**, **Harbor Agent**, **Container**), a **Live Logs** tab (structured like the validation runner output), a **Detailed Test Execution & Diff** tab (split existing regression tests vs. new feature tests + changed files + unified git diff), and **Open in IDE**.
- **Frontend:** [HarborRunDetailsPage.tsx](apps/frontend/src/components/HarborRunDetailsPage.tsx).
- **Backend Implementation:**
  - `GET /api/v1/harbor/runs/:jobId/artifacts` — Streams/returns Harbor execution logs, agent output, container status, and git diff.
  - `GET /api/v1/harbor/runs/:jobId/test-cases` — Returns `newFeatureTestCases` and `regressionTestCases` grouped by feature/suite.

---

### 8. Agent Leaderboard (`/leaderboard`)
- **UI & Purpose:**
  - Top 4 KPI cards dynamically scoped to the active project in the header: **Project Tasks**, **Model Executions**, **Execution Pass Rate** (with average duration), and **Top Performing Model**.
  - Hierarchical **Project → Tasks → Model runs** comparison panels below, showing **Model / Agent**, **Feature tests**, **Regression**, **Score**, **Duration**, **Status**, and **Open in IDE** (clicking any row opens Harbor Run Details).
- **Frontend:** [LeaderboardPage.tsx](apps/frontend/src/components/LeaderboardPage.tsx).
- **Backend Implementation:** Combines `GET /api/v1/harbor-packages`, `GET /api/v1/harbor/runs`, `GET /api/v1/tasks`, and `GET /api/v1/harbor/runs/:jobId/test-cases`.

---

### 9. Settings (`/settings`)
- **UI & Purpose:** Configure LLM providers (OpenRouter / Ollama models and active default selection) and manage coding agent profiles (built-in Harbor profiles like `antigravity-cli`, `gemini-cli`, `claude-code`, `codex`, or custom adapters, network policy, and ready/offline status).
- **Frontend:** `SettingsPage` in [App.tsx](apps/frontend/src/App.tsx).
- **Backend Implementation:**
  - `LlmConfigsController` (`/api/v1/llm-configs`, `GET/POST/PATCH/DELETE`, `POST /:id/select`).
  - `AgentsController` (`/api/v1/agents`, `GET/POST/PATCH/DELETE`, `POST /seed`).

---

### 10. In-Browser IDE (`/ide/analysis/:analysisId`, `/ide/reference/:referenceId`, `/ide/execution/:executionId`, `/ide/harbor/:jobId`)
- **UI & Purpose:** Dedicated full-screen code, file-tree, and git-diff viewer for inspecting analyzed repository snapshots, generated reference workspaces, execution workspaces, and Harbor agent run workspaces.
- **Frontend:** `IdePage` in [App.tsx](apps/frontend/src/App.tsx).
- **Backend Implementation:**
  - Analysis mode: `GET /api/v1/analyses/:id/file`, `/file/raw`
  - Reference mode: `GET /api/v1/references/:id/workspace/{tree,file,diff,file/raw}`
  - Execution mode: `GET /api/v1/executions/:id/workspace/{tree,file,diff,file/raw}`
  - Harbor mode: `GET /api/v1/harbor/runs/:jobId/workspace/{tree,file,diff,file/raw}`

---

## Run with Docker

Run from the repository root in Windows PowerShell with Docker Desktop running:

```powershell
if (-not (Test-Path apps\backend\.env)) {
  Copy-Item apps\backend\.env.example apps\backend\.env
}
docker compose --env-file apps\backend\.env up --build -d
docker compose ps
```

- **UI:** [http://localhost:5173](http://localhost:5173)
- **Backend Health:** [http://localhost:4000/api/v1/health](http://localhost:4000/api/v1/health)
- **AI Service Health:** [http://localhost:8000/health](http://localhost:8000/health)

Follow logs:

```powershell
docker compose logs -f backend ai-service frontend
```

Stop containers (preserving PostgreSQL data and repository artifacts):

```powershell
docker compose down
```

---

## Configuration

- **AI Providers (`apps/backend/.env`):**
  - OpenRouter: set `OPENROUTER_API_KEY` (pass `--env-file apps\backend\.env` to `docker compose` so `ai-service` receives it).
  - Ollama: set `OLLAMA_BASE_URL` / `OLLAMA_MODEL` and optionally enable the Compose `ollama` profile.
- **GitHub Access (`apps/backend/.env`):**
  - Public repos work unauthenticated (subject to GitHub rate limits) or with `GITHUB_TOKEN`.
  - Private repos require `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_APP_INSTALLATION_ID`, and `GITHUB_APP_SLUG` with read-only **Contents** and **Metadata** permissions.
- **Harbor Agent Keys (root `.env`):**
  - Set `GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, or `OPENAI_API_KEY` and `AGENT_EXECUTION_ALLOW_NETWORK=true` in the root `.env` as needed for Harbor agents (`antigravity-cli`, `gemini-cli`, `claude-code`, `codex`), then rebuild/restart `harbor-runner`, `validation-runner`, and `backend`.

---

## Testing & Building

```powershell
npm run test
npm run build
```

- `npm run test` runs the backend Jest suite and AI-service pytest suite.
- `npm run build` builds the backend and frontend (`tsc && vite build`).
