# App Review notes for Nibloft for iPad

## Hosted demo

1. Open Nibloft, choose **Continue with Nibloft**, and confirm **https://app.nibloft.com**. Tap **Continue** to open the server's secure sign-in sheet.
2. Enter the review account supplied privately in App Store Connect. The account field is `<HOSTED_REVIEW_ACCOUNT>` and the password field is `<HOSTED_REVIEW_PASSWORD>`. Approve the iPad session on the server's consent screen. The system returns to the app, where the workspace syncs.
3. Use a separate disposable account, `<DELETION_REVIEW_ACCOUNT>`, and its private password, `<DELETION_REVIEW_PASSWORD>`, to test account deletion. Keep a working hosted demo account available for the rest of the review.

The signed build uses the app's claimed HTTPS callback. The owner must supply the final bundle identifier `<APP_STORE_BUNDLE_IDENTIFIER>`, verify the claimed callback on a signed iPad, and confirm the hosted server accepts the installed client's redirect. See the [sign-in implementation](../src/auth/SignInScreen.tsx) and [sign-in guide](../docs/sign-in.md).

## Self-hosted sign-in

Choose **Another server**, enter the full HTTPS address for a reachable Nibloft installation, and tap **Continue**. Check the resolved server address, tap **Continue** again, sign in with an account on that installation and approve the device. The instance must advertise a compatible mobile API and allow the installed client's claimed HTTPS redirect. The server handles sign-in and any second factor or passkey through the system browser sheet. The iPad keeps each account's session and offline workspace separate. See the [connection contract](../docs/connection.md).

## Account deletion

Open the account menu and choose **My account**. In the account screen, open the delete action at the bottom. Review the effects and any unsent work. The sheet can export eligible unsent edits and shows whether there are pending files to save separately. Enter the account email, choose **Delete my account for good**, and complete the server's fresh verification in the browser sheet. See [My account](../src/account/preferences/AccountScreen.tsx) and the [deletion sheet](../src/account/deletion/AccountDeletionRow.tsx).

The server deletes the account, its sessions and memberships, and spaces that are personal or have no other members. Content authored in remaining shared spaces and the deletion audit record remain. The server blocks deletion if the user is the last administrator with other users present or is the only owner of an in-use workspace or of a team. Transfer ownership or appoint another administrator before retrying. A team's only owner asks an administrator of the server, who can delete the account and name the next owner. The app removes the local account and replica when deletion is confirmed. If the reply is lost, it checks the device session and offers export or discard when unsent work remains. See the [server transaction](../../server/src/mobile/parity/account-admin/delete-account.ts) and [iPad deletion flow](../src/account/deletion/README.md).

## Sharing and offline use

The iPad page menu has **Copy link**. It copies the selected server's ordinary page address and leaves sharing permissions in place. Use the connected server's web app to grant access or publish a public link. An ordinary private link requires an authorized account. A public link opens a read-only browser view without a Nibloft account. The owner's settings control access protections and whether the link includes subpages. Revoking the link removes public access. See the [iPad page menu](../src/shell/AppShell.tsx), [web sharing controls](../../web/src/components/ShareDialog.tsx) and [public page](../../web/src/pages/PublicPage.tsx).

After signing in and syncing, turn off the network and reopen a synced page. You can read cached content and make supported edits such as editing an available Document or renaming a page. The app queues those edits on the iPad and sends them when the connection resumes, subject to the server's access and conflict checks. First sign-in, a server confirmation such as account deletion, and content that has yet to download need a connection. See the [sync behavior](../src/sync/README.md) and [storage behavior](../src/storage/README.md).

## iPad permissions

| Prompt or system access | What it is for |
| --- | --- |
| Local Network (`NSLocalNetworkUsageDescription`) | A server address the user enters can resolve to a host on their local network. The prompt explains that Nibloft connects to that server. The English fallback and English, French, German, Spanish and Italian strings are in [usage-strings.json](usage-strings.json). |
| Files and Photos pickers, and share sheet | The user chooses an avatar file in Files, photos and files for an item, a file column or a comment, or a destination for an export. They can also drop files on an item's Files section or a comment, and paste them into a comment. iPadOS grants access to the selected items. The app has no blanket Files or Photos authorization prompt. |
| Camera (`NSCameraUsageDescription`) | Asked for when the user chooses **Take a photo** in the Files section of an item or while writing a comment. The photo is attached to that item or comment. The app records no video or sound. |
| Sign-in sheet | iPadOS can ask to open the named server in a system authentication session. Credentials and second factors are handled by that server and its sign-in provider. The app stores the resulting session using Keychain. |

From **My account**, turn on **Notifications on this iPad** under **Notifications**, and choose below it what they are about. Nibloft then requests permission using the standard iPadOS prompt. These choices apply to the selected account. Nibloft uses the APNs token with its build-configured relay and reads the notification destination from the signed-in Nibloft server. On a server without compatible push, the settings show that push is unavailable. Denying permission leaves the category choices visible and offers a link to iPadOS Settings.
