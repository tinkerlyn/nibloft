import { Component, type ReactNode } from "react";

interface Props {
  children: ReactNode;
  fallback?: ReactNode;
  resetOn?: unknown;
}

/** Keeps a broken plugin component out of the rest of the app. A new registration can try again. */
export class PluginBoundary extends Component<Props, { failed: boolean; resetOn: unknown }> {
  state = { failed: false, resetOn: this.props.resetOn };

  static getDerivedStateFromProps(props: Props, state: { resetOn: unknown }) {
    return props.resetOn === state.resetOn ? null : { failed: false, resetOn: props.resetOn };
  }

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? (this.props.fallback ?? null) : this.props.children;
  }
}
