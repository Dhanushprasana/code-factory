import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';

export type ProjectOption = {
  id: string;
  name: string;
  description?: string;
  status?: string;
};

type ProjectContextValue = {
  projects: ProjectOption[];
  projectId: string;
  setProjectId: (id: string) => void;
  loadingProjects: boolean;
  projectsError: string;
  refreshProjects: () => Promise<void>;
};

const STORAGE_KEY = 'forgebench.selectedProjectId';

const ProjectContext = createContext<ProjectContextValue | null>(null);

export function ProjectProvider({ apiUrl, children }: { apiUrl: string; children: ReactNode }) {
  const [projects, setProjects] = useState<ProjectOption[]>([]);
  const [projectId, setProjectIdState] = useState<string>(() => {
    try {
      return window.localStorage.getItem(STORAGE_KEY) ?? '';
    } catch {
      return '';
    }
  });
  const [loadingProjects, setLoadingProjects] = useState(true);
  const [projectsError, setProjectsError] = useState('');

  const setProjectId = useCallback((id: string) => {
    setProjectIdState(id);
    try {
      window.localStorage.setItem(STORAGE_KEY, id);
    } catch {
      // Ignore storage errors in restricted environments.
    }
  }, []);

  const refreshProjects = useCallback(async () => {
    setLoadingProjects(true);
    try {
      const response = await fetch(`${apiUrl}/projects`);
      const text = await response.text();
      if (!response.ok) {
        let message = `Request failed (${response.status}).`;
        try {
          const parsed = text ? (JSON.parse(text) as { message?: string }) : null;
          if (parsed?.message) message = parsed.message;
        } catch {
          // Keep default error message.
        }
        throw new Error(message);
      }
      const items = (text ? JSON.parse(text) : []) as ProjectOption[];
      setProjects(items);
      setProjectsError('');
      setProjectIdState(current => {
        let hasStoredPreference = false;
        try {
          hasStoredPreference = window.localStorage.getItem(STORAGE_KEY) !== null;
        } catch {
          hasStoredPreference = false;
        }
        if (current && items.some(item => item.id === current)) {
          return current;
        }
        if (current === '' && hasStoredPreference) {
          return '';
        }
        const fallback = items[0]?.id ?? '';
        try {
          window.localStorage.setItem(STORAGE_KEY, fallback);
        } catch {
          // Ignore storage errors.
        }
        return fallback;
      });
    } catch (reason) {
      setProjectsError(reason instanceof Error ? reason.message : 'Could not load projects.');
    } finally {
      setLoadingProjects(false);
    }
  }, [apiUrl]);

  useEffect(() => {
    void refreshProjects();
    const handleUpdated = () => {
      void refreshProjects();
    };
    window.addEventListener('forgebench-projects-updated', handleUpdated);
    return () => window.removeEventListener('forgebench-projects-updated', handleUpdated);
  }, [refreshProjects]);

  return (
    <ProjectContext.Provider
      value={{
        projects,
        projectId,
        setProjectId,
        loadingProjects,
        projectsError,
        refreshProjects,
      }}
    >
      {children}
    </ProjectContext.Provider>
  );
}

export function useProject() {
  const ctx = useContext(ProjectContext);
  if (!ctx) {
    throw new Error('useProject must be used within a ProjectProvider.');
  }
  return ctx;
}
