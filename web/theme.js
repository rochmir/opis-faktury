// Motyw i animacje zapamiętane w przeglądarce (osobno dla każdego urządzenia).
(function () {
  try {
    const t = localStorage.getItem("theme");
    if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
    if (localStorage.getItem("ruch") === "nie") document.documentElement.dataset.ruch = "nie";
  } catch (e) { /* brak dostępu do localStorage — zostają ustawienia systemu */ }
})();
