import { Component, type ErrorInfo, type ReactNode } from "react";

// A render error would otherwise leave the window blank. Apps keep running in
// their own views, and reloading the page would close them, so this offers to
// draw the screen again instead.
export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("OpenAgora screen failed to render", error, info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="render-error" role="alert">
        <h1>This screen ran into a problem</h1>
        <p>Your apps are still open.</p>
        <pre className="code">{error.message || String(error)}</pre>
        <button type="button" className="btn primary" onClick={() => this.setState({ error: null })}>Try again</button>
      </div>
    );
  }
}
