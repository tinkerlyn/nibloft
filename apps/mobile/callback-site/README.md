# Host the iPad sign-in callback

Set `NIBLOFT_APPLE_TEAM_ID` and `NIBLOFT_IOS_BUNDLE_ID` to the values used to sign the iPad app, then run this command from the repository root.

```sh
node apps/mobile/callback-site/render-association.mjs > apple-app-site-association
```

Use the application identifier in the signed app's `application-identifier` entitlement to check the generated ID. For this app it is the Apple team ID followed by a period and the bundle ID. If the domain already has an association file, merge the relevant entries into its existing JSON.

| HTTPS path on `nibloft.com` | File | HTTP response |
| --- | --- | --- |
| `/.well-known/apple-app-site-association` | Generated `apple-app-site-association`, with no file extension | `200 OK`, `Content-Type: application/json` |
| `/ipad/callback` | `callback.html` | `200 OK`, `Content-Type: text/html; charset=utf-8`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store` |

Serve both paths directly with a publicly trusted TLS certificate, no redirects and no authentication. Apple's CDN must be able to fetch the association file from all locations. Keep the fallback path free of analytics, external resources and scripts. Configure the CDN and origin to omit the callback query from access logs and telemetry. The static page keeps the URL in the browser and gives the user a way to return to the app manually.

Check the origin and Apple's CDN after publishing.

```sh
curl -fsS -D - -o /tmp/nibloft-aasa-origin https://nibloft.com/.well-known/apple-app-site-association
curl -fsS -D - -o /tmp/nibloft-aasa-apple https://app-site-association.cdn-apple.com/a/v1/nibloft.com
jq -S '{webcredentials, applinks}' /tmp/nibloft-aasa-apple
curl -fsS -D - -o /dev/null https://nibloft.com/ipad/callback
```

Check for status 200, the expected content types, the same signed app identifier in both services, and the exact callback path in `applinks`. The CDN can lag behind the origin. Reinstall the signed app after the CDN has updated and test the HTTPS browser callback on an iPad. A long press on the bare callback link in Notes can also verify that the device offers to open it in Nibloft. [Apple's universal-link diagnostics](https://developer.apple.com/documentation/technotes/tn3155-debugging-universal-links)
