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
import { SettingsLayout } from './pages/settings/SettingsLayout';
import { ProjectsSection } from './pages/settings/ProjectsSection';
import { ProvidersSection } from './pages/settings/ProvidersSection';
import { ExecutionSection } from './pages/settings/ExecutionSection';
import { SecuritySection } from './pages/settings/SecuritySection';
import { ApplicationSection } from './pages/settings/ApplicationSection';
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
    <BrowserRouter>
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
          {/* Settings is a configuration center: the index lands on Projects,
              every section renders at its own URL, and the legacy paths
              redirect to their replacements. Unknown sections fall back to
              Projects so a stale link never dead-ends. */}
          <Route path="/settings" element={<SettingsLayout />}>
            <Route index element={<Navigate to="/settings/projects" replace />} />
            <Route path="projects" element={<ProjectsSection />} />
            <Route path="providers" element={<ProvidersSection />} />
            <Route path="execution" element={<ExecutionSection />} />
            <Route path="security" element={<SecuritySection />} />
            <Route path="application" element={<ApplicationSection />} />
            <Route path="general" element={<Navigate to="/settings/application" replace />} />
            <Route path="models" element={<Navigate to="/settings/providers" replace />} />
            <Route path="*" element={<Navigate to="/settings/projects" replace />} />
          </Route>
          <Route path="*" element={<NotFoundPage />} />
        </Routes>
      </Layout>
    </BrowserRouter>
  );
}
