"""Generowanie i kompilacja opisu faktury (LaTeX → PDF)."""
from __future__ import annotations

import os
import re
import subprocess
from dataclasses import dataclass, field
from pathlib import Path

from .matheval import to_amount

# Pojedyncze przejście (regex), żeby nawiasy klamrowe wstawiane dla '\'
# nie były ponownie escapowane.
_ESCAPE_MAP = {
    "\\": r"\textbackslash{}",
    "&": r"\&",
    "%": r"\%",
    "$": r"\$",
    "#": r"\#",
    "_": r"\_",
    "{": r"\{",
    "}": r"\}",
    "~": r"\textasciitilde{}",
    "^": r"\textasciicircum{}",
}
_ESCAPE_RE = re.compile("|".join(re.escape(ch) for ch in _ESCAPE_MAP))


def latex_escape(text: str) -> str:
    """Zabezpiecz tekst użytkownika przed interpretacją jako polecenia LaTeX."""
    if text is None:
        return ""
    return _ESCAPE_RE.sub(lambda m: _ESCAPE_MAP[m.group(0)], str(text))


def _has_digit(text: str) -> bool:
    return any(ch.isdigit() for ch in text)


@dataclass
class CategoryRow:
    static_text: str
    cel: str
    kwota: str


@dataclass
class OptionValue:
    token: str
    value: str
    is_amount: bool = False


@dataclass
class DocumentContext:
    unit: str = ""
    categories: list[CategoryRow] = field(default_factory=list)
    uwagi: str = ""
    refundacja: str = ""
    options: list[OptionValue] = field(default_factory=list)
    # Nazwy bloków ``%<OPT:...>`` do zostawienia w szablonie; None = wszystkie.
    optional_blocks: set[str] | None = None


_OPT_BLOCK_RE = re.compile(r"^%<OPT:(\w+)>\n(.*?)^%</OPT:\1>\n", re.S | re.M)


def _filter_optional(template: str, keep: set[str] | None) -> str:
    """Usuń bloki pól opcjonalnych spoza ``keep``; pasek tytułowy tylko gdy coś zostało."""
    if keep is None:
        return template
    keep = set(keep)
    if keep:
        keep.add("NAGLOWEK")
    return _OPT_BLOCK_RE.sub(lambda m: m.group(2) if m.group(1) in keep else "", template)


def _parse_amount(text: str) -> float | None:
    try:
        return float(text.replace(" ", "").replace(",", "."))
    except ValueError:
        return None


def _table_rows(categories: list[CategoryRow]) -> str:
    if not categories:
        return r"& Brak zaznaczonych kategorii. & \\"
    rows = []
    for row in categories:
        cel = latex_escape(row.cel)
        kwota = latex_escape(row.kwota)
        if _has_digit(kwota):
            kwota += r" zł"
        rows.append(
            rf"\CheckedBox & {row.static_text} \textbf{{{cel}}}. & \textbf{{Kwota: {kwota}}} \\"
        )
    total = sum(v for v in (_parse_amount(r.kwota) for r in categories) if v is not None)
    total_txt = f"{total:.2f}".replace(".", ",")
    rows.append(r"\cline{3-3}")
    rows.append(rf"& & \textbf{{SUMA: {total_txt} zł}} \\")
    return "\n".join(rows) + "\n"


def build_tex(template: str, ctx: DocumentContext) -> str:
    """Podstaw dane do szablonu ``main.tex`` i zwróć gotowe źródło."""
    content = _filter_optional(template, ctx.optional_blocks)
    content = content.replace("__TABELA_CELOW__", _table_rows(ctx.categories))
    content = content.replace("__JEDNOSTKA__", latex_escape(ctx.unit.upper()))

    uwagi = ctx.uwagi.strip()
    uwagi_tex = (
        rf"\textbf{{Uwagi:}} \Var{{{latex_escape(uwagi)}}} \\ \vspace{{5pt}}" + "\n"
        if uwagi
        else ""
    )
    content = content.replace("__UWAGI__", uwagi_tex)

    ref = ctx.refundacja.strip()
    ref_tex = (
        rf"\textbf{{Refundacja:}} \Var{{{latex_escape(ref)}}} \\ \vspace{{5pt}}" + "\n"
        if ref and ref.lower() != "nie dotyczy"
        else ""
    )
    content = content.replace("__REFUNDACJA_SEC__", ref_tex)

    for opt in ctx.options:
        value = opt.value
        if opt.is_amount and value and ".." not in value:
            value = to_amount(value)
        if not value:
            value = "nie dotyczy"
        content = content.replace(opt.token, latex_escape(value))

    return content


def _startupinfo():
    if os.name != "nt":
        return None
    si = subprocess.STARTUPINFO()
    si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    return si


def compile_pdf(tex_source: str, workdir: Path, jobname: str = "opis") -> tuple[bool, Path | None, str]:
    """Zapisz źródło i skompiluj przez ``pdflatex`` w ``workdir``.

    Zwraca ``(sukces, ścieżka_pdf_lub_None, log)``.
    """
    workdir = Path(workdir)
    tex_path = workdir / f"{jobname}.tex"
    tex_path.write_text(tex_source, encoding="utf-8")

    try:
        proc = subprocess.run(
            [
                "pdflatex",
                "-interaction=nonstopmode",
                "-halt-on-error",
                # Dane pochodzą od użytkowników z internetu — bez \write18.
                "-no-shell-escape",
                f"-jobname={jobname}",
                tex_path.name,
            ],
            cwd=str(workdir),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            startupinfo=_startupinfo(),
            timeout=60,
        )
    except FileNotFoundError:
        return False, None, (
            "Nie znaleziono programu 'pdflatex'.\n"
            "Zainstaluj MiKTeX (https://miktex.org) lub TeX Live i uruchom ponownie."
        )
    except subprocess.TimeoutExpired:
        return False, None, "Kompilacja LaTeX przekroczyła limit czasu (60 s)."

    log = proc.stdout or ""
    if proc.stderr:
        log += "\n" + proc.stderr

    pdf_path = workdir / f"{jobname}.pdf"
    if proc.returncode == 0 and pdf_path.exists():
        return True, pdf_path, log
    return False, None, log


def error_tail(log: str, lines: int = 25) -> str:
    parts = log.strip().splitlines()
    return "\n".join(parts[-lines:]) if parts else "(brak logu)"
