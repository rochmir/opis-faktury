// Motyw zapamiętany w przeglądarce (osobno dla każdego użytkownika).
(function () {
  try {
    const t = localStorage.getItem("theme");
    if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
  } catch (e) { /* brak dostępu do localStorage — zostaje motyw systemowy */ }
})();
