// Strona opisu faktury: wierny odpowiednik legacy/assets/main.tex + latexgen.py
// (bez bloku przykładów). Dane wchodzą wyłącznie jako JSON w sys.inputs.data
// (`context` z POST /api/documents), nigdy przez sklejanie źródła.
//
// data = { unit, uwagi, refundacja ("" = brak sekcji), suma ("15,00" | null),
//          categories: [{static_text, cel, kwota}],
//          options: {FORMA_ZWROTU, DATA_WPLYWU, FORMA_KOREKTY, KWOTA_15, KWOTA_DOK, KWOTA_BANK, POZ_BANK},
//          optional_blocks: ["KWOTA_15", ...] }   // tylko te bloki trafiają na stronę

#let data = json(bytes(sys.inputs.data))

// Punkt TeX-owy (1/72,27 cala) — wymiary przepisane z main.tex.
#let tp = 72pt / 72.27
#let normal = 10 * tp
#let scriptsize = 7 * tp
#let tiny = 5 * tp
#let sep = 6 * tp // \tabcolsep
#let rule = 1 * tp // \arrayrulewidth

#set page(paper: "a4", margin: 1cm)
#set text(font: "Latin Modern Sans", size: normal, lang: "pl", top-edge: 0.75em, bottom-edge: -0.25em)
#set par(leading: 2 * tp, spacing: 2 * tp, justify: false)
#set block(spacing: 0pt)
#set smartquote(enabled: false)

#let str-of(v) = if v == none { "" } else { str(v) }
#let strip(v) = str-of(v).trim()

// Drobny druk: Computer Modern w małych stopniach jest szerszy niż skalowany krój 10 pt.
#let small-text(size, body) = text(size: size, tracking: 0.055 * size, body)

// ---------------------------------------------------------------- tabela celów
#let checkbox = box(width: 7.4 * tp, height: 7 * tp, stroke: 0.4pt, {
  place(line(start: (0%, 0%), end: (100%, 100%), stroke: 0.4pt))
  place(line(start: (0%, 100%), end: (100%, 0%), stroke: 0.4pt))
})

#let categories = data.at("categories", default: ())

#let purposes = {
  if categories.len() == 0 {
    pad(left: 2 * sep + 3 * tp, block(height: 12 * tp, align(horizon)[Brak zaznaczonych kategorii.]))
  } else {
    let cells = ()
    for row in categories {
      let kwota = str-of(row.kwota)
      if kwota.contains(regex("\d")) { kwota += " zł" }
      cells.push(checkbox)
      cells.push(par(justify: true)[#str-of(row.static_text)#strong(str-of(row.cel)).])
      cells.push(strong("Kwota: " + kwota))
    }
    grid(
      columns: (auto, 1fr, auto),
      column-gutter: 2 * sep,
      row-gutter: 4.4 * tp,
      align: (left + top, left + top, right + top),
      ..cells,
      [], [], grid.cell(stroke: (top: 0.4pt), inset: (top: 3 * tp), strong("SUMA: " + str-of(data.suma) + " zł")),
    )
  }
}

// ---------------------------------------------------------------- wiersz 1
#let labelled(label, value) = block(above: 6.8 * tp)[*#label* *#value*]

#let main-cell = block(width: 100%, {
  v(8 * tp)
  block[*Cel zakupu:*]
  v(9 * tp)
  purposes
  v(14.5 * tp)
  block(strong(upper(str-of(data.unit))))
  let uwagi = strip(data.at("uwagi", default: ""))
  if uwagi != "" { labelled("Uwagi:", uwagi) }
  let ref = strip(data.at("refundacja", default: ""))
  if ref != "" and lower(ref) != "nie dotyczy" { labelled("Refundacja:", ref) }

  // Miejsce na pieczęć jednostki (ok. 6 x 2,5 cm).
  v(10.5 * tp)
  align(right, block(width: 6cm + 7 * tp, {
    block(width: 100%, height: 2.5cm + 6.8 * tp, stroke: 0.4pt + luma(128), fill: white)
    v(3 * tp)
    align(center, small-text(tiny, text(fill: luma(128))[(pieczęć jednostki)]))
  }))
  v(13.5 * tp)
  block[*Opis faktury i podpis osoby dokonującej opisu (CO, w jakim CELU, DLA KOGO zostało zakupione)*]
  v(5 * tp)
})

// ---------------------------------------------------------------- wiersze z podpisem
// `height`: wysokość wiersza; lewa kolumna od góry, podpis przy dole.
#let signed(height, note, title, signature, top: 12.5 * tp, foot: 4 * tp) = (
  table.cell(grid(
    columns: (0pt, 1fr),
    box(height: height),
    {
      v(top)
      block(small-text(tiny, note))
      v(8 * tp)
      block(strong(title))
      v(3 * tp)
    },
  )),
  table.cell(align: bottom + center, {
    block(width: 100%, text(size: tiny, signature))
    v(foot)
  }),
)

#let options = data.at("options", default: (:))
#let opt(name) = {
  let value = str-of(options.at(name, default: ""))
  if value == "" { "nie dotyczy" } else { value }
}

#let blocks = data.at("optional_blocks", default: ())
#let shown(name) = name in blocks

#let kw(role) = [(podpis drużynowego \[śródrocze\]/#strong[#role \[HAL/HAZ\]])]
#let low = 36.3 * tp
#let high = 43 * tp

#let rows = (
  table.cell(colspan: 2, main-cell),
  ..signed(
    high,
    [(Oznacza to sprawdzenie poprawności dokumentu, np. danych Okręgu, sposobu płatności oraz prawidłowego naliczenia należności.)],
    [Zatwierdzono pod względem formalnym i rachunkowym],
    [(podpis kwatermistrza \[śródrocze\]/#strong[kwatermistrza \[HAL/HAZ\]])],
    top: 15 * tp,
  ),
  ..signed(
    high,
    [(oznacza to potwierdzenie zasadności zakupu i akceptacja wydatkowania środków na dany cel)],
    [Zatwierdzono pod względem merytorycznym i zatwierdzam do wypłaty],
    kw("komendanta"),
    top: 15 * tp,
  ),
)

#if blocks.len() > 0 {
  rows.push(table.cell(colspan: 2, fill: rgb(220, 220, 220), align: center, inset: (y: 2.2 * tp))[*POLA OPCJONALNE*])
}
#if shown("FORMA_ZWROTU") {
  rows += signed(
    high,
    [(\*Niepotrzebne skreślić. W przypadku przelewu z konta prywatnego należy dołączyć potwierdzenie przelewu.)],
    [Należność opłaciłem: #opt("FORMA_ZWROTU")],
    [(podpis osoby dokonującej zakupu)],
  )
}
#if shown("ZWROT_GOTOWKA") {
  rows += signed(
    low,
    [(Wykorzystujemy w przypadku, kiedy zwrot za fakturę opłaconą z prywatnych środków został dokonany w gotówce)],
    [Zwrot środków w gotówce otrzymałem.],
    [(podpis osoby dokonującej zakupu)],
  )
}
#if shown("DATA_WPLYWU") {
  rows += signed(
    low,
    [(Stosujemy tylko w książce kasowej kiedy księgowanie odbywa się innego dnia niż wystawienie dokumentu.)],
    [Wpłynęło w dniu #opt("DATA_WPLYWU")],
    kw("kwatermistrza"),
  )
}
#if shown("KWOTA_15") {
  rows += signed(
    low,
    [(Dotyczy tylko rozliczeń śródrocznych.)],
    [Fakturę opłacono ze środków 1,5% w kwocie #opt("KWOTA_15") zł.],
    kw("kwatermistrza"),
  )
}
#if shown("KWOTA_DOK") {
  rows += signed(
    low,
    [(Stosujemy kiedy kwota faktury jest *wyższa* o 0,01 zł od kwoty przelewu / zapłaty kartą.)],
    [Fakturę zaksięgowano w dokumentacji do kwoty #opt("KWOTA_DOK") zł.],
    kw("kwatermistrza"),
  )
}
#if shown("KWOTA_BANK") {
  rows += signed(
    low,
    [(Stosujemy kiedy kwota faktury jest *niższa* o 0,01 zł od kwoty przelewu / zapłaty kartą.)],
    [Zawyżona płatność o #opt("KWOTA_BANK") zł do poz. #opt("POZ_BANK") z książki bankowej],
    kw("kwatermistrza"),
  )
}
#if shown("FORMA_KOREKTY") {
  rows += signed(
    low,
    [(Stosujemy gdy w dowodzie księgowym podano błędną formę zapłaty (np. zapłaciliśmy kartą, a sprzedawca wpisał „Zapłacono gotówką”))],
    [Oświadczam, że niniejsza faktura została opłacona: #opt("FORMA_KOREKTY").],
    [(podpis pełnoletniej osoby dokonującej płatności)],
  )
}

#table(
  columns: (1fr, 5cm + 2 * sep),
  inset: (x: sep, y: 0pt),
  stroke: rule + black,
  ..rows,
)

#v(1fr)
#align(center, text(size: scriptsize, fill: rgb(128, 128, 128, 190))[Opisane przy pomocy Generatora Opisu FV V ŚDH "Patria" by Roch Rupar])
#v(8 * tp)
