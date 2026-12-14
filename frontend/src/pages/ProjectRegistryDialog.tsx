import { useState, useEffect } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter, DialogTrigger } from '../components/ui/dialog';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Label } from '../components/ui/label';
import { Card, CardContent } from '../components/ui/card';
import { AlertCircle, Loader2, Plus, Edit, Trash2, FolderOpen } from 'lucide-react';
import type { Project } from '../api/types';
import { api, ApiError } from '../api/client';

interface ProjectRegistryDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  selectedProjectId?: string | null;
  onSelectProject: (projectId: string | null) => void;
  onProjectCreated?: (project: Project) => void;
}

export function ProjectRegistryDialog({
  open,
  onOpenChange,
  selectedProjectId,
  onSelectProject,
  onProjectCreated,
}: ProjectRegistryDialogProps) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  
  // Registration form state
  const [showRegistration, setShowRegistration] = useState(false);
  const [projectName, setProjectName] = useState('');
  const [projectPath, setProjectPath] = useState('');
  const [registering, setRegistering] = useState(false);
  const [selectingDirectory, setSelectingDirectory] = useState(false);
  const [registrationError, setRegistrationError] = useState<string | null>(null);
  
  // Edit form state
  const [editingProject, setEditingProject] = useState<Project | null>(null);
  const [editName, setEditName] = useState('');
  const [editPath, setEditPath] = useState('');
  const [updating, setUpdating] = useState(false);
  const [updateError, setUpdateError] = useState<string | null>(null);
  
  // Delete confirmation
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      void loadProjects();
    }
  }, [open]);

  const loadProjects = async () => {
    try {
      setLoading(true);
      setError(null);
      const data = await api.projects.list();
      setProjects(data);
    } catch (err) {
      console.error('Failed to load projects:', err);
      setError(err instanceof Error ? err.message : 'Failed to load projects');
    } finally {
      setLoading(false);
    }
  };

  const handleBrowseDirectory = async () => {
    if (selectingDirectory) return;

    try {
      setSelectingDirectory(true);
      setRegistrationError(null);

      const selection = await api.projects.selectDirectory();
      if (!selection.cancelled && selection.path) {
        setProjectPath(selection.path);
      }
    } catch (err) {
      setRegistrationError(
        err instanceof Error ? err.message : 'Could not open the folder picker. Please try again.'
      );
    } finally {
      setSelectingDirectory(false);
    }
  };

  const handleRegisterProject = async () => {
    if (!projectName.trim() || !projectPath.trim()) {
      setRegistrationError('Project name and path are required');
      return;
    }

    try {
      setRegistering(true);
      setRegistrationError(null);
      
      const created = await api.projects.create({
        name: projectName.trim(),
        path: projectPath.trim(),
      });
      
      // Refresh project list
      await loadProjects();
      onProjectCreated?.(created);
      
      // Select the newly registered project
      onSelectProject(created.id);
      
      // Reset form
      setProjectName('');
      setProjectPath('');
      setShowRegistration(false);
    } catch (err) {
      let message = 'Failed to register project';
      if (err instanceof ApiError) {
        if (err.statusCode === 400) {
          message = err.message || 'Invalid project path or name';
        } else if (err.statusCode === 403) {
          message = 'Invalid path - potential security issue detected';
        } else if (err.statusCode === 409) {
          message = 'A project with this path already exists';
        }
      }
      setRegistrationError(message);
    } finally {
      setRegistering(false);
    }
  };

  const handleUpdateProject = async () => {
    if (!editingProject) return;
    
    try {
      setUpdating(true);
      setUpdateError(null);
      
      const data = await api.projects.update(editingProject.id, {
        name: editName.trim() || editingProject.name,
        path: editPath.trim() || editingProject.path,
      });
      
      // Update local state
      setProjects(projects.map(p => 
        p.id === editingProject.id ? data : p
      ));
      
      // Close edit dialog and refresh list
      setEditingProject(null);
      setEditName('');
      setEditPath('');
      await loadProjects();
    } catch (err) {
      let message = 'Failed to update project';
      if (err instanceof ApiError) {
        if (err.statusCode === 400) {
          message = err.message || 'Invalid project path or name';
        } else if (err.statusCode === 403) {
          message = 'Invalid path - potential security issue detected';
        } else if (err.statusCode === 409) {
          message = 'A project with this path already exists';
        }
      }
      setUpdateError(message);
    } finally {
      setUpdating(false);
    }
  };

  const handleDeleteProject = async () => {
    if (!deleteConfirmId) return;
    
    try {
      await api.projects.delete(deleteConfirmId);
      
      // Refresh project list
      await loadProjects();
      
      // Clear deletion confirmation
      setDeleteConfirmId(null);
    } catch (err) {
      let message = 'Failed to delete project';
      if (err instanceof ApiError && err.statusCode === 409) {
        message = 'Cannot delete - project is referenced by existing workflows';
      }
      alert(message);
    }
  };

  const selectedProject = projects.find(p => p.id === selectedProjectId);

  return (
    <>
      {/* Main Project Registry Dialog */}
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogTrigger asChild>
          <button type="button" className="hidden" aria-hidden />
        </DialogTrigger>
        <DialogContent className="max-w-3xl max-h-[80vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Project Registry</DialogTitle>
            <DialogDescription>
              Select a registered project for workflow execution. Projects are validated directories on the server.
            </DialogDescription>
          </DialogHeader>

          {/* Error display */}
          {error && (
            <Card className="border-destructive/50 bg-destructive/10 mb-4">
              <CardContent className="pt-6">
                <div className="flex items-center gap-2 text-destructive">
                  <AlertCircle className="h-5 w-5" />
                  <span>{error}</span>
                </div>
              </CardContent>
            </Card>
          )}

          {/* Registration button */}
          <div className="flex justify-end mb-4">
            <Button 
              size="sm" 
              onClick={() => setShowRegistration(true)}
              variant="outline"
            >
              <Plus className="h-4 w-4 mr-2" />
              Register New Project
            </Button>
          </div>

          {/* Project list */}
          <div className="space-y-2 mb-6">
            {loading ? (
              <div className="flex items-center justify-center py-8">
                <Loader2 className="h-8 w-8 animate-spin mr-2" />
                <span>Loading projects...</span>
              </div>
            ) : projects.length === 0 ? (
              <Card className="border-muted/50 bg-muted/30 text-center p-6">
                <CardContent className="pt-6">
                  <p className="text-sm text-muted-foreground">
                    No registered projects yet. Click &quot;Register New Project&quot; to add one.
                  </p>
                </CardContent>
              </Card>
            ) : (
              <div className="space-y-2">
                {projects.map((project) => (
                  <div 
                    key={project.id}
                    className={`p-3 rounded-lg border cursor-pointer transition-colors ${
                      selectedProjectId === project.id 
                        ? 'border-primary bg-primary/10' 
                        : 'border-input hover:bg-muted/50'
                    }`}
                    onClick={() => onSelectProject(project.id)}
                  >
                    <div className="flex items-start justify-between">
                      <div className="flex-1">
                        <div className="font-medium">{project.name}</div>
                        <div className="text-sm text-muted-foreground truncate" title={project.path}>
                          {project.path}
                        </div>
                        {project.isDefault && (
                          <span className="ml-2 text-xs px-2 py-0.5 rounded-full bg-primary/20 text-primary">
                            Default
                          </span>
                        )}
                      </div>
                      <div className="flex gap-1 ml-4">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={(e) => {
                            e.stopPropagation();
                            setEditingProject(project);
                            setEditName(project.name);
                            setEditPath(project.path);
                          }}
                        >
                          <Edit className="h-4 w-4" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={(e) => {
                            e.stopPropagation();
                            setDeleteConfirmId(project.id);
                          }}
                        >
                          <Trash2 className="h-4 w-4 text-destructive" />
                        </Button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Project selection footer */}
          <DialogFooter>
            <Button 
              variant="outline" 
              onClick={() => setShowRegistration(true)}
              disabled={loading}
            >
              <Plus className="h-4 w-4 mr-2" />
              Register New Project
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Registration Dialog - OUTSIDE main dialog to avoid nesting */}
      <Dialog open={showRegistration} onOpenChange={(open) => {
        setShowRegistration(open);
        if (!open) {
          setProjectName('');
          setProjectPath('');
          setRegistrationError(null);
        }
      }}>
        <DialogTrigger asChild>
          <button type="button" className="hidden" aria-hidden />
        </DialogTrigger>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Register New Project</DialogTitle>
            <DialogDescription>
              Choose the project directory with the native folder picker. The path will be validated on the server.
            </DialogDescription>
          </DialogHeader>
          
          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <Label htmlFor="project-name">Project Name</Label>
              <Input
                id="project-name"
                value={projectName}
                onChange={(e) => setProjectName(e.target.value)}
                placeholder="My Project"
                disabled={registering}
              />
            </div>
            
            <div className="space-y-2">
              <Label htmlFor="project-path">Project Directory</Label>
              <div className="flex flex-col gap-2 sm:flex-row">
                <Input
                  id="project-path"
                  data-testid="project-path-input"
                  value={projectPath}
                  readOnly
                  placeholder="No directory selected"
                  disabled={registering || selectingDirectory}
                  className="flex-1 font-mono text-sm"
                  aria-describedby="project-path-help"
                />
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => { void handleBrowseDirectory(); }}
                  disabled={registering || selectingDirectory}
                  data-testid="browse-directory-button"
                >
                  {selectingDirectory ? (
                    <>
                      <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                      Opening...
                    </>
                  ) : (
                    <>
                      <FolderOpen className="h-4 w-4 mr-2" />
                      Browse...
                    </>
                  )}
                </Button>
              </div>
              <p id="project-path-help" className="text-xs text-muted-foreground">
                {projectPath
                  ? 'The selected directory will be validated on the server.'
                  : 'Choose a folder using the native folder picker.'}
              </p>
            </div>

            {registrationError && (
              <div
                data-testid="registration-error"
                className="p-3 bg-destructive/10 border border-destructive rounded-md"
              >
                <div className="text-sm text-destructive font-medium">{registrationError}</div>
              </div>
            )}
          </div>

          <DialogFooter>
            <Button 
              variant="outline" 
              onClick={() => setShowRegistration(false)}
              disabled={registering || selectingDirectory}
            >
              Cancel
            </Button>
            <Button 
              onClick={() => { void handleRegisterProject(); }}
              disabled={
                registering ||
                selectingDirectory ||
                !projectName.trim() ||
                !projectPath.trim()
              }
            >
              {registering ? (
                <>
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                  Registering...
                </>
              ) : (
                'Register Project'
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Edit Dialog - OUTSIDE main dialog to avoid nesting */}
      {editingProject && (
        <Dialog open={!!editingProject} onOpenChange={(open) => {
          if (!open) setEditingProject(null);
        }}>
          <DialogTrigger asChild>
            <button type="button" className="hidden" aria-hidden />
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Edit Project</DialogTitle>
              <DialogDescription>
                Update the project name or directory path.
              </DialogDescription>
            </DialogHeader>
            
            <div className="space-y-4 py-4">
              <div className="space-y-2">
                <Label htmlFor="edit-name">Project Name</Label>
                <Input
                  id="edit-name"
                  value={editName}
                  onChange={(e) => setEditName(e.target.value)}
                  disabled={updating}
                />
              </div>
              
              <div className="space-y-2">
                <Label htmlFor="edit-path">Project Directory Path</Label>
                <Input
                  id="edit-path"
                  value={editPath}
                  onChange={(e) => setEditPath(e.target.value)}
                  disabled={updating}
                />
                <p className="text-xs text-muted-foreground">
                  Only change this if you know the correct server path.
                </p>
              </div>

              {updateError && (
                <div className="p-3 bg-destructive/10 border border-destructive rounded-md">
                  <div className="text-sm text-destructive font-medium">{updateError}</div>
                </div>
              )}
            </div>

            <DialogFooter>
              <Button 
                variant="outline" 
                onClick={() => setEditingProject(null)}
                disabled={updating}
              >
                Cancel
              </Button>
              <Button 
                onClick={() => { void handleUpdateProject(); }}
                disabled={updating}
              >
                {updating ? (
                  <>
                    <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                    Updating...
                  </>
                ) : (
                  'Save Changes'
                )}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}

      {/* Delete Confirmation Dialog - OUTSIDE main dialog to avoid nesting */}
      {deleteConfirmId && (
        <Dialog open={!!deleteConfirmId} onOpenChange={(open) => {
          if (!open) setDeleteConfirmId(null);
        }}>
          <DialogTrigger asChild>
            <button type="button" className="hidden" aria-hidden />
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Delete Project</DialogTitle>
              <DialogDescription>
                Are you sure you want to delete this project?
              </DialogDescription>
            </DialogHeader>
            
            {selectedProject && (
              <div className="py-4">
                <p className="text-sm text-muted-foreground">
                  <strong>{selectedProject.name}</strong> ({selectedProject.path})
                </p>
              </div>
            )}

            <DialogFooter>
              <Button 
                variant="outline" 
                onClick={() => setDeleteConfirmId(null)}
              >
                Cancel
              </Button>
              <Button 
                variant="destructive" 
                onClick={() => { void handleDeleteProject(); }}
              >
                <Trash2 className="h-4 w-4 mr-2" />
                Delete Project
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
