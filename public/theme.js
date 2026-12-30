(function () {
  function set() {
    var p = 'auto'; try { p = localStorage.getItem('vc-theme') || 'auto'; } catch (e) { /* private window */ }
    var dark = p === 'dark' || (p === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
  }
  set(); window.vcTheme = set; matchMedia('(prefers-color-scheme: dark)').addEventListener('change', set);
})();
