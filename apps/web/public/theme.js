// Set the theme before the first paint so a reload never flashes the wrong one. A file of its own, because the
// Content-Security-Policy (_headers) allows no inline scripts.
{
  let stored = null;
  try {
    stored = localStorage.getItem("vitask-theme");
  } catch {
    // Storage may be blocked; then the system's theme it is.
  }
  const dark = stored ? stored === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
  document.documentElement.dataset.theme = dark ? "dark" : "light";
}
