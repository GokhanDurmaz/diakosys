import { useState, useEffect, useRef } from 'react';
import { CheckCircle2, XCircle, RefreshCw, Wifi } from 'lucide-react';
import { Badge } from '../ui/badge';
import { cn } from '../../theme/hooks';

export interface ConnectionState {
  status: 'connected' | 'connecting' | 'reconnecting' | 'disconnected' | 'polling';
  lastEventId?: string;
  message?: string;
}

interface ConnectionStatusProps {
  onStatusChange?: (status: ConnectionState) => void;
}

export function ConnectionStatus({ onStatusChange }: ConnectionStatusProps) {
  const [connectionState, setConnectionState] = useState<ConnectionState>({
    status: 'connecting',
    message: 'Establishing connection...',
  });

  const onStatusChangeRef = useRef(onStatusChange);

  useEffect(() => {
    onStatusChangeRef.current = onStatusChange;
  }, [onStatusChange]);

  useEffect(() => {
    const eventSource = new EventSource('/api/events');

    eventSource.onopen = () => {
      console.log('[SSE] Connection opened');
      setConnectionState({
        status: 'connected',
        message: 'Live updates active',
      });
    };

    eventSource.onerror = () => {
      // EventSource reconnects automatically and preserves Last-Event-ID.
      // Creating another EventSource here would duplicate connections and
      // discard the browser's replay position.
      if (eventSource.readyState === EventSource.CLOSED) {
        setConnectionState({
          status: 'disconnected',
          message: 'Disconnected from server',
        });
      } else {
        setConnectionState({
          status: 'reconnecting',
          message: 'Reconnecting...',
        });
      }
    };

    eventSource.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);

        setConnectionState({
          status: 'connected',
          message: 'Live updates active',
        });

        onStatusChangeRef.current?.({
          status: 'connected',
          lastEventId: data.id,
          message: `Received ${data.eventType}`,
        });
      } catch (e) {
        console.error('[SSE] Failed to parse event:', e);
      }
    };

    return () => {
      eventSource.close();
    };
  }, []);

  const getStatusIcon = () => {
    switch (connectionState.status) {
      case 'connected':
        return <CheckCircle2 className="h-4 w-4 text-green-500" />;
      case 'connecting':
        return <RefreshCw className="h-4 w-4 text-blue-500 animate-spin" />;
      case 'reconnecting':
        return <RefreshCw className="h-4 w-4 text-yellow-500 animate-pulse" />;
      case 'disconnected':
        return <XCircle className="h-4 w-4 text-red-500" />;
      case 'polling':
        return <Wifi className="h-4 w-4 text-orange-500" />;
      default:
        return null;
    }
  };

  const getStatusColor = () => {
    switch (connectionState.status) {
      case 'connected':
        return 'bg-green-500/10 text-green-500 border-green-500/20';
      case 'connecting':
        return 'bg-blue-500/10 text-blue-500 border-blue-500/20';
      case 'reconnecting':
        return 'bg-yellow-500/10 text-yellow-500 border-yellow-500/20';
      case 'disconnected':
        return 'bg-red-500/10 text-red-500 border-red-500/20';
      case 'polling':
        return 'bg-orange-500/10 text-orange-500 border-orange-500/20';
      default:
        return 'bg-gray-500/10 text-gray-500 border-gray-500/20';
    }
  };

  return (
    <div className="flex items-center gap-2 px-2 py-1 rounded-md border bg-muted/30" data-testid="connection-status">
      {getStatusIcon()}
      <Badge variant="outline" className={cn('text-xs', getStatusColor())} data-testid="sse-badge">
        {connectionState.message || 'Connecting...'}
      </Badge>
    </div>
  );
}
