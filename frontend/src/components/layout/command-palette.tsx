import { useEffect, useRef, useState, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { X, ArrowRight } from 'lucide-react';
import { cn } from '../../theme/hooks';

interface NavItem {
  title: string;
  href: string;
  icon?: React.ReactNode;
}

const NAV_ITEMS: NavItem[] = [
  { title: 'Overview', href: '/overview', icon: <span className="text-lg">📊</span> },
  { title: 'Backlog', href: '/backlog', icon: <span className="text-lg">📋</span> },
  { title: 'Workflow', href: '/workflow', icon: <span className="text-lg">🔄</span> },
  { title: 'Executions', href: '/executions', icon: <span className="text-lg">▶️</span> },
  { title: 'Agents', href: '/agents', icon: <span className="text-lg">⚡</span> },
  { title: 'Analytics', href: '/analytics', icon: <span className="text-lg">📈</span> },
  { title: 'Events', href: '/events', icon: <span className="text-lg">⌨️</span> },
  { title: 'Settings', href: '/settings', icon: <span className="text-lg">⚙️</span> },
];

interface CommandPaletteProps {
  isOpen: boolean;
  onClose: () => void;
}

export function CommandPalette({ isOpen, onClose }: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();

  // Focus input when opened
  useEffect(() => {
    if (isOpen && inputRef.current) {
      inputRef.current.focus();
    }
  }, [isOpen]);

  // Filter items based on query
  const filteredItems = NAV_ITEMS.filter(item =>
    item.title.toLowerCase().includes(query.toLowerCase())
  );

  // Handle keyboard navigation
  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        setSelectedIndex(prev =>
          prev < filteredItems.length - 1 ? prev + 1 : prev
        );
        break;
      case 'ArrowUp':
        e.preventDefault();
        setSelectedIndex(prev => prev > 0 ? prev - 1 : prev);
        break;
      case 'Enter':
        e.preventDefault();
        if (filteredItems[selectedIndex]) {
          navigate(filteredItems[selectedIndex].href);
          onClose();
        }
        break;
      case 'Escape':
        e.preventDefault();
        onClose();
        break;
    }
  }, [filteredItems, selectedIndex, navigate, onClose]);

  // Close on Escape
  useEffect(() => {
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };

    if (isOpen) {
      document.addEventListener('keydown', handleEsc);
    }

    return () => {
      document.removeEventListener('keydown', handleEsc);
    };
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-24 bg-black/50"
      onClick={onClose}
    >
      <div
        ref={containerRef}
        className="w-full max-w-md rounded-lg border bg-background shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Input */}
        <div className="flex items-center gap-2 border-b p-3">
          <span className="text-sm text-muted-foreground">⌘K</span>
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Type a command or search..."
            className="flex-1 bg-transparent outline-none text-sm"
          />
          <button onClick={onClose} className="text-muted-foreground hover:text-foreground">
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Results */}
        <ul className="max-h-64 overflow-y-auto p-2">
          {filteredItems.length === 0 ? (
            <li className="py-8 text-center text-sm text-muted-foreground">
              No results found
            </li>
          ) : (
            filteredItems.map((item, index) => (
              <li key={item.href}>
                <button
                  onClick={() => {
                    navigate(item.href);
                    onClose();
                  }}
                  className={cn(
                    'flex w-full items-center gap-3 rounded-md px-3 py-2 text-left transition-colors',
                    index === selectedIndex
                      ? 'bg-primary text-primary-foreground'
                      : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground'
                  )}
                >
                  <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-muted">
                    {item.icon}
                  </span>
                  <div className="flex-1">
                    <span className="text-sm font-medium">{item.title}</span>
                  </div>
                  <ArrowRight className="h-4 w-4 opacity-50" />
                </button>
              </li>
            ))
          )}
        </ul>

        {/* Keyboard hints */}
        <div className="border-t p-3">
          <div className="flex flex-wrap gap-x-4 gap-y-2 text-xs text-muted-foreground">
            <span className="flex items-center gap-1">
              <kbd className="rounded border bg-muted px-1.5 py-0.5 font-mono text-[10px]">↑</kbd>
              <kbd className="rounded border bg-muted px-1.5 py-0.5 font-mono text-[10px]">↓</kbd>
              Navigate
            </span>
            <span className="flex items-center gap-1">
              <kbd className="rounded border bg-muted px-1.5 py-0.5 font-mono text-[10px]">↵</kbd>
              Select
            </span>
            <span className="flex items-center gap-1">
              <kbd className="rounded border bg-muted px-1.5 py-0.5 font-mono text-[10px]">Esc</kbd>
              Close
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
