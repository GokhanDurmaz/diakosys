import { useState, useEffect } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Label } from '../components/ui/label';
import { Textarea } from '../components/ui/textarea';
import { Badge } from '../components/ui/badge';
import { Plus, Trash2, Edit, Save, X, ArrowLeft, GitGraph, Copy, AlertCircle, Play, RotateCcw, Loader2, Eye } from 'lucide-react';
import { api, ApiError } from '../api/client';
import type { Workflow, WorkflowStage, Agent, WorkflowExecution, Project, ModelAssignment } from '../api/types';
import { ProjectRegistryDialog } from './ProjectRegistryDialog';
import { WorkflowMonitorDialog } from './WorkflowMonitorDialog';
import { nonEmpty, formatCreationDate } from '../utils/display';
import { pageControls } from '../utils/events-query';

/** Workflows per listing page. Server-side paging; the page control and the
 * total stay consistent with the rows actually rendered. */
const WORKFLOW_PAGE_SIZE = 10;

/**
 * Backend validation errors carry stage-specific details. Prefer those over
 * the generic "Invalid workflow agent assignments" message so the editor can
 * show exactly which stage failed.
 */
function formatSaveError(err: unknown): string {
  if (err instanceof ApiError) {
    const details = Array.isArray(err.details)
      ? err.details.filter(
          (detail): detail is string => typeof detail === 'string' && detail.trim().length > 0,
        )
      : [];
    if (details.length > 0) return details.join('; ');
    return err.message;
  }
  return err instanceof Error ? err.message : 'Failed to update workflow';
}

/**
 * Availability of an agent's assigned model, derived from the registry view
 * with the same rules workflow execution routing applies: a disabled
 * provider or model fails the stage explicitly instead of silently falling
 * back to another model.
 */
function assignmentAvailability(assignment: ModelAssignment): { label: string; unavailable: boolean } {
  if (assignment.providerStatus === 'disabled') return { label: 'provider disabled', unavailable: true };
  if (!assignment.modelEnabled || assignment.modelStatus === 'disabled') return { label: 'model disabled', unavailable: true };
  if (assignment.modelDisappearedAt !== null) return { label: 'no longer listed by the provider', unavailable: true };
  if (assignment.providerStatus === 'offline') return { label: 'provider offline', unavailable: true };
  return { label: `model ${assignment.modelStatus}`, unavailable: false };
}

export function WorkflowPage() {
  const [workflows, setWorkflows] = useState<Workflow[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState(true);
  const [agentsLoading, setAgentsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  
  // New workflow form state
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [editingWorkflow, setEditingWorkflow] = useState<Workflow | null>(null);
  const [newWorkflowName, setNewWorkflowName] = useState('');
  const [newWorkflowDescription, setNewWorkflowDescription] = useState('');
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [duplicateConfirmId, setDuplicateConfirmId] = useState<string | null>(null);

  // Project registry dialog state
  const [showProjectRegistry, setShowProjectRegistry] = useState(false);

  // Stage form state
  const [newStageName, setNewStageName] = useState('');
  const [newStageInstructions, setNewStageInstructions] = useState('');
  // Per-stage agent assignment state: stage.id -> agent id or empty string
  const [stageAgents, setStageAgents] = useState<Record<string, string>>({});

  // Read-only view of each agent's saved Model Management assignment. The
  // registry is the single source of truth; the editor shows it but never
  // overrides it (no second model selector here).
  const [modelAssignments, setModelAssignments] = useState<ModelAssignment[]>([]);
  const [assignmentsError, setAssignmentsError] = useState<string | null>(null);

  // Execution state, keyed by workflow id
  const [executionStates, setExecutionStates] = useState<Record<string, WorkflowExecution>>({});
  const [startingWorkflows, setStartingWorkflows] = useState<Set<string>>(new Set());
  
  // Monitor dialog state per workflow
  const [monitorWorkflowId, setMonitorWorkflowId] = useState<string | null>(null);
  const [latestExecutions, setLatestExecutions] = useState<Record<string, WorkflowExecution>>({});

  // Deep link from the Backlog task drawer (issue #68): the drawer links to
  // `/workflow?workflowId=…&executionId=…`, so the Monitor opens directly at
  // the execution a task originated from instead of the workflow's latest one.
  const [searchParams, setSearchParams] = useSearchParams();
  const deepLinkWorkflowId = searchParams.get('workflowId');
  const deepLinkExecutionId = searchParams.get('executionId');

  // Pagination + search for the workflow listing. Both initialize from the URL
  // so the selected page and search survive navigation and a browser refresh.
  const [page, setPage] = useState<number>(() => {
    const raw = Number(searchParams.get('page'));
    return Number.isFinite(raw) && raw > 0 ? raw : 1;
  });
  const [search, setSearch] = useState<string>(() => searchParams.get('search') ?? '');
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);

  useEffect(() => {
    if (deepLinkWorkflowId === null || deepLinkExecutionId === null) return;
    setMonitorWorkflowId(deepLinkWorkflowId);
  }, [deepLinkWorkflowId, deepLinkExecutionId]);

  // Keep page/search in the URL (replacing existing params so the deep-link
  // workflowId/executionId are preserved). Drives refresh + back/forward.
  useEffect(() => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (page > 1) next.set('page', String(page));
        else next.delete('page');
        if (search) next.set('search', search);
        else next.delete('search');
        return next;
      },
      { replace: true },
    );
  }, [page, search, setSearchParams]);

  // Workflow stages dispatch primary agents, so subagent-mode entries from the
  // catalog must not appear as assignable options.
  const assignableAgents = agents.filter(
    (agent) => agent.hidden !== true && agent.mode !== 'subagent',
  );

  useEffect(() => {
    void loadWorkflows();
    void loadAgents();
    void loadProjects();
    void loadModelAssignments();
  }, []);

  const loadWorkflows = async (opts?: { page?: number; search?: string }) => {
    const targetPage = opts?.page ?? page;
    const targetSearch = opts?.search ?? search;
    try {
      setLoading(true);
      setError(null);
      const result = await api.workflows.listPaged({
        page: targetPage,
        limit: WORKFLOW_PAGE_SIZE,
        search: targetSearch || undefined,
      });
      setWorkflows(result.items);
      setTotal(result.total);
      setTotalPages(result.totalPages);
      // The server clamps an out-of-range page (e.g. after the last item on the
      // current page is deleted); adopt the clamped page so state and URL stay valid.
      if (result.page !== targetPage) setPage(result.page);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load workflows');
    } finally {
      setLoading(false);
    }
  };

  const goToPage = (target: number) => {
    const clamped = Math.min(Math.max(1, target), Math.max(1, totalPages));
    if (clamped === page) return;
    setPage(clamped);
    void loadWorkflows({ page: clamped });
  };

  const handleSearchChange = (value: string) => {
    setSearch(value);
    setPage(1);
    void loadWorkflows({ page: 1, search: value });
  };

  const loadAgents = async () => {
    try {
      setAgentsLoading(true);
      const result = await api.agents.list();
      if (result && result.length > 0) {
        setAgents(result);
      } else {
        setError('No agents available from backend. Please ensure OpenCode is configured.');
      }
    } catch {
      console.log('Could not load agents from API');
      setAgents([]);
      setError('Could not connect to agent service');
    } finally {
      setAgentsLoading(false);
    }
  };

  const loadModelAssignments = async () => {
    try {
      setAssignmentsError(null);
      const data = await api.models.assignments.list();
      setModelAssignments(data);
    } catch (err) {
      console.error('Could not load model assignments from API:', err);
      setAssignmentsError('Model assignments could not be loaded');
    }
  };

  const loadProjects = async () => {
    try {
      const data = await api.projects.list();
      setProjects(data);
      // Auto-select first project if none selected and projects exist
      if (!selectedProjectId && data.length > 0) {
        setSelectedProjectId(data[0].id);
      }
    } catch (err) {
      console.error('Could not load projects from API:', err);
    }
  };

  // Restore the latest persisted execution for each workflow after a reload.
  useEffect(() => {
    if (workflows.length === 0) return;
    let cancelled = false;

    const restoreLatestExecutions = async () => {
      const results = await Promise.all(
        workflows.map(async (workflow) => {
          try {
            const executions = await api.workflowExecutions.list(workflow.id);
            return [workflow.id, executions[0]] as const;
          } catch {
            return [workflow.id, undefined] as const;
          }
        }),
      );
      if (cancelled) return;

      const latest: Record<string, WorkflowExecution> = {};
      for (const [workflowId, execution] of results) {
        if (!execution) continue;
        latest[workflowId] = execution;
      }
      setExecutionStates((prev) => ({ ...prev, ...latest }));
    };

    void restoreLatestExecutions();
    return () => {
      cancelled = true;
    };
  }, [workflows]);

  // Fetch latest execution when monitor dialog opens
  useEffect(() => {
    if (!monitorWorkflowId) return;
    
    const fetchLatest = async () => {
      try {
        const executions = await api.workflowExecutions.list(monitorWorkflowId);
        const sorted = [...executions].sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
        setLatestExecutions(prev => ({
          ...prev,
          [monitorWorkflowId]: sorted[sorted.length - 1] || null
        }));
      } catch {
        // Ignore errors
      }
    };

    void fetchLatest();
    return () => {
      setMonitorWorkflowId(null);
    };
  }, [monitorWorkflowId]);

  const runningExecutionKey = Object.entries(executionStates)
    .filter(([, execution]) => execution.status === 'running')
    .map(([workflowId, execution]) => `${workflowId}:${execution.id}`)
    .sort()
    .join(',');

  // Poll the real persisted execution detail while any execution is running.
  useEffect(() => {
    if (!runningExecutionKey) return;
    const targets = runningExecutionKey.split(',').map((entry) => {
      const separator = entry.indexOf(':');
      return {
        workflowId: entry.slice(0, separator),
        executionId: entry.slice(separator + 1),
      };
    });
    let cancelled = false;

    const poll = async () => {
      await Promise.all(
        targets.map(async ({ workflowId, executionId }) => {
          try {
            const next = await api.workflowExecutions.get(workflowId, executionId);
            if (cancelled) return;
            setExecutionStates((prev) => ({ ...prev, [workflowId]: next }));
          } catch {
            // Transient read failure: keep the last persisted view and retry.
          }
        }),
      );
    };

    void poll();
    const interval = setInterval(() => void poll(), 1500);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [runningExecutionKey]);

  const handleCreateWorkflow = async () => {
    if (!newWorkflowName.trim()) return;

    // Get the project directory from the selected project
    const selectedProject = projects.find(p => p.id === selectedProjectId);
    const projectDirectory = nonEmpty(selectedProject?.path);

    try {
      setSaving(true);
      await api.workflows.create({
        id: `wf_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
        name: newWorkflowName.trim(),
        description: newWorkflowDescription.trim(),
        projectDirectory,
        stages: [{ 
          id: `stage_${Date.now()}`,
          name: 'Initial Stage',
          instructions: '',
          agentAssignments: [],
          order: 0,
        }],
      });
      setShowCreateForm(false);
      setNewWorkflowName('');
      setNewWorkflowDescription('');
      setSelectedProjectId(null);
      // A freshly created workflow has the newest updatedAt, so it tops page 1;
      // return there so it is immediately accessible (no inconsistent page).
      setPage(1);
      void loadWorkflows({ page: 1 });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create workflow');
    } finally {
      setSaving(false);
    }
  };

  const refreshLatestExecution = async (workflowId: string) => {
    try {
      const executions = await api.workflowExecutions.list(workflowId);
      const latest = executions[0];
      if (latest) {
        setExecutionStates((prev) => ({ ...prev, [workflowId]: latest }));
      }
    } catch {
      // The original request error is already displayed.
    }
  };

  const handleStartExecution = async (workflow: Workflow) => {
    if (startingWorkflows.has(workflow.id) || executionStates[workflow.id]?.status === 'running') {
      alert('This workflow is already running');
      return;
    }

    // Validate agents before asking the server to start.
    for (const stage of workflow.stages) {
      if (!stage.agentAssignments || stage.agentAssignments.length === 0) {
        alert(`Stage "${stage.name}" has no agent assigned`);
        return;
      }
      for (const agentId of stage.agentAssignments) {
        const agent = agents.find(a => a.id === agentId);
        if (!agent) {
          alert(`Invalid agent assigned to stage "${stage.name}": ${agentId}`);
          return;
        }
      }
    }

    try {
      setError(null);
      setStartingWorkflows(prev => new Set(prev).add(workflow.id));

      const execution = await api.workflowExecutions.start(workflow.id);
      setExecutionStates(prev => ({ ...prev, [workflow.id]: execution }));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start workflow execution');
      // A startup failure is persisted as a failed execution; show it if so.
      await refreshLatestExecution(workflow.id);
    } finally {
      setStartingWorkflows(prev => {
        const next = new Set(prev);
        next.delete(workflow.id);
        return next;
      });
    }
  };

  const handleCancelExecution = async (workflow: Workflow) => {
    const execution = executionStates[workflow.id];
    if (execution?.status !== 'running') return;

    try {
      const updated = await api.workflowExecutions.cancel(workflow.id, execution.id);
      setExecutionStates(prev => ({ ...prev, [workflow.id]: updated }));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to cancel workflow execution');
      await refreshLatestExecution(workflow.id);
    }
  };

  const handleEditWorkflow = (workflow: Workflow) => {
    setEditingWorkflow(workflow);
    setSaveError(null);
    // Refresh assignment data so the read-only model metadata reflects the
    // registry as it is right now, not a stale load from page mount.
    void loadModelAssignments();
    // Set default values for creating a new stage
    if (workflow.stages.length > 0) {
      setNewStageName(workflow.stages[0].name || 'Initial Stage');
    } else {
      setNewStageName('');
    }
    setNewStageInstructions(workflow.stages[0]?.instructions ?? '');
    // Initialize per-stage agent assignments
    const agentsMap: Record<string, string> = {};
    workflow.stages.forEach(stage => {
      const agent = stage.agentAssignments?.[0] || '';
      agentsMap[stage.id] = agent;
    });
    setStageAgents(agentsMap);
    
    // Find and select the project associated with this workflow
    const project = projects.find(p => p.path === workflow.projectDirectory);
    setSelectedProjectId(project?.id ?? null);
  };

  const handleSaveWorkflow = async () => {
    if (!editingWorkflow) return;
    
    // Validate all stage names are present and non-empty
    for (const stage of editingWorkflow.stages) {
      if (!stage.name?.trim()) {
        alert('All stage names are required');
        return;
      }
      if (stage.name.trim().length === 0) {
        alert(`Stage "${stage.order + 1}" name cannot be empty`);
        return;
      }
    }

    try {
      setSaving(true);
      setSaveError(null);
      
      const stages = editingWorkflow.stages.map((stage, index) => ({
        ...stage,
        order: index,
      }));

      // Get project directory from selected project
      const selectedProject = projects.find(p => p.id === selectedProjectId);
      const projectDirectory = nonEmpty(selectedProject?.path);

      // Close the dialog only after the backend confirms the update. The
      // response is the persisted workflow, so use it as the new local state
      // instead of the optimistic draft.
      const saved = await api.workflows.update(editingWorkflow.id, {
        name: editingWorkflow.name,
        description: editingWorkflow.description,
        projectDirectory,
        stages,
      });

      setWorkflows(prev => prev.map(w => (w.id === saved.id ? saved : w)));
      setEditingWorkflow(null);
      setSaveError(null);
      setNewStageName('');
      setNewStageInstructions('');
    } catch (err) {
      // Keep the editor open so the user can correct the assignment and show
      // the stage-specific validation message inside the dialog.
      setSaveError(formatSaveError(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteWorkflow = async (id: string) => {
    try {
      await api.workflows.delete(id);
      void loadWorkflows();
      if (deleteConfirmId === id) {
        setDeleteConfirmId(null);
      }
    } catch (err) {
      // Handle specific error types gracefully
      const errorMessage = err instanceof Error ? err.message : 'Failed to delete workflow';
      
      // Check for running execution guard (409 Conflict)
      if (errorMessage.includes('has a running execution') || errorMessage.includes('Conflict')) {
        alert(errorMessage);
      } else {
        alert(errorMessage);
      }
    }
  };

  const handleDuplicateWorkflow = async (workflow: Workflow) => {
    try {
      // Preserve all stage names and configurations when duplicating
      const duplicatedStages = workflow.stages.map((stage, index) => ({
        ...stage,
        id: `stage_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
        name: stage.name || (index === 0 ? 'Initial Stage' : `Stage ${index + 1}`),
        order: index,
      }));
      
      const duplicatedWorkflow = {
        ...workflow,
        id: `workflow_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
        name: `${workflow.name} (Copy)`,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        stages: duplicatedStages,
      };

      await api.workflows.create(duplicatedWorkflow);
      // The duplicate has the newest updatedAt and tops page 1.
      setPage(1);
      void loadWorkflows({ page: 1 });
      setDuplicateConfirmId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to duplicate workflow');
    }
  };

  const handleAddStage = () => {
    if (!editingWorkflow || !newStageName.trim()) return;

    const stages = [...editingWorkflow.stages];
    const maxOrder = Math.max(...stages.map(s => s.order), 0);
    
    // Generate sensible default name based on position
    const stageNum = stages.length + 1;
    const defaultName = stageNum === 1 ? 'Initial Stage' : `Stage ${stageNum}`;
    
    stages.push({
      id: `stage_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
      name: newStageName.trim() || defaultName,
      description: '',
      instructions: newStageInstructions,
      agentAssignments: [], // New stages start with no agent; user selects during edit
      conditions: {},
      order: maxOrder + 1,
    });

    setEditingWorkflow({ ...editingWorkflow, stages });
    setNewStageName('');
    setNewStageInstructions('');
  };

  const handleRemoveStage = (index: number) => {
    if (!editingWorkflow || editingWorkflow.stages.length <= 1) return;

    const stages = editingWorkflow.stages.filter((_, i) => i !== index);
    const reorderedStages = stages.map((s, i) => ({ ...s, order: i }));
    
    setEditingWorkflow({ ...editingWorkflow, stages: reorderedStages });
  };

  const handleUpdateStage = (index: number, field: keyof WorkflowStage, value: string | string[]) => {
    if (!editingWorkflow) return;

    const stages = [...editingWorkflow.stages];
    stages[index] = { ...stages[index], [field]: value };
    const reorderedStages = stages.map((s, i) => ({ ...s, order: i }));
    
    setEditingWorkflow({ ...editingWorkflow, stages: reorderedStages });
  };

  // Handler specifically for editing stage names in the edit modal
  const handleStageNameChange = (index: number, value: string) => {
    if (!editingWorkflow) return;
    handleUpdateStage(index, 'name', value);
  };

  if (loading && workflows.length === 0) {
    return (
      <div className="space-y-6">
        <h1 className="text-3xl font-bold tracking-tight">Workflow Designer</h1>
        <p className="text-muted-foreground">Loading workflows...</p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">Workflow Designer</h1>
          <p className="text-muted-foreground mt-1">Design and manage autonomous agent workflows</p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" asChild>
            <Link to="/overview">
              <ArrowLeft className="mr-2 h-4 w-4" />
              Back to Overview
            </Link>
          </Button>
          <Button onClick={() => setShowCreateForm(true)}>
            <Plus className="mr-2 h-4 w-4" />
            Create Workflow
          </Button>
        </div>
      </div>

      {error && (
        <Card className="border-destructive/50 bg-destructive/10">
          <CardContent className="pt-6">
            <div className="flex items-center gap-2 text-destructive">
              <AlertCircle className="h-5 w-5" />
              <span>{error}</span>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Agents Info */}
      {agentsLoading ? (
        <Badge variant="secondary">Loading agents...</Badge>
      ) : (
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">Available Agents ({agents.length})</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="flex flex-wrap gap-2">
              {agents.map((agent) => (
                <Badge key={agent.id} variant="outline">
                  {agent.name}
                  {agent.description && (
                    <span className="ml-1 text-xs text-muted-foreground">
                      ({agent.description.slice(0, 20)}...)
                    </span>
                  )}
                </Badge>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      {workflows.length === 0 && !showCreateForm ? (
        total === 0 && !search.trim() ? (
          <Card>
            <CardHeader>
              <CardTitle>No Workflows</CardTitle>
              <CardDescription>Create your first workflow to get started</CardDescription>
            </CardHeader>
            <CardContent>
              <div className="rounded-lg border bg-muted/50 p-8 text-center">
                <GitGraph className="mx-auto h-16 w-16 text-muted-foreground mb-4" />
                <h3 className="font-medium text-lg mb-2">Ready to Build Workflows</h3>
                <p className="text-sm text-muted-foreground max-w-md mb-4">
                  Create workflows to orchestrate autonomous agents and define execution sequences.
                </p>
                <Button onClick={() => setShowCreateForm(true)}>
                  <Plus className="mr-2 h-4 w-4" />
                  Create Your First Workflow
                </Button>
              </div>
            </CardContent>
          </Card>
        ) : (
          <Card>
            <CardContent className="pt-6">
              <div className="rounded-lg border bg-muted/50 p-8 text-center">
                <p className="text-sm text-muted-foreground">No workflows match “{search}”.</p>
                <Button variant="outline" className="mt-4" onClick={() => handleSearchChange('')}>
                  Clear search
                </Button>
              </div>
            </CardContent>
          </Card>
        )
      ) : (
        <div className="space-y-3">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <Input
              data-testid="workflow-search"
              aria-label="Search workflows"
              placeholder="Search by name, description, or id…"
              value={search}
              onChange={(event) => handleSearchChange(event.target.value)}
              className="w-full sm:max-w-xs"
            />
            <span className="text-sm text-muted-foreground" data-testid="workflow-total">
              {total} workflow{total === 1 ? '' : 's'}
              {totalPages > 1 ? ` · page ${page} of ${totalPages}` : ''}
            </span>
          </div>
          <div className="space-y-2" data-testid="workflow-list">
          {workflows.map((workflow) => {
            const execState = executionStates[workflow.id];
            const isStarting = startingWorkflows.has(workflow.id);
            const isRunning = execState?.status === 'running';

            return (
              <div
                key={workflow.id}
                data-workflow-id={workflow.id}
                className="rounded-lg border bg-card p-4 flex flex-col gap-3 md:flex-row md:items-center md:gap-4"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-medium truncate" data-testid="workflow-name">{workflow.name}</span>
                    <Badge variant="outline" className="shrink-0">{workflow.stages.length} stages</Badge>
                    {execState && (
                      <Badge
                        variant={
                          execState.status === 'completed'
                            ? 'success'
                            : execState.status === 'failed'
                              ? 'destructive'
                              : execState.status === 'running'
                                ? 'info'
                                : 'secondary'
                        }
                        className="shrink-0"
                        data-testid="workflow-exec-status"
                      >
                        {execState.status}
                      </Badge>
                    )}
                  </div>
                  <p className="text-sm text-muted-foreground truncate" title={workflow.description || undefined}>
                    {workflow.description || 'No description'}
                  </p>
                  <div className="mt-1 flex items-center gap-3 flex-wrap text-xs text-muted-foreground">
                    <span data-testid="workflow-created" data-created-at={workflow.createdAt}>
                      Created {formatCreationDate(workflow.createdAt)}
                    </span>
                    {execState && (
                      <span>
                        {execState.status === 'running'
                          ? `Stage ${Math.min(execState.currentStage + 1, execState.totalStages)} of ${execState.totalStages}`
                          : `${execState.currentStage} of ${execState.totalStages} stages completed`}
                      </span>
                    )}
                  </div>
                </div>
                <div className="flex flex-wrap gap-2 md:justify-end md:shrink-0">
                  <Button
                    variant={isRunning ? "secondary" : "default"}
                    size="sm"
                    onClick={() => { void handleStartExecution(workflow); }}
                    disabled={isRunning || isStarting}
                  >
                    {isStarting ? (
                      <>
                        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                        Starting...
                      </>
                    ) : isRunning ? (
                      <>
                        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                        Running...
                      </>
                    ) : (
                      <>
                        <Play className="mr-2 h-4 w-4" />
                        Run Workflow
                      </>
                    )}
                  </Button>
                  {isRunning && execState?.status === 'running' && (
                    <Button variant="destructive" size="sm" onClick={() => { void handleCancelExecution(workflow); }}>
                      <RotateCcw className="mr-2 h-4 w-4" />
                      Cancel
                    </Button>
                  )}
                  <Button variant="outline" size="sm" onClick={() => handleEditWorkflow(workflow)}>
                    <Edit className="h-4 w-4 mr-1" />
                    Edit
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => setDuplicateConfirmId(workflow.id)}>
                    <Copy className="h-4 w-4 mr-1" />
                    Duplicate
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => setDeleteConfirmId(workflow.id)} className="text-destructive hover:text-destructive">
                    <Trash2 className="h-4 w-4 mr-1" />
                    Delete
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => setMonitorWorkflowId(workflow.id)}>
                    <Eye className="h-4 w-4 mr-1" />
                    Monitor
                  </Button>
                </div>
              </div>
            );
          })}
          </div>

          {totalPages > 1 && (
            <nav
              className="flex items-center justify-center gap-2 flex-wrap"
              aria-label="Workflow pages"
              data-testid="workflow-pagination"
            >
              <Button
                variant="outline"
                size="sm"
                onClick={() => goToPage(page - 1)}
                disabled={page <= 1}
                data-testid="workflow-prev"
              >
                Previous
              </Button>
              {pageControls(page, totalPages).map((control, index) =>
                control === 'gap' ? (
                  <span key={`gap-${index}`} className="px-2 text-sm text-muted-foreground">
                    …
                  </span>
                ) : (
                  <Button
                    key={control}
                    variant={control === page ? 'default' : 'outline'}
                    size="sm"
                    onClick={() => goToPage(control)}
                    aria-current={control === page ? 'page' : undefined}
                    data-testid={`workflow-page-${control}`}
                  >
                    {control}
                  </Button>
                ),
              )}
              <Button
                variant="outline"
                size="sm"
                onClick={() => goToPage(page + 1)}
                disabled={page >= totalPages}
                data-testid="workflow-next"
              >
                Next
              </Button>
            </nav>
          )}
        </div>
      )}

      {/* Create Workflow Modal */}
      {showCreateForm && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <Card className="w-full max-w-2xl max-h-[80vh] overflow-y-auto">
            <CardHeader>
              <CardTitle>Create New Workflow</CardTitle>
              <CardDescription>Define a new workflow with stages and agents</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="workflow-name">Workflow Name</Label>
                <Input
                  id="workflow-name"
                  value={newWorkflowName}
                  onChange={(e) => setNewWorkflowName(e.target.value)}
                  placeholder="Enter workflow name"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="workflow-description">Description</Label>
                <Textarea
                  id="workflow-description"
                  value={newWorkflowDescription}
                  onChange={(e) => setNewWorkflowDescription(e.target.value)}
                  placeholder="Describe what this workflow does..."
                  rows={3}
                />
              </div>
              <div className="space-y-2">
                <Label>Project</Label>
                <Button 
                  variant="outline" 
                  onClick={() => setShowProjectRegistry(true)}
                  className="w-full justify-start"
                >
                  {selectedProjectId ? (
                    <>
                      <GitGraph className="h-4 w-4 mr-2" />
                      {projects.find(p => p.id === selectedProjectId)?.name ?? 'No project selected'}
                    </>
                  ) : (
                    <>
                      <Plus className="h-4 w-4 mr-2" />
                      Select or Register Project
                    </>
                  )}
                </Button>
                <p className="text-xs text-muted-foreground">
                  Optional: Choose a registered project for this workflow&#39;s execution context.
                  If not specified, stages will run in the current working directory.
                </p>
              </div>
              <div className="flex justify-end gap-2 pt-4">
                <Button variant="outline" onClick={() => {
                  setShowCreateForm(false);
                  setNewWorkflowName('');
                  setNewWorkflowDescription('');
                  setSelectedProjectId(null);
                }}>
                  Cancel
                </Button>
                <Button onClick={() => { void handleCreateWorkflow(); }} disabled={saving || !newWorkflowName.trim()}>
                  {saving ? 'Creating...' : 'Create Workflow'}
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
      )}

      {/* Edit Workflow Modal */}
      {editingWorkflow && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4 overflow-y-auto">
          <Card className="w-full max-w-4xl max-h-[90vh]">
            <CardHeader className="flex flex-row items-center justify-between">
              <div>
                <CardTitle>Edit Workflow</CardTitle>
                <CardDescription>{editingWorkflow.name}</CardDescription>
              </div>
              <Button variant="ghost" size="sm" onClick={() => {
                setEditingWorkflow(null);
                setSaveError(null);
                setNewStageName('');
                setNewStageInstructions('');

              }}>
                <X className="h-4 w-4" />
              </Button>
            </CardHeader>
            <CardContent className="space-y-6">
              <div className="space-y-4">
                <div className="grid gap-4 md:grid-cols-2">
                  <div className="space-y-2">
                    <Label htmlFor="edit-name">Workflow Name</Label>
                    <Input
                      id="edit-name"
                      value={editingWorkflow.name}
                      onChange={(e) => setEditingWorkflow({ ...editingWorkflow, name: e.target.value })}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="edit-description">Description</Label>
                    <Textarea
                      id="edit-description"
                      value={editingWorkflow.description}
                      onChange={(e) => setEditingWorkflow({ ...editingWorkflow, description: e.target.value })}
                      rows={2}
                    />
                  </div>
                </div>

                <div className="space-y-4 pt-4 border-t">
                  {/* Project Selection */}
                  <div className="space-y-2">
                    <Label>Project</Label>
                    <Button 
                      variant="outline" 
                      onClick={() => setShowProjectRegistry(true)}
                      className="w-full justify-start"
                    >
                      {selectedProjectId ? (
                        <>
                          <GitGraph className="h-4 w-4 mr-2" />
                          {projects.find(p => p.id === selectedProjectId)?.name ?? 'No project selected'}
                        </>
                      ) : (
                        <>
                          <Plus className="h-4 w-4 mr-2" />
                          Select or Register Project
                        </>
                      )}
                    </Button>
                    <p className="text-xs text-muted-foreground">
                      Optional: Choose a registered project for this workflow&#39;s execution context.
                      If not specified, stages will run in the current working directory.
                    </p>
                  </div>
                  
                  <div className="flex items-center justify-between">
                    <h3 className="text-lg font-semibold">Stages ({editingWorkflow.stages.length})</h3>
                    <Button size="sm" onClick={handleAddStage}>
                      <Plus className="h-4 w-4 mr-1" />
                      Add Stage
                    </Button>
                  </div>

                  {editingWorkflow.stages.map((stage, index) => (
                    <div key={stage.id} className="rounded-lg border p-4 space-y-3 bg-card/50">
                      <div className="flex items-start justify-between">
                        <div className="flex-1 space-y-2">
                          <div className="flex items-center gap-2">
                            <span className="text-sm font-medium text-muted-foreground">Stage {index + 1}</span>
                          </div>
                          
                          {/* Editable stage name input */}
                          <div className="space-y-1">
                            <Label htmlFor={`stage-${index}-name`}>Stage Name</Label>
                            <Input
                              id={`stage-${index}-name`}
                              value={stage.name || ''}
                              onChange={(e) => handleStageNameChange(index, e.target.value)}
                              placeholder="Enter a name for this stage"
                            />
                          </div>
                          
                          <div className="space-y-2">
                            <Label htmlFor={`stage-${index}-instructions`}>Instructions</Label>
                            <Textarea
                              id={`stage-${index}-instructions`}
                              value={stage.instructions ?? ''}
                              onChange={(e) => handleUpdateStage(index, 'instructions', e.target.value)}
                              placeholder="Describe what this stage should do..."
                              rows={2}
                            />
                          </div>

                          <div className="space-y-2">
                            <Label>Agent Assignment</Label>
                            <select
                              className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                              data-testid={`stage-agent-select-${stage.id}`}
                              value={stageAgents[stage.id] || ''}
                              onChange={(e) => {
                                const newAgent = e.target.value;
                                setStageAgents(prev => ({ ...prev, [stage.id]: newAgent }));
                                handleUpdateStage(index, 'agentAssignments', newAgent ? [newAgent] : []);
                              }}
                            >
                              <option value="">No agent assigned</option>
                              {assignableAgents.map((agent) => (
                                <option key={agent.id} value={agent.id}>{agent.name}</option>
                              ))}
                              {/* Keep legacy subagent assignments visible so the user can fix them. */}
                              {stageAgents[stage.id] &&
                                !assignableAgents.some(agent => agent.id === stageAgents[stage.id]) && (
                                  <option value={stageAgents[stage.id]}>
                                    {agents.find(agent => agent.id === stageAgents[stage.id])?.name ?? stageAgents[stage.id]} (not assignable)
                                  </option>
                                )}
                            </select>
                            <p className="text-xs text-muted-foreground">
                              Only primary agents can run workflow stages.
                            </p>
                            {(() => {
                              const selectedAgentId = stageAgents[stage.id] || '';
                              if (!selectedAgentId) return null;
                              const agentName = agents.find(agent => agent.id === selectedAgentId)?.name ?? selectedAgentId;
                              const assignment = modelAssignments.find(item => item.agentId === selectedAgentId);
                              const availability = assignment !== undefined ? assignmentAvailability(assignment) : null;
                              return (
                                <div
                                  data-testid={`stage-model-info-${stage.id}`}
                                  className="rounded-md border bg-muted/40 px-3 py-2 text-xs space-y-1"
                                >
                                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                    <span className="font-medium">{agentName}</span>
                                    {assignment === undefined ? (
                                      <span className="text-muted-foreground">
                                        no agent model assignment — runs on the default orchestrator model
                                      </span>
                                    ) : (
                                      <span className="text-muted-foreground">
                                        provider <span className="font-mono">{assignment.providerName}</span>
                                        {' · '}model{' '}
                                        <span className="font-mono" data-testid={`stage-model-id-${stage.id}`}>
                                          {assignment.providerModelId}
                                        </span>
                                        {assignment.modelDisplayName !== null &&
                                          assignment.modelDisplayName !== assignment.providerModelId && (
                                            <span> ({assignment.modelDisplayName})</span>
                                          )}
                                      </span>
                                    )}
                                  </div>
                                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                    <span className="text-muted-foreground">
                                      Source: {assignment !== undefined ? 'Agent model assignment' : 'default orchestrator config'}
                                    </span>
                                    {availability !== null && (
                                      <span
                                        data-testid={`stage-model-status-${stage.id}`}
                                        className={availability.unavailable ? 'text-destructive' : 'text-muted-foreground'}
                                      >
                                        {availability.label}
                                      </span>
                                    )}
                                  </div>
                                  {assignmentsError !== null && (
                                    <div className="text-destructive" data-testid="stage-model-assignments-error">
                                      {assignmentsError}
                                    </div>
                                  )}
                                </div>
                              );
                            })()}
                          </div>

                          {editingWorkflow.stages.length > 1 && (
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => handleRemoveStage(index)}
                              className="text-destructive hover:text-destructive"
                            >
                              <Trash2 className="h-4 w-4 mr-1" />
                              Remove Stage
                            </Button>
                          )}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {saveError && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-md border border-destructive/50 bg-destructive/10 p-3 text-sm text-destructive"
                >
                  <AlertCircle className="mt-0.5 h-4 w-4 flex-none" />
                  <span>{saveError}</span>
                </div>
              )}

              <div className="flex justify-end gap-2 pt-4 border-t">
                <Button variant="outline" onClick={() => {
                  setEditingWorkflow(null);
                  setSaveError(null);
                  setNewStageName('');
                  setNewStageInstructions('');
  
                  setSelectedProjectId(null);
                }}>
                  Cancel
                </Button>
                <Button onClick={() => { void handleSaveWorkflow(); }} disabled={saving}>
                  <Save className="mr-2 h-4 w-4" />
                  {saving ? 'Saving...' : 'Save Changes'}
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {deleteConfirmId && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <Card className="w-full max-w-md">
            <CardHeader>
              <CardTitle>Delete Workflow</CardTitle>
              <CardDescription>Are you sure you want to delete this workflow?</CardDescription>
            </CardHeader>
            <CardContent>
              <p className="text-sm text-muted-foreground mb-4">
                This action cannot be undone. All stages and their configurations will be permanently deleted.
              </p>
              <div className="flex justify-end gap-2">
                <Button variant="outline" onClick={() => setDeleteConfirmId(null)}>
                  Cancel
                </Button>
                <Button variant="destructive" onClick={() => { void handleDeleteWorkflow(deleteConfirmId); }}>
                  Delete Workflow
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
      )}

      {/* Monitor Dialog */}
      {monitorWorkflowId && (
        <WorkflowMonitorDialog
          open={true}
          onOpenChange={(open) => {
            if (open) return;
            setMonitorWorkflowId(null);
            // Consume the deep-link parameters: leaving them in the URL would
            // make a later Monitor click reuse the stale deep-linked execution
            // instead of the workflow's latest one.
            if (deepLinkWorkflowId !== null || deepLinkExecutionId !== null) {
              const remaining = new URLSearchParams(searchParams);
              remaining.delete('workflowId');
              remaining.delete('executionId');
              setSearchParams(remaining, { replace: true });
            }
          }}
          executionId={deepLinkExecutionId ?? latestExecutions[monitorWorkflowId]?.id ?? null}
          workflowId={monitorWorkflowId}
        />
      )}

       {/* Duplicate Confirmation Modal */}
      {duplicateConfirmId && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <Card className="w-full max-w-md">
            <CardHeader>
              <CardTitle>Duplicate Workflow</CardTitle>
              <CardDescription>Create a copy of this workflow</CardDescription>
            </CardHeader>
            <CardContent>
              <p className="text-sm text-muted-foreground mb-4">
                The duplicate will have &quot;(Copy)&quot; appended to the name and can be edited independently.
              </p>
              <div className="flex justify-end gap-2">
                <Button variant="outline" onClick={() => setDuplicateConfirmId(null)}>
                  Cancel
                </Button>
                <Button onClick={() => { void handleDuplicateWorkflow({ id: duplicateConfirmId, name: '' } as Workflow); }}>
                  Duplicate Workflow
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
      )}

      {/* Project Registry Dialog */}
      <ProjectRegistryDialog
        open={showProjectRegistry}
        onOpenChange={setShowProjectRegistry}
        selectedProjectId={selectedProjectId}
        onSelectProject={setSelectedProjectId}
        onProjectCreated={(project) =>
          setProjects((current) => [
            ...current.filter((candidate) => candidate.id !== project.id),
            project,
          ])
        }
      />
    </div>
  );
}