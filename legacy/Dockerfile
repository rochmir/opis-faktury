FROM python:3.12-slim-bookworm

# TeX Live: tylko pakiety potrzebne dla assets/main.tex
# (babel-polish, T1, tabularx, colortbl, xcolor, amssymb, transparent).
# Tesseract: OCR paragonów (app/ocr.py), język polski + angielski.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      texlive-latex-base texlive-latex-recommended texlive-latex-extra \
      texlive-fonts-recommended texlive-lang-polish \
      tesseract-ocr tesseract-ocr-pol tesseract-ocr-eng \
 && rm -rf /var/lib/apt/lists/* /usr/share/doc/*

WORKDIR /srv
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY app ./app
COPY assets ./assets

# Użytkownik bez uprawnień roota; dane w wolumenie /data.
RUN useradd --system --uid 10001 --home-dir /srv appuser \
 && mkdir /data && chown appuser /data
USER appuser

ENV DATA_DIR=/data \
    ASSETS_DIR=/srv/assets \
    PYTHONUNBUFFERED=1
VOLUME ["/data"]
EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/healthz', timeout=4)"

# --proxy-headers: prawdziwe IP klienta zza reverse proxy (limit prób logowania).
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", \
     "--proxy-headers", "--forwarded-allow-ips", "*", "--workers", "1"]
