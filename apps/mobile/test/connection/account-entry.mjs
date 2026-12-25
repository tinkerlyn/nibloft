/** The sidebar button's label, by the My account label of the same language. */
const openMenu = { "My account": "Open the menu", "Mein Konto": "Menü öffnen" };

/**
 * Shows the sidebar and waits for its account button ("<name>, My account"). In portrait and in a narrow window the
 * sidebar is closed when the app starts; where it is open already, nothing is pressed.
 */
export function openSidebar(device, { name, myAccount = "My account" }) {
  const account = `label=${JSON.stringify(`${name}, ${myAccount}`)}`;
  const menu = `label=${JSON.stringify(openMenu[myAccount])}`;
  device("wait", `${account} || ${menu}`, "10000");
  if (!device("snapshot", "-i", "--force-full").includes(`"${name}, ${myAccount}"`)) device("press", `role="button" ${menu}`, "--settle");
  device("wait", "text", `${name}, ${myAccount}`, "10000");
}

/**
 * The way into My account from Home: the sidebar footer's account button ("<name>, My account") opens a menu, and its
 * "My account" action opens the screen. `myAccount` is the action's label in the app's current language. Both native
 * checks (account-screen.mjs and security-screen.mjs) start here, so a change to the entry changes one place.
 */
export function openMyAccount(device, { name, myAccount = "My account" }) {
  openSidebar(device, { name, myAccount });
  // The footer exposes the account as a button and as the group around it; only the button is pressed.
  device("press", `role="button" label=${JSON.stringify(`${name}, ${myAccount}`)}`, "--settle");
  device("press", `label=${JSON.stringify(myAccount)}`, "--settle");
}
