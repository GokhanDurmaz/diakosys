import type { LucideIcon } from 'lucide-react';
import {
  LayoutDashboard,
  ListTodo,
  GitGraph,
  Play,
  BarChart3,
  Zap,
  Settings,
  Command,
} from 'lucide-react';

/**
 * Single source of truth for application navigation.
 *
 * The sidebar, the mobile nav, the command palette and the header breadcrumb all
 * read from this registry, so a route label is defined once. Labels are metadata
 * rather than derived from raw URL segments, which is what lets a dynamic segment
 * such as `/executions/:executionId` display "Execution 123" instead of the raw
 * id.
 */
export interface NavItem {
  title: string;
  path: string;
  icon: LucideIcon;
}

export interface NavSection {
  section: string;
  items: NavItem[];
}

export const NAV_SECTIONS: NavSection[] = [
  {
    section: 'WORKSPACE',
    items: [
      { title: 'Overview', path: '/overview', icon: LayoutDashboard },
      { title: 'Backlog', path: '/backlog', icon: ListTodo },
    ],
  },
  {
    section: 'ORCHESTRATION',
    items: [
      { title: 'Workflow', path: '/workflow', icon: GitGraph },
      { title: 'Executions', path: '/executions', icon: Play },
      { title: 'Agents', path: '/agents', icon: Zap },
    ],
  },
  {
    section: 'OBSERVABILITY',
    items: [
      { title: 'Analytics', path: '/analytics', icon: BarChart3 },
      { title: 'Events', path: '/events', icon: Command },
    ],
  },
  {
    section: 'CONFIGURATION',
    items: [{ title: 'Settings', path: '/settings', icon: Settings }],
  },
];

export const NAV_ITEMS: NavItem[] = NAV_SECTIONS.flatMap((section) => section.items);

/** `/` is an alias for the dashboard, so the dashboard is the breadcrumb root. */
export const DASHBOARD_PATH = '/overview';

export interface RouteMeta {
  /** Path pattern. A segment starting with `:` is a dynamic parameter. */
  path: string;
  /** Breadcrumb label. `{param}` placeholders are filled from the matched path. */
  title: string;
  /** Path pattern of the parent route. `''` means the breadcrumb root. */
  parent: string;
}

/**
 * Nested routes are declared here. The resolver below already handles patterns
 * and parent chains, so adding `/executions/:executionId` to this list and to
 * `<Routes>` is enough for its breadcrumb to be correct.
 */
export const ROUTES: RouteMeta[] = [
  ...NAV_ITEMS.map((item) => ({
    path: item.path,
    title: item.title,
    parent: DASHBOARD_PATH,
  })),
  {
    path: '/executions/:executionId',
    title: 'Execution {executionId}',
    parent: '/executions',
  },
  // Settings sections nest under the Settings route so the breadcrumb reads
  // Diakosys / Dashboard / Settings / <section>.
  { path: '/settings/projects', title: 'Projects', parent: '/settings' },
  { path: '/settings/providers', title: 'Agent & Model Providers', parent: '/settings' },
  { path: '/settings/execution', title: 'Execution & Runtime', parent: '/settings' },
  { path: '/settings/security', title: 'Security', parent: '/settings' },
  { path: '/settings/application', title: 'Application', parent: '/settings' },
];

function segments(path: string): string[] {
  return path.split('/').filter((segment) => segment.length > 0);
}

function isDynamic(segment: string): boolean {
  return segment.startsWith(':');
}

/**
 * Match a pattern against a path and return the captured parameters, or null.
 * `exact` additionally requires the path to stop where the pattern stops.
 */
function matchPattern(
  pattern: string,
  pathname: string,
  exact: boolean,
): Record<string, string> | null {
  const patternParts = segments(pattern);
  const pathParts = segments(pathname);

  if (exact ? patternParts.length !== pathParts.length : pathParts.length < patternParts.length) {
    return null;
  }

  const params: Record<string, string> = {};
  for (let index = 0; index < patternParts.length; index += 1) {
    const part = patternParts[index];
    if (isDynamic(part)) {
      params[part.slice(1)] = decodeURIComponent(pathParts[index]);
    } else if (part !== pathParts[index]) {
      return null;
    }
  }

  return params;
}

/**
 * The most specific route wins: a literal path beats a pattern that reaches the
 * same URL through a dynamic segment.
 */
export function findRoute(
  pathname: string,
): { route: RouteMeta; params: Record<string, string> } | null {
  let best: { route: RouteMeta; params: Record<string, string>; dynamic: number } | null = null;

  for (const route of ROUTES) {
    const params = matchPattern(route.path, pathname, true);
    if (!params) continue;

    const dynamic = segments(route.path).filter(isDynamic).length;
    if (best === null || dynamic < best.dynamic) {
      best = { route, params, dynamic };
    }
  }

  return best === null ? null : { route: best.route, params: best.params };
}

function renderLabel(route: RouteMeta, params: Record<string, string>): string {
  return route.title.replace(/\{(\w+)\}/g, (_match, key: string) => params[key] ?? '');
}

export interface Crumb {
  label: string;
  /** null for the current page, which must not behave like a navigation link. */
  href: string | null;
}

/**
 * Build the breadcrumb trail for a pathname, from the root down to the current
 * page. Unknown paths produce "Diakosys / Not found" so the header never claims
 * the user is on a page they are not on.
 */
export function buildBreadcrumbs(pathname: string): Crumb[] {
  // `/` redirects to the dashboard, but the header is rendered before the
  // redirect resolves, so the root must already read as the dashboard.
  const normalised = pathname === '' || pathname === '/' ? DASHBOARD_PATH : pathname;
  const match = findRoute(normalised);

  if (match === null) {
    return [
      { label: 'Diakosys', href: null },
      { label: 'Not found', href: null },
    ];
  }

  const trail: Crumb[] = [
    { label: 'Diakosys', href: null },
    { label: 'Dashboard', href: DASHBOARD_PATH },
  ];

  const ancestors: { route: RouteMeta; params: Record<string, string> }[] = [];
  const visited = new Set<string>([match.route.path]);
  let parentPath = match.route.parent;

  while (parentPath && parentPath !== DASHBOARD_PATH && !visited.has(parentPath)) {
    visited.add(parentPath);
    const parentRoute = ROUTES.find((route) => route.path === parentPath);
    if (!parentRoute) break;

    // Ancestors are matched as prefixes of the current URL so a nested route keeps
    // the parameters its own pattern would capture.
    const params = matchPattern(parentRoute.path, normalised, false);
    if (params) ancestors.unshift({ route: parentRoute, params });
    parentPath = parentRoute.parent;
  }

  for (const ancestor of ancestors) {
    if (ancestor.route.path === DASHBOARD_PATH) continue;
    trail.push({
      label: renderLabel(ancestor.route, ancestor.params),
      href: ancestor.route.path,
    });
  }

  trail.push({ label: renderLabel(match.route, match.params), href: null });
  return trail;
}
