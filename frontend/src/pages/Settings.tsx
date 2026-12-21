import { useRef, type KeyboardEvent } from 'react';
import { Monitor, Moon, Sun } from 'lucide-react';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '../components/ui/card';
import { useTheme } from '../theme/ThemeProvider';
import { cn } from '../theme/hooks';

/**
 * Diakosys persists exactly one application-wide preference: the theme.
 * `ThemeProvider` stores it under `localStorage["diakosys-theme"]` and applies the
 * resolved appearance to `<html>`, so this control is the only one on the page that
 * changes real, persisted state.
 *
 * Everything else that looks configurable in this app is owned by a dedicated page —
 * agents and models on `/agents`, runs on `/workflow` and `/executions` — so no control
 * for those lives here. The page offers no setting that has no source of truth.
 */
type ThemePreference = 'system' | 'light' | 'dark';

interface ThemeOption {
  value: ThemePreference;
  label: string;
  description: string;
  Icon: typeof Monitor;
}

const THEME_OPTIONS: ThemeOption[] = [
  {
    value: 'system',
    label: 'System',
    description: 'Follow the operating system appearance',
    Icon: Monitor,
  },
  {
    value: 'light',
    label: 'Light',
    description: 'Always use the light appearance',
    Icon: Sun,
  },
  {
    value: 'dark',
    label: 'Dark',
    description: 'Always use the dark appearance',
    Icon: Moon,
  },
];

export function SettingsPage() {
  const { theme, setTheme, resolvedTheme } = useTheme();
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);

  /**
   * Radiogroup semantics: arrows move the selection and follow focus, so the
   * keyboard behaves like the native control this group stands in for.
   */
  const selectOption = (index: number) => {
    const count = THEME_OPTIONS.length;
    const next = ((index % count) + count) % count;
    optionRefs.current[next]?.focus();
    setTheme(THEME_OPTIONS[next].value);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowRight':
        event.preventDefault();
        selectOption(index + 1);
        break;
      case 'ArrowUp':
      case 'ArrowLeft':
        event.preventDefault();
        selectOption(index - 1);
        break;
      case 'Home':
        event.preventDefault();
        selectOption(0);
        break;
      case 'End':
        event.preventDefault();
        selectOption(THEME_OPTIONS.length - 1);
        break;
      default:
        break;
    }
  };

  return (
    <div className="space-y-6" data-testid="settings-page">
      <div>
        <h1 className="text-3xl font-bold tracking-tight">Settings</h1>
        <p className="text-muted-foreground mt-1">
          Application-wide preferences. Agents, models and executions are managed on their
          own pages.
        </p>
      </div>

      <Card className="max-w-2xl">
        <CardHeader>
          <CardTitle>Appearance</CardTitle>
          <CardDescription data-testid="settings-theme-resolved">
            Currently rendering the {resolvedTheme} appearance.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div
            role="radiogroup"
            aria-label="Theme"
            data-testid="settings-theme-group"
            className="grid gap-2 sm:grid-cols-3"
          >
            {THEME_OPTIONS.map((option, index) => {
              const { value, label, description, Icon } = option;
              const selected = theme === value;

              return (
                <button
                  key={value}
                  ref={(node) => {
                    optionRefs.current[index] = node;
                  }}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  tabIndex={selected ? 0 : -1}
                  data-testid={`settings-theme-option-${value}`}
                  onClick={() => setTheme(value)}
                  onKeyDown={(event) => handleKeyDown(event, index)}
                  className={cn(
                    'flex items-start gap-3 rounded-lg border p-3 text-left transition-colors',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
                    selected
                      ? 'border-primary bg-accent/40'
                      : 'border-input hover:bg-accent/30',
                  )}
                >
                  <Icon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  <span className="min-w-0">
                    <span className="block text-sm font-medium">{label}</span>
                    <span className="mt-0.5 block text-xs text-muted-foreground">
                      {description}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}