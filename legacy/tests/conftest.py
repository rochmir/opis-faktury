import os
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

# Osobny katalog danych na czas testów — przed importem aplikacji.
os.environ["DATA_DIR"] = tempfile.mkdtemp(prefix="opisfv_test_")
os.environ["COOKIE_SECURE"] = "0"
os.environ.setdefault("ADMIN_EMAIL", "")
os.environ.setdefault("ADMIN_PASSWORD", "")
os.environ["ALLOWED_EMAIL_DOMAIN"] = "example.com"
os.environ.pop("TURNSTILE_SITE_KEY", None)
os.environ.pop("TURNSTILE_SECRET_KEY", None)
