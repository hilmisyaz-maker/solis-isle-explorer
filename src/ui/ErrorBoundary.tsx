import React from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';
import { getBootStage } from '../core/EventBus';

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
  file: string;
  line: string;
  stage: string;
  stack: string;
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = {
      hasError: false,
      message: '',
      file: 'unknown',
      line: 'unknown',
      stage: 'init',
      stack: '',
    };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    const stack = error?.stack || '';
    const match = stack.match(/(?:https?:\/\/[^\s)]+|\/[^\s)]+|[^\s(]+\.[tj]sx?):(\d+):(\d+)/);
    const full = match?.[0] ?? '';
    const colonLast = full.lastIndexOf(':');
    const colonPrev = full.lastIndexOf(':', colonLast - 1);
    const file = colonPrev > 0 ? full.slice(0, colonPrev) : 'unknown';
    const line = match ? `${match[1]}:${match[2]}` : 'unknown';
    return {
      hasError: true,
      message: error?.message || String(error),
      file,
      line,
      stage: getBootStage(),
      stack,
    };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error('[ErrorBoundary] Uncaught React render error:', error, info.componentStack);
  }

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <div
        data-testid="react-error-boundary"
        className="fixed inset-0 z-[100] flex items-center justify-center bg-slate-950 p-4 text-slate-100"
      >
        <div className="w-full max-w-lg rounded-xl border border-red-500/60 bg-slate-900 p-5 shadow-2xl">
          <div className="flex items-center gap-2.5 text-red-400">
            <AlertTriangle className="h-5 w-5 shrink-0" />
            <h1 className="font-display text-base font-bold tracking-wider">
              SOLIS ISLE — RUNTIME RECOVERY
            </h1>
          </div>
          <p className="mt-2 font-mono-num text-xs text-red-200">{this.state.message}</p>
          <div className="mt-2 grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 rounded border border-red-500/30 bg-slate-950/80 px-2.5 py-1.5 font-mono-num text-[10px]">
            <span className="text-slate-400">STAGE</span>
            <span className="truncate text-amber-300">{this.state.stage}</span>
            <span className="text-slate-400">FILE</span>
            <span className="truncate text-slate-200">{this.state.file}</span>
            <span className="text-slate-400">LINE</span>
            <span className="text-slate-200">{this.state.line}</span>
          </div>
          {this.state.stack && (
            <pre className="mt-3 max-h-40 overflow-auto rounded border border-slate-800 bg-slate-950 p-2.5 font-mono-num text-[10px] text-slate-400">
              {this.state.stack}
            </pre>
          )}
          <div className="mt-4 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="flex min-h-[44px] items-center gap-2 rounded-lg bg-sky-500 px-4 text-xs font-bold text-slate-950 hover:bg-sky-400"
            >
              <RotateCcw className="h-4 w-4" />
              Reload Solis Isle
            </button>
          </div>
        </div>
      </div>
    );
  }
}
