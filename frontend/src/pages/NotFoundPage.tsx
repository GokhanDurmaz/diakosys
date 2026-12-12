import { useNavigate } from 'react-router-dom';
import { AlertCircle } from 'lucide-react';
import { Button } from '../components/ui/button';

export function NotFoundPage() {
  const navigate = useNavigate();

  return (
    <div className="space-y-4" data-testid="not-found-page">
      <div className="flex items-center gap-2">
        <AlertCircle className="h-5 w-5 text-destructive" />
        <h1 className="text-3xl font-bold tracking-tight">Page not found</h1>
      </div>
      <p className="text-muted-foreground">
        The requested page does not exist. Use the sidebar or the dashboard to continue.
      </p>
      <Button variant="outline" onClick={() => navigate('/overview')}>
        Return to dashboard
      </Button>
    </div>
  );
}
