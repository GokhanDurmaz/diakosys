import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Moon, Sun, Monitor, Command, Bell, Search, X } from 'lucide-react';
import { Button } from '../ui/button';
import { useTheme } from '../../theme/ThemeProvider';
import { cn } from '../../theme/hooks';
import { Badge } from '../ui/badge';
import { ConnectionStatus } from './connection-status';
import { api } from '../../api/client';
import type { Task } from '../../api/types';
import { liveEvents, type LiveEvent } from '../../api/live-events';

interface HeaderProps {
  onSidebarToggle?: () => void;
  sidebarCollapsed?: boolean;
}

function eventSummary(event: LiveEvent): string {
  const payload = event.payload ?? {};
  switch (event.eventType) {
    case 'task.created':
      return `Task created: ${String(payload.title ?? event.aggregateId)}`;
    case 'task.transitioned':
      return `Task ${String(payload.taskId ?? event.aggregateId)}: ${String(payload.fromState ?? '?')} → ${String(payload.toState ?? '?')}`;
    case 'task.deleted':
      return `Task deleted: ${event.aggregateId}`;
    case 'task.planning':
      return `Planning update: ${String(payload.detail ?? event.aggregateId)}`;
    default:
      return event.eventType;
  }
}

export function Header({ onSidebarToggle }: HeaderProps) {
  const { resolvedTheme, setTheme } = useTheme();

  // --- Search ---
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Task[] | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const debounceRef = useRef<number | null>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setSearchOpen(true);
        searchInputRef.current?.focus();
        return;
      }
      if (event.key === 'Escape' && searchOpen) {
        setSearchOpen(false);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [searchOpen]);

  const runSearch = (value: string) => {
    const trimmed = value.trim();
    if (trimmed === '') {
      setResults(null);
      setSearchError(null);
      return;
    }
    setSearching(true);
    api.tasks
      .list({ q: trimmed, limit: 10 })
      .then((response) => {
        setResults(response.items);
        setSearchError(null);
      })
      .catch((error: Error) => {
        setResults(null);
        setSearchError(error.message || 'Search failed');
      })
      .finally(() => setSearching(false));
  };

  const handleQueryChange = (value: string) => {
    setQuery(value);
    if (debounceRef.current) window.clearTimeout(debounceRef.current);
    debounceRef.current = window.setTimeout(() => runSearch(value), 250);
  };

  // --- Notifications ---
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [notifications, setNotifications] = useState<LiveEvent[]>([]);

  useEffect(() => {
    return liveEvents.subscribe((event) => {
      if (event.eventType === 'system.connected') return;
      setNotifications((prev) => [event, ...prev].slice(0, 20));
      setUnreadCount((count) => count + 1);
    });
  }, []);

  return (
    <header className="flex h-14 items-center justify-between gap-3 border-b bg-background px-4">
      {/* Left section - Breadcrumbs and title */}
      <div className="flex items-center gap-3 flex-1 min-w-0">
        {onSidebarToggle && (
          <Button
            variant="ghost"
            size="icon"
            onClick={onSidebarToggle}
            className="h-8 w-8 lg:hidden"
            aria-label="Toggle sidebar"
          >
            <Command className="h-5 w-5" />
          </Button>
        )}
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-sm font-medium truncate text-muted-foreground">
            Diakosys
          </span>
          {/* The breadcrumb only fits next to the actions on wide screens. */}
          <nav className="hidden md:flex items-center gap-2 text-sm">
            <Link to="/" className="hover:text-foreground transition-colors">
              Dashboard
            </Link>
            <span className="text-muted-foreground">/</span>
            <span className="text-foreground font-medium">Overview</span>
          </nav>
        </div>
      </div>

      {/* Right section - Actions */}
      <div className="flex items-center gap-2">
        {/* Connection status indicator (the only one in the app) */}
        <ConnectionStatus />

        {/* Search */}
        <div className={cn('relative transition-all duration-200', searchOpen ? 'w-40 sm:w-64' : 'w-8')}>
          {searchOpen && (
            <div className="absolute inset-0 flex items-center">
              <Search className="h-4 w-4 ml-2 text-muted-foreground" />
              <input
                ref={searchInputRef}
                type="text"
                placeholder="Search tasks…"
                value={query}
                onChange={(e) => handleQueryChange(e.target.value)}
                className="ml-2 h-9 w-full rounded-md border border-input bg-background px-3 py-1 pr-7 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                aria-label="Search tasks"
              />
              <Button
                variant="ghost"
                size="icon"
                className="h-6 w-6 absolute right-1"
                onClick={() => setSearchOpen(false)}
                aria-label="Close search"
              >
                <X className="h-4 w-4" />
              </Button>
            </div>
          )}
          {searchOpen && (query.trim() !== '' || searching || searchError) && (
            <div
              className="absolute top-full right-0 mt-2 z-50 w-[min(320px,calc(100vw-16px))] rounded-md border bg-background p-2 shadow-lg"
              data-testid="search-results"
              role="list"
              aria-label="Search results"
            >
              {searchError ? (
                <p className="text-sm text-destructive" data-testid="search-error">
                  {searchError}
                </p>
              ) : searching ? (
                <p className="text-sm text-muted-foreground">Searching…</p>
              ) : results && results.length === 0 ? (
                <p className="text-sm text-muted-foreground" data-testid="search-empty">
                  No tasks match “{query.trim()}”
                </p>
              ) : (
                results?.map((task) => (
                  <Link
                    key={task.id}
                    to={`/backlog?task=${encodeURIComponent(task.id)}`}
                    className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-accent/50"
                    data-testid="search-result"
                  >
                    <span className="truncate">{task.title}</span>
                    <Badge variant="outline" className="text-xs">
                      {String(task.state ?? 'BACKLOG').replace(/_/g, ' ')}
                    </Badge>
                  </Link>
                ))
              )}
            </div>
          )}
          <Button
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            onClick={() => {
              setSearchOpen(!searchOpen);
              if (!searchOpen) searchInputRef.current?.focus();
            }}
            aria-label={searchOpen ? 'Close search' : 'Open search (⌘K)'}
          >
            <Search className="h-4 w-4" />
          </Button>
        </div>

        {/* Theme switcher */}
        <div className="flex items-center gap-1">
          <ThemeToggle current={resolvedTheme} onChange={setTheme} />
        </div>

        {/* Notifications fed by the live event stream */}
        <div className="relative">
          <Button
            variant="ghost"
            size="icon"
            className="relative h-8 w-8"
            onClick={() => setNotificationsOpen(!notificationsOpen)}
            aria-label="Notifications"
            data-testid="notifications-button"
          >
            <Bell className="h-4 w-4" />
            {unreadCount > 0 && (
              <span
                className="absolute top-1.5 right-1.5 h-2 w-2 rounded-full bg-destructive"
                data-testid="notifications-count"
                aria-label={`${unreadCount} unread notifications`}
              />
            )}
          </Button>
          {notificationsOpen && (
            <div
              className="absolute right-0 top-full mt-2 z-50 w-[min(320px,calc(100vw-16px))] rounded-md border bg-background p-2 shadow-lg"
              data-testid="notifications-panel"
            >
              <div className="flex items-center justify-between mb-1">
                <span className="text-sm font-medium">Recent activity</span>
                {unreadCount > 0 && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-xs"
                    onClick={() => setUnreadCount(0)}
                    data-testid="notifications-mark-read"
                  >
                    Mark all read
                  </Button>
                )}
              </div>
              {notifications.length === 0 ? (
                <p className="text-sm text-muted-foreground">No notifications yet.</p>
              ) : (
                <ul className="space-y-1">
                  {notifications.map((event, index) => (
                    <li
                      key={`${event.id ?? event.timestamp}_${index}`}
                      className="flex items-center justify-between gap-2 rounded-md px-2 py-1 text-sm bg-muted/30"
                      data-testid="notification-item"
                    >
                      <span className="truncate">{eventSummary(event)}</span>
                      <span className="text-xs text-muted-foreground">
                        {new Date(event.timestamp).toLocaleTimeString()}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      </div>
    </header>
  );
}

interface ThemeToggleProps {
  current: 'dark' | 'light';
  onChange: (theme: 'dark' | 'light' | 'system') => void;
}

function ThemeToggle({ current, onChange }: ThemeToggleProps) {
  const [isOpen, setIsOpen] = useState(false);
  return (
    <div className="relative">
      <Button
        variant="ghost"
        size="icon"
        onClick={() => setIsOpen(!isOpen)}
        className="h-8 w-8"
        aria-label="Theme settings"
      >
        {current === 'dark' ? (
          <Moon className="h-4 w-4" />
        ) : (
          <Sun className="h-4 w-4" />
        )}
      </Button>
      {isOpen && (
        <div className="absolute right-0 top-full mt-2 z-50 min-w-[180px] rounded-md border bg-background p-1 shadow-lg">
          <ThemeOption
            label="System"
            icon={<Monitor className="h-4 w-4" />}
            active={false}
            onClick={() => {
              onChange('system');
              setIsOpen(false);
            }}
          />
          <ThemeOption
            label="Dark"
            icon={<Moon className="h-4 w-4" />}
            active={current === 'dark'}
            onClick={() => {
              onChange('dark');
              setIsOpen(false);
            }}
          />
          <ThemeOption
            label="Light"
            icon={<Sun className="h-4 w-4" />}
            active={current === 'light'}
            onClick={() => {
              onChange('light');
              setIsOpen(false);
            }}
          />
        </div>
      )}
    </div>
  );
}

interface ThemeOptionProps {
  label: string;
  icon: React.ReactNode;
  active: boolean;
  onClick: () => void;
}

function ThemeOption({ label, icon, active, onClick }: ThemeOptionProps) {
  return (
    <button
      onClick={onClick}
      className={cn(
        'flex w-full items-center gap-2 rounded-md px-3 py-1.5 text-sm transition-colors',
        active
          ? 'bg-primary text-primary-foreground'
          : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground'
      )}
    >
      {icon}
      <span>{label}</span>
    </button>
  );
}
