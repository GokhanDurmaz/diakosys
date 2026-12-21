/**
 * Settings → Application.
 *
 * Instance identity and the one interactive preference the app has — the
 * theme. Identity values are read from the running application (package
 * version, license, the API base the client talks to) and are read-only.
 * The theme applies immediately through the ThemeProvider and is stored in
 * this browser's localStorage, so no form state and no unsaved changes can
 * exist here. There is no account/profile, locale or timezone configuration
 * in Diakosys.
 */

import appPackage from '../../../package.json';
import { API_BASE } from '../../api/client';
import { Palette, SlidersHorizontal } from 'lucide-react';
import { useTheme } from '../../theme/ThemeProvider';
import { Button } from '../../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../../components/ui/card';
import { SettingsReadOnlyBadge, SettingsSectionHeader } from '../../components/settings/settings-ui';
import { SETTINGS_SECTIONS } from './SettingsLayout';

const THEME_OPTIONS = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
] as const;

export function ApplicationSection() {
  const { theme, setTheme, resolvedTheme } = useTheme();
  // The section header states the navigation label once, from the shared
  // section registry, so header and nav can never drift apart.
  const section = SETTINGS_SECTIONS.find((entry) => entry.id === 'application');

  return (
    <div className="space-y-6" data-testid="settings-application">
      {section !== undefined && (
        <SettingsSectionHeader
          icon={section.icon}
          title={section.label}
          description={section.description}
        />
      )}
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2">
              <SlidersHorizontal className="h-5 w-5" />
              Instance
            </CardTitle>
            <SettingsReadOnlyBadge testid="settings-instance-readonly" />
          </div>
          <CardDescription>Application identity and the API this instance talks to</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <dl className="space-y-3">
            <div className="flex items-center justify-between gap-4 rounded-lg bg-muted/50 px-4 py-3">
              <dt className="text-sm text-muted-foreground">App version</dt>
              <dd className="text-sm font-medium" data-testid="settings-version">
                {appPackage.version}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-4 rounded-lg bg-muted/50 px-4 py-3">
              <dt className="text-sm text-muted-foreground">License</dt>
              <dd className="text-sm font-medium" data-testid="settings-license">
                Apache-2.0
              </dd>
            </div>
            <div className="flex items-center justify-between gap-4 rounded-lg bg-muted/50 px-4 py-3">
              <dt className="text-sm text-muted-foreground">API endpoint</dt>
              <dd className="text-sm font-medium" data-testid="settings-api-base">
                {API_BASE}
              </dd>
            </div>
          </dl>
          <p className="text-xs text-muted-foreground">
            These values describe the running application and cannot be edited. The configuration
            file this instance reads is managed under Execution &amp; Runtime.
          </p>
        </CardContent>
      </Card>

      <Card data-testid="settings-appearance">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Palette className="h-5 w-5" />
            Appearance
          </CardTitle>
          <CardDescription>Color theme — stored in this browser, not in the config file</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div
            role="group"
            aria-label="Theme"
            className="flex gap-2"
            data-testid="settings-theme-group"
          >
            {THEME_OPTIONS.map((option) => (
              <Button
                key={option.value}
                variant={theme === option.value ? 'default' : 'outline'}
                aria-pressed={theme === option.value}
                onClick={() => setTheme(option.value)}
                className="flex-1"
                data-testid={`settings-theme-${option.value}`}
              >
                {option.label}
              </Button>
            ))}
          </div>
          <p className="text-sm text-muted-foreground" data-testid="settings-theme-current">
            {theme === 'system'
              ? `System theme — currently resolving to ${resolvedTheme}.`
              : `${theme === 'light' ? 'Light' : 'Dark'} theme — remembered on this device.`}
          </p>
          <p className="text-xs text-muted-foreground">
            The choice applies immediately to every page; no save step is needed and nothing can be
            left unsaved. There are no user accounts, profiles, locale or timezone settings.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
