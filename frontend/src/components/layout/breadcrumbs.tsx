import { Link } from 'react-router-dom';
import type { Crumb } from '../../navigation/routes';

/**
 * Renders the breadcrumb trail built from the route registry. The last crumb is
 * the current page and is deliberately not a link, which keeps the header from
 * presenting the page the user is already on as a parent navigation target.
 */
export function Breadcrumbs({ trail }: { trail: Crumb[] }) {
  return (
    <div data-testid="breadcrumbs" className="flex items-center gap-2 min-w-0">
      <span className="text-sm font-medium truncate text-muted-foreground">
        Diakosys
      </span>

      {/* The breadcrumb only fits next to the actions on wide screens. */}
      <nav
        aria-label="Breadcrumb"
        data-testid="breadcrumb"
        className="hidden md:flex items-center gap-2 text-sm"
      >
        {trail.slice(1).map((crumb, index) => (
          <span key={`${crumb.href ?? 'current'}-${index}`} className="flex items-center gap-2 min-w-0">
            <span className="text-muted-foreground">/</span>
            {crumb.href ? (
              <Link
                to={crumb.href}
                data-testid="breadcrumb-link"
                className="truncate hover:text-foreground transition-colors"
              >
                {crumb.label}
              </Link>
            ) : (
              <span
                data-testid="breadcrumb-current"
                aria-current="page"
                className="truncate text-foreground font-medium"
              >
                {crumb.label}
              </span>
            )}
          </span>
        ))}
      </nav>
    </div>
  );
}
