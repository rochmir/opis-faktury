"""Bezpieczne liczenie prostych wyrażeń w polach kwot.

Zastępuje wcześniejsze ``eval(...)``. Obsługuje tylko liczby oraz operatory
``+ - * /`` i nawiasy. Wejście nienumeryczne (``"nie dotyczy"``, kropkowane
pola do wypełnienia ręcznego, dowolny tekst) jest zwracane bez zmian.
"""
from __future__ import annotations

import ast
import operator
import re

# Kropka jako separator tysięcy (konwencja PL: "1.500,00" = 1500,00) —
# rozpoznajemy ją tylko gdy po kropce następują dokładnie 3 cyfry
# (inaczej "12.5" w wyrażeniu matematycznym zostałby błędnie potraktowany
# jako "125").
_THOUSANDS_SEP = re.compile(r"(?<=\d)\.(?=\d{3}(?!\d))")

_OPS = {
    ast.Add: operator.add,
    ast.Sub: operator.sub,
    ast.Mult: operator.mul,
    ast.Div: operator.truediv,
    ast.USub: operator.neg,
    ast.UAdd: operator.pos,
}

_PLACEHOLDER_MARK = ".."


def _eval_node(node: ast.AST) -> float:
    if isinstance(node, ast.Expression):
        return _eval_node(node.body)
    if isinstance(node, ast.Constant):
        if isinstance(node.value, bool) or not isinstance(node.value, (int, float)):
            raise ValueError("niedozwolona stała")
        return float(node.value)
    if isinstance(node, ast.BinOp) and type(node.op) in _OPS:
        return _OPS[type(node.op)](_eval_node(node.left), _eval_node(node.right))
    if isinstance(node, ast.UnaryOp) and type(node.op) in _OPS:
        return _OPS[type(node.op)](_eval_node(node.operand))
    raise ValueError("niedozwolone wyrażenie")


def _format(value: float) -> str:
    return "{:.2f}".format(value).replace(".", ",")


def safe_eval(expr: str) -> str:
    """Policz wyrażenie i zwróć wynik jako ``"1234,56"``.

    Gdy wejście nie jest wyrażeniem arytmetycznym — zwróć je bez zmian.
    """
    if expr is None:
        return ""
    raw = str(expr).strip()
    if not raw or raw.lower() == "nie dotyczy" or _PLACEHOLDER_MARK in raw:
        return expr

    clean = raw.lower().replace("zł", "").replace(" ", "")
    clean = _THOUSANDS_SEP.sub("", clean).replace(",", ".")
    if not clean:
        return expr

    try:
        tree = ast.parse(clean, mode="eval")
        result = _eval_node(tree)
    except Exception:
        return expr

    if result != result or result in (float("inf"), float("-inf")):  # NaN / inf
        return expr
    return _format(result)


def to_amount(expr: str) -> str:
    """Jak :func:`safe_eval`, ale samą liczbę też formatuje (``"5"`` → ``"5,00"``)."""
    evaluated = safe_eval(expr)
    clean = str(evaluated).lower().replace("zł", "").strip().replace(",", ".")
    try:
        return _format(float(clean))
    except ValueError:
        return evaluated


def to_float(expr: str) -> float | None:
    """Wartość liczbowa wyrażenia albo ``None``."""
    clean = str(safe_eval(expr)).lower().replace("zł", "").strip().replace(",", ".")
    try:
        return float(clean)
    except ValueError:
        return None
