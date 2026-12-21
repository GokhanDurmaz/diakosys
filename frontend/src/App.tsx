import { useEffect, useState } from 'react';
import { BrowserRouter, Routes, Route, Navigate, useLocation, Link } from 'react-router-dom';
import { Sidebar } from './components/layout/sidebar';
import { Header } from './components/layout/header';
import { Toaster } from './components/ui/toaster';
import { OverviewPage } from './pages/Overview';
import { BacklogPage } from './pages/Backlog';
import { WorkflowPage } from './pages/Workflow';
import { ExecutionsPage } from './pages/Executions';
import { ExecutionDetailPage } from './pages/ExecutionDetailPage';
import { NotFoundPage } from './pages/NotFoundPage';
import { AgentsPage } from './pages/Agents';
import { AnalyticsPage } from './pages/Analytics';
import { EventsPage } from './pages/Events';
import { SettingsPage } from './pages/Settings';
import { NAV_ITEMS } from './navigation/routes';

function useIsMobile() {
  const [isMobile, setIsMobile] = useState(() =>
    window.matchMedia('(max-width: 1023px)').matches,
  );

  useEffect(() => {
    const query = window.matchMedia('(max-width: 1023px)');
    const onChange = () => setIsMobile(query.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);

  return isMobile;
}

function MobileNav() {
  return (
    <nav
      aria-label="Mobile navigation"
      className="flex gap-1 overflow-x-auto border-b bg-background px-2 py-1.5"
    >
      {NAV_ITEMS.map((item) => (
        <Link
          key={item.path}
          to={item.path}
          className="shrink-0 rounded-md px-3 py-1.5 text-sm text-muted-foreground hover:bg-accent/30 hover:text-foreground"
        >
          {item.title}
        </Link>
      ))}
    </nav>
  );
}

function Layout({ children }: { children: React.ReactNode }) {
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const isMobile = useIsMobile();
  const location = useLocation();

  useEffect(() => {
    setMobileSidebarOpen(false);
  }, [location.pathname]);

  return (
    <div className="flex h-screen overflow-hidden bg-background">
      {!isMobile && (
        <Sidebar
          collapsed={sidebarCollapsed}
          onToggle={() => setSidebarCollapsed(!sidebarCollapsed)}
        />
      )}
      <div className="flex flex-1 flex-col overflow-hidden">
        {isMobile && <MobileNav />}
        <Header
          sidebarCollapsed={sidebarCollapsed}
          onSidebarToggle={() => setMobileSidebarOpen((open) => !open)}
        />
        <main className="flex-1 overflow-y-auto p-6">
          {children}
        </main>
      </div>
      {isMobile && mobileSidebarOpen && (
        <>
          <div
            className="fixed inset-0 z-40 bg-black/50"
            onClick={() => setMobileSidebarOpen(false)}
            aria-hidden="true"
          />
          <Sidebar
            collapsed={false}
            mobileOpen
            onToggle={() => setMobileSidebarOpen(false)}
          />
        </>
      )}
      <Toaster />
    </div>
  );
}

export default function App() {
  return (
    // Opt in to the react-router v7 behaviors early. Both flags are safe for
    // this app: every navigation is an absolute path, and the splat route only
    // renders NotFoundPage (absolute redirects), so neither the startTransition
    // wrapping nor the splat-relative resolution changes any behavior.
    <BrowserRouter
      future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
    >
      <Layout>
        <Routes>
          <Route path="/" element={<Navigate to="/overview" replace />} />
          <Route path="/overview" element={<OverviewPage />} />
          <Route path="/backlog" element={<BacklogPage />} />
          <Route path="/workflow" element={<WorkflowPage />} />
          <Route path="/executions" element={<ExecutionsPage />} />
          <Route path="/executions/:executionId" element={<ExecutionDetailPage />} />
          <Route path="/agents" element={<AgentsPage />} />
          <Route path="/analytics" element={<AnalyticsPage />} />
          <Route path="/events" element={<EventsPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="*" element={<NotFoundPage />} />
        </Routes>
      </Layout>
    </BrowserRouter>
  );
}
