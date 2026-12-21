import type {
  Task,
  TaskState,
  DiscoveryRun,
  ExecutionSummary,
  HealthResponse,
  PaginatedList,
  Agent,
  Workflow,
  WorkflowExecution,
  WorkflowActivity,
  Project,
  DirectorySelection,
  ExecutionAnalytics,
  TaskThroughputAnalytics,
  AgentPerformanceAnalytics,
  EventSearchResult,
  EventLogEntry,
  NotificationList,
  NotificationMarkReadResult,
  QueryParams,
  ModelProvider,
  RegisteredModel,
  ModelAssignment,
  HealthHistoryEntry,
  ModelCheckOutcome,
  SettingsConfigResponse,
  SettingsConfigPayload,
} from './types';
import type { EventSortColumn, SortDirection } from '../utils/events-query';
import {
  DEFAULT_EVENT_PAGE_SIZE,
  isEventPageSize,
  validateEventSearchResult,
  type EventPageSize,
} from '../utils/events-query';

// A blank VITE_API_URL is a misconfiguration rather than a usable base, so it
// falls back to the default /api path. Exported so the Settings page can show
// the endpoint the app actually talks to without duplicating this rule.
const configuredApiBase = import.meta.env.VITE_API_URL;
export const API_BASE = configuredApiBase?.length ? configuredApiBase : '/api';

interface RequestConfig extends RequestInit {
  params?: QueryParams;
}

/**
 * The HTTP error body is untrusted JSON. Narrow it field by field so an
 * unexpected shape still produces a usable message instead of `[object Object]`.
 */
function toApiErrorData(value: unknown): {
  message: string;
  statusCode?: number;
  details?: unknown;
} {
  if (typeof value !== 'object' || value === null) {
    return { message: 'Request failed' };
  }
  const message =
    'message' in value && typeof value.message === 'string' ? value.message : 'Request failed';
  const statusCode =
    'statusCode' in value && typeof value.statusCode === 'number' ? value.statusCode : undefined;
  const details = 'details' in value ? value.details : undefined;
  return { message, statusCode, details };
}

/**
 * Only primitives can be a query parameter. Typing it this way keeps
 * `String(value)` below from silently turning an object into
 * `[object Object]` in a URL.
 */
function buildUrl(url: string, params?: QueryParams): string {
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
  const { params, headers: configHeaders, ...rest } = config;
  const url = buildUrl(API_BASE + endpoint, params);

  // Only declare a JSON body when one is actually sent. Fastify rejects an
  // empty body with `Content-Type: application/json` (FST_ERR_CTP_EMPTY_JSON_BODY),
  // which would break body-less POSTs such as starting an execution.
  const headers = new Headers(configHeaders);
  if (rest.body !== undefined && rest.body !== null && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const response = await fetch(url, {
    ...rest,
    headers,
  });

  if (!response.ok) {
    const errorBody: unknown = await response.json().catch(() => ({ message: 'Request failed' }));
    throw new ApiError(toApiErrorData(errorBody));
  }

  // Successful DELETE endpoints (tasks, projects, workflows) return
  // `204 No Content`. Parsing that empty body as JSON throws and makes a
  // successful deletion look like a failure, so only parse real JSON bodies.
  if (response.status === 204 || response.status === 205) {
    return undefined as T;
  }

  const body = await response.text();
  if (body.length === 0) {
    return undefined as T;
  }

  try {
    return JSON.parse(body) as T;
  } catch {
    throw new ApiError({
      message: 'The server returned an invalid JSON response',
      statusCode: response.status,
    });
  }
}

export class ApiError extends Error {
  statusCode?: number;
  details?: unknown;

  constructor(data: { message: string; statusCode?: number; details?: unknown }) {
    super(data.message);
    this.name = 'ApiError';
    this.statusCode = data.statusCode;
    this.details = data.details;
  }
}

interface HealthApiResponse {
  status: string;
  timestamp: number;
  database: boolean;
  migrationsApplied: number;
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

  /**
   * Application configuration file (`~/.config/diakosys/config.json`). The
   * server validates, merges and writes atomically; the config file never
   * carries credentials — provider keys live in the model registry.
   */
  settings: {
    config: {
      get: async (): Promise<SettingsConfigResponse> => {
        return request<SettingsConfigResponse>('/settings/config');
      },

      update: async (data: SettingsConfigPayload): Promise<SettingsConfigResponse> => {
        return request<SettingsConfigResponse>('/settings/config', {
          method: 'PUT',
          body: JSON.stringify(data),
        });
      },
    },
  },

  tasks: {
    list: (params?: QueryParams) =>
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

    /**
     * Close a task with a required result note. The server validates the note
     * again, so an empty or whitespace-only note returns 400.
     */
    complete: (id: string, note: string) =>
      request<Task>(`/tasks/${encodeURIComponent(id)}/complete`, {
        method: 'POST',
        body: JSON.stringify({ note }),
      }),

    delete: (id: string) =>
      request<void>(`/tasks/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),
  },

  /**
   * Notification read state. The panel is a view over the persisted event rows,
   * so the unread count always comes from the server rather than from client
   * memory, and "mark all read" is a single transactional write.
   */
  notifications: {
    list: (params: { limit?: number; offset?: number } = {}) =>
      request<NotificationList>('/notifications', { params }),

    markRead: () =>
      request<NotificationMarkReadResult>('/notifications/mark-read', {
        method: 'POST',
        body: JSON.stringify({}),
      }),
  },

  workflows: {
    list: async (): Promise<Workflow[]> => {
      const response = await request<Workflow[]>('/workflows');
      return response;
    },

    /**
     * Server-side paged listing. A bare-array response (an unpaged request, or
     * a test stub that ignores the paging params) is treated as one fully
     * populated page so existing callers and fixtures keep working unchanged.
     */
    listPaged: async (
      params: { page?: number; limit?: number; search?: string } = {},
    ): Promise<PaginatedList<Workflow>> => {
      const response = await request<Workflow[] | PaginatedList<Workflow>>('/workflows', {
        params: { page: params.page, limit: params.limit, search: params.search },
      });
      if (Array.isArray(response)) {
        return {
          items: response,
          total: response.length,
          page: 1,
          limit: response.length > 0 ? response.length : 1,
          totalPages: 1,
        };
      }
      return response;
    },

    get: async (id: string): Promise<Workflow> => {
      return request<Workflow>(`/workflows/${encodeURIComponent(id)}`);
    },

    create: async (data: Omit<Workflow, 'createdAt' | 'updatedAt'>): Promise<Workflow> => {
      return request<Workflow>('/workflows', {
        method: 'POST',
        body: JSON.stringify(data),
      });
    },

    update: async (id: string, data: Partial<Workflow>): Promise<Workflow> => {
      return request<Workflow>(`/workflows/${encodeURIComponent(id)}`, {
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
  
  workflowExecutions: {
    list: async (workflowId: string): Promise<WorkflowExecution[]> => {
      return request<WorkflowExecution[]>(`/workflows/${encodeURIComponent(workflowId)}/executions`);
    },

    get: async (workflowId: string, executionId: string): Promise<WorkflowExecution> => {
      return request<WorkflowExecution>(
        `/workflows/${encodeURIComponent(workflowId)}/executions/${encodeURIComponent(executionId)}`,
      );
    },

    activity: async (
      workflowId: string,
      executionId: string,
      params?: { limit?: number },
    ): Promise<WorkflowActivity[]> => {
      return request<WorkflowActivity[]>(
        `/workflows/${encodeURIComponent(workflowId)}/executions/${encodeURIComponent(executionId)}/activity`,
        { params },
      );
    },

    start: async (workflowId: string): Promise<WorkflowExecution> => {
      return request<WorkflowExecution>(`/workflows/${encodeURIComponent(workflowId)}/execute`, {
        method: 'POST',
      });
    },

    cancel: async (workflowId: string, executionId: string): Promise<WorkflowExecution> => {
      return request<WorkflowExecution>(
        `/workflows/${encodeURIComponent(workflowId)}/executions/${encodeURIComponent(executionId)}/cancel`,
        { method: 'POST' },
      );
    },

    retryStage: async (params: { workflowId: string; executionId: string; stageIndex: number }): Promise<{
      statusCode: number;
      message?: string;
      executionId?: string;
      stageIndex?: number;
      retryAttempt?: number;
      error?: string;
    }> => {
      return request(`/workflows/${encodeURIComponent(params.workflowId)}/executions/${encodeURIComponent(params.executionId)}/stages/${params.stageIndex}/retry`, {
        method: 'POST',
      });
    },
  },

  agents: {
    list: async (): Promise<Agent[]> => {
      const response = await request<Agent[]>('/agents');
      return response;
    },
  },

  models: {
    providers: {
      list: async (): Promise<ModelProvider[]> => {
        const response = await request<{ providers: ModelProvider[] }>('/model-providers');
        return response.providers;
      },

      create: async (data: {
        name: string;
        displayName?: string;
        baseUrl: string;
        apiKey?: string | null;
      }): Promise<ModelProvider> => {
        const response = await request<{ provider: ModelProvider }>('/model-providers', {
          method: 'POST',
          body: JSON.stringify(data),
        });
        return response.provider;
      },

      update: async (
        id: string,
        data: {
          name?: string;
          displayName?: string | null;
          baseUrl?: string;
          /** undefined keeps the stored key; null clears it; a string replaces. */
          apiKey?: string | null;
          enabled?: boolean;
        },
      ): Promise<ModelProvider> => {
        const response = await request<{ provider: ModelProvider }>(
          `/model-providers/${encodeURIComponent(id)}`,
          { method: 'PATCH', body: JSON.stringify(data) },
        );
        return response.provider;
      },

      remove: async (id: string): Promise<void> => {
        await request<void>(`/model-providers/${encodeURIComponent(id)}`, { method: 'DELETE' });
      },

      check: async (id: string): Promise<ModelCheckOutcome> => {
        const response = await request<{ outcome: ModelCheckOutcome }>(
          `/model-providers/${encodeURIComponent(id)}/check`,
          { method: 'POST' },
        );
        return response.outcome;
      },

      discover: async (id: string): Promise<{ discovered: number; disappeared: { id: string; providerModelId: string }[]; models: RegisteredModel[] }> => {
        return request(`/model-providers/${encodeURIComponent(id)}/discover`, { method: 'POST' });
      },

      history: async (id: string, limit = 20): Promise<HealthHistoryEntry[]> => {
        const response = await request<{ history: HealthHistoryEntry[] }>(
          `/model-providers/${encodeURIComponent(id)}/history`,
          { params: { limit } },
        );
        return response.history;
      },
    },

    list: async (providerId?: string): Promise<RegisteredModel[]> => {
      const response = await request<{ models: RegisteredModel[] }>('/models', {
        params: providerId === undefined ? undefined : { providerId },
      });
      return response.models;
    },

    setEnabled: async (id: string, enabled: boolean): Promise<RegisteredModel> => {
      const response = await request<{ model: RegisteredModel }>(`/models/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled }),
      });
      return response.model;
    },

    check: async (id: string): Promise<ModelCheckOutcome> => {
      const response = await request<{ outcome: ModelCheckOutcome }>(
        `/models/${encodeURIComponent(id)}/check`,
        { method: 'POST' },
      );
      return response.outcome;
    },

    history: async (id: string, limit = 20): Promise<HealthHistoryEntry[]> => {
      const response = await request<{ history: HealthHistoryEntry[] }>(
        `/models/${encodeURIComponent(id)}/history`,
        { params: { limit } },
      );
      return response.history;
    },

    assignments: {
      list: async (): Promise<ModelAssignment[]> => {
        const response = await request<{ assignments: ModelAssignment[] }>('/agents/assignments');
        return response.assignments;
      },

      set: async (agentId: string, providerId: string, modelId: string): Promise<ModelAssignment> => {
        const response = await request<{ assignment: ModelAssignment }>(
          `/agents/${encodeURIComponent(agentId)}/assignment`,
          { method: 'PUT', body: JSON.stringify({ providerId, modelId }) },
        );
        return response.assignment;
      },

      clear: async (agentId: string): Promise<void> => {
        await request<void>(`/agents/${encodeURIComponent(agentId)}/assignment`, { method: 'DELETE' });
      },
    },
  },

  projects: {
    list: async (): Promise<Project[]> => {
      const response = await request<Project[]>('/projects');
      return response;
    },

    create: async (data: { name: string; path: string }): Promise<Project> => {
      return request<Project>('/projects', {
        method: 'POST',
        body: JSON.stringify({
          name: data.name,
          projectDirPath: data.path,
        }),
      });
    },

    update: async (id: string, data: { name?: string; path?: string }): Promise<Project> => {
      return request<Project>(`/projects/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: JSON.stringify({
          name: data.name,
          projectDirPath: data.path,
        }),
      });
    },

    setDefault: async (id: string): Promise<Project> => {
      return request<Project>(`/projects/${encodeURIComponent(id)}/default`, {
        method: 'PUT',
      });
    },

    selectDirectory: async (): Promise<DirectorySelection> => {
      return request<DirectorySelection>('/projects/select-directory', {
        method: 'POST',
      });
    },

    delete: async (id: string): Promise<void> => {
      return request<void>(`/projects/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
    },
  },
  
  executions: {
    /** Discovery runs (discovery_runs table), not workflow executions. */
    list: async (): Promise<DiscoveryRun[]> => {
      const response = await request<DiscoveryRun[]>('/executions');
      return response;
    },

    listActiveForWorkflow: async (workflowId: string): Promise<WorkflowExecution[]> => {
      return request<WorkflowExecution[]>(`/workflows/${encodeURIComponent(workflowId)}/executions`);
    },

    create: async (workflowId: string): Promise<WorkflowExecution> => {
      return request<WorkflowExecution>(`/workflows/${encodeURIComponent(workflowId)}/execute`, {
        method: 'POST',
      });
    },

    get: async (id: string): Promise<DiscoveryRun> => {
      return request<DiscoveryRun>(`/executions/${encodeURIComponent(id)}`);
    },
    
    cancel: async (id: string): Promise<void> => {
      return request<void>(`/executions/${encodeURIComponent(id)}/cancel`, {
        method: 'DELETE',
      });
    },
  },

  analytics: {
    executions: async (params: { from?: string; to?: string; interval?: string }): Promise<ExecutionAnalytics> => {
      return request<ExecutionAnalytics>('/analytics/executions', { params });
    },

    tasks: async (params: { from?: string; to?: string; interval?: string }): Promise<TaskThroughputAnalytics> => {
      return request<TaskThroughputAnalytics>('/analytics/tasks', { params });
    },

    agents: async (params: { from?: string; to?: string; interval?: string }): Promise<AgentPerformanceAnalytics> => {
      return request<AgentPerformanceAnalytics>('/analytics/agents', { params });
    },

    events: async (params: {
      from?: string;
      to?: string;
      eventType?: string;
      aggregateType?: string;
      aggregateId?: string;
      agentId?: string;
      q?: string;
      page?: number;
      pageSize?: number;
      sort?: EventSortColumn;
      direction?: SortDirection;
      cursor?: number;
      limit?: number;
    }): Promise<EventSearchResult> => {
      const raw = await request<unknown>('/analytics/events', { params });
      const requested = params.pageSize ?? DEFAULT_EVENT_PAGE_SIZE;
      const requestedPageSize: EventPageSize = isEventPageSize(requested) ? requested : DEFAULT_EVENT_PAGE_SIZE;
      // The table renders exactly the rows this response carries, so the
      // envelope has to describe the page that was requested. A response from
      // an older API (cursor slice, no page metadata) is rejected instead of
      // silently rendered as one unpaginated list.
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new ApiError({
          message: 'Events API returned a response that is not a pagination envelope.',
        });
      }
      return validateEventSearchResult(raw as EventSearchResult, requestedPageSize);
    },

    eventTypes: async (): Promise<{ eventTypes: string[]; aggregateTypes: string[] }> => {
      return request<{ eventTypes: string[]; aggregateTypes: string[] }>('/analytics/events/types');
    },

    eventDetail: async (id: string): Promise<EventLogEntry> => {
      return request<EventLogEntry>(`/analytics/events/${encodeURIComponent(id)}`);
    },
  },
};
