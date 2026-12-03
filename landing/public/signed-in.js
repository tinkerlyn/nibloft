// Runs before the page is painted: when the app (app.nibloft.com) says someone is signed in in this browser
// (the nibloft_signed_in=1 cookie on nibloft.com, which holds nothing else), the page offers "Open workspace".
if (document.cookie.split(";").some((c) => c.trim() === "nibloft_signed_in=1")) {
  document.documentElement.dataset.signedIn = "";
}
