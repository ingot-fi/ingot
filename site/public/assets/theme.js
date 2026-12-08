(function () {
  var theme = "dark";
  try {
    var saved = window.localStorage.getItem("ingot-theme");
    if (saved === "light" || saved === "dark") theme = saved;
  } catch (e) {
    // Keep default dark theme when storage is blocked.
  }
  document.documentElement.setAttribute("data-theme", theme);
})();
