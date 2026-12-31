import { Component, type ErrorInfo, type ReactNode } from "react";

interface Props {
  children: ReactNode;
  /** Short label shown in the fallback so the owner can tell which surface broke. */
  label?: string;
}

interface State {
  error: Error | null;
  /** Remount the subtree when the route (or a "Try again" click) changes. */
  resetKey: number;
}

/**
 * Catches render-time exceptions in a route subtree and shows a readable
 * fallback instead of leaving the page blank. Project 89's blank Social Media
 * tab was an uncaught TypeError thrown while rendering the hub; a boundary
 * turns that class of bug into an actionable message.
 */
export default class PageErrorBoundary extends Component<Props, State> {
  state: State = { error: null, resetKey: 0 };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // Surface the stack in the console for whoever is debugging the page.
    console.error("[PageErrorBoundary]", this.props.label ?? "route", error, info.componentStack);
  }

  private retry = () => {
    this.setState(s => ({ error: null, resetKey: s.resetKey + 1 }));
  };

  render(): ReactNode {
    if (this.state.error) {
      return (
        <div className="flex min-h-[50vh] items-center justify-center p-6" role="alert">
          <div className="w-full max-w-lg rounded-xl border border-border bg-card p-6">
            <h2 className="text-lg font-semibold text-foreground">This page hit an unexpected error</h2>
            <p className="mt-2 text-sm text-muted-foreground">
              The rest of the app is still available. The error has been logged to the browser console
              {this.props.label ? ` (surface: ${this.props.label})` : ""}.
            </p>
            <pre className="mt-3 max-h-40 overflow-auto rounded-lg bg-secondary/60 p-3 text-xs text-destructive">
              {this.state.error.message}
            </pre>
            <div className="mt-4 flex gap-2">
              <button
                type="button"
                onClick={this.retry}
                className="rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground hover:bg-primary/90"
              >
                Try again
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="rounded-lg border border-border px-4 py-2 text-sm font-semibold text-foreground hover:bg-secondary"
              >
                Reload page
              </button>
            </div>
          </div>
        </div>
      );
    }
    return <div key={this.state.resetKey} className="contents">{this.props.children}</div>;
  }
}