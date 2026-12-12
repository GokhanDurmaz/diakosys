import { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ChevronLeft, ChevronRight, Command } from 'lucide-react';
import { cn } from '../../theme/hooks';
import { Button } from '../ui/button';
import { Separator } from '../ui/separator';
import { NAV_SECTIONS } from '../../navigation/routes';

interface SidebarProps {
  collapsed?: boolean;
  onToggle?: () => void;
  mobileOpen?: boolean;
}

export function Sidebar({ collapsed = false, onToggle, mobileOpen = false }: SidebarProps) {
  const location = useLocation();
  const [activeSection, setActiveSection] = useState<string | null>(null);

  const handleMouseEnter = (section: string) => {
    if (!collapsed) return;
    setActiveSection(section);
  };

  const handleMouseLeave = () => {
    if (collapsed) {
      setActiveSection(null);
    }
  };

  const isActive = (path: string) => {
    return location.pathname === path || location.pathname.startsWith(`${path}/`);
  };

  return (
    <aside
      className={cn(
        'flex h-screen flex-col border-r bg-background transition-all duration-300',
        collapsed ? 'w-16' : 'w-64',
        mobileOpen && 'fixed inset-y-0 left-0 z-50 shadow-xl',
      )}
    >
      {/* Header */}
      <div className="flex h-14 items-center justify-between px-4 border-b">
        {!collapsed && (
          <div className="flex items-center gap-2">
            <div className="h-8 w-8 rounded-lg bg-primary flex items-center justify-center">
              <span className="text-primary-foreground font-bold text-sm">D</span>
            </div>
            <span className="font-semibold text-lg">Diakosys</span>
          </div>
        )}
        {!collapsed && <span className="text-xs text-muted-foreground ml-auto">v0.1.0</span>}
        {onToggle && (
          <Button
            variant="ghost"
            size="icon"
            onClick={onToggle}
            className="h-8 w-8"
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          >
            {collapsed ? <ChevronRight className="h-4 w-4" /> : <ChevronLeft className="h-4 w-4" />}
          </Button>
        )}
      </div>

      {/* Navigation */}
      <nav className="flex-1 overflow-y-auto py-4">
        {NAV_SECTIONS.map((section) => (
          <div key={section.section} className="mb-6">
            {!collapsed && (
              <div className="px-4 py-2 text-xs font-medium text-muted-foreground uppercase tracking-wider">
                {section.section}
              </div>
            )}
            <ul className={cn('space-y-1', collapsed && 'relative')}>
              {section.items.map((item) => {
                const active = isActive(item.path);

                if (collapsed) {
                  return (
                    <li
                      key={item.path}
                      className={cn('relative group', active && 'bg-accent/50')}
                      onMouseEnter={() => handleMouseEnter(section.section)}
                      onMouseLeave={handleMouseLeave}
                    >
                      <Link
                        to={item.path}
                        className={cn(
                          'flex h-9 w-full items-center justify-center rounded-md transition-colors',
                          active ? 'text-primary' : 'text-muted-foreground hover:bg-accent/30 hover:text-foreground',
                        )}
                      >
                        <item.icon className="h-5 w-5" />
                      </Link>
                      {activeSection === section.section && (
                        <div className="absolute left-14 top-0 z-50 w-48 overflow-hidden rounded-md border bg-popover p-2 shadow-md">
                          <div className="px-3 py-2 text-xs font-medium text-muted-foreground uppercase tracking-wider">
                            {section.section}
                          </div>
                          <Separator className="my-1" />
                          <ul className="space-y-1">
                            {section.items.map((navItem) => (
                              <li key={navItem.path}>
                                <Link
                                  to={navItem.path}
                                  className={cn(
                                    'flex w-full items-center gap-2 px-3 py-2 text-sm rounded-md',
                                    isActive(navItem.path)
                                      ? 'bg-primary text-primary-foreground'
                                      : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground',
                                  )}
                                >
                                  <navItem.icon className="h-4 w-4 shrink-0" />
                                  <span>{navItem.title}</span>
                                </Link>
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </li>
                  );
                }

                return (
                  <li key={item.path}>
                    <Link
                      to={item.path}
                      className={cn(
                        'flex h-9 w-full items-center gap-3 rounded-md px-3 transition-colors',
                        active
                          ? 'bg-primary text-primary-foreground'
                          : 'text-muted-foreground hover:bg-accent/30 hover:text-foreground',
                      )}
                    >
                      <item.icon className="h-5 w-5 shrink-0" />
                      <span className="text-sm font-medium">{item.title}</span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </nav>

      {/* Footer */}
      {!collapsed && (
        <div className="border-t p-4">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <Command className="h-4 w-4" />
            <span>for quick actions</span>
          </div>
        </div>
      )}
    </aside>
  );
}
