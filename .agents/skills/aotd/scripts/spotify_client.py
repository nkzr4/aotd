#!/usr/bin/env python3
"""Shared Spotify Web API client, configuration loader, and album filters.

Uses Python 3 standard library only.
"""

from __future__ import annotations

import json
import os
import re
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

SPOTIFY_API_BASE = "https://api.spotify.com/v1"
SPOTIFY_TOKEN_URL = "https://accounts.spotify.com/api/token"
DEFAULT_REDIRECT_URI = "http://127.0.0.1:8888/callback"

_NON_STUDIO_PATTERN = re.compile(
    r"(?:"
    r"\blive\s+at\b|\blive\s+in\b|\blive\s+from\b|\(live\b|\[live\b|\bunplugged\b|"
    r"\bgreatest\s+hits\b|\bbest\s+of\b|\banthology\b|\bessential\b|"
    r"\bsoundtrack\b|\boriginal\s+motion\s+picture\b|\boriginal\s+score\b|"
    r"\bkaraoke\b|\btribute\s+to\b"
    r")",
    re.IGNORECASE,
)

_EDITION_SUFFIX_PATTERN = re.compile(
    r"(?:"
    r"\s*[\(\[]\s*(?:(?:19|20)\d{2}\s+)?(?:super\s+)?(?:deluxe|expanded|special|collector'?s|anniversary|"
    r"remaster(?:ed)?|bonus\s+track|standard|explicit|clean|international|"
    r"japan(?:ese)?|uk|us|\d+(?:th|st|nd|rd)?\s+anniversary)[^\)\]]*[\)\]]"
    r"|\s*[-:]\s*(?:(?:19|20)\d{2}\s+)?(?:deluxe|expanded|remaster(?:ed)?|anniversary|bonus\s+track).*$"
    r")",
    re.IGNORECASE,
)


class SpotifyAuthError(RuntimeError):
    """Raised when Spotify credentials or OAuth tokens are missing or invalid."""


class SpotifyAPIError(RuntimeError):
    """Raised when a Spotify Web API request fails."""

    def __init__(self, status: int, message: str, url: str = "") -> None:
        super().__init__(f"Spotify API HTTP {status} ({url}): {message}")
        self.status = status
        self.url = url
        self.message = message


def find_workspace_root(start: Path | None = None) -> Path:
    """Resolve the project workspace root relative to this script."""
    if start is not None:
        return Path(start).resolve()
    return Path(__file__).resolve().parents[4]


def load_env(root: Path) -> dict[str, str]:
    """Load key=value pairs from `<root>/.env` and merge with `os.environ`."""
    env: dict[str, str] = {}
    env_file = root / ".env"
    if env_file.is_file():
        for raw_line in env_file.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            key = key.strip()
            value = value.strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in ('"', "'"):
                value = value[1:-1]
            if key:
                env[key] = value
    for key in ("SPOTIFY_CLIENT_ID", "SPOTIFY_CLIENT_SECRET", "SPOTIFY_REDIRECT_URI"):
        if os.environ.get(key):
            env[key] = os.environ[key]
    return env


def read_token(token_path: Path) -> dict[str, Any]:
    """Read stored OAuth token JSON from disk."""
    if not token_path.is_file():
        raise SpotifyAuthError(
            f"Token não encontrado em {token_path}. "
            "Execute `python3 .agents/skills/aotd/scripts/auth.py` primeiro."
        )
    try:
        return json.loads(token_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise SpotifyAuthError(f"Arquivo de token inválido em {token_path}: {exc}") from exc


def write_token(token_path: Path, data: dict[str, Any]) -> None:
    """Persist OAuth token JSON with 0o600 permissions."""
    token_path.parent.mkdir(parents=True, exist_ok=True)
    token_path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    try:
        os.chmod(token_path, 0o600)
    except OSError:
        pass


def strip_accents(text: str) -> str:
    """Remove combining diacritical marks from a string."""
    normalized = unicodedata.normalize("NFKD", text)
    return "".join(ch for ch in normalized if not unicodedata.combining(ch))


def normalize_title(title: str) -> str:
    """Normalize an album title by stripping accents and edition suffixes."""
    cleaned = strip_accents(title or "").lower().strip()
    previous = None
    while cleaned != previous:
        previous = cleaned
        cleaned = _EDITION_SUFFIX_PATTERN.sub("", cleaned).strip()
    cleaned = re.sub(r"[^\w\s]", " ", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned


def normalize_key(artist: str, title: str) -> str:
    """Return a canonical deduplication key for an (artist, album title) pair."""
    norm_artist = re.sub(r"[^\w\s]", " ", strip_accents(artist or "").lower())
    norm_artist = re.sub(r"\s+", " ", norm_artist).strip()
    norm_title = normalize_title(title)
    return f"{norm_artist}::{norm_title}"


def extract_release_year(release_date: str | None) -> int | None:
    """Extract integer year from Spotify `release_date` (YYYY, YYYY-MM, or YYYY-MM-DD)."""
    if not release_date:
        return None
    match = re.match(r"^(\d{4})", str(release_date).strip())
    return int(match.group(1)) if match else None


def pick_best_cover(images: list[dict[str, Any]] | None) -> str:
    """Return the highest-resolution cover URL from Spotify image metadata."""
    if not images:
        return ""
    sorted_imgs = sorted(
        images,
        key=lambda img: int(img.get("width") or 0) * int(img.get("height") or 0),
        reverse=True,
    )
    return str(sorted_imgs[0].get("url") or "")


def is_eligible_studio_album(album: dict[str, Any] | None) -> bool:
    """Return True only for full studio albums (excluding singles, EPs, live, compilations)."""
    if not album or not isinstance(album, dict):
        return False
    if album.get("album_type") != "album":
        return False
    album_group = album.get("album_group")
    if album_group is not None and album_group != "album":
        return False
    total_tracks = int(album.get("total_tracks") or 0)
    if total_tracks < 6:
        return False
    name = str(album.get("name") or "")
    if not name or _NON_STUDIO_PATTERN.search(name):
        return False
    return True


def parse_iso_timestamp(value: str | None) -> datetime | None:
    """Parse an ISO-8601 timestamp string into an aware UTC datetime."""
    if not value:
        return None
    try:
        cleaned = value.replace("Z", "+00:00")
        dt = datetime.fromisoformat(cleaned)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except ValueError:
        return None


class SpotifyClient:
    """Minimal Spotify Web API client with automatic OAuth token refresh."""

    def __init__(self, root: Path | None = None) -> None:
        self.root = find_workspace_root(root)
        self.env = load_env(self.root)
        self.token_path = self.root / ".spotify_token.json"
        self.client_id = self.env.get("SPOTIFY_CLIENT_ID", "").strip()
        self.client_secret = self.env.get("SPOTIFY_CLIENT_SECRET", "").strip()
        self.redirect_uri = self.env.get("SPOTIFY_REDIRECT_URI", DEFAULT_REDIRECT_URI).strip() or DEFAULT_REDIRECT_URI
        self.token_data = read_token(self.token_path)

    def _ensure_valid_token(self) -> str:
        expires_at = float(self.token_data.get("expires_at") or 0)
        access_token = str(self.token_data.get("access_token") or "")
        if access_token and time.time() < expires_at - 60:
            return access_token
        return self.refresh_access_token()

    def refresh_access_token(self) -> str:
        """Refresh the OAuth access token using the stored refresh_token."""
        refresh_token = str(self.token_data.get("refresh_token") or "").strip()
        if not refresh_token:
            raise SpotifyAuthError(
                "Refresh token ausente. Execute `python3 .agents/skills/aotd/scripts/auth.py` novamente."
            )
        if not self.client_id:
            raise SpotifyAuthError("SPOTIFY_CLIENT_ID não configurado no .env.")

        payload: dict[str, str] = {
            "grant_type": "refresh_token",
            "refresh_token": refresh_token,
            "client_id": self.client_id,
        }
        if self.client_secret:
            payload["client_secret"] = self.client_secret

        encoded = urllib.parse.urlencode(payload).encode("utf-8")
        req = urllib.request.Request(
            SPOTIFY_TOKEN_URL,
            data=encoded,
            headers={"Content-Type": "application/x-www-form-urlencoded"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                refreshed = json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            body = exc.read().decode("utf-8", errors="replace")
            raise SpotifyAuthError(
                f"Falha ao renovar token Spotify (HTTP {exc.code}): {body}. "
                "Execute `auth.py` novamente."
            ) from exc
        except urllib.error.URLError as exc:
            raise SpotifyAPIError(0, f"Erro de rede ao renovar token: {exc.reason}", SPOTIFY_TOKEN_URL) from exc

        updated = dict(self.token_data)
        updated["access_token"] = refreshed["access_token"]
        updated["expires_in"] = int(refreshed.get("expires_in", 3600))
        updated["expires_at"] = time.time() + updated["expires_in"]
        if refreshed.get("refresh_token"):
            updated["refresh_token"] = refreshed["refresh_token"]
        if refreshed.get("scope"):
            updated["scope"] = refreshed["scope"]
        self.token_data = updated
        write_token(self.token_path, updated)
        return str(updated["access_token"])

    def get(self, path: str, params: dict[str, Any] | None = None, max_retries: int = 3) -> dict[str, Any]:
        """Execute an authenticated GET request against the Spotify Web API."""
        if path.startswith("http://") or path.startswith("https://"):
            url = path
        else:
            clean_path = path if path.startswith("/") else f"/{path}"
            url = f"{SPOTIFY_API_BASE}{clean_path}"

        if params:
            filtered = {k: v for k, v in params.items() if v is not None}
            if filtered:
                sep = "&" if "?" in url else "?"
                url = f"{url}{sep}{urllib.parse.urlencode(filtered)}"

        refreshed_once = False
        for attempt in range(max_retries + 1):
            token = self._ensure_valid_token()
            req = urllib.request.Request(
                url,
                headers={
                    "Authorization": f"Bearer {token}",
                    "Accept": "application/json",
                },
                method="GET",
            )
            try:
                with urllib.request.urlopen(req, timeout=20) as resp:
                    raw = resp.read().decode("utf-8")
                    return json.loads(raw) if raw else {}
            except urllib.error.HTTPError as exc:
                body = exc.read().decode("utf-8", errors="replace")
                if exc.code == 401 and not refreshed_once:
                    refreshed_once = True
                    self.refresh_access_token()
                    continue
                if exc.code == 429 and attempt < max_retries:
                    retry_after = float(exc.headers.get("Retry-After") or "2")
                    time.sleep(min(max(retry_after, 1.0), 15.0))
                    continue
                if exc.code == 401:
                    raise SpotifyAuthError(
                        "Sessão Spotify expirada ou inválida (401). "
                        "Execute `python3 .agents/skills/aotd/scripts/auth.py`."
                    ) from exc
                if exc.code == 403:
                    raise SpotifyAPIError(
                        403,
                        f"Acesso negado pelo Spotify (verifique escopos ou disponibilidade do recurso): {body}",
                        url,
                    ) from exc
                raise SpotifyAPIError(exc.code, body, url) from exc
            except urllib.error.URLError as exc:
                if attempt < max_retries:
                    time.sleep(1.5)
                    continue
                raise SpotifyAPIError(0, f"Erro de rede: {exc.reason}", url) from exc

        raise SpotifyAPIError(0, "Número máximo de tentativas excedido.", url)

    def get_artists_batch(self, artist_ids: list[str]) -> dict[str, dict[str, Any]]:
        """Fetch artist objects (including genres and popularity) in batches of 50."""
        unique_ids = [aid for aid in dict.fromkeys(artist_ids) if aid]
        results: dict[str, dict[str, Any]] = {}
        for idx in range(0, len(unique_ids), 50):
            chunk = unique_ids[idx : idx + 50]
            try:
                data = self.get("/artists", {"ids": ",".join(chunk)})
            except SpotifyAPIError:
                continue
            for artist in data.get("artists") or []:
                if artist and artist.get("id"):
                    results[artist["id"]] = artist
        return results


def load_history_exclusions(root: Path, recent_alt_days: int = 14) -> tuple[set[str], set[str], int]:
    """Load previously recommended albums from `data/history.json`."""
    history_path = root / "data" / "history.json"
    excluded_ids: set[str] = set()
    excluded_keys: set[str] = set()
    if not history_path.is_file():
        return excluded_ids, excluded_keys, 0
    try:
        payload = json.loads(history_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return excluded_ids, excluded_keys, 0

    recs = payload.get("recommendations") or []
    cutoff = datetime.now(timezone.utc) - timedelta(days=recent_alt_days)

    for rec in recs:
        main = rec.get("main_album") or {}
        if main.get("album_id"):
            excluded_ids.add(str(main["album_id"]))
        main_artists = main.get("artists") or []
        main_artist = main_artists[0] if main_artists else str(main.get("artist") or "")
        if main_artist and main.get("title"):
            excluded_keys.add(normalize_key(main_artist, str(main["title"])))

        rec_date_str = str(rec.get("date") or "")
        rec_dt = parse_iso_timestamp(f"{rec_date_str}T00:00:00+00:00") if rec_date_str else None
        if rec_dt and rec_dt >= cutoff:
            for alt in rec.get("alternatives") or []:
                if alt.get("album_id"):
                    excluded_ids.add(str(alt["album_id"]))
                alt_artists = alt.get("artists") or []
                alt_artist = alt_artists[0] if alt_artists else str(alt.get("artist") or "")
                if alt_artist and alt.get("title"):
                    excluded_keys.add(normalize_key(alt_artist, str(alt["title"])))

    return excluded_ids, excluded_keys, len(recs)


def collect_known_user_exclusions(
    client: SpotifyClient,
    max_saved_albums: int = 250,
    max_saved_tracks: int = 100,
) -> tuple[set[str], set[str], set[str]]:
    """Collect excluded album IDs, normalized keys, and known artist IDs from the user's Spotify."""
    excluded_ids, excluded_keys, _ = load_history_exclusions(client.root)
    known_artist_ids: set[str] = set()

    def _record_album(album: dict[str, Any] | None) -> None:
        if not album or not isinstance(album, dict):
            return
        aid = album.get("id")
        if aid:
            excluded_ids.add(str(aid))
        artists = album.get("artists") or []
        for art in artists:
            if art.get("id"):
                known_artist_ids.add(str(art["id"]))
        primary = artists[0].get("name", "") if artists else ""
        title = str(album.get("name") or "")
        if primary and title:
            excluded_keys.add(normalize_key(primary, title))

    # Saved albums
    offset = 0
    while offset < max_saved_albums:
        limit = min(50, max_saved_albums - offset)
        try:
            data = client.get("/me/albums", {"limit": limit, "offset": offset})
        except SpotifyAPIError:
            break
        items = data.get("items") or []
        if not items:
            break
        for item in items:
            _record_album(item.get("album"))
        if len(items) < limit or not data.get("next"):
            break
        offset += limit

    # Saved tracks
    offset = 0
    while offset < max_saved_tracks:
        limit = min(50, max_saved_tracks - offset)
        try:
            data = client.get("/me/tracks", {"limit": limit, "offset": offset})
        except SpotifyAPIError:
            break
        items = data.get("items") or []
        if not items:
            break
        for item in items:
            track = item.get("track") or {}
            _record_album(track.get("album"))
            for art in track.get("artists") or []:
                if art.get("id"):
                    known_artist_ids.add(str(art["id"]))
        if len(items) < limit or not data.get("next"):
            break
        offset += limit

    # Recently played
    try:
        recent = client.get("/me/player/recently-played", {"limit": 50})
        for item in recent.get("items") or []:
            track = item.get("track") or {}
            _record_album(track.get("album"))
            for art in track.get("artists") or []:
                if art.get("id"):
                    known_artist_ids.add(str(art["id"]))
    except SpotifyAPIError:
        pass

    # Top tracks & top artists across all three time ranges
    for time_range in ("short_term", "medium_term", "long_term"):
        try:
            top_tracks = client.get("/me/top/tracks", {"time_range": time_range, "limit": 50})
            for track in top_tracks.get("items") or []:
                _record_album(track.get("album"))
                for art in track.get("artists") or []:
                    if art.get("id"):
                        known_artist_ids.add(str(art["id"]))
        except SpotifyAPIError:
            pass
        try:
            top_artists = client.get("/me/top/artists", {"time_range": time_range, "limit": 50})
            for art in top_artists.get("items") or []:
                if art.get("id"):
                    known_artist_ids.add(str(art["id"]))
        except SpotifyAPIError:
            pass

    return excluded_ids, excluded_keys, known_artist_ids
