/**
 * Settings shell: the product-specific configuration center.
 *
 * Settings is not a dashboard of navigation shortcuts. Every section here is
 * backed by a capability that actually exists in Diakosys — the project
 * registry, the model-provider registry with encrypted write-only keys, the
 * configuration file read/write API, the enforced (read-only) security
 * posture, and the instance identity plus the local theme preference.
 * Capabilities the app does not have (accounts/profiles, per-project
 * overrides, GitHub integrations, backup tooling) are stated as boundaries
 * rather than rendered as fake controls.
 *
 * The layout owns two things:
 *  1. the persistent internal section navigation (staying inside Settings), and
 *  2. an unsaved-changes guard — sections report dirty state through the
 *     context below, the header shows the indicator, and navigating away with
 *     unsaved changes asks for confirmation so nothing is lost silently.
 */

import { createContext, useContext, useState, type MouseEvent } from 'react';
import { NavLink, Outlet } from 'react-router-dom';
import { FolderOpen, KeyRound, Play, Shield, SlidersHorizontal, type LucideIcon } from 'lucide-react';

interface UnsavedChangesState {
  isDirty: boolean;
  setDirty: (dirty: boolean) => void;
}

const UnsavedChangesContext = createContext<UnsavedChangesState>({
  isDirty: false,
  // Sections always render inside the provider; the default keeps a component
  // usable (and testable) standalone.
  setDirty: () => undefined,
});

/** Sections report unsaved form state through this hook. */
export function useUnsavedChanges(): UnsavedChangesState {
  return useContext(UnsavedChangesContext);
}

interface SettingsSection {
  id: string;
  path: string;
  label: string;
  icon: LucideIcon;
  description: string;
}

export const SETTINGS_SECTIONS: SettingsSection[] = [
  {
    id: 'projects',
    path: '/settings/projects',
    label: 'Projects',
    icon: FolderOpen,
    description: 'Registered project directories and default',
  },
  {
    id: 'agent-model-providers',
    path: '/settings/providers',
    label: 'Agent & Model Providers',
    icon: KeyRound,
    description: 'Providers, keys, models and assignments',
  },
  {
    id: 'execution-runtime',
    path: '/settings/execution',
    label: 'Execution & Runtime',
    icon: Play,
    description: 'Configuration file and execution policy',
  },
  {
    id: 'security',
    path: '/settings/security',
    label: 'Security',
    icon: Shield,
    description: 'Enforced posture and boundaries',
  },
  {
    id: 'application',
    path: '/settings/application',
    label: 'Application',
    icon: SlidersHorizontal,
    description: 'Instance identity and theme',
  },
];

export function SettingsLayout() {
  const [isDirty, setIsDirty] = useState(false);

  /**
   * Navigating away with unsaved changes is the one way a form can lose
   * input without the user deciding to; ask before doing it. A declined
   * confirmation keeps the user on the section with its edits intact.
   */
  const handleSectionClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (isDirty && !window.confirm('You have unsaved configuration changes. Leave this section and discard them?')) {
      event.preventDefault();
    }
  };

  return (
    <UnsavedChangesContext.Provider value={{ isDirty, setDirty: setIsDirty }}>
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-3xl font-bold tracking-tight">Settings</h1>
            <p className="text-muted-foreground mt-1">
              Configuration for projects, model providers, execution policy, security posture and
              application identity
            </p>
          </div>
          {isDirty && (
            <span
              className="rounded-full border border-destructive/50 bg-destructive/10 px-3 py-1 text-xs font-medium text-destructive"
              data-testid="settings-unsaved-indicator"
              role="status"
            >
              Unsaved changes
            </span>
          )}
        </div>

        <div className="grid gap-6 lg:grid-cols-[240px_minmax(0,1fr)]">
          <nav aria-label="Settings sections" className="lg:sticky lg:top-0 lg:self-start">
            <ul
              className="flex gap-2 overflow-x-auto pb-2 lg:flex-col lg:overflow-visible lg:pb-0"
              data-testid="settings-section-nav"
            >
              {SETTINGS_SECTIONS.map((section) => (
                <li key={section.path} className="shrink-0 lg:shrink">
                  <NavLink
                    to={section.path}
                    onClick={(event) => handleSectionClick(event)}
                    className={({ isActive }) =>
                      [
                        'flex items-start gap-3 rounded-lg border px-3 py-2.5 text-sm transition-colors',
                        isActive
                          ? 'border-primary/40 bg-accent/40 text-foreground'
                          : 'border-transparent text-muted-foreground hover:bg-accent/30 hover:text-foreground',
                      ].join(' ')
                    }
                    data-testid={`settings-nav-${section.id}`}
                  >
                    <section.icon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                    <span>
                      <span className="block font-medium">{section.label}</span>
                      <span className="mt-0.5 block text-xs text-muted-foreground">{section.description}</span>
                    </span>
                  </NavLink>
                </li>
              ))}
            </ul>
          </nav>

          <div className="min-w-0">
            <Outlet />
          </div>
        </div>
      </div>
    </UnsavedChangesContext.Provider>
  );
}
