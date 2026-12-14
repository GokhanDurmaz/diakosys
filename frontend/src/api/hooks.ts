import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import type { Task, TaskState, QueryParams } from './types';
import { api } from './client';

// Query keys for cache management
export const queryKeys = {
  tasks: ['tasks'] as const,
  executions: ['executions'] as const,
  health: ['health'] as const,
} as const;

// Task hooks
export function useTasks(params?: QueryParams) {
  return useQuery({
    queryKey: [queryKeys.tasks, params],
    queryFn: () => api.tasks.list(params),
  });
}

export function useTask(id: string) {
  return useQuery({
    queryKey: [queryKeys.tasks, 'detail', id],
    queryFn: () => api.tasks.get(id),
    enabled: !!id,
  });
}

export function useCreateTask() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (data: { title: string; description?: string; priority?: number; state?: TaskState }) =>
      api.tasks.create(data),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: [queryKeys.tasks] });
    },
  });
}

export interface UpdateTaskVariables {
  id: string;
  data: Partial<Task>;
}

export function useUpdateTask() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (variables: UpdateTaskVariables) => {
      return api.tasks.update(variables.id, variables.data);
    },
    onSuccess: (_, variables) => {
      void queryClient.invalidateQueries({ queryKey: [queryKeys.tasks] });
      queryClient.setQueryData([queryKeys.tasks, 'detail', variables.id], (old: Task | undefined) =>
        old ? { ...old, ...variables.data, updatedAt: new Date().toISOString() } : old
      );
    },
  });
}

export function useCompleteTask() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (variables: { id: string; note: string }) =>
      api.tasks.complete(variables.id, variables.note),
    onSuccess: () => {
      // A completed task leaves the board and enters the history list, so both
      // the board query and every history page must be refreshed.
      void queryClient.invalidateQueries({ queryKey: [queryKeys.tasks] });
    },
  });
}

export function useDeleteTask() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (id: string) => api.tasks.delete(id),
    onSuccess: (_, id: string) => {
      void queryClient.invalidateQueries({ queryKey: [queryKeys.tasks] });
      queryClient.removeQueries({ queryKey: [queryKeys.tasks, 'detail', id] });
    },
  });
}

// Execution hooks
export function useExecutions() {
  return useQuery({
    queryKey: [queryKeys.executions],
    queryFn: () => api.executions.list(),
  });
}

export function useExecution(id: string) {
  return useQuery({
    queryKey: [queryKeys.executions, 'detail', id],
    queryFn: () => api.executions.get(id),
    enabled: !!id,
  });
}

// Health hook
export function useHealth() {
  return useQuery({
    queryKey: [queryKeys.health],
    queryFn: () => api.health.get(),
  });
}
