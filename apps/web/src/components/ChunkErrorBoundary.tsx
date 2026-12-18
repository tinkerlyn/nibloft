import { Component, type ReactNode } from "react";
import { t } from "@nibloft/shared";
import { isChunkLoadError, reloadForNewVersion, type StaleChunkOutcome } from "../lib/staleChunk";
import { Button } from "./ui";

interface Props {
  children: ReactNode;
  /** A new value (the place the person went to) tries again. */
  resetOn?: unknown;
}

interface State {
  error: unknown;
  failed: boolean;
  reloading: boolean;
  resetOn: unknown;
}

/**
 * A screen loaded as it is opened can fail to load: because a new version was deployed (the tab then reloads, see
 * lib/staleChunk.ts) or because the server can't be reached. Instead of an empty window, a message with a way to try
 * again. Any other error goes on to the next boundary.
 */
export class ChunkErrorBoundary extends Component<Props, State> {
  state: State = { error: null, failed: false, reloading: false, resetOn: this.props.resetOn };

  static getDerivedStateFromProps(props: Props, state: State) {
    return props.resetOn === state.resetOn ? null : { error: null, failed: false, reloading: false, resetOn: props.resetOn };
  }

  static getDerivedStateFromError(error: unknown) {
    return { error, failed: true };
  }

  componentDidCatch(error: unknown) {
    if (!isChunkLoadError(error)) return;
    this.setState({ reloading: true });
    void reloadForNewVersion().then((outcome: StaleChunkOutcome) => {
      if (outcome !== "reloaded") this.setState({ reloading: false });
    });
  }

  render() {
    if (!this.state.failed) return this.props.children;
    if (!isChunkLoadError(this.state.error)) throw this.state.error;
    if (this.state.reloading) return <div className="flex h-full items-center justify-center text-sm text-neutral-500">{t("common.loading")}</div>;
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-4 text-center text-sm text-neutral-500" role="alert">
        <p>{t("offline.screenFailed")}</p>
        <Button onClick={() => window.location.reload()}>{t("offline.reload")}</Button>
      </div>
    );
  }
}
