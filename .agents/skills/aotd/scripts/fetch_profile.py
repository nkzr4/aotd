#!/usr/bin/env python3
"""Fetch user Spotify profile (7-day window + long-term history) and rank album candidates."""

from __future__ import annotations

import argparse
import json
import sys
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from itertools import combinations
from pathlib import Path
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from spotify_client import (
    SpotifyAPIError,
    SpotifyAuthError,
    SpotifyClient,
    extract_release_year,
    is_eligible_studio_album,
    load_history_exclusions,
    normalize_key,
    parse_iso_timestamp,
    pick_best_cover,
)


def _normalize_weights(counter: dict[str, float]) -> dict[str, float]:
    if not counter:
        return {}
    max_val = max(counter.values())
    if max_val <= 0:
        return {}
    return {
        k: round(v / max_val, 4)
        for k, v in sorted(counter.items(), key=lambda item: item[1], reverse=True)
    }


def _extract_local_date_key(played_at: str | None) -> str | None:
    dt = parse_iso_timestamp(played_at)
    if dt is None:
        return None
    return dt.astimezone().strftime("%Y-%m-%d")


def _select_last_n_active_days(
    items: list[dict[str, Any]], max_active_days: int = 7
) -> tuple[list[dict[str, Any]], list[str]]:
    """Return all plays belonging to the last N distinct local active listening days (00:00–23:59)."""
    with_day: list[tuple[str, datetime, dict[str, Any]]] = []
    for item in items:
        dt = parse_iso_timestamp(item.get("played_at"))
        if dt is None:
            continue
        day_key = dt.astimezone().strftime("%Y-%m-%d")
        with_day.append((day_key, dt, item))

    distinct_days = sorted({d for d, _, _ in with_day}, reverse=True)
    active_days = distinct_days[: max(1, max_active_days)]
    active_set = set(active_days)
    selected = [
        item
        for day_key, _, item in sorted(with_day, key=lambda row: row[1], reverse=True)
        if day_key in active_set
    ]
    return selected, active_days


def _update_recent_plays_cache(
    cache_path: Path, fresh_items: list[dict[str, Any]], max_active_days: int = 14, max_items: int = 300
) -> list[dict[str, Any]]:
    existing: list[dict[str, Any]] = []
    if cache_path.is_file():
        try:
            loaded = json.loads(cache_path.read_text(encoding="utf-8"))
            if isinstance(loaded, list):
                existing = loaded
        except json.JSONDecodeError:
            existing = []

    deduped: dict[tuple[str, str], dict[str, Any]] = {}

    for item in existing + fresh_items:
        played_at = str(item.get("played_at") or "")
        track = item.get("track") or {}
        track_id = str(track.get("id") or "")
        dt = parse_iso_timestamp(played_at)
        if not dt or not track_id:
            continue
        album = track.get("album") or {}
        compact = {
            "played_at": played_at,
            "track": {
                "id": track_id,
                "name": track.get("name", ""),
                "artists": [
                    {"id": a.get("id", ""), "name": a.get("name", "")}
                    for a in (track.get("artists") or [])
                    if a.get("id")
                ],
                "album": {
                    "id": album.get("id", ""),
                    "name": album.get("name", ""),
                    "artists": [
                        {"id": a.get("id", ""), "name": a.get("name", "")}
                        for a in (album.get("artists") or [])
                    ],
                },
            },
        }
        deduped[(played_at, track_id)] = compact

    merged_all = list(deduped.values())
    merged, _ = _select_last_n_active_days(merged_all, max_active_days=max_active_days)
    merged = merged[:max_items]
    cache_path.parent.mkdir(parents=True, exist_ok=True)
    cache_path.write_text(json.dumps(merged, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return merged


def _build_exclusions(
    client: SpotifyClient,
    recent_cache: list[dict[str, Any]],
    top_tracks_by_range: dict[str, list[dict[str, Any]]],
    top_artists_by_range: dict[str, list[dict[str, Any]]],
) -> tuple[set[str], set[str], set[str], int]:
    excluded_ids, excluded_keys, history_count = load_history_exclusions(client.root)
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

    # Saved albums (up to 250)
    offset = 0
    while offset < 250:
        try:
            data = client.get("/me/albums", {"limit": 50, "offset": offset})
        except SpotifyAPIError:
            break
        items = data.get("items") or []
        if not items:
            break
        for item in items:
            _record_album(item.get("album"))
        if len(items) < 50 or not data.get("next"):
            break
        offset += 50

    # Saved tracks (up to 100)
    offset = 0
    while offset < 100:
        try:
            data = client.get("/me/tracks", {"limit": 50, "offset": offset})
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
        if len(items) < 50 or not data.get("next"):
            break
        offset += 50

    for item in recent_cache:
        track = item.get("track") or {}
        _record_album(track.get("album"))
        for art in track.get("artists") or []:
            if art.get("id"):
                known_artist_ids.add(str(art["id"]))

    for tracks in top_tracks_by_range.values():
        for track in tracks:
            _record_album(track.get("album"))
            for art in track.get("artists") or []:
                if art.get("id"):
                    known_artist_ids.add(str(art["id"]))

    for artists in top_artists_by_range.values():
        for art in artists:
            if art.get("id"):
                known_artist_ids.add(str(art["id"]))

    return excluded_ids, excluded_keys, known_artist_ids, history_count


def _score_contemporaneity(year: int | None, current_year: int) -> float:
    if year is None:
        return 9.0
    age = max(0, current_year - year)
    if age <= 5:
        return 15.0
    if age <= 10:
        return 14.0
    if age <= 20:
        return 11.0
    if age <= 26:
        return 10.0
    return 9.0


def _score_genre_fusion(
    artist_genres: list[str],
    weights_7d: dict[str, float],
    weights_long: dict[str, float],
    frequent_pairs: list[list[str]],
    dominant_7d_genres: list[str] | None = None,
) -> tuple[float, list[str], bool]:
    if not artist_genres:
        return 16.0, [], False

    normalized = [g.lower().strip() for g in artist_genres if g and g.strip()]
    matched_7d = [weights_7d[g] for g in normalized if g in weights_7d]
    matched_long = [weights_long[g] for g in normalized if g in weights_long]

    # Sub-token fallback for related subgenres (e.g., "indie rock" vs "alternative rock")
    if not matched_7d and weights_7d:
        genre_tokens = set(" ".join(normalized).split())
        partial_7d = [
            w * 0.5
            for g, w in weights_7d.items()
            if any(tok in genre_tokens for tok in g.split() if len(tok) > 3)
        ]
        if partial_7d:
            matched_7d = [max(partial_7d)]

    if not matched_long and weights_long:
        genre_tokens = set(" ".join(normalized).split())
        partial_long = [
            w * 0.5
            for g, w in weights_long.items()
            if any(tok in genre_tokens for tok in g.split() if len(tok) > 3)
        ]
        if partial_long:
            matched_long = [max(partial_long)]

    # 60% of 40 = 24 pts for 7 active days; 40% of 40 = 16 pts for long-term
    score_7d = 24.0 * min(1.0, sum(sorted(matched_7d, reverse=True)[:2]) / 1.35) if matched_7d else 0.0
    score_long = 16.0 * min(1.0, sum(sorted(matched_long, reverse=True)[:2]) / 1.35) if matched_long else 0.0

    genre_set = set(normalized)
    dominant_set = {g.lower().strip() for g in (dominant_7d_genres or []) if g}
    matches_dominant = (not dominant_set) or any(g in dominant_set for g in genre_set)
    if not matches_dominant:
        score_7d = min(15.0, score_7d)

    fusion_match = any(p[0] in genre_set and p[1] in genre_set for p in frequent_pairs)
    matched_names = [g for g in normalized if g in weights_7d or g in weights_long]
    if fusion_match or len(matched_names) >= 2:
        score_7d = min(24.0 if matches_dominant else 15.0, score_7d + 2.5)
        score_long = min(16.0, score_long + 1.5)

    total = round(min(40.0, score_7d + score_long), 2)
    return total, matched_names, fusion_match or (len(matched_names) >= 2)


def _add_candidate(
    pool: dict[str, dict[str, Any]],
    key_index: dict[str, str],
    album: dict[str, Any],
    source: str,
    excluded_ids: set[str],
    excluded_keys: set[str],
    known_artist_ids: set[str],
) -> None:
    if not is_eligible_studio_album(album):
        return
    album_id = str(album.get("id") or "")
    if not album_id or album_id in excluded_ids:
        return
    artists = album.get("artists") or []
    if not artists:
        return
    primary_artist = str(artists[0].get("name") or "")
    title = str(album.get("name") or "")
    norm = normalize_key(primary_artist, title)
    if norm in excluded_keys:
        return

    if album_id in pool:
        if source not in pool[album_id]["sources"]:
            pool[album_id]["sources"].append(source)
        return
    if norm in key_index:
        existing_id = key_index[norm]
        if source not in pool[existing_id]["sources"]:
            pool[existing_id]["sources"].append(source)
        return

    artist_ids = [str(a.get("id") or "") for a in artists if a.get("id")]
    is_new_artist = not any(aid in known_artist_ids for aid in artist_ids)

    pool[album_id] = {
        "album": album,
        "sources": [source],
        "is_new_artist": is_new_artist,
        "artist_ids": artist_ids,
    }
    key_index[norm] = album_id


def _build_grounded_genre_profile(
    plays_7d: list[dict[str, Any]],
    recent_artists_map: dict[str, dict[str, Any]],
    top_artists_by_range: dict[str, list[dict[str, Any]]],
    top_tracks_by_range: dict[str, list[dict[str, Any]]],
    sparse_7d: bool,
) -> dict[str, Any]:
    # 1. Long-term baseline (medium_term 0.45 + long_term 0.55)
    genre_weights_long_raw: defaultdict[str, float] = defaultdict(float)
    cooccur_counts: Counter[tuple[str, str]] = Counter()
    for range_name, base_weight in (("medium_term", 0.45), ("long_term", 0.55)):
        for idx, artist in enumerate(top_artists_by_range.get(range_name, [])):
            decay = 1.0 / (1.0 + 0.08 * idx)
            genres = sorted({g.lower().strip() for g in (artist.get("genres") or []) if g and g.strip()})
            for genre in genres:
                genre_weights_long_raw[genre] += base_weight * decay * 10.0
            for g1, g2 in combinations(genres, 2):
                cooccur_counts[(g1, g2)] += 1

    weights_long = _normalize_weights(genre_weights_long_raw)

    short_term_genre_set: set[str] = {
        g.lower().strip()
        for art in top_artists_by_range.get("short_term", [])
        for g in (art.get("genres") or [])
        if g and g.strip()
    }

    # 2. Aggregate plays across the last 7 active days by genre (per track play)
    genre_plays: defaultdict[str, float] = defaultdict(float)
    genre_days: defaultdict[str, set[str]] = defaultdict(set)
    genre_artists: defaultdict[str, set[str]] = defaultdict(set)
    artist_play_counts: Counter[str] = Counter()
    artist_days: defaultdict[str, set[str]] = defaultdict(set)
    total_genre_hits = 0.0

    def _record_genre_hit(genre: str, day_key: str, artist_ids: list[str], weight: float = 1.0) -> None:
        nonlocal total_genre_hits
        genre_plays[genre] += weight
        genre_days[genre].add(day_key)
        for aid in artist_ids:
            if aid:
                genre_artists[genre].add(aid)
        total_genre_hits += weight

    for item in plays_7d:
        day_key = _extract_local_date_key(item.get("played_at")) or "unknown"
        track_genres: set[str] = set()
        track_artist_ids: list[str] = []
        for art in (item.get("track") or {}).get("artists") or []:
            aid = str(art.get("id") or "")
            if not aid:
                continue
            track_artist_ids.append(aid)
            artist_play_counts[aid] += 1
            artist_days[aid].add(day_key)
            artist_obj = recent_artists_map.get(aid)
            if artist_obj:
                for g in artist_obj.get("genres") or []:
                    gl = g.lower().strip()
                    if gl:
                        track_genres.add(gl)

        for g in track_genres:
            _record_genre_hit(g, day_key, track_artist_ids, 1.0)
        for g1, g2 in combinations(sorted(track_genres), 2):
            cooccur_counts[(g1, g2)] += 1

    if sparse_7d:
        for idx, track in enumerate(top_tracks_by_range.get("short_term", [])[:20]):
            weight = max(1, 3 - idx // 7)
            track_genres = set()
            track_artist_ids = []
            for art in track.get("artists") or []:
                aid = str(art.get("id") or "")
                if not aid:
                    continue
                track_artist_ids.append(aid)
                artist_play_counts[aid] += weight
                artist_days[aid].add("short_term")
                artist_obj = recent_artists_map.get(aid)
                if artist_obj:
                    for g in artist_obj.get("genres") or []:
                        gl = g.lower().strip()
                        if gl:
                            track_genres.add(gl)
            for g in track_genres:
                _record_genre_hit(g, "short_term", track_artist_ids, float(weight))

        for idx, artist in enumerate(top_artists_by_range.get("short_term", [])[:15]):
            decay = 1.0 / (1.0 + 0.1 * idx)
            w = max(1.0, round(2.0 * decay))
            aid = str(artist.get("id") or "")
            if aid and aid not in artist_play_counts:
                artist_play_counts[aid] = max(1, round(4 - idx * 0.2))
                artist_days[aid].add("short_term")
            for genre in artist.get("genres") or []:
                gl = genre.lower().strip()
                if gl:
                    _record_genre_hit(gl, "short_term", [aid] if aid else [], w)

    # 3. Real-affinity noise filter
    denom = max(1.0, total_genre_hits)

    def _is_noise(g: str) -> bool:
        plays = genre_plays[g]
        share = plays / denom
        is_low_play = plays <= 1.0 or (plays <= 2.0 and share < 0.08)
        if not is_low_play:
            return False
        if len(genre_artists[g]) > 1:
            return False
        if len(genre_days[g]) > 1:
            return False
        if weights_long.get(g, 0.0) > 0.0:
            return False
        if g in short_term_genre_set:
            return False
        return True

    surviving_genres = [g for g in genre_plays if not _is_noise(g)]
    filtered_noise_count = len(genre_plays) - len(surviving_genres)
    if not surviving_genres and genre_plays:
        surviving_genres = list(genre_plays.keys())
        filtered_noise_count = 0

    # 4. Play-count-first grounded score
    genre_weights_7d_raw: dict[str, float] = {}
    stats_list: list[dict[str, Any]] = []
    for g in surviving_genres:
        plays = genre_plays[g]
        share_pct = round((plays / denom) * 100.0, 1)
        repeat_factor = 1.0 if plays >= 3 else 0.85 if plays >= 2 else 0.65
        consistency_bonus = (0.12 if len(genre_days[g]) >= 2 else 0.0) + (
            0.10 if len(genre_artists[g]) >= 2 else 0.0
        )
        long_w = weights_long.get(g, 0.0)
        history_bonus = 0.25 * long_w + (0.08 if g in short_term_genre_set else 0.0)
        grounded_score = round(plays * (repeat_factor + consistency_bonus + history_bonus), 3)
        genre_weights_7d_raw[g] = grounded_score
        stats_list.append(
            {
                "genre": g,
                "plays": int(round(plays)),
                "share_pct": share_pct,
                "distinct_days": len(genre_days[g]),
                "distinct_artists": len(genre_artists[g]),
                "in_long_term": long_w > 0.0,
                "grounded_score": grounded_score,
            }
        )

    stats_list.sort(key=lambda s: (s["grounded_score"], s["plays"]), reverse=True)
    weights_7d = _normalize_weights(genre_weights_7d_raw)

    # 5. Dominant guideline genres
    dominant_stats: list[dict[str, Any]] = []
    if stats_list:
        top_plays = max(s["plays"] for s in stats_list)
        dominant_stats.append(stats_list[0])
        for stat in stats_list[1:]:
            if len(dominant_stats) >= 4:
                break
            meets_play_floor = stat["plays"] >= max(2, int((top_plays * 0.35) + 0.999))
            meets_share_floor = stat["share_pct"] >= 15.0
            if meets_play_floor or meets_share_floor:
                dominant_stats.append(stat)

    dominant_genres = [s["genre"] for s in dominant_stats]
    dominant_set = set(dominant_genres)

    # 6. Grounded 7d artists guided by dominant genres
    grounded_artists: list[tuple[bool, int, int, str]] = []
    for aid, cnt in artist_play_counts.items():
        art = recent_artists_map.get(aid)
        if not art:
            continue
        art_genres = [g.lower().strip() for g in (art.get("genres") or []) if g and g.strip()]
        has_surviving = any(g in weights_7d for g in art_genres)
        matches_dominant = any(g in dominant_set for g in art_genres)
        days_cnt = len(artist_days[aid])
        if art_genres and not has_surviving and cnt <= 1 and days_cnt <= 1:
            continue
        if not art_genres and cnt < 2 and days_cnt < 2:
            continue
        grounded_artists.append((matches_dominant, cnt, days_cnt, aid))

    grounded_artists.sort(key=lambda row: (row[0], row[1], row[2]), reverse=True)
    top_7d_artist_ids = [row[3] for row in grounded_artists[:10]]
    if not top_7d_artist_ids:
        top_7d_artist_ids = [aid for aid, _ in artist_play_counts.most_common(10) if aid in recent_artists_map]

    # 7. Grounded frequent genre fusion pairs
    combined_genres: defaultdict[str, float] = defaultdict(float)
    for g, w in weights_7d.items():
        combined_genres[g] += 0.6 * w
    for g, w in weights_long.items():
        combined_genres[g] += 0.4 * w
    valid_genre_set = set(weights_7d.keys()) | set(weights_long.keys())
    top_overall_genres = [
        g for g, _ in sorted(combined_genres.items(), key=lambda x: x[1], reverse=True)[:8]
    ]

    pair_scores: dict[tuple[str, str], float] = {}
    for (g1, g2), cnt in cooccur_counts.items():
        if g1 not in valid_genre_set or g2 not in valid_genre_set:
            continue
        pair_scores[(g1, g2)] = float(cnt) + combined_genres.get(g1, 0.0) + combined_genres.get(g2, 0.0)
    for g1, g2 in combinations(top_overall_genres[:5], 2):
        key = tuple(sorted((g1, g2)))
        pair_scores.setdefault((key[0], key[1]), combined_genres[key[0]] + combined_genres[key[1]])

    frequent_genre_pairs = [
        [g1, g2]
        for (g1, g2), _ in sorted(pair_scores.items(), key=lambda x: x[1], reverse=True)[:6]
    ]

    return {
        "weights_7d": weights_7d,
        "weights_long": weights_long,
        "dominant_genres": dominant_genres,
        "dominant_stats": dominant_stats,
        "filtered_noise_count": filtered_noise_count,
        "artist_play_counts": artist_play_counts,
        "top_7d_artist_ids": top_7d_artist_ids,
        "frequent_genre_pairs": frequent_genre_pairs,
    }


def build_profile_and_candidates(client: SpotifyClient, limit_candidates: int = 25) -> dict[str, Any]:
    now = datetime.now(timezone.utc)

    # 1. Recently played + rolling cache of last active listening days
    try:
        recent_resp = client.get("/me/player/recently-played", {"limit": 50})
        fresh_recent = recent_resp.get("items") or []
    except SpotifyAPIError:
        fresh_recent = []

    cache_path = client.root / "data" / "recent_plays_cache.json"
    recent_cache = _update_recent_plays_cache(cache_path, fresh_recent, max_active_days=14, max_items=300)

    plays_7d, active_days = _select_last_n_active_days(recent_cache, max_active_days=7)
    active_days_count = len(active_days)
    sparse_7d = len(plays_7d) < 10

    # 2. Top artists and tracks across short, medium, long terms
    top_artists_by_range: dict[str, list[dict[str, Any]]] = {}
    top_tracks_by_range: dict[str, list[dict[str, Any]]] = {}
    for time_range in ("short_term", "medium_term", "long_term"):
        try:
            res_a = client.get("/me/top/artists", {"time_range": time_range, "limit": 50})
            top_artists_by_range[time_range] = res_a.get("items") or []
        except SpotifyAPIError:
            top_artists_by_range[time_range] = []
        try:
            res_t = client.get("/me/top/tracks", {"time_range": time_range, "limit": 50})
            top_tracks_by_range[time_range] = res_t.get("items") or []
        except SpotifyAPIError:
            top_tracks_by_range[time_range] = []

    # Resolve ALL artist IDs appearing in the 7 active days (+ short_term fallback if sparse)
    all_recent_artist_ids: set[str] = set()
    for item in plays_7d:
        for art in (item.get("track") or {}).get("artists") or []:
            if art.get("id"):
                all_recent_artist_ids.add(str(art["id"]))
    if sparse_7d:
        for track in top_tracks_by_range.get("short_term", [])[:20]:
            for art in track.get("artists") or []:
                if art.get("id"):
                    all_recent_artist_ids.add(str(art["id"]))

    recent_artists_map = client.get_artists_batch(list(all_recent_artist_ids))
    for art in top_artists_by_range.get("short_term", []):
        aid = str(art.get("id") or "")
        if aid and aid not in recent_artists_map:
            recent_artists_map[aid] = art

    profile_calc = _build_grounded_genre_profile(
        plays_7d=plays_7d,
        recent_artists_map=recent_artists_map,
        top_artists_by_range=top_artists_by_range,
        top_tracks_by_range=top_tracks_by_range,
        sparse_7d=sparse_7d,
    )
    weights_7d = profile_calc["weights_7d"]
    weights_long = profile_calc["weights_long"]
    dominant_7d_genres = profile_calc["dominant_genres"]
    dominant_7d_stats = profile_calc["dominant_stats"]
    filtered_noise_count = profile_calc["filtered_noise_count"]
    recent_artist_counts = profile_calc["artist_play_counts"]
    top_7d_artist_ids = profile_calc["top_7d_artist_ids"]
    frequent_genre_pairs = profile_calc["frequent_genre_pairs"]

    # 3. Exclusions
    excluded_ids, excluded_keys, known_artist_ids, history_count = _build_exclusions(
        client, recent_cache, top_tracks_by_range, top_artists_by_range
    )

    # 4. Candidate gathering (resilient; never uses /recommendations or /related-artists)
    pool: dict[str, dict[str, Any]] = {}
    key_index: dict[str, str] = {}

    # 4a. User's playlists (discovery / followed playlists)
    try:
        playlists = client.get("/me/playlists", {"limit": 20}).get("items") or []
    except SpotifyAPIError:
        playlists = []

    discovery_keywords = ("discover", "release", "radar", "mix", "radio", "descoberta", "indie", "curated")
    prioritized_playlists = sorted(
        playlists,
        key=lambda p: (
            any(kw in str(p.get("name") or "").lower() for kw in discovery_keywords),
            int((p.get("tracks") or {}).get("total") or 0),
        ),
        reverse=True,
    )[:5]

    for pl in prioritized_playlists:
        pid = pl.get("id")
        if not pid:
            continue
        try:
            pl_tracks = client.get(f"/playlists/{pid}/tracks", {"limit": 50}).get("items") or []
        except SpotifyAPIError:
            continue
        for item in pl_tracks:
            track = item.get("track") or {}
            album = track.get("album")
            _add_candidate(
                pool,
                key_index,
                album,
                f"playlist:{pl.get('name', pid)}",
                excluded_ids,
                excluded_keys,
                known_artist_ids,
            )

    # 4b. Spotify Search across dominant 7d genres, long-term genres, and fusion pairs
    top_7d_list = dominant_7d_genres[:3] if dominant_7d_genres else list(weights_7d.keys())[:3]
    top_long_list = [g for g in weights_long.keys() if g not in top_7d_list][:3]
    search_queries: list[tuple[str, str]] = []

    for g in top_7d_list:
        search_queries.append((f"{g} year:2017-2026", f"search_7d_contemporary:{g}"))
        search_queries.append((f"{g}", f"search_7d_all:{g}"))
    for g in top_long_list[:2]:
        search_queries.append((f"{g} year:2016-2026", f"search_long_contemporary:{g}"))
    for g1, g2 in frequent_genre_pairs[:3]:
        search_queries.append((f"{g1} {g2}", f"search_fusion:{g1}+{g2}"))

    for query, source_tag in search_queries:
        try:
            res = client.get("/search", {"q": query, "type": "album", "limit": 15})
        except SpotifyAPIError:
            continue
        for album in (res.get("albums") or {}).get("items") or []:
            _add_candidate(
                pool, key_index, album, source_tag, excluded_ids, excluded_keys, known_artist_ids
            )

    # 4c. New releases (wrapped safely)
    try:
        new_rel = client.get("/browse/new-releases", {"limit": 20})
        for album in (new_rel.get("albums") or {}).get("items") or []:
            _add_candidate(
                pool, key_index, album, "browse:new-releases", excluded_ids, excluded_keys, known_artist_ids
            )
    except SpotifyAPIError:
        pass

    # 4d. Unheard studio albums from a sample of top/recent grounded artists
    sampled_artists: list[str] = []
    for aid in top_7d_artist_ids[:6]:
        if aid not in sampled_artists:
            sampled_artists.append(aid)
    for range_name in ("medium_term", "long_term"):
        for art in top_artists_by_range.get(range_name, [])[:6]:
            aid = art.get("id")
            if aid and aid not in sampled_artists:
                sampled_artists.append(str(aid))

    for aid in sampled_artists[:10]:
        try:
            art_albums = client.get(
                f"/artists/{aid}/albums",
                {"include_groups": "album", "limit": 10},
            ).get("items") or []
        except SpotifyAPIError:
            continue
        for album in art_albums:
            _add_candidate(
                pool,
                key_index,
                album,
                "familiar_artist_unheard_album",
                excluded_ids,
                excluded_keys,
                known_artist_ids,
            )

    # 5. Enrich candidate artists & compute preliminary Spotify-side scores
    all_candidate_artist_ids = [
        aid for entry in pool.values() for aid in entry["artist_ids"]
    ]
    candidate_artists_map = client.get_artists_batch(all_candidate_artist_ids)

    # Fetch full album popularity if needed for top slice (search items omit popularity)
    ranked_prelim: list[dict[str, Any]] = []
    current_year = now.year

    for album_id, entry in pool.items():
        album = entry["album"]
        artists_obj = album.get("artists") or []
        artist_names = [str(a.get("name") or "") for a in artists_obj if a.get("name")]
        genres_set: list[str] = []
        artist_pop = 0
        for aid in entry["artist_ids"]:
            art = candidate_artists_map.get(aid)
            if not art:
                continue
            artist_pop = max(artist_pop, int(art.get("popularity") or 0))
            for g in art.get("genres") or []:
                gl = g.lower()
                if gl not in genres_set:
                    genres_set.append(gl)

        release_date = str(album.get("release_date") or "")
        release_year = extract_release_year(release_date)
        genre_score, matched_genres, is_fusion = _score_genre_fusion(
            genres_set, weights_7d, weights_long, frequent_genre_pairs, dominant_7d_genres
        )
        contemp_score = _score_contemporaneity(release_year, current_year)
        novelty_score = 15.0 if entry["is_new_artist"] else 8.0
        prelim_total = round(genre_score + contemp_score + novelty_score, 2)

        ranked_prelim.append(
            {
                "album_id": album_id,
                "title": str(album.get("name") or ""),
                "artists": artist_names,
                "artist_genres": genres_set,
                "matched_user_genres": matched_genres,
                "is_genre_fusion": is_fusion,
                "release_date": release_date,
                "release_year": release_year,
                "total_tracks": int(album.get("total_tracks") or 0),
                "popularity": int(album.get("popularity") or artist_pop),
                "cover_url": pick_best_cover(album.get("images")),
                "spotify_url": str((album.get("external_urls") or {}).get("spotify") or ""),
                "is_new_artist": entry["is_new_artist"],
                "candidate_source": entry["sources"],
                "preliminary_scores": {
                    "genre_fusion_affinity_est": genre_score,
                    "contemporaneity_est": contemp_score,
                    "novelty_est": novelty_score,
                    "spotify_total_out_of_70": prelim_total,
                },
            }
        )

    ranked_prelim.sort(
        key=lambda c: (
            c["preliminary_scores"]["spotify_total_out_of_70"],
            c["popularity"],
            c["release_year"] or 0,
        ),
        reverse=True,
    )

    # Cap per-artist in top list to keep candidate diversity high
    final_candidates: list[dict[str, Any]] = []
    artist_appearances: Counter[str] = Counter()
    for cand in ranked_prelim:
        primary = cand["artists"][0].lower() if cand["artists"] else ""
        if artist_appearances[primary] >= 2:
            continue
        artist_appearances[primary] += 1
        final_candidates.append(cand)
        if len(final_candidates) >= limit_candidates:
            break

    top_7d_artists = [
        {
            "name": recent_artists_map[aid]["name"],
            "plays_7d": recent_artist_counts[aid],
            "genres": recent_artists_map[aid].get("genres") or [],
        }
        for aid in top_7d_artist_ids
        if aid in recent_artists_map
    ]

    long_term_artists = [
        {"name": a.get("name", ""), "genres": a.get("genres") or []}
        for a in top_artists_by_range.get("long_term", [])[:10]
    ]

    return {
        "generated_at": now.isoformat(),
        "profile_summary": {
            "last_7_days": {
                "plays_count": len(plays_7d),
                "active_days_count": active_days_count,
                "active_days": active_days,
                "sparse_7d_complemented_with_short_term": sparse_7d,
                "dominant_genres_by_plays": dominant_7d_stats,
                "filtered_noise_genres_count": filtered_noise_count,
                "top_artists": top_7d_artists,
                "top_genres": dict(list(weights_7d.items())[:12]),
            },
            "long_term": {
                "top_artists": long_term_artists,
                "top_genres": dict(list(weights_long.items())[:12]),
            },
            "frequent_genre_pairs": frequent_genre_pairs,
        },
        "history_count": history_count,
        "total_pool_filtered": len(pool),
        "candidates": final_candidates,
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Coleta seu perfil do Spotify (7 dias + longo prazo) e gera candidatos de álbuns."
    )
    parser.add_argument("--out", help="Caminho opcional para salvar o JSON de saída.")
    parser.add_argument("--limit", type=int, default=25, help="Número máximo de candidatos (padrão: 25).")
    args = parser.parse_args()

    try:
        client = SpotifyClient()
        report = build_profile_and_candidates(client, limit_candidates=args.limit)
    except (SpotifyAuthError, SpotifyAPIError) as exc:
        print(f"Erro: {exc}", file=sys.stderr)
        return 1

    rendered = json.dumps(report, indent=2, ensure_ascii=False)
    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(rendered + "\n", encoding="utf-8")
        print(f"Perfil e {len(report['candidates'])} candidatos salvos em {out_path}")
    else:
        print(rendered)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
