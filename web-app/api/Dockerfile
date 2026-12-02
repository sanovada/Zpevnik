# Playlist API – Python standard library only, no dependencies
FROM python:3.13-alpine
RUN adduser -D -H -u 10001 app && mkdir /data && chown app:app /data
COPY server.py /app/server.py
USER app
ENV ZPEVNIK_DB=/data/playlists.db PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
VOLUME /data
EXPOSE 8000
HEALTHCHECK --interval=60s --timeout=3s CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/api/health', timeout=2)" || exit 1
CMD ["python", "/app/server.py", "serve", "--host", "0.0.0.0", "--port", "8000"]
