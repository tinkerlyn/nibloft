# Owner sample on iPad

## First signed install

1. Install the signed build, open Nibloft, and tap **Owner sample** on Home. The screen offers **Sample note**, **Sample PDF**, **Reset sample note and PDF**, and **Connections**.
2. Turn on Airplane Mode and turn Wi-Fi off. Open **Sample note**, tap the bundled paragraph about the river, and type a few words. Your words should appear immediately. Tap **Owner sample** to return.
3. Open **Sample PDF**. The first page of the bundled study handout should appear. Draw across it with Apple Pencil. The blue stroke should stay on the page after you lift the Pencil.
4. Force-quit Nibloft from the app switcher. Relaunch while still offline and reopen both samples. Your words and the blue stroke should still be there.
5. Restore your network connection. In **Connections**, tap **Add a server**, then **Continue with Nibloft**. The confirmation shows `https://app.nibloft.com`. Continue in the system browser, sign in, and approve the device. After the browser closes, tap **Back**. Your name and the hosted address should appear as **Signed in**.
6. Tap **Add a server** again, choose **Another server**, and enter your independent server's HTTPS address. Confirm it, sign in, and approve in the browser. Tap **Back**. Both accounts should appear with their own name and server address.
7. Force-quit and relaunch Nibloft. Return to **Owner sample** and check that both accounts are still listed. With the network off, both should read **Offline**. Confirm that the note and PDF still open, then try **Reset sample note and PDF** if you are done with your edits. Confirm with **Reset**. The original paragraph and unmarked PDF should return, and both accounts should stay listed.
8. Tap **Sign out** under either account. Its entry should disappear. The other account should still be listed after another relaunch.

## Simulator verification

The embedded Release check uses the normal Home and owner sample screens. It types into TextKit, draws with a simulated finger, and relaunches the process to check the restored text and visible ink. It exercises the real system browser, PKCE exchange and Keychain against two temporary HTTPS Nibloft servers. The fixture supplies a simple consent page with a seeded account on each server. After both servers stop, the check verifies the offline labels, reset, and isolated sign-out. The simulator still has its host network connection.

Run `pnpm --filter @nibloft/mobile ios:prebuild` with Associated Domains unset, then:

```sh
NIBLOFT_SIMULATOR_UDID=<assigned-ipad-udid> \
NIBLOFT_IOS_AGENT_DEVICE=<bound-agent-device-command> \
pnpm --filter @nibloft/mobile ios:owner-sample-check
```

The check uses a dedicated ad hoc simulator app and writes `apps/mobile/.ios-build/owner-sample-result.json`. It expects an English UI.

## Signed-device checks still open

- Install and launch the provisioned build and verify that the claimed HTTPS callback returns to it. Confirm the associated domain and expected callback with the hosted and independent servers. The simulator uses the custom scheme and local servers. See [iPad sign-in](sign-in.md).
- Verify production sign-in and consent on both intended servers with the owner's accounts. The hosted web release needs the first-login return fix in [Nibloft PR #133](https://github.com/tinkerlyn/nibloft/pull/133).
- Restart a passcode-protected iPad, unlock it, and verify that both accounts and the sample edits return. The simulator relaunch covers process termination and Keychain persistence in its own entitlement environment.
- Verify real Pencil input and persistence, and repeat the offline checks with the iPad's network switched off. The simulator covers touch input and unavailable server origins.
