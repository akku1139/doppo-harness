// Restore the theme before first paint so the backdrop never flashes.
try {
  const saved = localStorage.getItem("doppo:theme:v2");
  const valid =
    saved === "horizon-night" || saved === "sky-twilight" || saved === "sky-day";
  document.documentElement.dataset.theme = valid ? saved : "horizon-night";
} catch {
  document.documentElement.dataset.theme = "horizon-night";
}
