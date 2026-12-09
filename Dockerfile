FROM python:3.12-slim

WORKDIR /app

ENV PYTHONDONTWRITEBYTECODE=1
ENV PYTHONUNBUFFERED=1

COPY . .

RUN if [ -f requirements.txt ]; then pip install --no-cache-dir -r requirements.txt; fi

CMD ["sh", "-c", "PORT=${PORT:-5555}; exec python -c \"import os; p=int(os.environ.get('PORT', '5555')); os.execvp('gunicorn', ['gunicorn', '--bind', f'0.0.0.0:{p}', 'app:app'])\""]
