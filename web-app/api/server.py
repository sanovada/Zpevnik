"""
Playlist API for the web songbook. Python standard library only (http.server + sqlite3).

Anyone may read playlists; creating, editing and deleting needs the shared password.

Endpoints (JSON, behind nginx at /api/):
    GET    /api/health
    GET    /api/playlists                 -> {"playlists": [...]}
    GET    /api/session                   -> {"auth": bool}
    POST   /api/login    {"password"}     -> sets the session cookie
    POST   /api/logout
    POST   /api/playlists      {"name", "songs"}             (auth)
    PUT    /api/playlists/<id> {"name", "songs", "version"}  (auth, 409 on a stale version)
    DELETE /api/playlists/<id>                               (auth)

Configuration (environment):
    ZPEVNIK_PASSWORD_HASH   output of `python server.py hash-password`; without it nobody can log in
    ZPEVNIK_DB              SQLite file (default /data/playlists.db)
    ZPEVNIK_STATIC          local development only: also serve this directory (e.g. web-app/dist)

Usage:
    python server.py hash-password
    python server.py serve [--host 0.0.0.0] [--port 8000]
"""
import argparse
import getpass
import hashlib
import hmac
import http.cookies
import http.server
import ipaddress
import json
import os
import re
import secrets
import signal
import sqlite3
import sys
import threading
import time
from collections import OrderedDict, deque
from contextlib import closing
from datetime import datetime, timezone
from urllib.parse import urlparse, urlsplit

DB_PATH = os.environ.get("ZPEVNIK_DB", "/data/playlists.db")
STATIC = os.environ.get("ZPEVNIK_STATIC") or None
PASSWORD_HASH = os.environ.get("ZPEVNIK_PASSWORD_HASH", "").strip()
# Sessions are bound to the password hash: changing the password logs everybody out.
PASSWORD_FP = hashlib.sha256(PASSWORD_HASH.encode()).hexdigest()[:16]

COOKIE = "zpevnik_session"
SESSION_SECONDS = 30 * 24 * 3600
DEVICE_COOKIE = "zpevnik_device"   # browser that has logged in before, see "Login rate limiting"
DEVICE_SECONDS = 365 * 24 * 3600
MAX_BODY = 64 * 1024
MAX_NAME = 80
MAX_SONGS = 300
MAX_SONG_ID = 200
MAX_PLAYLISTS = 200
MAX_PASSWORD = 200
MIN_PASSWORD = 12

LOGIN_WINDOW = 15 * 60
LOGIN_MAX_PER_KEY = 10     # failed attempts per network (IPv4 address / IPv6 /64) or known device and window
LOGIN_MAX_GLOBAL = 100     # failed attempts from unknown devices overall and window
LOGIN_MAX_TRACKED = 10000  # networks/devices kept in memory; the oldest are forgotten first

SCRYPT_N, SCRYPT_R, SCRYPT_P = 2 ** 15, 8, 1
SCRYPT_MAXMEM = 64 * 1024 * 1024

CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")
ID_RE = r"[A-Za-z0-9_-]{1,32}"


# ── Passwords ──
def hash_password(password):
    salt = secrets.token_bytes(16)
    dk = hashlib.scrypt(password.encode(), salt=salt, n=SCRYPT_N, r=SCRYPT_R, p=SCRYPT_P,
                        maxmem=SCRYPT_MAXMEM, dklen=32)
    # ":" and hex only – safe inside a docker-compose .env file (no "$" interpolation)
    return f"scrypt:{SCRYPT_N}:{SCRYPT_R}:{SCRYPT_P}:{salt.hex()}:{dk.hex()}"


def verify_password(password, stored):
    try:
        algo, n, r, p, salt, dk = stored.split(":")
        if algo != "scrypt":
            return False
        expected = bytes.fromhex(dk)
        got = hashlib.scrypt(password.encode(), salt=bytes.fromhex(salt), n=int(n), r=int(r), p=int(p),
                             maxmem=SCRYPT_MAXMEM, dklen=len(expected))
        return hmac.compare_digest(got, expected)
    except (ValueError, TypeError):
        return False


# ── Database ──
SCHEMA = """
CREATE TABLE IF NOT EXISTS playlists (
    id      TEXT PRIMARY KEY,
    name    TEXT NOT NULL,
    songs   TEXT NOT NULL,              -- JSON array of song ids
    version INTEGER NOT NULL DEFAULT 1,
    created TEXT NOT NULL,
    updated TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
    token   TEXT PRIMARY KEY,           -- sha256 of the cookie value
    pw      TEXT NOT NULL,              -- PASSWORD_FP at login time
    expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS devices (
    token     TEXT PRIMARY KEY,         -- sha256 of the device cookie value
    last_used INTEGER NOT NULL
);
"""
write_lock = threading.Lock()


def db():
    con = sqlite3.connect(DB_PATH, timeout=10, isolation_level=None)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA temp_store = MEMORY")
    return con


def init_db():
    with closing(db()) as con:
        con.execute("PRAGMA journal_mode = WAL")
        con.executescript(SCHEMA)


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def row_to_playlist(row):
    return {"id": row["id"], "name": row["name"], "songs": json.loads(row["songs"]),
            "version": row["version"], "updated": row["updated"]}


def sha256(s):
    return hashlib.sha256(s.encode()).hexdigest()


# ── Validation ──
class ApiError(Exception):
    def __init__(self, status, message, **extra):
        super().__init__(message)
        self.status = status
        self.message = message
        self.extra = extra


def clean_name(name):
    if not isinstance(name, str):
        raise ApiError(400, "Chybí název playlistu.")
    name = " ".join(name.split())
    if not name:
        raise ApiError(400, "Chybí název playlistu.")
    if len(name) > MAX_NAME or CONTROL_RE.search(name):
        raise ApiError(400, f"Název může mít nejvýš {MAX_NAME} znaků.")
    return name


def clean_songs(songs):
    if not isinstance(songs, list):
        raise ApiError(400, "Neplatný seznam písní.")
    out, seen = [], set()
    for sid in songs:
        if not isinstance(sid, str) or not sid or len(sid) > MAX_SONG_ID or CONTROL_RE.search(sid):
            raise ApiError(400, "Neplatné ID písně.")
        if sid not in seen:
            seen.add(sid)
            out.append(sid)
    if len(out) > MAX_SONGS:
        raise ApiError(400, f"Playlist může mít nejvýš {MAX_SONGS} písní.")
    return out


# ── Login rate limiting (in memory) ──
# Failed attempts are counted per network and overall. The overall cap stops guessing from many
# addresses, but on its own anyone could use it to lock the owner out. So a browser that has logged
# in successfully before (device cookie, OWASP "device cookies") is exempt from the network and
# overall limits and is only limited on its own.
login_lock = threading.Lock()   # serialises scrypt – one 32 MB computation at a time


def prune(stamps, now):
    while stamps and stamps[0] < now - LOGIN_WINDOW:
        stamps.popleft()


class FailCounter:
    """Failed-attempt timestamps per key; bounded – entries are only added on a failure."""

    def __init__(self):
        self.keys = OrderedDict()

    def count(self, key, now):
        stamps = self.keys.get(key)
        if stamps is None:
            return 0
        prune(stamps, now)
        if not stamps:
            del self.keys[key]
        return len(stamps)

    def add(self, key, now):
        stamps = self.keys.pop(key, None) or deque()
        stamps.append(now)
        self.keys[key] = stamps  # most recent last
        while len(self.keys) > LOGIN_MAX_TRACKED:
            self.keys.popitem(last=False)

    def reset(self, key):
        self.keys.pop(key, None)


fails = FailCounter()
fails_all = deque()


def network_key(ip):
    """IPv6 clients usually own a whole /64, so count failures per /64."""
    try:
        addr = ipaddress.ip_address(ip)
    except ValueError:
        return "?" + ip[:64]
    if addr.version == 6 and addr.ipv4_mapped:
        addr = addr.ipv4_mapped
    if addr.version == 6:
        return str(ipaddress.ip_network(f"{addr}/64", strict=False))
    return str(addr)


# ── HTTP ──
ROUTES = [
    ("GET", re.compile(r"/api/health"), "health"),
    ("GET", re.compile(r"/api/session"), "session"),
    ("POST", re.compile(r"/api/login"), "login"),
    ("POST", re.compile(r"/api/logout"), "logout"),
    ("GET", re.compile(r"/api/playlists"), "list_playlists"),
    ("POST", re.compile(r"/api/playlists"), "create_playlist"),
    ("PUT", re.compile(rf"/api/playlists/({ID_RE})"), "update_playlist"),
    ("DELETE", re.compile(rf"/api/playlists/({ID_RE})"), "delete_playlist"),
]


class Handler(http.server.SimpleHTTPRequestHandler):
    server_version = "zpevnik-api"
    sys_version = ""
    protocol_version = "HTTP/1.1"
    timeout = 30

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=STATIC or os.devnull, **kwargs)

    def do_GET(self):
        self.dispatch("GET")

    def do_HEAD(self):
        if STATIC and not self.is_api():
            return super().do_HEAD()
        self.send_json(405, {"error": "Method not allowed"})

    def do_POST(self):
        self.dispatch("POST")

    def do_PUT(self):
        self.dispatch("PUT")

    def do_DELETE(self):
        self.dispatch("DELETE")

    def do_PATCH(self):
        self.send_json(405, {"error": "Method not allowed"})

    do_OPTIONS = do_PATCH

    def is_api(self):
        return urlsplit(self.path).path.startswith("/api/")

    def parse_request(self):
        self.body_read = False  # per request – the handler object lives as long as the connection
        return super().parse_request()

    def dispatch(self, method):
        path = urlsplit(self.path).path  # not urlparse: it would drop ";params" (/api/login;x)
        if not path.startswith("/api/"):
            if STATIC and method == "GET":
                return super().do_GET()
            return self.send_json(404, {"error": "Not found"})
        allowed = []
        try:
            for m, rx, name in ROUTES:
                match = rx.fullmatch(path)
                if not match:
                    continue
                if m != method:
                    allowed.append(m)
                    continue
                if method != "GET":
                    self.check_origin()
                return getattr(self, name)(*match.groups())
            if allowed:
                return self.send_json(405, {"error": "Method not allowed"}, {"Allow": ", ".join(allowed)})
            return self.send_json(404, {"error": "Not found"})
        except ApiError as e:
            self.send_json(e.status, {"error": e.message, **e.extra})
        except Exception:  # never leak details to the client
            self.log_error("internal error on %s %s", method, path)
            import traceback
            traceback.print_exc()
            self.send_json(500, {"error": "Chyba serveru."})

    # ── helpers ──
    def send_json(self, status, data, headers=None):
        body = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode()
        # an unread request body would be parsed as the next request on a keep-alive connection
        unread = not self.body_read and self.headers.get("Content-Length", "0") not in ("", "0")
        self.send_response(status)
        if unread:
            self.close_connection = True
            self.send_header("Connection", "close")
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        for k, v in (headers.items() if isinstance(headers, dict) else headers or []):
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def read_json(self):
        ctype = self.headers.get("Content-Type", "")
        if not ctype.lower().startswith("application/json"):
            raise ApiError(415, "Očekávám JSON.")
        try:
            length = int(self.headers.get("Content-Length", ""))
        except ValueError:
            raise ApiError(411, "Chybí Content-Length.")
        if length < 0 or length > MAX_BODY:
            raise ApiError(413, "Požadavek je příliš velký.")
        raw = self.rfile.read(length)
        self.body_read = True
        try:
            data = json.loads(raw)
        except (ValueError, UnicodeDecodeError):
            raise ApiError(400, "Neplatný JSON.")
        if not isinstance(data, dict):
            raise ApiError(400, "Neplatný JSON.")
        return data

    def check_origin(self):
        """CSRF protection on top of SameSite=Strict: a state-changing request must come from our own page."""
        # compare host names only – the port differs between nginx and the outside world
        try:
            origin = urlparse(self.headers.get("Origin", "")).hostname
            host = urlparse("//" + self.headers.get("Host", "")).hostname
        except ValueError:
            origin = host = None
        if not origin or origin != host:
            raise ApiError(403, "Nepovolený původ požadavku.")

    def client_ip(self):
        # nginx puts the real visitor address (CF-Connecting-IP) into X-Real-IP; the API is not reachable directly
        if not STATIC:
            ip = self.headers.get("X-Real-IP", "").strip()
            if ip:
                return ip[:64]
        return self.client_address[0]

    def cookie(self, name):
        raw = self.headers.get("Cookie")
        if not raw:
            return None
        try:
            jar = http.cookies.SimpleCookie(raw)
        except http.cookies.CookieError:
            return None
        morsel = jar.get(name)
        return morsel.value if morsel and 20 <= len(morsel.value) <= 100 else None

    def session_token(self):
        return self.cookie(COOKIE)

    def known_device(self):
        """sha256 of a valid device cookie, else None."""
        token = self.cookie(DEVICE_COOKIE)
        if not token:
            return None
        with closing(db()) as con:
            row = con.execute("SELECT last_used FROM devices WHERE token = ?", (sha256(token),)).fetchone()
        return sha256(token) if row and row["last_used"] > time.time() - DEVICE_SECONDS else None

    def is_authed(self):
        token = self.session_token()
        if not token or not PASSWORD_HASH:
            return False
        with closing(db()) as con:
            row = con.execute("SELECT pw, expires FROM sessions WHERE token = ?", (sha256(token),)).fetchone()
        return bool(row) and row["expires"] > time.time() and hmac.compare_digest(row["pw"], PASSWORD_FP)

    def require_auth(self):
        if not self.is_authed():
            raise ApiError(401, "Je potřeba se přihlásit.")

    def cookie_header(self, value, max_age, name=COOKIE, path="/api/"):
        parts = [f"{name}={value}", f"Path={path}", f"Max-Age={max_age}", "HttpOnly", "SameSite=Strict"]
        # Secure only over HTTPS (Cloudflare sends X-Forwarded-Proto: https, nginx passes it on);
        # plain-HTTP access on localhost / LAN could not log in otherwise (Safari drops such cookies)
        if self.headers.get("X-Forwarded-Proto", "").lower() == "https":
            parts.append("Secure")
        return "; ".join(parts)

    # ── endpoints ──
    def health(self):
        self.send_json(200, {"ok": True})

    def session(self):
        self.send_json(200, {"auth": self.is_authed(), "enabled": bool(PASSWORD_HASH)})

    def login(self):
        data = self.read_json()
        password = data.get("password")
        if not isinstance(password, str) or not password or len(password) > MAX_PASSWORD:
            raise ApiError(400, "Zadej heslo.")
        if not PASSWORD_HASH:
            raise ApiError(503, "Přihlašování není na serveru nastavené.")
        ip = self.client_ip()
        device = self.known_device()
        key = f"device:{device}" if device else network_key(ip)
        with login_lock:
            now = time.time()
            prune(fails_all, now)
            if fails.count(key, now) >= LOGIN_MAX_PER_KEY or (not device and len(fails_all) >= LOGIN_MAX_GLOBAL):
                raise ApiError(429, "Příliš mnoho pokusů. Zkus to za chvíli.")
            if not verify_password(password, PASSWORD_HASH):
                fails.add(key, now)
                if not device:
                    fails_all.append(now)
                self.log_message("failed login from %s%s", ip, " (known device)" if device else "")
                raise ApiError(401, "Špatné heslo.")
            fails.reset(key)

        token = secrets.token_urlsafe(32)
        new_device = None if device else secrets.token_urlsafe(32)
        now = int(time.time())
        with write_lock, closing(db()) as con:
            con.execute("DELETE FROM sessions WHERE expires < ?", (now,))
            con.execute("DELETE FROM devices WHERE last_used < ?", (now - DEVICE_SECONDS,))
            con.execute("INSERT INTO sessions (token, pw, expires) VALUES (?, ?, ?)",
                        (sha256(token), PASSWORD_FP, now + SESSION_SECONDS))
            con.execute("INSERT OR REPLACE INTO devices (token, last_used) VALUES (?, ?)",
                        (device or sha256(new_device), now))
        self.log_message("login from %s", ip)
        headers = [("Set-Cookie", self.cookie_header(token, SESSION_SECONDS))]
        if new_device:
            # only ever sent to /api/login; kept on logout so this browser stays exempt from lockouts
            headers.append(("Set-Cookie", self.cookie_header(new_device, DEVICE_SECONDS, DEVICE_COOKIE, "/api/login")))
        self.send_json(200, {"auth": True}, headers)

    def logout(self):
        token = self.session_token()
        if token:
            with write_lock, closing(db()) as con:
                con.execute("DELETE FROM sessions WHERE token = ?", (sha256(token),))
        self.send_json(200, {"auth": False}, {"Set-Cookie": self.cookie_header("", 0)})

    def list_playlists(self):
        with closing(db()) as con:
            rows = con.execute("SELECT * FROM playlists ORDER BY name COLLATE NOCASE").fetchall()
        self.send_json(200, {"playlists": [row_to_playlist(r) for r in rows]})

    def create_playlist(self):
        self.require_auth()
        data = self.read_json()
        name = clean_name(data.get("name"))
        songs = clean_songs(data.get("songs", []))
        ts = now_iso()
        with write_lock, closing(db()) as con:
            (count,) = con.execute("SELECT COUNT(*) FROM playlists").fetchone()
            if count >= MAX_PLAYLISTS:
                raise ApiError(400, f"Může existovat nejvýš {MAX_PLAYLISTS} playlistů.")
            pid = secrets.token_urlsafe(6)
            con.execute("INSERT INTO playlists (id, name, songs, version, created, updated) VALUES (?, ?, ?, 1, ?, ?)",
                        (pid, name, json.dumps(songs, ensure_ascii=False), ts, ts))
            row = con.execute("SELECT * FROM playlists WHERE id = ?", (pid,)).fetchone()
        self.send_json(201, {"playlist": row_to_playlist(row)})

    def update_playlist(self, pid):
        self.require_auth()
        data = self.read_json()
        name = clean_name(data.get("name"))
        songs = clean_songs(data.get("songs"))
        version = data.get("version")
        if not isinstance(version, int) or isinstance(version, bool):
            raise ApiError(400, "Chybí verze playlistu.")
        with write_lock, closing(db()) as con:
            cur = con.execute(
                "UPDATE playlists SET name = ?, songs = ?, version = version + 1, updated = ? WHERE id = ? AND version = ?",
                (name, json.dumps(songs, ensure_ascii=False), now_iso(), pid, version))
            row = con.execute("SELECT * FROM playlists WHERE id = ?", (pid,)).fetchone()
        if row is None:
            raise ApiError(404, "Playlist neexistuje.")
        if cur.rowcount == 0:
            raise ApiError(409, "Playlist mezitím upravil někdo jiný.", playlist=row_to_playlist(row))
        self.send_json(200, {"playlist": row_to_playlist(row)})

    def delete_playlist(self, pid):
        self.require_auth()
        with write_lock, closing(db()) as con:
            con.execute("DELETE FROM playlists WHERE id = ?", (pid,))
        self.send_json(200, {"ok": True})


def serve(host, port):
    init_db()
    if not PASSWORD_HASH:
        print("WARNING: ZPEVNIK_PASSWORD_HASH is not set – playlists are read-only.", flush=True)
    server = http.server.ThreadingHTTPServer((host, port), Handler)
    server.daemon_threads = True
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))  # PID 1 in a container ignores SIGTERM otherwise
    print(f"Listening on http://{host}:{port}" + (f" (static: {STATIC})" if STATIC else ""), flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("serve")
    s.add_argument("--host", default="0.0.0.0")
    s.add_argument("--port", type=int, default=8000)
    sub.add_parser("hash-password")
    args = ap.parse_args()

    if args.cmd == "hash-password":
        # prompts go to the terminal / stderr, so stdout can be redirected straight into .env
        pw = getpass.getpass("Heslo (Enter = vygenerovat náhodné): ")
        if not pw:
            pw = secrets.token_urlsafe(15)
            print(f"Vygenerované heslo: {pw}", file=sys.stderr)
        else:
            if len(pw) < MIN_PASSWORD:
                sys.exit(f"Heslo musí mít aspoň {MIN_PASSWORD} znaků (nebo stiskni Enter pro náhodné).")
            if getpass.getpass("Znovu: ") != pw:
                sys.exit("Hesla se neshodují.")
        print(f"ZPEVNIK_PASSWORD_HASH={hash_password(pw)}")
    else:
        serve(args.host, args.port)


if __name__ == "__main__":
    main()
