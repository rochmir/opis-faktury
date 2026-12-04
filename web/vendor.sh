#!/bin/sh
# Pobiera zależności przeglądarki do web/vendor/ (przypięte wersje i sumy SHA-256).
# W czasie działania aplikacja nie korzysta z żadnego CDN. Wymaga: curl, tar, unzip, sha256sum.
# Moduły z core buduje się osobno:
#   wasm-pack build core --target web --out-dir ../web/pkg -- --features wasm
set -eu

WEB=$(cd "$(dirname "$0")" && pwd)
OUT="$WEB/vendor"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

fetch() { # url sha256 plik
  curl -fsSL --retry 3 -o "$TMP/$3" "$1"
  echo "$2  $TMP/$3" | sha256sum -c --quiet -
}

npm_pkg() { # nazwa wersja sha256 katalog
  fetch "https://registry.npmjs.org/$1/-/${1##*/}-$2.tgz" "$3" "$4.tgz"
  mkdir "$TMP/$4"
  tar -xzf "$TMP/$4.tgz" -C "$TMP/$4" --strip-components=1
}

npm_pkg tesseract.js 7.0.0 9a93bf51c3387f945d10a24bf8b3a4bf2e45c7c7161b8242aafbaf9d3c4b606a tjs
npm_pkg tesseract.js-core 7.0.0 ba584355515eaff877552022853c0e71f2cb70466e759d1d6940484929718ee0 tcore
npm_pkg @tesseract.js-data/pol 1.0.0 835f434e51f90ccd9125ebc59270886fb6938ec213ec5230d7dd5a9fb4305597 pol
npm_pkg @tesseract.js-data/eng 1.0.0 c9bddf2e2f0a214ac7918f3f4a3caf45e09ce8674fe26662ae7787ac8927f7bb eng
npm_pkg pdfjs-dist 6.5.438 7461aefcd27c4ef0dd76f9ca5760f09466eb6b3f934432670c12132e7b3d6faa pdfjs
# Utrzymywany fork pdf-lib: to samo API, a otwiera PDF-y zaszyfrowane pustym hasłem
# (programy księgowe), czego oryginalne pdf-lib nie umie.
npm_pkg @cantoo/pdf-lib 2.11.1 ac92ff4a16a1cb89779c649f627f6fad8b37ceaca87a8a1eef98fa5fd47d5fe1 pdflib
# typst.ts: sam kompilator (wasm-bindgen), bez nakładki wymagającej bundlera.
npm_pkg @myriaddreamin/typst-ts-web-compiler 0.7.0 07aa4e9a92632eba4898df1e09c9b91456e3c0c6e0ac8d44375979f2375e4cca typst
# Latin Modern Sans = krój oryginału z LaTeX-a.
fetch https://www.gust.org.pl/projects/e-foundry/latin-modern/download/lm2.004otf.zip \
  5b0236051d3728be6616f1b274e3b910473875b5a3ef9382f0ef00384ddb161b lm.zip

rm -rf "$OUT"
mkdir -p "$OUT/tesseract/core" "$OUT/tessdata" "$OUT/pdfjs" "$OUT/pdf-lib" "$OUT/typst" "$OUT/fonts"

cp "$TMP/tjs/dist/tesseract.min.js" "$TMP/tjs/dist/worker.min.js" "$OUT/tesseract/"
for v in "" -simd -relaxedsimd; do
  cp "$TMP/tcore/tesseract-core$v-lstm.wasm.js" "$OUT/tesseract/core/"
done
cp "$TMP/pol/4.0.0_best_int/pol.traineddata.gz" "$TMP/eng/4.0.0_best_int/eng.traineddata.gz" "$OUT/tessdata/"
cp "$TMP/pdfjs/legacy/build/pdf.min.mjs" "$TMP/pdfjs/legacy/build/pdf.worker.min.mjs" "$OUT/pdfjs/"
cp -r "$TMP/pdfjs/cmaps" "$TMP/pdfjs/standard_fonts" "$TMP/pdfjs/wasm" "$OUT/pdfjs/"
cp "$TMP/pdflib/dist/pdf-lib.min.js" "$OUT/pdf-lib/"
cp "$TMP/typst/pkg/typst_ts_web_compiler.mjs" "$TMP/typst/pkg/typst_ts_web_compiler_bg.wasm" "$OUT/typst/"
# Kompilator tworzy swoje zaślepki (brak plików i pakietów) przez `new Function`, czego CSP bez
# 'unsafe-eval' nie przepuszcza. Podmieniamy to na zwykłe funkcje o tych samych treściach.
JS="$OUT/typst/typst_ts_web_compiler.mjs"
sed -i 's/new Function(getStringFromWasm0(arg0, arg1));/cspStub(getStringFromWasm0(arg0, arg1));/
s/new Function(getStringFromWasm0(arg0, arg1), getStringFromWasm0(arg2, arg3));/cspStub(getStringFromWasm0(arg2, arg3));/' "$JS"
if grep -q 'new Function' "$JS" || [ "$(grep -c 'cspStub(' "$JS")" != 2 ]; then
  echo "typst: nie udało się podmienić new Function" >&2
  exit 1
fi
cat >> "$JS" <<'JS'

function cspStub(body) {
    if (body === 'return 0') return () => 0;
    if (body === 'return true') return () => true;
    if (body === 'return path') return (path) => path;
    return () => { throw new Error(body); };
}
JS
unzip -q -j "$TMP/lm.zip" lmsans10-regular.otf lmsans10-bold.otf -d "$OUT/fonts"

echo "Gotowe: $OUT"
