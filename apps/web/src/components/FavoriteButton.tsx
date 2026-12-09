import { Star } from "lucide-react";
import { t, type PageSummary } from "@nibloft/shared";
import { usePageActions } from "../lib/pageActions";
import { Button } from "./ui";

export function FavoriteButton({ page }: { page: PageSummary }) {
  const { starred, toggleFavorite } = usePageActions(page);
  const label = starred ? t("favorites.remove") : t("favorites.add");
  return (
    <Button variant="ghost" onClick={toggleFavorite} title={label} aria-label={label} aria-pressed={starred}>
      <Star size={16} className={starred ? "fill-amber-400 text-amber-400" : ""} />
    </Button>
  );
}
