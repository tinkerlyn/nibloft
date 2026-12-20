# Feedback in the Nibloft app

On an instance with native feedback enabled, select the speech-bubble icon beside the account menu. **Ideas and requests** lists public items and can be filtered by board, status, and tag. Use **Roadmap** for the public status columns. Open an item to read its description and discussion or copy its direct link. For an item opened from a list, Back or Escape returns to that list and keeps its filters.

Anyone can read the public board and roadmap. A signed-in, eligible account with a verified email can vote, follow, comment, or reply. The ordinary Nibloft sign-in returns to the feedback or roadmap context that opened it, including a supported landing-site page. **Help center** and **Changelog** open the matching language on nibloft.com.

Under **New feedback**, a feature suggestion is considered for public display after moderation. Similar suggestions appear while you enter a title. Bug reports are private and can include three PNG, JPEG, or WebP files of up to 5 MiB each. Remove confidential information before attaching a file. **My submissions** shows your reports, their status, and your own attachment downloads. Open a saved submission to retry interrupted delivery.

**Following** lists the published items you follow. **Inbox** shows status and discussion notifications with links back to the app. **Notification preferences** controls those two types of in-app notices. Private data is scoped to the live account. Feedback requests do not fall back to the offline cache, and a failed submission or comment keeps its draft while the dialog is open.

## Local preview and verification

Use a local server with the feedback integration enabled, following the [API and configuration contract](native-feedback-api.md). Set the app origin to the address opened in the browser so that same-origin writes can be accepted. The standard web dev server (`pnpm --filter @nibloft/web dev`) opens on `http://localhost:5173`. Visit `/feedback` or `/roadmap`. Use disposable, verified test accounts and a local bridge or fixture for mutation checks.

When testing the landing on `http://localhost:3323`, set `APP_URL=http://localhost:5173` and `FEEDBACK_LANDING_ORIGIN=http://localhost:3323` on the backend. Vite passes native feedback through to Fastify's CORS policy. With the local servers running, verify the allowed and refused preflights with `node apps/web/test/native-feedback-dev-cors.mjs` from the repository root.

The web client tests cover live account checks, session-scoped transport, offline rejection, retry cooldowns, URL encoding, and attachment limits.

```sh
pnpm --filter @nibloft/web test native-feedback
pnpm typecheck
pnpm lint
pnpm i18n:check
```
