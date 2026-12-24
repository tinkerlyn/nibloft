import { sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { users } from "./schema.js";

/** One confirmed identity per local account. Legacy bare subjects have no issuer and stay in users. */
export const ssoIdentities = sqliteTable(
  "sso_identities",
  {
    userId: text("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
    // The verified OIDC issuer. For Entra it is the canonical v2 issuer for the verified tenant.
    issuer: text("issuer").notNull(),
    // The exact OIDC subject, or the directory object ID for Entra.
    subject: text("subject").notNull(),
  },
  (table) => [uniqueIndex("sso_identities_issuer_subject_unique").on(table.issuer, table.subject)],
);
