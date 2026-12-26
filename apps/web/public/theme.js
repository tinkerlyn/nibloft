// Applies the saved theme before anything is drawn, so that a dark window doesn't start white. A file of its own because
// the security policy allows no inline script. Does the same as applyTheme in src/lib/theme.ts, which takes over once the
// app runs: change both together (test/theme.test.ts compares them).
{
  let choice = null;
  try {
    choice = localStorage.getItem("nibloft-theme");
  } catch {
    // Storage blocked: follow the system.
  }
  const dark = choice === "dark" || (choice !== "light" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.classList.toggle("dark", dark);
  document.documentElement.style.colorScheme = dark ? "dark" : "light";
  document.querySelectorAll('meta[name="theme-color"]').forEach((m) => {
    m.removeAttribute("media");
    m.setAttribute("content", dark ? "#171717" : "#ffffff");
  });
}
