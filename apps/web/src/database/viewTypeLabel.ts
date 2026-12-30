import { t, type MessageKey, type ViewType } from "@nibloft/shared";

export const viewTypeLabel = (type: ViewType) => t(`view.${type}` as MessageKey);
