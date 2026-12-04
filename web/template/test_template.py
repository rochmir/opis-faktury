#!/usr/bin/env python3
"""Testy main.typ (przypadki z legacy/tests/test_latexgen.py dotyczące wyglądu strony).

Uruchomienie po web/vendor.sh: python3 web/template/test_template.py
Wymaga typst (TYPST=ścieżka albo ~/.local/bin/typst) i pdftotext.
"""
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
FONTS = HERE.parent / "vendor" / "fonts"
TYPST = os.environ.get("TYPST") or shutil.which("typst") or str(Path.home() / ".local/bin/typst")
ALL = ["FORMA_ZWROTU", "ZWROT_GOTOWKA", "DATA_WPLYWU", "KWOTA_15", "KWOTA_DOK", "KWOTA_BANK", "FORMA_KOREKTY"]


def render(**changes) -> tuple[str, int]:
    """Kontekst jak z POST /api/documents → (tekst strony ze zwiniętymi odstępami, liczba stron)."""
    data = {"unit": "x", "categories": [], "suma": None, "uwagi": "", "refundacja": "",
            "options": {}, "optional_blocks": [], **changes}
    with tempfile.TemporaryDirectory() as tmp:
        pdf = Path(tmp) / "opis.pdf"
        subprocess.run([TYPST, "compile", "--ignore-system-fonts", "--font-path", str(FONTS),
                        "--input", "data=" + json.dumps(data, ensure_ascii=False),
                        str(HERE / "main.typ"), str(pdf)], check=True)
        text = subprocess.run(["pdftotext", "-layout", str(pdf), "-"], check=True,
                              capture_output=True, text=True).stdout
    return " ".join(text.split()), text.count("\f")


class TemplateTest(unittest.TestCase):
    def test_values_are_plain_text(self):
        evil = r'#panic("x") $a$ *b* \ {} _ & %'
        text, _ = render(unit="x", uwagi=evil)
        self.assertIn(evil, text)

    def test_unit_uppercase_and_categories(self):
        text, pages = render(
            unit='hufiec "żółć"', suma="20,00", categories=[
                {"static_text": "MAT: ", "cel": "zajęć & zbiórek", "kwota": "12,50"},
                {"static_text": "ZYW: ", "cel": "b", "kwota": "7,50"}])
        self.assertEqual(pages, 1)
        self.assertIn('HUFIEC "ŻÓŁĆ"', text)
        self.assertIn("zajęć & zbiórek", text)
        self.assertIn("Kwota: 12,50 zł", text)
        self.assertIn("SUMA: 20,00 zł", text)

    def test_no_categories(self):
        text, _ = render()
        self.assertIn("Brak zaznaczonych kategorii", text)
        self.assertNotIn("SUMA:", text)

    def test_optional_sections(self):
        text, _ = render()
        for absent in ("Uwagi:", "Refundacja:", "POLA OPCJONALNE"):
            self.assertNotIn(absent, text)
        text, _ = render(uwagi="uwaga 100%", refundacja="Zosia", optional_blocks=["KWOTA_15"],
                         options={"KWOTA_15": "15,00", "DATA_WPLYWU": "2020-01-02"})
        for present in ("Uwagi: uwaga 100%", "Refundacja: Zosia", "POLA OPCJONALNE", "w kwocie 15,00 zł"):
            self.assertIn(present, text)
        self.assertNotIn("Wpłynęło", text)

    def test_all_blocks_fit_one_page(self):
        text, pages = render(optional_blocks=ALL, options={"POZ_BANK": ""})
        self.assertEqual(pages, 1)
        self.assertIn("do poz. nie dotyczy z książki bankowej", text)

    def test_signatures_footer_and_removed_content(self):
        text, _ = render(optional_blocks=ALL)
        for present in ("pieczęć jednostki", "Opis faktury i podpis osoby dokonującej opisu",
                        "Zatwierdzono pod względem formalnym", "komendanta [HAL/HAZ]",
                        'Opisane przy pomocy Generatora Opisu FV V ŚDH "Patria" by Roch Rupar'):
            self.assertIn(present, text)
        for absent in ("(np. -", "Artykuły", "KSEF", "faktury elektronicznej"):
            self.assertNotIn(absent, text)


if __name__ == "__main__":
    unittest.main()
