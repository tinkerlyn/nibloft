import { requireOptionalNativeModule } from "expo";

export type Authorization = "undetermined" | "denied" | "authorized" | "provisional";
type NotificationWork =
  | { kind: "token" }
  | { kind: "remote"; payload: string; completion?: string; receivedAt?: string; presented?: string }
  | { kind: "tapRemote"; payload: string }
  | { kind: "tapLocal"; id: string; reminder?: "1" };

export type DeliveredNotification = {
  id: string;
  installationId?: string;
  eventHandle?: string;
  eventHandles?: string[];
  remote?: boolean;
  deliveredAt?: number;
  reminderDue?: number;
};
export type ScheduledAlert = {
  id: string;
  dueAt?: number;
  target?: string;
  installationId?: string;
  title?: string;
  body?: string;
};

type Notifications = {
  addListener(event: "notificationWork", listener: () => void): { remove(): void };
  authorization(): Promise<Authorization>;
  requestAuthorization(): Promise<void>;
  isForeground(): Promise<boolean>;
  register(): Promise<void>;
  token(): Promise<{ value?: string; status?: "unavailable" }>;
  drain(): Promise<NotificationWork[]>;
  completeBackground(ticket: string, changed: boolean): Promise<void>;
  schedule(id: string, title: string, body: string, due: number | null, target: string | null, installationId?: string, handles?: string[]): Promise<boolean>;
  associate(installationId: string, handles: string[]): Promise<void>;
  scheduled(): Promise<string[]>;
  scheduledAlerts(): Promise<ScheduledAlert[]>;
  delivered(): Promise<DeliveredNotification[]>;
  removeScheduled(ids: string[]): Promise<void>;
  removeDelivered(ids: string[]): Promise<void>;
  setSuppressed(targets: string[]): Promise<void>;
  /** The number on the app's icon. 0 takes it away. */
  setBadge(count: number): Promise<void>;
  ensureKey(slot: string): Promise<string>;
  readKey(slot: string): Promise<string | null>;
  deleteKey(slot: string): Promise<void>;
  sign(slot: string, bytes: string): Promise<string>;
  hmac(secret: string, bytes: string): Promise<string>;
};

export const notifications = requireOptionalNativeModule<Notifications>("NibloftNotifications");
