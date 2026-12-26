import { Component, type ReactNode } from "react";
import { t } from "@nibloft/shared";
import { isChunkLoadError } from "../lib/staleChunk";
import { Button } from "./ui";

interface Props {
  children: ReactNode;
  /** A new value (the section opened) tries again. */
  resetOn: unknown;
}

interface State {
  error: unknown;
  failed: boolean;
  resetOn: unknown;
}

/**
 * One section of the administration or of My account that can't be drawn says so in its place: the menu, the other
 * sections and the rest of the window stay. A file that fails to load goes on to ChunkErrorBoundary, which knows what
 * to do about it.
 */
export class SectionErrorBoundary extends Component<Props, State> {
  state: State = { error: null, failed: false, resetOn: this.props.resetOn };

  static getDerivedStateFromProps(props: Props, state: State) {
    return props.resetOn === state.resetOn ? null : { error: null, failed: false, resetOn: props.resetOn };
  }

  static getDerivedStateFromError(error: unknown) {
    return { error, failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    if (isChunkLoadError(this.state.error)) throw this.state.error;
    return (
      <div className="flex flex-col items-start gap-3 text-sm text-neutral-600 dark:text-neutral-400" role="alert" data-section-failed>
        <p>{t("settings.sectionFailed")}</p>
        <Button onClick={() => window.location.reload()}>{t("offline.reload")}</Button>
      </div>
    );
  }
}
