FROM python:3.12-slim

WORKDIR /app

ENV PYTHONDONTWRITEBYTECODE=1
ENV PYTHONUNBUFFERED=1

COPY . .

RUN if [ -f requirements.txt ]; then pip install --no-cache-dir -r requirements.txt; fi

CMD ["python", "-c", "import os, app; port = int(os.environ.get('PORT', '8080')); raise SystemExit(app.main(['--host', '0.0.0.0', '--port', str(port)]))"]
