# Nibloft for iPad

- Work in your assigned `src/<feature>/`, `modules/<name>/` and test paths. Keep page-type fixtures in `test/fixtures/page-types/` and feature-only test data with its tests.
- The integrator owns `package.json`, the workspace lockfile, Expo and native configuration, entitlements, Metro and `src/navigation/MobileApp.tsx`. Ask the integrator for dependency, entitlement and route changes.
- Use native React Native or Swift views. Keep WebViews out of the app.
- Run `pnpm --filter @nibloft/mobile test` and `pnpm --filter @nibloft/mobile typecheck`. Use `ios:prebuild` after native changes, `ios:debug` for Metro and `ios:smoke` for the embedded Release gate. Set `NIBLOFT_SIMULATOR_UDID` to your assigned iPadOS 26 simulator for the smoke runner. Leave other simulators alone.
- Keep generated `ios/` out of git. Put lasting native changes in the owning module or an Expo config plugin.
