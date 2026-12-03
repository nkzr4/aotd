#!/usr/bin/env python3
"""Look up one or more specific albums on Spotify and check user exclusion/eligibility."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from spotify_client import (
    SpotifyAPIError,
    SpotifyAuthError,
    SpotifyClient,
    collect_known_user_exclusions,
    extract_release_year,
    is_eligible_studio_album,
    normalize_key,
    normalize_title,
    pick_best_cover,
)


def lookup_album(
    client: SpotifyClient,
    artist: str,
    album_name: str,
    exclusions: tuple[set[str], set[str], set[str]] | None = None,
) -> dict[str, Any]:
    """Search Spotify for a single artist/album pair and evaluate eligibility."""
    queries = [
        f'album:"{album_name}" artist:"{artist}"',
        f"{artist} {album_name}",
    ]
    items: list[dict[str, Any]] = []
    for query in queries:
        res = client.get("/search", {"q": query, "type": "album", "limit": 8})
        items = (res.get("albums") or {}).get("items") or []
        if items:
            break

    if not items:
        return {
            "found": False,
            "query": {"artist": artist, "album": album_name},
            "error": "Nenhum álbum encontrado no Spotify para essa busca.",
        }

    target_norm_title = normalize_title(album_name)
    target_norm_key = normalize_key(artist, album_name)

    def _match_rank(item: dict[str, Any]) -> tuple[int, int, int]:
        item_artists = item.get("artists") or []
        primary = str(item_artists[0].get("name") or "") if item_artists else ""
        item_title = str(item.get("name") or "")
        exact_key = int(normalize_key(primary, item_title) == target_norm_key)
        exact_title = int(normalize_title(item_title) == target_norm_title)
        studio = int(is_eligible_studio_album(item))
        return (exact_key, studio, exact_title)

    best_item = max(items, key=_match_rank)
    album_id = str(best_item.get("id") or "")

    try:
        full_album = client.get(f"/albums/{album_id}")
    except SpotifyAPIError:
        full_album = best_item

    if exclusions is None:
        excluded_ids, excluded_keys, known_artist_ids = collect_known_user_exclusions(client)
    else:
        excluded_ids, excluded_keys, known_artist_ids = exclusions

    artists_obj = full_album.get("artists") or []
    artist_ids = [str(a.get("id") or "") for a in artists_obj if a.get("id")]
    artists_map = client.get_artists_batch(artist_ids)

    artist_names = [str(a.get("name") or "") for a in artists_obj if a.get("name")]
    artist_genres: list[str] = []
    for aid in artist_ids:
        for genre in (artists_map.get(aid) or {}).get("genres") or []:
            gl = genre.lower()
            if gl not in artist_genres:
                artist_genres.append(gl)

    primary_artist = artist_names[0] if artist_names else ""
    title = str(full_album.get("name") or "")
    norm_key = normalize_key(primary_artist, title)

    already_known = album_id in excluded_ids or norm_key in excluded_keys
    eligible = is_eligible_studio_album(full_album)
    exclusion_reason = ""
    if already_known:
        exclusion_reason = "Álbum já está no histórico do usuário ou na lista de recomendações recentes."
    elif not eligible:
        exclusion_reason = "Lançamento não se qualifica como álbum de estúdio completo (>= 6 faixas, sem live/coletânea)."

    is_new_artist = not any(aid in known_artist_ids for aid in artist_ids)
    release_date = str(full_album.get("release_date") or "")

    return {
        "found": True,
        "query": {"artist": artist, "album": album_name},
        "album_id": album_id,
        "title": title,
        "artists": artist_names,
        "artist_genres": artist_genres,
        "release_date": release_date,
        "release_year": extract_release_year(release_date),
        "total_tracks": int(full_album.get("total_tracks") or 0),
        "album_type": full_album.get("album_type"),
        "popularity": int(full_album.get("popularity") or 0),
        "cover_url": pick_best_cover(full_album.get("images")),
        "spotify_url": str((full_album.get("external_urls") or {}).get("spotify") or ""),
        "is_new_artist": is_new_artist,
        "already_known": already_known,
        "eligible": eligible and not already_known,
        "exclusion_reason": exclusion_reason,
    }


def _parse_batch_pairs(items: list[str]) -> list[tuple[str, str]]:
    pairs: list[tuple[str, str]] = []
    for raw in items:
        if "|" not in raw:
            raise ValueError(f"Formato inválido em --batch: {raw!r}. Use 'Artista|Álbum'.")
        artist, album = raw.split("|", 1)
        artist = artist.strip()
        album = album.strip()
        if not artist or not album:
            raise ValueError(f"Artista e álbum não podem ser vazios em --batch: {raw!r}.")
        pairs.append((artist, album))
    return pairs


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Busca um ou mais álbuns no Spotify e verifica elegibilidade e histórico."
    )
    parser.add_argument("--artist", help="Nome do artista (uso individual).")
    parser.add_argument("--album", help="Título do álbum (uso individual).")
    parser.add_argument(
        "--batch",
        nargs="+",
        metavar="ARTIST|ALBUM",
        help="Lista de pares 'Artista|Álbum' para consultar vários álbuns de uma vez.",
    )
    parser.add_argument("--root", help="Diretório raiz opcional do workspace.")
    args = parser.parse_args()

    if args.batch and (args.artist or args.album):
        parser.error("Use --batch OU --artist/--album, não ambos.")
    if not args.batch and not (args.artist and args.album):
        parser.error("Informe --artist e --album, ou use --batch 'Artista|Álbum' ...")

    try:
        batch_pairs = _parse_batch_pairs(args.batch) if args.batch else []
    except ValueError as exc:
        parser.error(str(exc))

    try:
        client = SpotifyClient(root=Path(args.root) if args.root else None)
        if batch_pairs:
            exclusions = collect_known_user_exclusions(client)
            results = [
                lookup_album(client, artist, album_name, exclusions=exclusions)
                for artist, album_name in batch_pairs
            ]
            output: dict[str, Any] = {"results": results}
        else:
            output = lookup_album(client, str(args.artist), str(args.album))
    except (SpotifyAuthError, SpotifyAPIError) as exc:
        print(f"Erro: {exc}", file=sys.stderr)
        return 1

    print(json.dumps(output, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
