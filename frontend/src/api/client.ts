import type {
  Task,
  TaskState,
  ExecutionSummary,
  HealthResponse,
  PaginatedList,
} from './types';

const API_BASE = (import.meta as any).env?.VITE_API_URL || '/api';

interface RequestConfig extends RequestInit {
  params?: Record<string, unknown>;
}

async function buildUrl(url: string, params?: Record<string, unknown>): Promise<string> {
  if (!params) return url;

  const searchParams = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null) {
      searchParams.append(key, String(value));
    }
  });

  return `${url}${searchParams.toString() ? `?${searchParams.toString()}` : ''}`;
}

async function request<T>(
  endpoint: string,
  config: RequestConfig = {},
): Promise<T> {
  const url = await buildUrl(API_BASE + endpoint, config.params as Record<string, unknown>);

  const response = await fetch(url, {
    headers: {
      'Content-Type': 'application/json',
      ...config.headers,
    },
    ...config,
  });

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({ message: 'Request failed' }));
    throw new ApiError(errorData);
  }

  return response.json();
}

export class ApiError extends Error {
  statusCode?: number;

  constructor(data: { message: string; statusCode?: number }) {
    super(data.message);
    this.name = 'ApiError';
    this.statusCode = data.statusCode;
  }
}

interface HealthApiResponse {
  status: string;
  timestamp: number;
  database: boolean;
  migrationsApplied: number;
}

interface ExecutionApiResponse {
  id: string;
  startedAt: number;
  finishedAt: number | null;
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  areasTotal: number;
  areasCompleted: number;
  rawProposals: number;
  accepted: number;
  rejected: number;
  error: string | null;
  model: string | null;
}

export interface ExecutionSummaryView extends ExecutionSummary {
  startedAt: number;
  finishedAt: number | null;
  areasTotal: number;
  areasCompleted: number;
  rawProposals: number;
  accepted: number;
  rejected: number;
  error: string | null;
  model: string | null;
}

function formatDuration(startedAt: number, finishedAt: number | null): string {
  if (finishedAt === null) return 'In progress';
  const elapsedMs = Math.max(0, finishedAt - startedAt);
  if (elapsedMs < 1000) return '<1s';
  const seconds = Math.round(elapsedMs / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${seconds % 60}s`;
}

function mapExecution(run: ExecutionApiResponse): ExecutionSummaryView {
  return {
    id: run.id,
    status: run.status,
    // Legacy field: the number of discovery areas processed by this run.
    tasksProcessed: run.areasCompleted,
    duration: formatDuration(run.startedAt, run.finishedAt),
    completedAt: run.finishedAt === null ? undefined : new Date(run.finishedAt).toISOString(),
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    areasTotal: run.areasTotal,
    areasCompleted: run.areasCompleted,
    rawProposals: run.rawProposals,
    accepted: run.accepted,
    rejected: run.rejected,
    error: run.error,
    model: run.model,
  };
}

export const api = {
  health: {
    get: async (): Promise<HealthResponse> => {
      const response = await request<HealthApiResponse>('/health');
      return {
        healthy: response.status === 'ok' && response.database,
        databaseConnected: response.database,
        migrationCount: response.migrationsApplied,
        // The backend does not expose uptime; leave it undefined (shown as N/A).
      };
    },
  },

  tasks: {
    list: (params?: any) =>
      request<PaginatedList<Task>>('/tasks', { params }),

    get: (id: string) => request<Task>(`/tasks/${encodeURIComponent(id)}`),

    create: (data: { title: string; description?: string; priority?: number; state?: TaskState }) =>
      request<Task>('/tasks', {
        method: 'POST',
        body: JSON.stringify(data),
      }),

    update: (id: string, data: Partial<Task>) =>
      request<Task>(`/tasks/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(data),
      }),

    delete: (id: string) =>
      request<void>(`/tasks/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),
  },

  executions: {
    list: async (): Promise<ExecutionSummaryView[]> => {
      const runs = await request<ExecutionApiResponse[]>('/executions');
      return runs.map(mapExecution);
    },
    get: async (id: string): Promise<ExecutionSummaryView> => {
      const run = await request<ExecutionApiResponse>(`/executions/${encodeURIComponent(id)}`);
      return mapExecution(run);
    },
  },

  workflows: {
    list: async (): Promise<any[]> => {
      const response = await request<any[]>('/workflows');
      return response;
    },
    
    get: async (id: string): Promise<any> => {
      return request<any>(`/workflows/${encodeURIComponent(id)}`);
    },
    
    create: async (data: any): Promise<any> => {
      return request<any>('/workflows', {
        method: 'POST',
        body: JSON.stringify(data),
      });
    },
    
    update: async (id: string, data: Partial<any>): Promise<any> => {
      return request<any>(`/workflows/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: JSON.stringify(data),
      });
    },
    
    delete: async (id: string): Promise<void> => {
      return request<void>(`/workflows/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
    },
  },
  
  agents: {
    list: async (): Promise<Agent[]> => {
      const response = await request<Agent[]>('/agents');
      return response;
    },
  },
  
  executions: {
    listActiveForWorkflow: async (workflowId: string): Promise<any[]> => {
      return request<any[]>(`/workflows/${encodeURIComponent(workflowId)}/executions`);
    },
    
    create: async (workflowId: string): Promise<any> => {
      return request<any>(`/workflows/${encodeURIComponent(workflowId)}/execute`, {
        method: 'POST',
      });
    },
    
    get: async (id: string): Promise<any> => {
      return request<any>(`/api/executions/${encodeURIComponent(id)}`);
    },
    
    cancel: async (id: string): Promise<void> => {
      return request<void>(`/api/executions/${encodeURIComponent(id)}/cancel`, {
        method: 'DELETE',
      });
    },
  },
};
