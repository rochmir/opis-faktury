import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from app.core.latexgen import (
    CategoryRow,
    DocumentContext,
    OptionValue,
    build_tex,
    latex_escape,
)

TEMPLATE = (
    r"\newcommand{\Jednostka}{__JEDNOSTKA__}"
    "\nTAB:__TABELA_CELOW__\n"
    "U:__UWAGI__ R:__REFUNDACJA_SEC__ K\n"
    r"Z:\Var{__FORMA_ZWROTU__} KW:__KWOTA_15__ POZ:__POZ_BANK__"
)


def test_latex_escape_specials():
    assert latex_escape("a & b_c 50%") == r"a \& b\_c 50\%"
    assert latex_escape("x\\y") == r"x\textbackslash{}y"
    assert latex_escape("#{}$") == r"\#\{\}\$"


def test_build_tex_substitutes_all_placeholders():
    ctx = DocumentContext(
        unit='hufiec "x"',
        categories=[CategoryRow("MATERIAŁY W CELU: ", "zajęć & zbiórek", "15")],
        uwagi="uwaga 100%",
        refundacja="nie dotyczy",
        options=[
            OptionValue("__FORMA_ZWROTU__", "gotówką"),
            OptionValue("__KWOTA_15__", "10+5", is_amount=True),
            OptionValue("__POZ_BANK__", "", is_amount=False),
        ],
    )
    out = build_tex(TEMPLATE, ctx)

    assert "__JEDNOSTKA__" not in out and "__TABELA_CELOW__" not in out
    assert "__KWOTA_15__" not in out and "__FORMA_ZWROTU__" not in out
    assert 'HUFIEC "X"' in out  # jednostka zapisana wielkimi literami
    assert r"zajęć \& zbiórek" in out
    assert r"Kwota: 15 zł" in out
    assert r"uwaga 100\%" in out
    assert "R: K" in out  # refundacja „nie dotyczy” -> sekcja usunięta
    assert "KW:15,00" in out
    assert "POZ:nie dotyczy" in out


def test_build_tex_no_categories():
    ctx = DocumentContext(unit="x", categories=[])
    out = build_tex(TEMPLATE, ctx)
    assert "Brak zaznaczonych kategorii" in out


def test_table_has_sum_row():
    ctx = DocumentContext(unit="x", categories=[
        CategoryRow("MAT: ", "a", "12,50"),
        CategoryRow("ZYW: ", "b", "7,50"),
    ])
    out = build_tex(TEMPLATE, ctx)
    assert r"\textbf{SUMA: 20,00 zł}" in out


OPT_TEMPLATE = (
    "start\n"
    "%<OPT:NAGLOWEK>\nHEADER\n%</OPT:NAGLOWEK>\n"
    "%<OPT:KWOTA_15>\nK15 __KWOTA_15__\n%</OPT:KWOTA_15>\n"
    "%<OPT:DATA_WPLYWU>\nDATA\n%</OPT:DATA_WPLYWU>\n"
    "end"
)


def test_optional_blocks_filtered():
    ctx = DocumentContext(unit="x", optional_blocks={"KWOTA_15"},
                          options=[OptionValue("__KWOTA_15__", "5", is_amount=True)])
    out = build_tex(OPT_TEMPLATE, ctx)
    assert "HEADER" in out and "K15 5,00" in out
    assert "DATA" not in out and "%<OPT" not in out


def test_no_optional_blocks_drops_header():
    out = build_tex(OPT_TEMPLATE, DocumentContext(unit="x", optional_blocks=set()))
    assert "HEADER" not in out and "K15" not in out and out == "start\nend"


def test_optional_blocks_none_keeps_all():
    out = build_tex(OPT_TEMPLATE, DocumentContext(unit="x"))
    assert "HEADER" in out and "DATA" in out


def test_template_has_no_ksef_or_einvoice_block():
    from app.core.paths import resource_path
    with open(resource_path("main.tex"), encoding="utf-8") as fh:
        tex = fh.read()
    assert "KSEF" not in tex.upper() and "WYDRUK_EFAKTURY" not in tex
    assert "faktury elektronicznej" not in tex
    # wszystkie bloki opcjonalne nadal sparowane
    import re
    assert re.findall(r"%<OPT:(\w+)>", tex) == re.findall(r"%</OPT:(\w+)>", tex)
