import { lazy, Suspense, useEffect } from "react";
import { Route, useSearchParams } from "react-router-dom";
import { t } from "@nibloft/shared";
import { feedbackApi, feedbackParams } from "./api";

const FeedbackPage = lazy(() => import("./FeedbackPage").then((module) => ({ default: module.FeedbackPage })));

export function feedbackRoutes() {
  const fallback = (
    <p className="p-6" role="status">
      {t("common.loading")}
    </p>
  );
  return (
    <>
      <Route
        path="/feedback/*"
        element={
          <Suspense fallback={fallback}>
            <FeedbackPage />
          </Suspense>
        }
      />
      <Route
        path="/roadmap/*"
        element={
          <Suspense fallback={fallback}>
            <FeedbackPage key="roadmap" base="/roadmap" />
          </Suspense>
        }
      />
    </>
  );
}

/** Only mounted after normal Nibloft sign-in. The server validates the final app or landing destination. */
export function FeedbackReturn() {
  const [params] = useSearchParams();
  const returnTo = params.get("returnTo") ?? undefined;
  useEffect(() => {
    window.location.replace(`${feedbackApi}/return${feedbackParams({ returnTo })}`);
  }, [returnTo]);
  return (
    <p className="p-6" role="status">
      {t("common.loading")}
    </p>
  );
}
