import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { DELIVERY_REASONS, dateTimeFormat, t, type DeliveryReason, type FailingLinkProvider, type GivenUpDelivery } from "@nibloft/shared";
import { api } from "../lib/api";
import { Button, ErrorText } from "../components/ui";

const key = ["admin", "event-deliveries"];

const reasonText = (error: string | null) =>
  (DELIVERY_REASONS as readonly (string | null)[]).includes(error) ? t(`deliveries.reason.${error as DeliveryReason}`) : (error ?? "—");

/** What should have followed a change and was given up, and who doesn't answer about web links. Shown only while there is any, so usually nothing. */
export function EventDeliveriesAdmin() {
  const qc = useQueryClient();
  const list = useQuery({
    queryKey: key,
    queryFn: () => api<{ deliveries: GivenUpDelivery[]; linkProviders: FailingLinkProvider[] }>("/admin/event-deliveries"),
  });
  const act = useMutation({
    mutationFn: ({ id, again }: { id: number; again: boolean }) =>
      again ? api(`/admin/event-deliveries/${id}/retry`, { method: "POST" }) : api(`/admin/event-deliveries/${id}`, { method: "DELETE" }),
    onSettled: () => qc.invalidateQueries({ queryKey: key }),
  });
  const { deliveries = [], linkProviders = [] } = list.data ?? {};
  if (!deliveries.length && !linkProviders.length && !list.error) return null;
  const time = (iso: string) => dateTimeFormat({ dateStyle: "short", timeStyle: "short" }).format(new Date(iso));
  return (
    <section data-deliveries-admin>
      <h2 className="mb-1 text-lg font-semibold">{t("deliveries.title")}</h2>
      {deliveries.length > 0 && <p className="mb-3 text-sm text-neutral-500">{t("deliveries.help")}</p>}
      <ErrorText error={act.error ?? list.error} />
      <ul className="divide-y divide-neutral-200 rounded-lg border border-neutral-200 text-sm dark:divide-neutral-800 dark:border-neutral-800">
        {linkProviders.map((p) => (
          <li key={p.id} className="px-3 py-2.5" data-link-provider={p.id}>
            <span className="font-medium">{t("deliveries.links", { name: p.name })}</span>
            <div className="text-neutral-600 dark:text-neutral-400">
              {t("deliveries.linksSince", { time: time(p.since), next: time(p.nextAt) })} · {t("deliveries.attempts", { count: p.attempts })}
            </div>
            <div className="text-xs break-words text-neutral-500">{reasonText(p.error)}</div>
          </li>
        ))}
        {deliveries.map((d) => (
          <li key={d.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3 py-2.5">
            <div className="min-w-0">
              <span className="font-medium">{d.handler}</span>
              <div className="text-neutral-600 dark:text-neutral-400">
                {t("deliveries.change", { time: time(d.at) })} · {t("deliveries.attempts", { count: d.attempts })}
              </div>
              <div className="text-xs break-words text-neutral-500">{reasonText(d.error)}</div>
            </div>
            <div className="flex gap-2">
              <Button variant="ghost" disabled={act.isPending} onClick={() => act.mutate({ id: d.id, again: true })}>
                {t("common.tryAgain")}
              </Button>
              <Button variant="ghost" disabled={act.isPending} onClick={() => act.mutate({ id: d.id, again: false })}>
                {t("deliveries.dismiss")}
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
