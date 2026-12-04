import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from app.core.matheval import safe_eval, to_amount, to_float


def test_plain_number_is_formatted():
    assert safe_eval("5") == "5,00"
    assert safe_eval("5,5") == "5,50"


def test_expression_is_evaluated_and_formatted():
    assert safe_eval("10+5*2") == "20,00"
    assert safe_eval("(12+3)") == "15,00"
    assert safe_eval("100 / 4") == "25,00"


def test_comma_decimal_and_currency_suffix():
    assert safe_eval("12,50 + 2,50 zł") == "15,00"


def test_dot_thousands_separator():
    assert safe_eval("1.500,00") == "1500,00"
    assert safe_eval("1.234.567,89") == "1234567,89"
    assert to_float("1.500,00") == 1500.0
    # kropka przy 1-2 cyfrach po niej to nadal separator dziesiętny
    assert safe_eval("2.5") == "2,50"


def test_non_numeric_text_is_returned_unchanged():
    assert safe_eval("nie dotyczy") == "nie dotyczy"
    assert safe_eval("..........") == ".........."
    assert safe_eval("") == ""


def test_code_injection_is_rejected():
    assert safe_eval("__import__('os').system('echo hi')") == "__import__('os').system('echo hi')"
    assert safe_eval("2**10") == "2**10"  # potęgowanie niedozwolone -> bez zmian


def test_to_amount_formats_plain_number():
    assert to_amount("5") == "5,00"
    assert to_amount("nie dotyczy") == "nie dotyczy"


def test_to_float():
    assert to_float("10+5") == 15.0
    assert to_float("nie dotyczy") is None
