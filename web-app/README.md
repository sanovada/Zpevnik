# Webový zpěvník

Webová aplikace (PWA) ze `songs/*.tex`, běží na **https://zpevnik.tomasbartek.cz**.

Dva kontejnery:
- **zpevnik** – nginx se statickou aplikací (build ze `songs/` při `docker compose build`)
- **api** – playlisty (`api/server.py`, jen standardní knihovna Pythonu, SQLite ve volume `playlists`);
  dostupné jen přes nginx na `/api/`

## Spuštění

```bash
cd web-app
docker compose up -d --build        # http://127.0.0.1:8080
```

Lokálně bez Dockeru (API v dev režimu servíruje i statické soubory):

```bash
python web-app/build.py                                   # -> web-app/dist
ZPEVNIK_STATIC=web-app/dist ZPEVNIK_DB=/tmp/playlists.db \
ZPEVNIK_PASSWORD_HASH='…' python web-app/api/server.py serve --port 8000
```

## Playlisty

Vidí je všichni, vytvářet / upravovat / mazat je může jen ten, kdo zná heslo
(ikona ☰ v seznamu → Přihlásit).

Nastavení hesla na serveru:

```bash
cd web-app
python3 api/server.py hash-password  > .env   # Enter = vygeneruje náhodné heslo (doporučeno), jinak min. 12 znaků
# (bez Pythonu na hostu: docker compose run --rm --no-deps api python /app/server.py hash-password > .env)
docker compose up -d                          # načte .env (není v gitu)
```

Změna hesla = nový hash v `.env` + `docker compose up -d`; všichni přihlášení se tím odhlásí.
Bez `.env` jsou playlisty jen ke čtení.

Bezpečnost přihlášení:
- Heslo je hlavní obrana – použij náhodné, ne slovo ani nic s písničkami (seznam názvů je veřejný).
- Neúspěšné pokusy jsou omezené na IP adresu (IPv6 na /64) i celkově; prohlížeč, který se už
  dřív přihlásil (cookie `zpevnik_device`), se do celkového limitu nepočítá, takže útočník
  nemůže přihlašování zablokovat vlastníkovi.
- Doporučeno: v Cloudflare (Security → WAF → Rate limiting rules) pravidlo pro
  `/api/login`, např. 5 požadavků / 10 s na IP – útok se zastaví ještě před serverem.

Záloha dat:

```bash
docker compose exec api python -c "import sqlite3; d = sqlite3.connect('/tmp/b.db'); sqlite3.connect('/data/playlists.db').backup(d); d.close()"
docker compose cp api:/tmp/b.db ./playlists-backup.db
```
