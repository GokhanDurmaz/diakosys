/**
 * Settings → Projects.
 *
 * The real project registry backed by the `projects` table: register a
 * validated directory (picked with the native folder picker), edit name or
 * directory, delete (the server refuses while a workflow references the
 * directory), and choose which project is the default.
 *
 * Scope is stated honestly: the registry is global to this Diakosys instance
 * and there are no per-project configuration overrides. Workflows store the
 * project directory they execute in (`projectDirectory`), so the selected
 * project is the working directory for that workflow's execution; the default
 * project is the one `/api/projects` lists first and the Workflow page
 * pre-selects when no project is chosen.
 *
 * The form has an explicit Save/Cancel flow and reports unsaved input to the
 * Settings layout so navigating away asks first.
 */

import { useCallback, useEffect, useState } from 'react';
import { Edit, FolderOpen, Loader2, Plus, Star, Trash2 } from 'lucide-react';
import { api, ApiError } from '../../api/client';
import type { Project } from '../../api/types';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../../components/ui/card';
import {
  SettingsConfirmStrip,
  SettingsEmptyState,
  SettingsErrorBanner,
  SettingsField,
  SettingsLoading,
  SettingsNotice,
  SettingsScopeNotes,
  SettingsSectionHeader,
} from '../../components/settings/settings-ui';
import { SETTINGS_SECTIONS, useUnsavedChanges } from './SettingsLayout';

interface ProjectFormState {
  mode: 'create' | 'edit';
  id: string | null;
  name: string;
  path: string;
}

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiError && err.message.trim() !== '') return err.message;
  if (err instanceof Error && err.message.trim() !== '') return err.message;
  return fallback;
}

export function ProjectsSection() {
  const { setDirty } = useUnsavedChanges();
  // The section header states the navigation label once, from the shared
  // section registry, so header and nav can never drift apart.
  const section = SETTINGS_SECTIONS.find((entry) => entry.id === 'projects');
  const [projects, setProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState(true);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [listError, setListError] = useState<string | null>(null);

  const [form, setForm] = useState<ProjectFormState | null>(null);
  const [originalForm, setOriginalForm] = useState<{ name: string; path: string } | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [picking, setPicking] = useState(false);

  const [busyActionId, setBusyActionId] = useState<string | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setProjects(await api.projects.list());
      setListError(null);
      return true;
    } catch (err) {
      setListError(errorMessage(err, 'The project registry could not be loaded'));
      return false;
    } finally {
      setLoading(false);
      setHasLoaded(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const formDirty =
    form !== null &&
    originalForm !== null &&
    (form.name !== originalForm.name || form.path !== originalForm.path);

  // Report unsaved form input to the Settings layout (indicator + nav guard).
  useEffect(() => {
    setDirty(formDirty);
  }, [formDirty, setDirty]);
  useEffect(() => () => setDirty(false), [setDirty]);

  // Browser-level guard: reload/close with typed project input asks first.
  useEffect(() => {
    if (!formDirty) return;
    const handler = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [formDirty]);

  const initialLoading = loading && !hasLoaded;

  const openCreateForm = () => {
    const empty = { name: '', path: '' };
    setForm({ mode: 'create', id: null, ...empty });
    setOriginalForm(empty);
    setFormError(null);
    setActionError(null);
    setDeleteConfirmId(null);
    setNotice(null);
  };

  const openEditForm = (project: Project) => {
    const current = { name: project.name, path: project.path };
    setForm({ mode: 'edit', id: project.id, ...current });
    setOriginalForm(current);
    setFormError(null);
    setActionError(null);
    setDeleteConfirmId(null);
    setNotice(null);
  };

  const closeForm = () => {
    setForm(null);
    setOriginalForm(null);
    setFormError(null);
    setDirty(false);
  };

  const browseDirectory = async () => {
    if (form === null || picking) return;
    setPicking(true);
    setFormError(null);
    try {
      const selection = await api.projects.selectDirectory();
      if (!selection.cancelled && selection.path !== undefined) {
        setForm((current) => (current === null ? current : { ...current, path: selection.path ?? '' }));
      }
    } catch (err) {
      setFormError(errorMessage(err, 'Could not open the folder picker. Please try again.'));
    } finally {
      setPicking(false);
    }
  };

  const saveForm = async () => {
    if (form === null || saving) return;
    const name = form.name.trim();
    const path = form.path.trim();
    if (name === '' && path === '') {
      setFormError('Project name and directory are required.');
      return;
    }
    if (name === '') {
      setFormError('Project name is required.');
      return;
    }
    if (path === '') {
      setFormError('Choose a project directory with the folder picker.');
      return;
    }

    setSaving(true);
    setFormError(null);
    setActionError(null);
    setNotice(null);
    try {
      if (form.mode === 'create') {
        const created = await api.projects.create({ name, path });
        setNotice(`“${created.name}” was registered.`);
      } else if (form.id !== null) {
        const updated = await api.projects.update(form.id, { name, path });
        setNotice(`“${updated.name}” was updated.`);
      }
      closeForm();
      await load();
    } catch (err) {
      const message = errorMessage(
        err,
        form.mode === 'create' ? 'The project could not be registered' : 'The project could not be updated',
      );
      // Keep the form open so the input survives and can be corrected.
      setFormError(message);
    } finally {
      setSaving(false);
    }
  };

  const makeDefault = async (project: Project) => {
    if (busyActionId !== null) return;
    setBusyActionId(project.id);
    setActionError(null);
    setNotice(null);
    try {
      await api.projects.setDefault(project.id);
      setNotice(`“${project.name}” is now the default project.`);
      await load();
    } catch (err) {
      setActionError(errorMessage(err, 'The default project could not be changed'));
    } finally {
      setBusyActionId(null);
    }
  };

  const deleteProject = async (project: Project) => {
    if (busyActionId !== null) return;
    setBusyActionId(project.id);
    setActionError(null);
    setNotice(null);
    try {
      await api.projects.delete(project.id);
      setDeleteConfirmId(null);
      setNotice(`“${project.name}” was deleted.`);
      await load();
    } catch (err) {
      setDeleteConfirmId(null);
      const message = errorMessage(err, 'The project could not be deleted');
      setActionError(
        err instanceof ApiError && err.statusCode === 409
          ? `${message}. Remove or update the referencing workflows first.`
          : message,
      );
    } finally {
      setBusyActionId(null);
    }
  };

  return (
    <div className="space-y-6" data-testid="settings-projects">
      {section !== undefined && (
        <SettingsSectionHeader
          icon={section.icon}
          title={section.label}
          description={section.description}
        />
      )}
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <CardTitle className="flex items-center gap-2">
                <FolderOpen className="h-5 w-5" />
                Registered projects
              </CardTitle>
              <CardDescription>
                Project directories available to workflows on this Diakosys instance
              </CardDescription>
            </div>
            <Button
              size="sm"
              onClick={openCreateForm}
              disabled={form?.mode === 'create' || saving}
              data-testid="project-add-btn"
            >
              <Plus className="mr-2 h-4 w-4" />
              Register project
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <SettingsScopeNotes
            testid="settings-projects-scope"
            notes={[
              {
                label: 'Scope',
                content:
                  'This registry is global to the local Diakosys instance and stored in its SQLite database. Settings are not stored per project — there are no per-project overrides.',
              },
              {
                label: 'Impact',
                content:
                  'A workflow runs in the project directory it has selected (falling back to the server process directory when none is set). The default project is listed first and pre-selected in the Workflow page for new selections.',
              },
            ]}
          />

          {form !== null && (
            <section
              className="space-y-4 rounded-lg border p-4"
              aria-label={form.mode === 'create' ? 'Register a project' : 'Edit project'}
              data-testid="project-form"
            >
              <div>
                <h3 className="text-sm font-semibold">
                  {form.mode === 'create' ? 'Register a project' : 'Edit project'}
                </h3>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  The directory is validated on the server before it is stored. Choose it with the
                  native folder picker.
                </p>
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <SettingsField
                  label="Project name"
                  testid="project-name-input"
                  value={form.name}
                  onChange={(value) => {
                    setForm((current) => (current === null ? current : { ...current, name: value }));
                    setFormError(null);
                  }}
                  placeholder="My Project"
                  disabled={saving}
                />
                <SettingsField
                  label="Project directory"
                  testid="project-path-input"
                  value={form.path}
                  placeholder="No directory selected"
                  readOnly
                  disabled={saving || picking}
                  mono
                  trailing={
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => void browseDirectory()}
                      disabled={saving || picking}
                      data-testid="project-browse-btn"
                    >
                      {picking ? (
                        <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                      ) : (
                        <FolderOpen className="mr-1.5 h-4 w-4" />
                      )}
                      Browse…
                    </Button>
                  }
                />
              </div>
              {formError !== null && (
                <SettingsErrorBanner testid="project-form-error" message={formError} />
              )}
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  onClick={() => void saveForm()}
                  disabled={saving || picking}
                  data-testid="project-save-btn"
                >
                  {saving ? 'Saving…' : form.mode === 'create' ? 'Register project' : 'Save changes'}
                </Button>
                <Button
                  variant="outline"
                  onClick={closeForm}
                  disabled={saving || picking}
                  data-testid="project-cancel-btn"
                >
                  Cancel
                </Button>
              </div>
            </section>
          )}

          {actionError !== null && (
            <SettingsErrorBanner testid="projects-action-error" message={actionError} />
          )}
          {notice !== null && (
            <SettingsNotice testid="projects-notice">{notice}</SettingsNotice>
          )}

          {initialLoading && (
            <SettingsLoading testid="projects-loading">Loading registered projects…</SettingsLoading>
          )}

          {listError !== null && (
            <SettingsErrorBanner
              testid="projects-list-error"
              message={listError}
              onRetry={() => void load()}
            />
          )}

          {!initialLoading && listError === null && projects.length === 0 && (
            <SettingsEmptyState testid="projects-empty">
              No projects are registered yet. Register a directory to make it selectable in the
              Workflow page.
            </SettingsEmptyState>
          )}

          {!initialLoading && listError === null && projects.length > 0 && (
            <ul className="space-y-2" data-testid="projects-list">
              {projects.map((project) => {
                const busy = busyActionId === project.id;
                const confirmingDelete = deleteConfirmId === project.id;
                return (
                  <li
                    key={project.id}
                    className="rounded-lg border p-3"
                    data-testid="project-row"
                    data-project-id={project.id}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium">{project.name}</span>
                          {project.isDefault && (
                            <Badge variant="info" data-testid="project-default-badge">
                              Default
                            </Badge>
                          )}
                        </div>
                        <code
                          className="mt-1 block truncate font-mono text-xs text-muted-foreground"
                          title={project.path}
                        >
                          {project.path}
                        </code>
                      </div>
                      <div className="flex flex-wrap items-center gap-1">
                        {!project.isDefault && (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => void makeDefault(project)}
                            disabled={busyActionId !== null || saving}
                            aria-label={`Set ${project.name} as default`}
                            data-testid="project-set-default-btn"
                          >
                            <Star className="mr-1.5 h-3.5 w-3.5" />
                            {busy ? 'Setting…' : 'Set default'}
                          </Button>
                        )}
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => openEditForm(project)}
                          disabled={busyActionId !== null || saving}
                          aria-label={`Edit ${project.name}`}
                          data-testid="project-edit-btn"
                        >
                          <Edit className="h-4 w-4" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setDeleteConfirmId(confirmingDelete ? null : project.id);
                            setActionError(null);
                            setNotice(null);
                          }}
                          disabled={busyActionId !== null || saving}
                          aria-label={`Delete ${project.name}`}
                          data-testid="project-delete-btn"
                        >
                          <Trash2 className="h-4 w-4 text-destructive" />
                        </Button>
                      </div>
                    </div>

                    {confirmingDelete && (
                      <SettingsConfirmStrip
                        testid="project-delete-confirm"
                        cancelTestid="project-delete-cancel-btn"
                        confirmTestid="project-delete-confirm-btn"
                        ariaLabel={`Confirm deleting ${project.name}`}
                        message={
                          <>Delete “{project.name}”? Workflows referencing this directory block deletion.</>
                        }
                        confirmLabel={busy ? 'Deleting…' : 'Delete project'}
                        busy={busy}
                        onConfirm={() => void deleteProject(project)}
                        onCancel={() => setDeleteConfirmId(null)}
                      />
                    )}
                  </li>
                );
              })}
            </ul>
          )}

          {loading && hasLoaded && (
            <div className="text-xs text-muted-foreground" role="status">
              Refreshing the project list…
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
