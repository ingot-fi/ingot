// Applied synchronously in <head> so the first paint is already in the chosen theme.
// Dark is the default; the only stored value is the string "light" or "dark".
(function () {
  var theme = "dark";
  try {
    var saved = window.localStorage.getItem("qrfq-theme");
    if (saved === "light" || saved === "dark") theme = saved;
  } catch (e) { /* storage blocked: keep the default */ }
  document.documentElement.setAttribute("data-theme", theme);
})();
