import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Code2 } from 'lucide-react';
import { buildFileTree } from './FileTreeHelpers';
import { InBrowserIdeModal, type WorkspaceChange } from './InBrowserIdeModal';

type AnalysisIdePayload = {
  id: string;
  status: string;
  commitSha?: string;
  repository?: {
    fullName?: string;
    htmlUrl?: string;
  };
  report?: {
    directory_tree?: Array<{ path: string; type: 'file' | 'directory' }>;
  };
};

type ReferenceWorkspaceTreePayload = {
  referenceId?: string;
  executionId?: string;
  jobId?: string;
  taskId?: string;
  appliedAt?: string | null;
  repositories: Array<{
    repositoryId: string;
    repositoryName: string;
    directory: string;
  }>;
  entries: Array<{ path: string; type: 'file' | 'directory' }>;
  changes?: WorkspaceChange[];
};

export function IdePage({
  apiUrl,
  mode,
}: {
  apiUrl: string;
  mode: 'analysis' | 'reference' | 'execution' | 'harbor';
}) {
  const navigate = useNavigate();
  const { analysisId, referenceId, executionId, jobId } = useParams();
  const [searchParams] = useSearchParams();
  const initialFilePath = searchParams.get('file') ?? undefined;
  const packageIdParam = searchParams.get('packageId') ?? undefined;

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [analysis, setAnalysis] = useState<AnalysisIdePayload | null>(null);
  const [workspaceTree, setWorkspaceTree] = useState<ReferenceWorkspaceTreePayload | null>(null);

  const targetId = mode === 'analysis'
    ? analysisId
    : mode === 'reference'
      ? referenceId
      : mode === 'execution'
        ? executionId
        : jobId;

  useEffect(() => {
    if (!targetId) {
      setError('Missing workspace identifier.');
      setLoading(false);
      return;
    }

    let active = true;
    setLoading(true);
    setError('');

    const packageQuery = packageIdParam ? `?packageId=${encodeURIComponent(packageIdParam)}` : '';
    const endpoint = mode === 'analysis'
      ? `${apiUrl}/analyses/${targetId}`
      : mode === 'reference'
        ? `${apiUrl}/references/${targetId}/workspace/tree`
        : mode === 'execution'
          ? `${apiUrl}/executions/${targetId}/workspace/tree`
          : `${apiUrl}/harbor/runs/${targetId}/workspace/tree${packageQuery}`;

    fetch(endpoint)
      .then(async response => {
        const text = await response.text();
        if (!response.ok) {
          let message = `Request failed (${response.status}).`;
          try {
            const parsed = text ? JSON.parse(text) : null;
            if (parsed?.message) message = parsed.message;
          } catch {
            // ignore
          }
          throw new Error(message);
        }
        return JSON.parse(text);
      })
      .then(data => {
        if (!active) return;
        if (mode === 'analysis') {
          setAnalysis(data as AnalysisIdePayload);
        } else {
          setWorkspaceTree(data as ReferenceWorkspaceTreePayload);
        }
        setLoading(false);
      })
      .catch(reason => {
        if (!active) return;
        setError(reason instanceof Error ? reason.message : 'Could not load IDE workspace.');
        setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [apiUrl, mode, targetId, packageIdParam]);

  const fileTree = useMemo(() => {
    if (mode === 'analysis') {
      return buildFileTree(analysis?.report?.directory_tree ?? []);
    }
    return buildFileTree(workspaceTree?.entries ?? []);
  }, [analysis, mode, workspaceTree]);

  const repoFullName = useMemo(() => {
    if (mode === 'analysis') {
      return analysis?.repository?.fullName ?? 'Repository analysis';
    }
    const repos = workspaceTree?.repositories ?? [];
    if (repos.length === 1) {
      return repos[0].repositoryName || 'Review workspace';
    }
    if (repos.length > 1) {
      return repos.map(repo => repo.repositoryName).filter(Boolean).join(', ') || 'Review workspace';
    }
    return 'Review workspace';
  }, [analysis, mode, workspaceTree]);

  useEffect(() => {
    document.title = `IDE · ${repoFullName}`;
  }, [repoFullName]);

  if (loading) {
    return (
      <div className="ide-page-state">
        <Code2 size={32} />
        <strong>Loading in-browser IDE…</strong>
        <p>Fetching repository file tree.</p>
      </div>
    );
  }

  if (error || !targetId) {
    return (
      <div className="ide-page-state">
        <Code2 size={32} />
        <strong>Could not open IDE</strong>
        <p>{error || 'Workspace could not be loaded.'}</p>
      </div>
    );
  }

  if (mode === 'analysis' && analysis?.status !== 'completed') {
    return (
      <div className="ide-page-state">
        <Code2 size={32} />
        <strong>Repository analysis is not ready</strong>
        <p>Current status: {analysis?.status ?? 'unknown'}. Wait for analysis completion and reload.</p>
      </div>
    );
  }

  if (mode === 'analysis') {
    const githubUrl = analysis?.repository?.htmlUrl
      || (repoFullName.includes('/') ? `https://github.com/${repoFullName}` : undefined);
    return (
      <InBrowserIdeModal
        repoFullName={repoFullName}
        commitSha={analysis?.commitSha}
        githubUrl={githubUrl}
        fileTree={fileTree}
        initialFilePath={initialFilePath}
        fileEndpoint={`${apiUrl}/analyses/${targetId}/file`}
        rawFileEndpoint={`${apiUrl}/analyses/${targetId}/file/raw`}
        onBack={() => navigate(`/analysis/${targetId}`)}
        backLabel="Back to Analysis"
      />
    );
  }

  if (mode === 'execution') {
    return (
      <InBrowserIdeModal
        repoFullName={repoFullName}
        subtitleBadge="Agent run workspace"
        statusbarLabel={`Execution ${targetId.slice(0, 8)} · Agent changes applied`}
        fileTree={fileTree}
        initialFilePath={initialFilePath}
        fileEndpoint={`${apiUrl}/executions/${targetId}/workspace/file`}
        rawFileEndpoint={`${apiUrl}/executions/${targetId}/workspace/file/raw`}
        changes={workspaceTree?.changes ?? []}
        diffEndpoint={`${apiUrl}/executions/${targetId}/workspace/diff`}
        onBack={() => navigate(`/benchmarks/executions/${targetId}`)}
        backLabel="Back to Execution"
      />
    );
  }

  if (mode === 'harbor') {
    const pkgQuery = packageIdParam ? `packageId=${encodeURIComponent(packageIdParam)}` : '';
    const appendPkg = (base: string) => (pkgQuery ? `${base}?${pkgQuery}` : base);
    return (
      <InBrowserIdeModal
        repoFullName={repoFullName}
        subtitleBadge="Harbor run workspace"
        statusbarLabel={`Harbor job ${targetId.slice(0, 8)} · Agent changes applied`}
        fileTree={fileTree}
        initialFilePath={initialFilePath}
        fileEndpoint={appendPkg(`${apiUrl}/harbor/runs/${targetId}/workspace/file`)}
        rawFileEndpoint={appendPkg(`${apiUrl}/harbor/runs/${targetId}/workspace/file/raw`)}
        changes={workspaceTree?.changes ?? []}
        diffEndpoint={appendPkg(`${apiUrl}/harbor/runs/${targetId}/workspace/diff`)}
        onBack={() => navigate(`/benchmarks/harbor-runs/${targetId}`)}
        backLabel="Back to Harbor Run"
      />
    );
  }

  return (
    <InBrowserIdeModal
      repoFullName={repoFullName}
      subtitleBadge="Review workspace"
      statusbarLabel={`Reference ${targetId.slice(0, 8)} · Applied review workspace (local scratchpad)`}
      fileTree={fileTree}
      initialFilePath={initialFilePath}
      fileEndpoint={`${apiUrl}/references/${targetId}/workspace/file`}
      rawFileEndpoint={`${apiUrl}/references/${targetId}/workspace/file/raw`}
      changes={workspaceTree?.changes ?? []}
      diffEndpoint={`${apiUrl}/references/${targetId}/workspace/diff`}
      onBack={() => navigate('/tasks')}
      backLabel="Back to Tasks"
    />
  );
}
