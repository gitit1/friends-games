// Light/dark for the about page. Loaded in <head> so the page never flashes
// the wrong theme. A choice made with the toggle is kept on this device; with
// no choice the page follows the device setting.
(function () {
  var KEY = 'assaf-about:theme'
  var root = document.documentElement
  var light = window.matchMedia('(prefers-color-scheme: light)')

  function stored() {
    try {
      var t = localStorage.getItem(KEY)
      return t === 'light' || t === 'dark' ? t : null
    } catch (e) {
      return null
    }
  }
  function apply(t) {
    root.dataset.theme = t
    var meta = document.querySelector('meta[name="theme-color"]')
    if (meta) meta.content = t === 'light' ? '#dcedf9' : '#1b4466'
    var btn = document.querySelector('.theme')
    if (btn) {
      var he = root.lang === 'he'
      btn.setAttribute('aria-label', t === 'light'
        ? (he ? 'מעבר למצב כהה' : 'Switch to dark mode')
        : (he ? 'מעבר למצב בהיר' : 'Switch to light mode'))
      btn.title = btn.getAttribute('aria-label')
    }
  }

  apply(stored() || (light.matches ? 'light' : 'dark'))
  light.addEventListener('change', function (e) {
    if (!stored()) apply(e.matches ? 'light' : 'dark')
  })

  document.addEventListener('DOMContentLoaded', function () {
    var btn = document.querySelector('.theme')
    if (!btn) return
    btn.hidden = false
    apply(root.dataset.theme)
    btn.addEventListener('click', function () {
      var next = root.dataset.theme === 'light' ? 'dark' : 'light'
      try {
        localStorage.setItem(KEY, next)
      } catch (e) {}
      apply(next)
    })
  })
})()
