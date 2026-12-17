/**
 * The way into My account from Home: the sidebar footer's account button ("<name>, My account") opens a menu, and its
 * "My account" action opens the screen. `myAccount` is the action's label in the app's current language. Both native
 * checks (account-screen.mjs and security-screen.mjs) start here, so a change to the entry changes one place.
 */
export function openMyAccount(device, { name, myAccount = "My account" }) {
  device("wait", "text", `${name}, ${myAccount}`, "10000");
  // The footer exposes the account as a button and as the group around it; only the button is pressed.
  device("press", `role="button" label=${JSON.stringify(`${name}, ${myAccount}`)}`, "--settle");
  device("press", `label=${JSON.stringify(myAccount)}`, "--settle");
}
