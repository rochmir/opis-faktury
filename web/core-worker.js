// Wątek roboczy z core (WASM): obróbka zdjęć nie blokuje strony.
import init, * as core from "./pkg/opis_core.js";

const ready = init();

onmessage = async ({ data: { id, fn, args } }) => {
  try {
    await ready;
    postMessage({ id, ok: core[fn](...args) });
  } catch (e) {
    postMessage({ id, error: String((e && e.message) || e) });
  }
};
