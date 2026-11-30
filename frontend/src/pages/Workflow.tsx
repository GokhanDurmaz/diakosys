import { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Label } from '../components/ui/label';
import { Textarea } from '../components/ui/textarea';
import { Badge } from '../components/ui/badge';
import { Plus, Trash2, Edit, Save, X, ArrowLeft, GitGraph, Copy, AlertCircle } from 'lucide-react';
import { api } from '../api/client';
import type { Workflow, WorkflowStage } from '../api/types';

export function WorkflowPage() {
  const [workflows, setWorkflows] = useState<Workflow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // New workflow form state
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [editingWorkflow, setEditingWorkflow] = useState<Workflow | null>(null);
  const [newWorkflowName, setNewWorkflowName] = useState('');
  const [newWorkflowDescription, setNewWorkflowDescription] = useState('');
  const [agents, setAgents] = useState<any[]>([]);
  const [saving, setSaving] = useState(false);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [duplicateConfirmId, setDuplicateConfirmId] = useState<string | null>(null);

  // Stage form state
  const [newStageName, setNewStageName] = useState('');
  const [newStageInstructions, setNewStageInstructions] = useState('');
  const [selectedAgentForStage, setSelectedAgentForStage] = useState<string>('');

  // Fetch workflows on mount
  useEffect(() => {
    loadWorkflows();
    loadAgents();
  }, []);

  const loadWorkflows = async () => {
    try {
      setLoading(true);
      setError(null);
      const data = await api.workflows.list();
      setWorkflows(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load workflows');
    } finally {
      setLoading(false);
    }
  };

  const loadAgents = async () => {
    try {
      // Try to get agents from backend if available
      const response = await fetch('/api/agents');
      if (response.ok) {
        const data = await response.json();
        setAgents(data || []);
      } else {
        // If no agent API exists, provide a fallback list
        setAgents([
          { id: 'agent-1', name: 'Code Review Agent', description: 'Reviews and validates code changes' },
          { id: 'agent-2', name: 'Test Runner Agent', description: 'Executes automated test suites' },
          { id: 'agent-3', name: 'Build Agent', description: 'Handles build and deployment tasks' },
        ]);
      }
    } catch (err) {
      console.log('Could not load agents, using defaults');
      setAgents([
        { id: 'agent-1', name: 'Code Review Agent', description: 'Reviews and validates code changes' },
        { id: 'agent-2', name: 'Test Runner Agent', description: 'Executes automated test suites' },
        { id: 'agent-3', name: 'Build Agent', description: 'Handles build and deployment tasks' },
      ]);
    }
  };

  const handleCreateWorkflow = async () => {
    if (!newWorkflowName.trim()) return;

    try {
      setSaving(true);
      await api.workflows.create({
        name: newWorkflowName.trim(),
        description: newWorkflowDescription.trim(),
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
      loadWorkflows();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create workflow');
    } finally {
      setSaving(false);
    }
  };

  const handleEditWorkflow = (workflow: Workflow) => {
    setEditingWorkflow(workflow);
    setNewStageName(workflow.stages[0]?.name || '');
    setNewStageInstructions(workflow.stages[0]?.instructions || '');
    setSelectedAgentForStage(workflow.stages[0]?.agentAssignments?.[0] || '');
  };

  const handleSaveWorkflow = async () => {
    if (!editingWorkflow) return;

    // Validate stages
    if (!newStageName.trim()) {
      alert('Stage name is required');
      return;
    }

    try {
      setSaving(true);

      // Reorder stages
      const stages = editingWorkflow.stages.map((stage, index) => ({
        ...stage,
        order: index,
      }));

      await api.workflows.update(editingWorkflow.id, {
        name: editingWorkflow.name,
        description: editingWorkflow.description,
        stages,
      });

      loadWorkflows();
      // Reset form
      setEditingWorkflow(null);
      setNewStageName('');
      setNewStageInstructions('');
      setSelectedAgentForStage('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update workflow');
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteWorkflow = async (id: string) => {
    try {
      await api.workflows.delete(id);
      loadWorkflows();
      if (deleteConfirmId === id) {
        setDeleteConfirmId(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete workflow');
    }
  };

  const handleDuplicateWorkflow = async (workflow: Workflow) => {
    try {
      // Create a copy with new ID and updated timestamps
      const duplicatedWorkflow = {
        ...workflow,
        id: `workflow_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
        name: `${workflow.name} (Copy)`,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };

      await api.workflows.create(duplicatedWorkflow);
      loadWorkflows();
      setDuplicateConfirmId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to duplicate workflow');
    }
  };

  const handleAddStage = () => {
    if (!editingWorkflow || !newStageName.trim()) return;

    const stages = [...editingWorkflow.stages];

    // Find the highest order index
    const maxOrder = Math.max(...stages.map(s => s.order), 0);

    stages.push({
      id: `stage_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
      name: newStageName.trim(),
      description: '',
      instructions: newStageInstructions,
      agentAssignments: selectedAgentForStage ? [selectedAgentForStage] : [],
      conditions: {},
      order: maxOrder + 1,
    });

    setEditingWorkflow({ ...editingWorkflow, stages });
    setNewStageName('');
    setNewStageInstructions('');
    setSelectedAgentForStage('');
  };

  const handleRemoveStage = (index: number) => {
    if (!editingWorkflow || editingWorkflow.stages.length <= 1) return;

    const stages = editingWorkflow.stages.filter((_, i) => i !== index);
    // Reorder remaining stages
    const reorderedStages = stages.map((s, i) => ({ ...s, order: i }));

    setEditingWorkflow({ ...editingWorkflow, stages: reorderedStages });
  };

  const handleUpdateStage = (index: number, field: keyof WorkflowStage, value: string | any[]) => {
    if (!editingWorkflow) return;

    const stages = [...editingWorkflow.stages];
    stages[index] = { ...stages[index], [field]: value };

    // Reorder stages
    const reorderedStages = stages.map((s, i) => ({ ...s, order: i }));

    setEditingWorkflow({ ...editingWorkflow, stages: reorderedStages });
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

      {workflows.length === 0 && !showCreateForm ? (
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
        <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          {workflows.map((workflow) => (
            <Card key={workflow.id}>
              <CardHeader>
                <div className="flex items-start justify-between">
                  <div>
                    <CardTitle className="text-lg">{workflow.name}</CardTitle>
                    <CardDescription className="line-clamp-2">{workflow.description || 'No description'}</CardDescription>
                  </div>
                  <Badge variant="outline">{workflow.stages.length} stages</Badge>
                </div>
              </CardHeader>
              <CardContent>
                <div className="space-y-3">
                  <div className="flex flex-wrap gap-1">
                    {workflow.stages.slice(0, 3).map((stage, index) => (
                      <Badge key={index} variant="secondary" className="text-xs">
                        {stage.name}
                      </Badge>
                    ))}
                    {workflow.stages.length > 3 && (
                      <Badge variant="outline" className="text-xs">
                        +{workflow.stages.length - 3} more
                      </Badge>
                    )}
                  </div>

                  <div className="flex gap-2 pt-2">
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
                  </div>
                </div>
              </CardContent>
            </Card>
          ))}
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
              <div className="flex justify-end gap-2 pt-4">
                <Button variant="outline" onClick={() => {
                  setShowCreateForm(false);
                  setNewWorkflowName('');
                  setNewWorkflowDescription('');
                }}>
                  Cancel
                </Button>
                <Button onClick={handleCreateWorkflow} disabled={saving || !newWorkflowName.trim()}>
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
                setNewStageName('');
                setNewStageInstructions('');
                setSelectedAgentForStage('');
              }}>
                <X className="h-4 w-4" />
              </Button>
            </CardHeader>
            <CardContent className="space-y-6">
              {/* Basic Info */}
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

                {/* Stages List */}
                <div className="space-y-4 pt-4 border-t">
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
                            <Badge variant="outline" className="text-xs">{stage.name}</Badge>
                          </div>

                          <div className="space-y-2">
                            <Label htmlFor={`stage-${index}-instructions`}>Instructions</Label>
                            <Textarea
                              id={`stage-${index}-instructions`}
                              value={stage.instructions || ''}
                              onChange={(e) => handleUpdateStage(index, 'instructions', e.target.value)}
                              placeholder="Describe what this stage should do..."
                              rows={2}
                            />
                          </div>

                          <div className="space-y-2">
                            <Label>Agent Assignment</Label>
                            <select
                              className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                              value={selectedAgentForStage}
                              onChange={(e) => setSelectedAgentForStage(e.target.value)}
                            >
                              <option value="">No agent assigned</option>
                              {agents.map((agent) => (
                                <option key={agent.id} value={agent.id}>{agent.name}</option>
                              ))}
                            </select>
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

              <div className="flex justify-end gap-2 pt-4 border-t">
                <Button variant="outline" onClick={() => {
                  setEditingWorkflow(null);
                  setNewStageName('');
                  setNewStageInstructions('');
                  setSelectedAgentForStage('');
                }}>
                  Cancel
                </Button>
                <Button onClick={handleSaveWorkflow} disabled={saving}>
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
                <Button variant="destructive" onClick={() => handleDeleteWorkflow(deleteConfirmId)}>
                  Delete Workflow
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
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
                The duplicate will have "(Copy)" appended to the name and can be edited independently.
              </p>
              <div className="flex justify-end gap-2">
                <Button variant="outline" onClick={() => setDuplicateConfirmId(null)}>
                  Cancel
                </Button>
                <Button onClick={() => handleDuplicateWorkflow({ id: duplicateConfirmId, name: '' } as Workflow)}>
                  Duplicate Workflow
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
      )}
    </div>
  );
}
