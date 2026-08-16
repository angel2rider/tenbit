// Apply stored theme before first paint to avoid a dark/light flash.
// Kept as an external same-origin file (not inline) so the site's
// Content-Security-Policy can stay strict: script-src 'self'.
(function () {
  try {
    var meta = document.querySelector('meta[name="theme-color"]');
    if (localStorage.getItem('tenbit_theme') === 'light') {
      document.documentElement.setAttribute('data-theme', 'light');
      if (meta) meta.setAttribute('content', '#f3ecd9');
    }
  } catch (e) {}
})();
