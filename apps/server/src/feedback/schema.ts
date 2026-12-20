import { blob, index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { users } from "../db/schema.js";

export const feedbackSubmissions = sqliteTable("feedback_submissions", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(),
  title: text("title").notNull(),
  body: text("body").notNull(),
  upstreamId: text("upstream_id"),
  createdAt: text("created_at").notNull(),
}, (t) => [index("feedback_submissions_owner").on(t.userId, t.createdAt, t.id)]);

export const feedbackAttachments = sqliteTable("feedback_attachments", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  submissionId: text("submission_id").references(() => feedbackSubmissions.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  data: blob("data", { mode: "buffer" }).notNull(),
  createdAt: text("created_at").notNull(),
}, (t) => [index("feedback_attachments_owner").on(t.userId, t.submissionId, t.createdAt)]);

export const feedbackOperations = sqliteTable("feedback_operations", {
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  id: text("id").notNull(),
  bodyHash: text("body_hash").notNull(),
  resourceId: text("resource_id").notNull(),
  result: text("result"),
  createdAt: text("created_at").notNull(),
}, (t) => [primaryKey({ columns: [t.userId, t.id] })]);

export const feedbackFollows = sqliteTable("feedback_follows", {
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  postId: text("post_id").notNull(),
  createdAt: text("created_at").notNull(),
}, (t) => [primaryKey({ columns: [t.userId, t.postId] }), index("feedback_follows_post").on(t.postId, t.createdAt)]);

export const feedbackPreferences = sqliteTable("feedback_preferences", {
  userId: text("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  comments: integer("comments", { mode: "boolean" }).notNull().default(true),
  status: integer("status", { mode: "boolean" }).notNull().default(true),
});

export const feedbackWebhookEvents = sqliteTable("feedback_webhook_events", {
  id: text("id").primaryKey(),
  createdAt: text("created_at").notNull(),
});

export const feedbackNotifications = sqliteTable("feedback_notifications", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  eventId: text("event_id").notNull().references(() => feedbackWebhookEvents.id),
  postId: text("post_id").notNull(),
  commentId: text("comment_id"),
  kind: text("kind").notNull(),
  read: integer("read", { mode: "boolean" }).notNull().default(false),
  createdAt: text("created_at").notNull(),
}, (t) => [index("feedback_notifications_owner").on(t.userId, t.createdAt, t.id)]);
