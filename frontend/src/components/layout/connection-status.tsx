import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, XCircle, RefreshCw } from 'lucide-react';
import { Badge } from '../ui/badge';
import { cn } from '../../theme/hooks';
import { liveEvents, type LiveConnectionState } from '../../api/live-events';

export interface ConnectionState extends LiveConnectionState {}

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
    return liveEvents.subscribeConnection((state) => {
      setConnectionState(state);
      onStatusChangeRef.current?.({
        status: state.status,
        message: state.message,
        lastEventId: state.lastEventId,
      });
    });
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
      default:
        return 'bg-gray-500/10 text-gray-500 border-gray-500/20';
    }
  };

  // The full message fits in the header on desktop. On a phone the header is
  // already full, so the badge shrinks to the state name and the message stays
  // available to screen readers.
  const shortStatus = connectionState.status === 'connected' ? 'Live' : connectionState.status;

  return (
    <div
      className="flex items-center gap-2 px-2 py-1 rounded-md border bg-muted/30"
      data-testid="connection-status"
      data-status={connectionState.status}
    >
      {getStatusIcon()}
      <Badge
        variant="outline"
        className={cn('text-xs', getStatusColor())}
        data-testid="sse-badge"
        aria-label={connectionState.message || 'Connecting...'}
      >
        <span className="hidden sm:inline">{connectionState.message || 'Connecting...'}</span>
        <span className="sm:hidden">{shortStatus}</span>
      </Badge>
    </div>
  );
}
