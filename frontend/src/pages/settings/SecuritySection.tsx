/**
 * Settings → Security.
 *
 * A read-only report of the security posture this application actually
 * enforces, plus an honest list of boundaries it does NOT have. Nothing here
 * is a toggle: there is no permission infrastructure to flip, and pretending
 * otherwise would be a fake control. Every fact below maps to code:
 *
 *  - loopback binding:        src/server/api.ts (host defaults to 127.0.0.1)
 *  - origin checks:           src/server/api.ts (isLoopbackAddress/isLocalOrigin
 *                             guard sensitive routes such as directory selection)
 *  - SSRF guard:              src/provider-probes.ts validateProviderBaseUrl
 *                             blocks metadata/link-local destinations
 *  - credentials:             never serialized (hasApiKey flag only) and stored
 *                             encrypted at rest (src/secret-cipher.ts, AES-256-GCM,
 *                             0600 key file)
 *  - log redaction:           src/config.ts redactEndpoint + workflow-activity redaction
 */

import { ShieldCheck, ShieldOff } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../../components/ui/card';
import { SettingsReadOnlyBadge, SettingsSectionHeader } from '../../components/settings/settings-ui';
import { SETTINGS_SECTIONS } from './SettingsLayout';

interface PostureFact {
  testid: string;
  title: string;
  detail: string;
}

const POSTURE_FACTS: PostureFact[] = [
  {
    testid: 'security-posture-binding',
    title: 'Loopback-only API',
    detail:
      'The API server binds to 127.0.0.1 by default. It is not reachable from other machines unless an operator deliberately re-binds it.',
  },
  {
    testid: 'security-posture-origin',
    title: 'Local-origin checks',
    detail:
      'Sensitive routes (such as project directory selection) additionally verify a loopback remote address and a local origin before doing anything.',
  },
  {
    testid: 'security-posture-ssrf',
    title: 'Provider URL guard (SSRF)',
    detail:
      'Provider base URLs are validated before any request: cloud metadata and link-local destinations are refused at the boundary.',
  },
  {
    testid: 'security-posture-credentials',
    title: 'Credentials are never exposed or stored in plain text',
    detail:
      'API responses carry only a hasApiKey flag — the key itself is never serialized. Stored keys are encrypted with AES-256-GCM; the 32-byte key lives in a separate file with owner-only (0600) permissions.',
  },
  {
    testid: 'security-posture-redaction',
    title: 'Log and diagnostic redaction',
    detail:
      'Endpoints and sensitive text are redacted before they reach logs, events and diagnostics, so credentials do not leak through observability.',
  },
];

const BOUNDARIES: string[] = [
  'There are no user accounts or authentication: Diakosys is a single local instance, and anyone with access to this machine has full access to it. There is no profile, role or permission management.',
  'Agent permissions are defined by the OpenCode runtime configuration, not by this application — there are no permission toggles or role management to configure here.',
  'There are no external integrations: no GitHub, webhook or third-party service connections exist to configure. The only outbound requests go to the OpenAI-compatible model-provider endpoints you register under Agent & Model Providers.',
  'The encryption key file protects the database against casual exposure (a copied .db file carries no usable credentials); it is not protection against an attacker who already owns this user account. OS keychain integration is future hardening.',
];

export function SecuritySection() {
  // The section header states the navigation label once, from the shared
  // section registry, so header and nav can never drift apart.
  const section = SETTINGS_SECTIONS.find((entry) => entry.id === 'security');
  return (
    <div className="space-y-6">
      {section !== undefined && (
        <SettingsSectionHeader
          icon={section.icon}
          title={section.label}
          description={section.description}
        />
      )}
      <Card data-testid="settings-security">
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2">
              <ShieldCheck className="h-5 w-5" />
              Enforced posture
            </CardTitle>
            <SettingsReadOnlyBadge testid="security-readonly-badge" />
          </div>
          <CardDescription>
            Security properties this application enforces today — these are facts, not toggles
          </CardDescription>
        </CardHeader>
        <CardContent>
          <dl className="space-y-3">
            {POSTURE_FACTS.map((fact) => (
              <div key={fact.testid} className="rounded-lg bg-muted/50 px-4 py-3" data-testid={fact.testid}>
                <dt className="text-sm font-medium">{fact.title}</dt>
                <dd className="mt-1 text-sm text-muted-foreground">{fact.detail}</dd>
              </div>
            ))}
          </dl>
        </CardContent>
      </Card>

      <Card data-testid="settings-security-boundaries">
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2">
              <ShieldOff className="h-5 w-5" />
              Boundaries this app does not have
            </CardTitle>
            {/* The boundaries are facts too: labelled read-only like the posture
                card so neither card implies a control that does not exist. */}
            <SettingsReadOnlyBadge testid="security-boundaries-readonly" />
          </div>
          <CardDescription>
            Stated honestly so no control here implies a capability that does not exist
          </CardDescription>
        </CardHeader>
        <CardContent>
          <ul className="space-y-3">
            {BOUNDARIES.map((boundary) => (
              <li key={boundary} className="flex items-start gap-2 rounded-lg bg-muted/50 px-4 py-3 text-sm text-muted-foreground">
                <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-muted-foreground" aria-hidden="true" />
                {boundary}
              </li>
            ))}
          </ul>
        </CardContent>
      </Card>
    </div>
  );
}
