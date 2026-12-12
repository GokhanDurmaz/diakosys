import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Moon, Sun, Monitor, Command, Bell, Search, X } from 'lucide-react';
import { Button } from '../ui/button';
import { useTheme } from '../../theme/ThemeProvider';
import { cn } from '../../theme/hooks';
import { Badge } from '../ui/badge';
import { ConnectionStatus } from './connection-status';
import { useGlobalPopover } from './popover-registry';
import { api } from '../../api/client';
import type { Task, NotificationRecord } from '../../api/types';
import { liveEvents, type LiveEvent } from '../../api/live-events';

interface HeaderProps {
  onSidebarToggle?: () => void;
  sidebarCollapsed?: boolean;
}

/** The panel shows the most recent notifications; the unread count is the
 * server-side total, not the number of rows rendered here. */
const NOTIFICATION_PANEL_LIMIT = 20;

/** The header search never shows more than ten tasks, and the limit is applied
 * by the server after the query has been filtered. */
const SEARCH_RESULT_LIMIT = 10;

function eventSummary(event: LiveEvent | NotificationRecord): string {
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
  const { theme, resolvedTheme, setTheme } = useTheme();

  // --- Search ---
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Task[] | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchTriggerRef = useRef<HTMLButtonElement>(null);
  const searchRootRef = useRef<HTMLDivElement>(null);
  const debounceRef = useRef<number | null>(null);
  // Every search gets a sequence number. A response is only rendered when it
  // belongs to the newest query, so a slow response for an older query can
  // never replace the results of a newer one.
  const searchSequenceRef = useRef(0);

  // Outside clicks and Escape are handled by the shared popover registry.
  useGlobalPopover('search', {
    open: searchOpen,
    setOpen: setSearchOpen,
    rootRef: searchRootRef,
    triggerRef: searchTriggerRef,
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setSearchOpen(true);
        searchInputRef.current?.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);

  const runSearch = (value: string) => {
    const trimmed = value.trim();
    if (trimmed === '') {
      // Invalidate any request still in flight: an empty query has no results
      // and must not leave the previous query's records on screen.
      searchSequenceRef.current += 1;
      setResults(null);
      setSearchError(null);
      setSearching(false);
      return;
    }

    const sequence = ++searchSequenceRef.current;
    setSearching(true);

    api.tasks
      .list({ q: trimmed, limit: SEARCH_RESULT_LIMIT })
      .then((response) => {
        if (sequence !== searchSequenceRef.current) return;
        setResults(response.items);
        setSearchError(null);
      })
      .catch((error: Error) => {
        if (sequence !== searchSequenceRef.current) return;
        setResults(null);
        setSearchError(error.message || 'Search failed');
      })
      .finally(() => {
        if (sequence === searchSequenceRef.current) setSearching(false);
      });
  };

  const handleQueryChange = (value: string) => {
    setQuery(value);
    if (value.trim() !== '') setSearching(true);
    if (debounceRef.current) window.clearTimeout(debounceRef.current);
    debounceRef.current = window.setTimeout(() => runSearch(value), 250);
  };

  // Closing the panel discards the pending query so it cannot repaint the
  // header with results the user no longer asked for.
  useEffect(() => {
    if (!searchOpen) {
      if (debounceRef.current) window.clearTimeout(debounceRef.current);
      searchSequenceRef.current += 1;
    }
  }, [searchOpen]);

  useEffect(() => {
    return () => {
      if (debounceRef.current) window.clearTimeout(debounceRef.current);
    };
  }, []);

  // --- Notifications ---
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [notifications, setNotifications] = useState<NotificationRecord[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [notificationsError, setNotificationsError] = useState<string | null>(null);
  const [loadingNotifications, setLoadingNotifications] = useState(true);
  const [markingRead, setMarkingRead] = useState(false);
  const notificationsRootRef = useRef<HTMLDivElement>(null);
  const notificationsTriggerRef = useRef<HTMLButtonElement>(null);
  // Ids already represented in the panel, so a replayed or duplicated event can
  // never turn an already-read notification back into an unread one.
  const knownEventIds = useRef<Set<string>>(new Set());

  useGlobalPopover('notifications', {
    open: notificationsOpen,
    setOpen: setNotificationsOpen,
    rootRef: notificationsRootRef,
    triggerRef: notificationsTriggerRef,
  });

  // Read state is persisted on the event rows, so the panel is rebuilt from the
  // API on every page load instead of from client memory.
  useEffect(() => {
    let cancelled = false;

    api.notifications
      .list({ limit: NOTIFICATION_PANEL_LIMIT })
      .then((response) => {
        if (cancelled) return;
        setNotifications(response.items);
        setUnreadCount(response.unread);
        knownEventIds.current = new Set(response.items.map((item) => item.id));
        setNotificationsError(null);
      })
      .catch((error: Error) => {
        if (cancelled) return;
        setNotificationsError(error.message || 'Failed to load notifications');
      })
      .finally(() => {
        if (!cancelled) setLoadingNotifications(false);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    return liveEvents.subscribe((event) => {
      if (event.eventType === 'system.connected') return;

      const id = event.id ?? `live_${event.timestamp}_${event.eventType}_${event.aggregateId}`;
      if (knownEventIds.current.has(id)) return;
      knownEventIds.current.add(id);

      setNotifications((previous) =>
        [
          {
            id,
            timestamp: event.timestamp,
            eventType: event.eventType,
            aggregateType: event.aggregateType,
            aggregateId: event.aggregateId,
            payload: event.payload,
            readAt: null,
            unread: true,
          },
          ...previous,
        ].slice(0, NOTIFICATION_PANEL_LIMIT),
      );
      setUnreadCount((count) => count + 1);
    });
  }, []);

  /**
   * "Mark all read" only clears the indicator after the server confirms the
   * write; the refreshed unread total is then read back from the same source the
   * panel uses.
   */
  const markAllRead = async () => {
    setMarkingRead(true);
    try {
      await api.notifications.markRead();
      const refreshed = await api.notifications.list({ limit: NOTIFICATION_PANEL_LIMIT });
      setNotifications(refreshed.items);
      setUnreadCount(refreshed.unread);
      knownEventIds.current = new Set(refreshed.items.map((item) => item.id));
      setNotificationsError(null);
    } catch (error) {
      // The notifications stay unread: the indicator must not disappear when the
      // persistence call failed.
      setNotificationsError(error instanceof Error ? error.message : 'Failed to mark notifications read');
    } finally {
      setMarkingRead(false);
    }
  };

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
        <div
          ref={searchRootRef}
          data-popover-id="search"
          className={cn('relative transition-all duration-200', searchOpen ? 'w-40 sm:w-64' : 'w-8')}
        >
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
                <p className="text-sm text-muted-foreground" data-testid="search-loading" role="status">
                  Searching…
                </p>
              ) : results && results.length === 0 ? (
                <p className="text-sm text-muted-foreground" data-testid="search-empty">
                  No tasks match “{query.trim()}”
                </p>
              ) : (
                results?.map((task) => (
                  <Link
                    key={task.id}
                    to={`/backlog?task=${encodeURIComponent(task.id)}`}
                    // Opening a task closes the panel: the search has served its
                    // purpose and the results must not stay on top of the board.
                    onClick={() => setSearchOpen(false)}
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
            ref={searchTriggerRef}
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            onClick={() => {
              setSearchOpen(!searchOpen);
              if (!searchOpen) searchInputRef.current?.focus();
            }}
            aria-label={searchOpen ? 'Close search (⌘K)' : 'Open search (⌘K)'}
            data-testid="search-trigger"
          >
            <Search className="h-4 w-4" />
          </Button>
        </div>

        {/* Theme switcher */}
        <div className="flex items-center gap-1">
          <ThemeToggle preference={theme} resolved={resolvedTheme} onChange={setTheme} />
        </div>

        {/* Notifications fed by the live event stream, with read state from the store */}
        <div
          ref={notificationsRootRef}
          data-popover-id="notifications"
          className="relative"
        >
          <Button
            ref={notificationsTriggerRef}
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
              role="dialog"
              aria-label="Notifications"
            >
              <div className="flex items-center justify-between mb-1">
                <span className="text-sm font-medium">
                  Recent activity
                  <span className="text-xs text-muted-foreground" data-testid="notifications-unread-count">
                    {unreadCount} unread
                  </span>
                </span>
                {unreadCount > 0 && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-xs"
                    onClick={() => void markAllRead()}
                    disabled={markingRead}
                    data-testid="notifications-mark-read"
                  >
                    {markingRead ? 'Marking…' : 'Mark all read'}
                  </Button>
                )}
              </div>

              {notificationsError && (
                <p className="text-sm text-destructive" data-testid="notifications-error" role="alert">
                  {notificationsError}
                </p>
              )}

              {loadingNotifications ? (
                <p className="text-sm text-muted-foreground" data-testid="notifications-loading">
                  Loading notifications…
                </p>
              ) : notifications.length === 0 ? (
                <p className="text-sm text-muted-foreground" data-testid="notifications-empty">
                  No notifications yet.
                </p>
              ) : (
                <ul className="space-y-1">
                  {notifications.map((event, index) => (
                    <li
                      key={`${event.id ?? `${event.timestamp}_${index}`}`}
                      className="flex items-center justify-between gap-2 rounded-md px-2 py-1 text-sm bg-muted/30"
                      data-testid="notification-item"
                      data-unread={event.unread ? 'true' : 'false'}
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
  preference: 'dark' | 'light' | 'system';
  resolved: 'dark' | 'light';
  onChange: (theme: 'dark' | 'light' | 'system') => void;
}

function ThemeToggle({ preference, resolved, onChange }: ThemeToggleProps) {
  const [isOpen, setIsOpen] = useState(false);
  const themeRootRef = useRef<HTMLDivElement>(null);
  const themeTriggerRef = useRef<HTMLButtonElement>(null);

  useGlobalPopover('theme', {
    open: isOpen,
    setOpen: setIsOpen,
    rootRef: themeRootRef,
    triggerRef: themeTriggerRef,
  });

  return (
    <div ref={themeRootRef} data-popover-id="theme" className="relative">
      <Button
        ref={themeTriggerRef}
        variant="ghost"
        size="icon"
        onClick={() => setIsOpen(!isOpen)}
        className="h-8 w-8"
        aria-label="Theme settings"
        data-testid="theme-trigger"
      >
        {resolved === 'dark' ? (
          <Moon className="h-4 w-4" />
        ) : (
          <Sun className="h-4 w-4" />
        )}
      </Button>
      {isOpen && (
        <div
          className="absolute right-0 top-full mt-2 z-50 min-w-[180px] rounded-md border bg-background p-1 shadow-lg"
          data-testid="theme-panel"
          role="menu"
          aria-label="Theme options"
        >
          <ThemeOption
            label="System"
            icon={<Monitor className="h-4 w-4" />}
            active={preference === 'system'}
            onClick={() => {
              onChange('system');
              setIsOpen(false);
            }}
          />
          <ThemeOption
            label="Dark"
            icon={<Moon className="h-4 w-4" />}
            active={preference === 'dark'}
            onClick={() => {
              onChange('dark');
              setIsOpen(false);
            }}
          />
          <ThemeOption
            label="Light"
            icon={<Sun className="h-4 w-4" />}
            active={preference === 'light'}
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
          : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground',
      )}
    >
      {icon}
      <span>{label}</span>
    </button>
  );
}
