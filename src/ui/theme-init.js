// Restore the sky theme before first paint so the gradient never flashes.
try {
  document.documentElement.dataset.theme =
    localStorage.getItem("doppo:theme") === "sky-twilight"
      ? "sky-twilight"
      : "sky-day";
} catch {
  document.documentElement.dataset.theme = "sky-day";
}
