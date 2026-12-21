/**
 * Settings → Agent & Model Providers.
 *
 * Embeds the existing ModelManagementSection rather than duplicating it:
 * provider CRUD with write-only encrypted credentials, connectivity and
 * inference checks, discovery, model enable/disable and per-agent assignments
 * all run through the model-registry API.
 *
 * The section loads the agent catalog the assignment table needs and reports
 * catalog failures honestly. The registry surface keeps its own loading,
 * empty and error states. Scope notes state what is global SQLite state, what
 * the OpenCode runtime owns (the agent catalog is read-only here), how the
 * config defaults under Execution & Runtime relate to assignments, and that
 * credentials are encrypted at rest and never returned.
 */

import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError } from '../../api/client';
import type { Agent } from '../../api/types';
import { ModelManagementSection } from '../../components/model-management';
import {
  SettingsErrorBanner,
  SettingsLoading,
  SettingsScopeNotes,
  SettingsSectionHeader,
} from '../../components/settings/settings-ui';
import { SETTINGS_SECTIONS } from './SettingsLayout';

/** Mirrors the workflow editor and the Agents page: stages dispatch primary/all agents only. */
function isAssignable(agent: Agent): boolean {
  return agent.hidden !== true && agent.mode !== 'subagent';
}

export function ProvidersSection() {
  // The section header states the navigation label once, from the shared
  // section registry, so header and nav can never drift apart.
  const section = SETTINGS_SECTIONS.find((entry) => entry.id === 'agent-model-providers');
  const [agents, setAgents] = useState<Agent[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [hasLoaded, setHasLoaded] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setAgents(await api.agents.list());
      setError(null);
    } catch (err) {
      setAgents([]);
      setError(err instanceof ApiError ? err.message : 'Failed to load the agent catalog');
    } finally {
      setLoading(false);
      setHasLoaded(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const initialLoading = loading && !hasLoaded;

  return (
    <div className="space-y-6" data-testid="settings-providers">
      {section !== undefined && (
        <SettingsSectionHeader
          icon={section.icon}
          title={section.label}
          description={section.description}
        />
      )}

      {/* The section states its scope once; the registry cards below keep their
          own headers, so nothing is wrapped in a card-in-card shell. */}
      <SettingsScopeNotes
        testid="settings-providers-scope"
        notes={[
          {
            label: 'Scope',
            content:
              'Providers, models and assignments are global to this local instance and stored in its SQLite registry. The agent catalog is read-only from the OpenCode runtime — agents cannot be created or edited here.',
          },
          {
            label: 'Routing',
            content: (
              <>
                A workflow stage whose agent has an assignment runs with that provider/model; a
                disabled assigned provider or model fails explicitly instead of falling back.
                Agents without an assignment use the default model and endpoint configured under{' '}
                <Link
                  to="/settings/execution"
                  className="font-medium text-primary underline-offset-4 hover:underline"
                >
                  Execution &amp; Runtime
                </Link>
                .
              </>
            ),
          },
          {
            label: 'Credentials',
            content:
              'API keys are write-only: stored encrypted at rest (AES-256-GCM) on the server, never returned by the API, and only reach spawned runtimes through their per-process configuration. There is no GitHub or other integration configuration in Diakosys; provider endpoints are the only outbound services configured here.',
          },
        ]}
      />

      {initialLoading && (
        <SettingsLoading testid="settings-providers-loading">Loading the agent catalog…</SettingsLoading>
      )}
      {error !== null && (
        <SettingsErrorBanner
          testid="settings-providers-error"
          message={error}
          onRetry={() => void load()}
        />
      )}
      {!initialLoading && error === null && (
        <ModelManagementSection agents={agents.filter(isAssignable)} />
      )}
    </div>
  );
}
