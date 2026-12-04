#!/usr/bin/env python3
"""Persist the daily AOTD recommendation to `data/history.json` and `recommendations/YYYY-MM-DD.html`."""

from __future__ import annotations

import argparse
import html
import json
import math
import re
import sys
from datetime import datetime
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
    find_workspace_root,
    normalize_title,
    pick_best_cover,
)

_COPY_ICON_SVG = (
    '<svg class="svgIcon" viewBox="0 0 24 24" aria-hidden="true">'
    '<path d="M16 1H4a2 2 0 0 0-2 2v14h2V3h12V1Zm3 4H8a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2Zm0 16H8V7h11v14Z"/>'
    "</svg>"
)

_TOPO_PATH_D = (
    "M734.567 34.372c-28.692 61.724-23.266 100.422 16.275 116.094 "
    "59.313 23.508 200.347 32.911 259.299 83.906 58.95 50.994 238.697 "
    "11.572 269.438-75.95C1310.32 70.9 1365.669-64 1073.808-64c-194.576 "
    "0-307.654 32.79-339.24 98.372h-.001z"
)

_TOPO_LAYERS: tuple[tuple[str, int, int, float, float], ...] = (
    ("rgb(105, 16, 87)", -1800, 60, 2.8, 30.0),
    ("rgb(101, 32, 96)", -1650, 55, 2.65, 27.5),
    ("rgb(96, 47, 106)", -1500, 50, 2.5, 25.0),
    ("rgb(92, 63, 115)", -1350, 45, 2.35, 22.5),
    ("rgb(87, 79, 124)", -1200, 40, 2.2, 20.0),
    ("rgb(83, 94, 133)", -1050, 35, 2.05, 17.5),
    ("rgb(79, 110, 143)", -900, 30, 1.9, 15.0),
    ("rgb(74, 126, 152)", -750, 25, 1.75, 12.5),
    ("rgb(70, 141, 161)", -600, 20, 1.6, 10.0),
    ("rgb(65, 157, 170)", -450, 15, 1.45, 7.5),
    ("rgb(61, 173, 180)", -300, 10, 1.3, 5.0),
    ("rgb(56, 188, 189)", -150, 5, 1.15, 2.5),
)


def _render_topography_svg() -> str:
    paths = [f'<path d="{_TOPO_PATH_D}" fill="#FFFA72" fill-rule="nonzero"></path>']
    for color, tx, ty, scale, skew in _TOPO_LAYERS:
        paths.append(
            f'<path d="{_TOPO_PATH_D}" fill="{color}" fill-rule="nonzero" '
            f'transform="translate({tx}, {ty}) scale({scale}, {scale}) skewX({skew})"></path>'
        )
    return (
        '<svg class="topo-svg" viewBox="0 0 1920 1080" preserveAspectRatio="xMidYMid slice" '
        'xmlns="http://www.w3.org/2000/svg" aria-hidden="true">'
        + "".join(paths)
        + "</svg>"
    )


def _render_hover_tracker_css() -> str:
    lines: list[str] = []
    for idx in range(25):
        row, col = divmod(idx, 5)
        num = idx + 1
        rx = 20 - row * 10
        ry = -10 + col * 5
        lines.append(f".tr-{num} {{ grid-area: tr-{num}; }}")
        lines.append(
            f".tr-{num}:hover ~ .cover-card {{ transition: 125ms ease-in-out; transform: rotateX({rx}deg) rotateY({ry}deg) rotateZ(0deg); }}"
        )
    return "\n".join(lines)


def _render_gate_chars(text: str) -> str:
    spans: list[str] = []
    for idx, ch in enumerate(text, start=1):
        if ch == " ":
            spans.append(f'<span class="gate-space" data-label=" " style="--i: {idx}">&nbsp;</span>')
        else:
            esc_ch = html.escape(ch, quote=True)
            spans.append(f'<span data-label="{esc_ch}" style="--i: {idx}">{esc_ch}</span>')
    return "".join(spans)


def _fmt_artists(album: dict[str, Any]) -> str:
    artists = album.get("artists") or []
    if isinstance(artists, str):
        return artists
    if artists:
        return ", ".join(str(a) for a in artists)
    return str(album.get("artist") or "Artista Desconhecido")


def _esc(value: Any) -> str:
    return html.escape(str(value).strip(), quote=True)


def _esc_multiline(value: Any) -> str:
    text = str(value).strip().replace("\r\n", "\n").replace("\r", "\n")
    return html.escape(text, quote=True).replace("\n", "<br>")


def _safe_number(value: Any, default: float = 0.0) -> float:
    try:
        num = float(value)
        return num if math.isfinite(num) else default
    except (TypeError, ValueError):
        return default


def _extract_album_id(album: dict[str, Any]) -> str:
    album_id = str(album.get("album_id") or "").strip()
    if re.fullmatch(r"[A-Za-z0-9]+", album_id):
        return album_id
    spotify_url = str(album.get("spotify_url") or "")
    match = re.search(r"/album/([A-Za-z0-9]+)", spotify_url)
    return match.group(1) if match else ""


def _score_tier(score: Any) -> str:
    val = _safe_number(score, -1.0)
    if val >= 90:
        return "high"
    if val >= 80:
        return "mid"
    return "base"


def _fetch_other_artist_albums(main_album: dict[str, Any], root: Path, limit: int = 3) -> list[dict[str, Any]]:
    album_id = _extract_album_id(main_album)
    if not album_id:
        return []
    try:
        client = SpotifyClient(root)
        album_obj = client.get(f"/albums/{album_id}")
        artists = album_obj.get("artists") or []
        if not artists or not artists[0].get("id"):
            return []
        artist_id = str(artists[0]["id"])
        data = client.get(f"/artists/{artist_id}/albums", {"include_groups": "album", "limit": 10})
    except (SpotifyAuthError, SpotifyAPIError, OSError):
        return []

    main_norm = normalize_title(str(main_album.get("title") or ""))
    seen_titles: set[str] = {main_norm} if main_norm else set()
    results: list[dict[str, Any]] = []

    for item in data.get("items") or []:
        item_id = str(item.get("id") or "")
        if not item_id or item_id == album_id:
            continue
        title = str(item.get("name") or "").strip()
        norm = normalize_title(title)
        if not title or norm in seen_titles:
            continue
        seen_titles.add(norm)
        results.append(
            {
                "album_id": item_id,
                "title": title,
                "release_year": extract_release_year(item.get("release_date")) or "—",
                "cover_url": pick_best_cover(item.get("images")),
                "spotify_url": str((item.get("external_urls") or {}).get("spotify") or f"https://open.spotify.com/album/{item_id}"),
            }
        )
        if len(results) >= limit:
            break

    return results


def _render_genre_chips(genres: list[Any], *, shared: set[str] | None = None) -> str:
    cleaned = [str(g).strip() for g in genres if str(g).strip()]
    if not cleaned:
        return ""
    shared_lower = shared or set()
    chips: list[str] = []
    for g in cleaned:
        cls = "chip chip-shared" if g.lower() in shared_lower else "chip"
        chips.append(f'<span class="{cls}">{_esc(g)}</span>')
    return f'<div class="chips">{"".join(chips)}</div>'


def _render_critic_badges(critical_sources: str) -> str:
    raw = str(critical_sources or "").strip()
    if not raw:
        return ""
    parts = [p.strip() for p in re.split(r"\s*[·;]\s*", raw) if p.strip()]
    if not parts:
        return ""
    badges = "".join(f'<span class="critic-badge">{_esc(item)}</span>' for item in parts)
    return f'<div class="critic-row" aria-label="Recepção Crítica">{badges}</div>'


def _render_profile_moment(profile_snapshot: dict[str, Any]) -> str:
    top_7d = [str(g).strip() for g in (profile_snapshot.get("top_7d_genres") or []) if str(g).strip()]
    top_long = [str(g).strip() for g in (profile_snapshot.get("top_long_term_genres") or []) if str(g).strip()]
    if not top_7d and not top_long:
        return ""

    shared_genres = {g.lower() for g in top_7d} & {g.lower() for g in top_long}

    parts: list[str] = [
        '<section class="moment-section">',
        '  <div class="section-head moment-section-head reveal-block">',
        '    <div class="moment-title-group">',
        "      <h2>Seu Momento Musical</h2>",
        '      <p class="moment-sub">Últimos 7 Dias Ativos vs. Histórico</p>',
        "    </div>",
    ]
    if shared_genres:
        parts.append('    <span class="shared-legend"><span class="shared-dot" aria-hidden="true"></span>Estilo em comum</span>')
    parts.extend(
        [
            "  </div>",
            '  <div class="moment-band reveal-block">',
            '    <div class="moment-grid">',
        ]
    )

    if top_7d:
        parts.extend(
            [
                '      <div class="moment-col">',
                '        <div class="moment-label">Últimos 7 dias ativos</div>',
                f"        {_render_genre_chips(top_7d, shared=shared_genres)}",
                "      </div>",
            ]
        )
    if top_long:
        parts.extend(
            [
                '      <div class="moment-col">',
                '        <div class="moment-label">Histórico</div>',
                f"        {_render_genre_chips(top_long, shared=shared_genres)}",
                "      </div>",
            ]
        )
    parts.extend(["    </div>", "  </div>", "</section>"])
    return "\n".join(parts)


def _render_score_ring(score: Any) -> str:
    numeric = max(0.0, min(100.0, _safe_number(score, 0.0)))
    radius = 29.0
    circumference = 2.0 * math.pi * radius
    target_offset = circumference * (1.0 - numeric / 100.0)
    int_target = int(round(numeric))
    display_score = _esc(score if score not in (None, "") else "—")
    return "\n".join(
        [
            f'<div class="score-ring-wrap" aria-label="Pontuação final {display_score} de 100">',
            f'  <svg class="score-ring" viewBox="0 0 72 72" width="72" height="72" data-circumference="{circumference:.2f}" data-offset="{target_offset:.2f}">',
            '    <circle class="score-ring-track" cx="36" cy="36" r="29" />',
            f'    <circle class="score-ring-progress" cx="36" cy="36" r="29" stroke-dasharray="{circumference:.2f}" stroke-dashoffset="{circumference:.2f}" />',
            "  </svg>",
            '  <div class="score-ring-text">',
            f'    <span class="score-num" data-target="{int_target}">{display_score}</span>',
            '    <span class="score-denom">/100</span>',
            "  </div>",
            "</div>",
        ]
    )


def _render_mini_ring(val: Any, max_val: int) -> str:
    numeric = max(0.0, min(float(max_val), _safe_number(val, 0.0))) if max_val else 0.0
    ratio = numeric / float(max_val) if max_val else 0.0
    radius = 26.0
    circumference = 2.0 * math.pi * radius
    target_offset = circumference * (1.0 - ratio)
    int_target = int(round(numeric))
    display_val = _esc(val if val not in (None, "") else "—")
    return "\n".join(
        [
            f'<div class="mini-ring-wrap" aria-label="{display_val} de {max_val}">',
            f'  <svg class="mini-ring" viewBox="0 0 64 64" width="64" height="64" data-circumference="{circumference:.2f}" data-offset="{target_offset:.2f}">',
            '    <circle class="mini-ring-track" cx="32" cy="32" r="26" />',
            f'    <circle class="mini-ring-progress" cx="32" cy="32" r="26" stroke-dasharray="{circumference:.2f}" stroke-dashoffset="{circumference:.2f}" />',
            "  </svg>",
            '  <div class="mini-ring-text">',
            f'    <span class="mini-num" data-target="{int_target}">{display_val}</span>',
            f'    <span class="mini-denom">/{max_val}</span>',
            "  </div>",
            "</div>",
        ]
    )


def _render_score_breakdown_html(scores: dict[str, Any]) -> str:
    is_legacy = _safe_number(scores.get("contemporaneity"), 0.0) > 15.0 and _safe_number(
        scores.get("genre_fusion_affinity"), 0.0
    ) <= 35.0
    genre_max = 35 if is_legacy else 40
    contemp_max = 20 if is_legacy else 15
    criteria = [
        ("Afinidade de Gênero & Fusão", scores.get("genre_fusion_affinity", "—"), genre_max, scores.get("genre_fusion_note", "")),
        ("Avaliação Crítica / Comunidade", scores.get("critical_acclaim", "—"), 30, scores.get("critical_note", "")),
        ("Contemporaneidade", scores.get("contemporaneity", "—"), contemp_max, scores.get("contemporaneity_note", "")),
        ("Novidade & Descoberta", scores.get("novelty", "—"), 15, scores.get("novelty_note", "")),
    ]
    rows_html: list[str] = []
    for label, val, max_val, note in criteria:
        note_html = f'<p class="criteria-note">{_esc_multiline(note)}</p>' if str(note).strip() else ""
        rows_html.append(
            "\n".join(
                [
                    '      <div class="criteria-item criteria-circular reveal-child">',
                    f"        {_render_mini_ring(val, max_val)}",
                    '        <div class="criteria-copy">',
                    f'          <div class="criteria-name">{_esc(label)}</div>',
                    f"          {note_html}" if note_html else "",
                    "        </div>",
                    "      </div>",
                ]
            )
        )

    total = scores.get("total", "—")
    total_pct = max(0.0, min(100.0, _safe_number(total, 0.0)))
    rows_html.append(
        "\n".join(
            [
                '      <div class="criteria-item total-item reveal-child">',
                '        <div class="criteria-top">',
                '          <span class="criteria-name"><strong>Total Final</strong></span>',
                f'          <span class="criteria-val"><strong>{_esc(total)}</strong> / 100</span>',
                "        </div>",
                '        <div class="bar-track" aria-hidden="true">',
                f'          <div class="bar-fill total-fill" data-pct="{total_pct:.1f}" style="width: 0%"></div>',
                "        </div>",
                "      </div>",
            ]
        )
    )

    return "\n".join(
        [
            '<section class="editorial-panel breakdown-panel reveal-block">',
            '  <details class="score-details">',
            '    <summary class="details-summary"><span class="panel-heading">Breakdown da Pontuação</span><span class="summary-hint"></span></summary>',
            '    <div class="criteria-list">',
            *rows_html,
            "    </div>",
            "  </details>",
            "</section>",
        ]
    )


def _render_other_albums_card(other_albums: list[dict[str, Any]]) -> str:
    items = [a for a in (other_albums or []) if isinstance(a, dict) and a.get("title")][:3]
    if not items:
        content_html = '<p class="other-empty">Nenhum outro álbum de estúdio encontrado para este artista no Spotify.</p>'
    else:
        tiles: list[str] = []
        for alb in items:
            title = str(alb.get("title") or "")
            year = alb.get("release_year") or "—"
            cover = str(alb.get("cover_url") or "")
            url = str(alb.get("spotify_url") or "")
            img_tag = (
                f'<img class="other-cover" src="{_esc(cover)}" alt="{_esc(f"Capa de {title}")}" loading="lazy" />'
                if cover
                else '<div class="other-cover placeholder"></div>'
            )
            inner = "\n".join(
                [
                    f'      {img_tag}',
                    '      <div class="other-meta">',
                    f'        <div class="other-title">{_esc(title)}</div>',
                    f'        <div class="other-year">{_esc(year)}</div>',
                    "      </div>",
                ]
            )
            if url:
                tiles.append(
                    f'    <a class="other-album-tile reveal-child" href="{_esc(url)}" target="_blank" rel="noopener noreferrer">\n{inner}\n    </a>'
                )
            else:
                tiles.append(f'    <div class="other-album-tile reveal-child">\n{inner}\n    </div>')
        content_html = '<div class="other-albums-grid">\n' + "\n".join(tiles) + "\n  </div>"

    return "\n".join(
        [
            '<section class="editorial-panel other-albums-panel reveal-block">',
            '  <h2 class="panel-heading reveal-child">Outros Álbuns do Artista</h2>',
            f"  {content_html}",
            "</section>",
        ]
    )


def _render_cover_hover(title: str, artists: str, cover_url: str, *, is_main: bool) -> str:
    alt_text = _esc(f"Capa de {title}")
    caption = _esc(f"{title} — {artists}")
    box_cls = "cover-hover-box main-hover-box noselect reveal-child" if is_main else "cover-hover-box alt-hover-box noselect"
    img_cls = "cover main-cover" if is_main else "cover alt-cover"
    loading_attr = "" if is_main else ' loading="lazy"'
    trackers = "".join(f'<div class="tracker tr-{i}"></div>' for i in range(1, 26))
    inner = "\n".join(
        [
            f'<div class="{box_cls}" role="button" tabindex="0" data-full-src="{_esc(cover_url)}" data-caption="{caption}" aria-label="Ampliar capa de {_esc(title)}">',
            '  <div class="cover-canvas">',
            f"    {trackers}",
            '    <div class="cover-card">',
            f'      <img class="{img_cls}" src="{_esc(cover_url)}" alt="{alt_text}"{loading_attr} />',
            "    </div>",
            "  </div>",
            "</div>",
        ]
    )
    if is_main:
        return inner
    return f'<div class="cover-wrap">\n{inner}\n</div>'


def _render_spotify_embed(album_id: str, title: str, *, is_main: bool = False) -> str:
    if not album_id:
        return ""
    src = f"https://open.spotify.com/embed/album/{_esc(album_id)}?utm_source=generator&amp;theme=0"
    loading_attr = "" if is_main else ' loading="lazy"'
    iframe_tag = (
        f'<iframe src="{src}" width="100%" height="352" frameBorder="0" '
        f'allow="autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture"{loading_attr} '
        f'title="Prévia no Spotify: {_esc(title)}"></iframe>'
    )
    autoplay_attr = ' data-autoplay="true"' if is_main else ""
    target_id = ' id="main-embed-target"' if is_main else ""
    return "\n".join(
        [
            f'<div class="embed-slot" data-spotify-uri="spotify:album:{_esc(album_id)}"{autoplay_attr}>',
            f'  <div class="spotify-embed-target"{target_id}>{iframe_tag}</div>',
            '  <span class="embed-tint" aria-hidden="true"></span>',
            "</div>",
        ]
    )


def _render_alternatives_html(alternatives: list[dict[str, Any]]) -> str:
    cards: list[str] = []
    for alt in alternatives:
        alt_artists = _fmt_artists(alt)
        alt_genres = alt.get("genres") or alt.get("artist_genres") or []
        alt_year = alt.get("release_year") or alt.get("release_date") or "—"
        alt_score = (alt.get("scores") or {}).get("total", alt.get("score_total", "—"))
        tier = _score_tier(alt_score)
        cover_url = alt.get("cover_url") or ""
        album_id = _extract_album_id(alt)
        rationale = alt.get("rationale") or ""
        mini_briefing = alt.get("mini_briefing") or ""

        card_parts = [
            '<article class="alt-card reveal-block">',
            '  <div class="alt-head reveal-child">',
            f'    <span class="score-pill tier-{tier}">{_esc(alt_score)}/100</span>',
            "  </div>",
            f'  <h3 class="alt-title reveal-child">{_esc(alt["title"])}</h3>',
            f'  <p class="alt-subtitle reveal-child">{_esc(alt_artists)} · {_esc(alt_year)}</p>',
        ]
        if cover_url:
            card_parts.append(_render_cover_hover(str(alt["title"]), alt_artists, cover_url, is_main=False))
        chips_html = _render_genre_chips(alt_genres)
        if chips_html:
            card_parts.append(f"  {chips_html}")
        if rationale:
            card_parts.append(f'  <p class="meta-line"><strong>Por que está aqui:</strong> {_esc_multiline(rationale)}</p>')
        if mini_briefing:
            card_parts.append(f'  <p class="briefing-text">{_esc_multiline(mini_briefing)}</p>')
        embed_html = _render_spotify_embed(album_id, str(alt["title"]))
        if embed_html:
            card_parts.append(embed_html)
        card_parts.append("</article>")
        cards.append("\n".join(card_parts))

    return "\n".join(
        [
            '<section class="alternatives">',
            '  <div class="section-head reveal-block">',
            "    <h2>Sugestões Alternativas</h2>",
            "  </div>",
            '  <div class="alt-grid">',
            *cards,
            "  </div>",
            "</section>",
        ]
    )


def _build_share_summary(date_str: str, main_album: dict[str, Any], alternatives: list[dict[str, Any]]) -> str:
    main_artists = _fmt_artists(main_album)
    main_score = (main_album.get("scores") or {}).get("total", "—")
    main_year = main_album.get("release_year") or main_album.get("release_date") or "—"
    lines = [
        f"Álbum do Dia ({date_str})",
        f"{main_album['title']} — {main_artists} ({main_year}) · {main_score}/100",
    ]
    if main_album.get("spotify_url"):
        lines.append(f"   Spotify: {main_album['spotify_url']}")
    lines.append("")
    lines.append("Sugestões Alternativas:")
    for idx, alt in enumerate(alternatives, start=1):
        alt_artists = _fmt_artists(alt)
        alt_year = alt.get("release_year") or alt.get("release_date") or "—"
        alt_score = (alt.get("scores") or {}).get("total", alt.get("score_total", "—"))
        lines.append(f"{idx}. {alt['title']} — {alt_artists} ({alt_year}) · {alt_score}/100")
        if alt.get("spotify_url"):
            lines.append(f"   Spotify: {alt['spotify_url']}")
    return "\n".join(lines)


_CSS = f"""
:root {{
  --bg: #120916;
  --surface: rgba(18, 9, 24, 0.38);
  --surface-alt: rgba(30, 14, 40, 0.44);
  --text: #faf6fc;
  --muted: #d7c7de;
  --divider: rgba(56, 188, 189, 0.22);
  --accent: #38bcbd;
  --accent-2: #FFFA72;
  --accent-3: #691057;
  --accent-grad: linear-gradient(135deg, #38bcbd 0%, #FFFA72 100%);
  --accent-ink: #140819;
  --btn-rest-bg: #38bcbd;
  --btn-rest-ink: #0f2024;
  --btn-hover-bg: #FFFA72;
  --btn-hover-ink: #1b0e1e;
  --gate-white: #FFFA72;
  --gate-100: #9be8e8;
  --gate-200: #38bcbd;
  --gate-300: #7f296f;
  --gate-400: #691057;
  --gate-500: #38072f;
  --loader-text: #FFFA72;
  --loader-bar: #38bcbd;
  --loader-inner: #FFFA72;
  --chip-bg: rgba(56, 188, 189, 0.16);
  --chip-ink: #d7f8f8;
  --shared-bg: rgba(255, 250, 114, 0.18);
  --shared-ink: #fffb9c;
  --tier-high-bg: rgba(56, 188, 189, 0.22);
  --tier-high-ink: #9ff3f3;
  --tier-mid-bg: rgba(255, 250, 114, 0.18);
  --tier-mid-ink: #fffb9c;
  --shadow: 0 22px 54px rgba(0, 0, 0, 0.56);
  --font-display: "Outfit", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  --font-sans: "Outfit", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
}}
*, *::before, *::after {{
  box-sizing: border-box;
  -webkit-tap-highlight-color: transparent;
}}
a, button, summary, [role="button"], .tracker {{
  -webkit-tap-highlight-color: transparent;
  -webkit-touch-callout: none;
}}
a:focus:not(:focus-visible),
button:focus:not(:focus-visible),
summary:focus:not(:focus-visible),
[role="button"]:focus:not(:focus-visible) {{
  outline: none;
}}
html {{ scroll-behavior: smooth; }}
body {{
  margin: 0;
  padding: 20px 24px 56px;
  background: var(--bg);
  color: var(--text);
  font-family: var(--font-sans);
  line-height: 1.65;
  -webkit-font-smoothing: antialiased;
  overflow-x: hidden;
}}
.svg-defs {{
  position: absolute;
  width: 0;
  height: 0;
  overflow: hidden;
  pointer-events: none;
}}
.bg-topo {{
  position: fixed;
  inset: 0;
  width: 100vw;
  height: 100vh;
  background: #120916;
  z-index: 0;
  pointer-events: none;
  overflow: hidden;
}}
.topo-svg {{
  display: block;
  width: 100%;
  height: 100%;
}}
.bg-scrim {{
  position: fixed;
  inset: 0;
  z-index: 0;
  pointer-events: none;
  background: rgba(14, 7, 18, 0.34);
}}
#read-progress {{
  position: fixed;
  top: 0;
  left: 0;
  width: 100%;
  height: 3px;
  background: var(--accent-grad);
  transform-origin: left center;
  transform: scaleX(0);
  z-index: 900;
  pointer-events: none;
}}
.container {{
  position: relative;
  z-index: 1;
  max-width: 1360px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 24px;
}}
.album-showcase {{
  display: grid;
  grid-template-columns: minmax(0, 1.06fr) minmax(0, 0.94fr);
  gap: 24px;
  align-items: start;
}}
.container > *,
.album-showcase > *,
.moment-col,
.hero-info,
.hero-titles,
.editorial-panel,
.criteria-item,
.criteria-copy,
.criteria-name,
.alt-card,
.other-album-tile,
.other-meta {{
  min-width: 0;
}}
.js-ready .reveal-block {{
  transition: opacity 0.6s cubic-bezier(0.22, 1, 0.36, 1), transform 0.6s cubic-bezier(0.22, 1, 0.36, 1);
}}
.js-ready .reveal-block:not(.is-revealed) {{
  opacity: 0;
  transform: translateY(26px);
}}
.js-ready .reveal-block.is-revealed {{
  opacity: 1;
  transform: translateY(0);
}}
html:not(.js-ready) #reveal-gate,
html:not(.js-ready) #gate-loader {{ display: none; }}
.js-ready:not(.is-opened) #aotd-content {{ display: none; }}
.js-ready.is-opened #reveal-gate,
.js-ready.is-opened #gate-loader {{ display: none; }}
.reveal-gate,
.gate-loader {{
  position: relative;
  z-index: 2;
  min-height: calc(100dvh - 76px);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 26px;
  padding: 24px 16px;
  text-align: center;
}}
.reveal-gate.gate-css-anim,
.gate-loader.gate-css-anim {{
  transition: opacity 0.35s cubic-bezier(0.22, 1, 0.36, 1), transform 0.35s cubic-bezier(0.22, 1, 0.36, 1);
}}
.reveal-gate[hidden],
.gate-loader[hidden] {{
  display: none;
}}
.reveal-gate.is-exiting,
.gate-loader.is-exiting {{
  opacity: 0;
  transform: translateY(-12px) scale(0.94);
}}
.gate-loader.is-entering {{
  opacity: 0;
  transform: scale(0.92);
}}
.gate-btn {{
  --radius: 18px;
  border-radius: var(--radius);
  outline: none;
  cursor: pointer;
  font-size: clamp(1rem, 3.8vw, 1.18rem);
  font-family: var(--font-sans);
  font-weight: 600;
  background: transparent;
  letter-spacing: -0.025em;
  line-height: 1.2;
  -webkit-font-smoothing: antialiased;
  border: 0;
  position: relative;
  width: min(320px, 84vw);
  height: 78px;
  transform: rotate(353deg) skewX(4deg);
  touch-action: manipulation;
}}
.gate-btn .bg {{
  position: absolute;
  inset: 0;
  border-radius: inherit;
  filter: blur(1px);
}}
.gate-btn .bg::before,
.gate-btn .bg::after {{
  content: "";
  position: absolute;
  inset: 0;
  border-radius: calc(var(--radius) * 1.1);
  background: var(--gate-500);
}}
.gate-btn .bg::before {{
  filter: blur(5px);
  transition: all 0.3s ease;
  box-shadow:
    -7px 6px 0 0 rgb(56 188 189 / 40%),
    -14px 12px 0 0 rgb(56 188 189 / 30%),
    -21px 18px 4px 0 rgb(56 188 189 / 25%),
    -28px 24px 8px 0 rgb(56 188 189 / 15%),
    -35px 30px 12px 0 rgb(56 188 189 / 12%),
    -42px 36px 16px 0 rgb(56 188 189 / 8%),
    -56px 42px 20px 0 rgb(56 188 189 / 5%);
}}
.gate-btn .wrap {{
  border-radius: inherit;
  overflow: hidden;
  height: 100%;
  transform: translate(6px, -6px);
  padding: 3px;
  background: linear-gradient(to bottom, var(--gate-100) 0%, var(--gate-400) 100%);
  position: relative;
  transition: all 0.3s ease;
}}
.gate-btn .outline {{
  position: absolute;
  overflow: hidden;
  inset: 0;
  opacity: 0;
  outline: none;
  border-radius: inherit;
  transition: all 0.4s ease;
}}
.gate-btn .outline::before {{
  content: "";
  position: absolute;
  inset: 2px;
  width: 140px;
  height: 360px;
  margin: auto;
  background: linear-gradient(to right, transparent 0%, var(--gate-white) 50%, transparent 100%);
  animation: spin 3s linear infinite;
  animation-play-state: paused;
}}
.gate-btn .content {{
  pointer-events: none;
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 1;
  position: relative;
  height: 100%;
  gap: 14px;
  padding: 0 18px;
  border-radius: calc(var(--radius) * 0.85);
  font-weight: 600;
  transition: all 0.3s ease;
  background: linear-gradient(to bottom, var(--gate-300) 0%, var(--gate-400) 100%);
  box-shadow:
    inset -2px 12px 11px -5px var(--gate-200),
    inset 1px -3px 11px 0px rgb(0 0 0 / 38%);
}}
.gate-btn .content::before {{
  content: "";
  inset: 0;
  position: absolute;
  z-index: 10;
  width: 80%;
  top: 45%;
  bottom: 35%;
  opacity: 0.65;
  margin: auto;
  background: linear-gradient(to bottom, transparent, var(--gate-400));
  filter: brightness(1.25) blur(5px);
}}
.gate-btn .char {{
  transition: all 0.3s ease;
  display: flex;
  align-items: center;
  justify-content: center;
  font-family: var(--font-sans);
  font-weight: 600;
}}
.gate-btn .char span {{
  display: block;
  color: transparent;
  position: relative;
  letter-spacing: -0.015em;
}}
.gate-btn .char span.gate-space {{
  width: 0.25em;
}}
.gate-btn .char.state-1 span {{
  animation: charAppear 1.2s ease backwards calc(var(--i) * 0.025s);
}}
.gate-btn .char.state-1 span::before,
.gate-btn .char span::after {{
  content: attr(data-label);
  position: absolute;
  color: var(--gate-white);
  text-shadow: 0 2px 6px rgba(18, 9, 22, 0.45);
  left: 0;
}}
.gate-btn .char span::before {{
  opacity: 0;
  transform: translateY(-100%);
}}
.gate-btn .char.state-2 {{
  position: absolute;
  left: 50%;
  transform: translateX(-34%);
}}
.gate-btn .char.state-2 span::after {{
  opacity: 1;
}}
.gate-btn .icon {{
  animation: resetArrow 0.8s cubic-bezier(0.7, -0.5, 0.3, 1.2) forwards;
  z-index: 10;
  flex-shrink: 0;
}}
.gate-btn .icon div,
.gate-btn .icon div::before,
.gate-btn .icon div::after {{
  height: 3px;
  border-radius: 1px;
  background-color: var(--gate-white);
}}
.gate-btn .icon div::before,
.gate-btn .icon div::after {{
  content: "";
  position: absolute;
  right: 0;
  transform-origin: center right;
  width: 13px;
  border-radius: 15px;
  transition: all 0.3s ease;
}}
.gate-btn .icon div {{
  position: relative;
  width: 22px;
  box-shadow: -2px 2px 5px var(--gate-400);
  transform: scale(0.9);
  background: linear-gradient(to bottom, var(--gate-white), var(--gate-100));
  animation: swingArrow 1s ease-in-out infinite;
  animation-play-state: paused;
}}
.gate-btn .icon div::before {{
  transform: rotate(44deg);
  top: 1px;
  box-shadow: 1px -2px 3px -1px var(--gate-400);
  animation: rotateArrowLine 1s linear infinite;
  animation-play-state: paused;
}}
.gate-btn .icon div::after {{
  bottom: 1px;
  transform: rotate(316deg);
  box-shadow: -2px 2px 3px 0 var(--gate-400);
  background: linear-gradient(200deg, var(--gate-white), var(--gate-100));
  animation: rotateArrowLine2 1s linear infinite;
  animation-play-state: paused;
}}
.gate-btn .path {{
  position: absolute;
  z-index: 12;
  bottom: 0;
  left: 0;
  right: 0;
  width: 100%;
  stroke-dasharray: 150 480;
  stroke-dashoffset: 150;
  pointer-events: none;
}}
.gate-btn .splash {{
  position: absolute;
  top: 0;
  left: 0;
  width: 112%;
  height: auto;
  pointer-events: none;
  stroke-dasharray: 60 60;
  stroke-dashoffset: 60;
  transform: translate(-6%, -32%);
  stroke: var(--gate-200);
}}
.gate-btn:hover .char.state-1 span::before {{
  animation: charAppear 0.7s ease calc(var(--i) * 0.025s);
}}
.gate-btn:hover .char.state-1 span::after {{
  opacity: 1;
  animation: charDisappear 0.7s ease calc(var(--i) * 0.025s);
}}
.gate-btn:hover .wrap {{
  transform: translate(8px, -8px);
}}
.gate-btn:hover .outline {{
  opacity: 1;
}}
.gate-btn:hover .outline::before,
.gate-btn:hover .icon div::before,
.gate-btn:hover .icon div::after,
.gate-btn:hover .icon div {{
  animation-play-state: running;
}}
.gate-btn:active .bg::before {{
  filter: blur(5px);
  opacity: 0.7;
  box-shadow:
    -7px 6px 0 0 rgb(56 188 189 / 40%),
    -14px 12px 0 0 rgb(56 188 189 / 25%),
    -21px 18px 4px 0 rgb(56 188 189 / 15%);
}}
.gate-btn:active .content {{
  box-shadow:
    inset -1px 12px 8px -5px rgba(20, 8, 25, 0.55),
    inset 0px -3px 8px 0px var(--gate-200);
}}
.gate-btn:active .outline {{
  opacity: 0;
}}
.gate-btn:active .wrap {{
  transform: translate(3px, -3px);
}}
.gate-btn.is-clicked .splash,
.gate-btn:active .splash {{
  animation: splash 0.8s cubic-bezier(0.3, 0, 0, 1) forwards 0.05s;
}}
.gate-btn.is-clicked .path,
.gate-btn:focus .path {{
  animation: path 1.4s ease forwards 0.1s;
}}
.gate-btn.is-clicked .icon,
.gate-btn:focus .icon {{
  animation: arrow 0.9s cubic-bezier(0.7, -0.5, 0.3, 1.5) forwards;
}}
.gate-btn .char.state-2 span::after,
.gate-btn.is-clicked .char.state-1 span,
.gate-btn:focus .char.state-1 span {{
  animation: charDisappear 0.45s ease forwards calc(var(--i) * 0.02s);
}}
.gate-btn.is-clicked .char.state-2 span::after,
.gate-btn:focus .char.state-2 span::after {{
  animation: charAppear 0.85s ease backwards calc(var(--i) * 0.025s);
}}
@keyframes spin {{
  0% {{ transform: rotate(0deg); }}
  100% {{ transform: rotate(360deg); }}
}}
@keyframes charAppear {{
  0% {{ transform: translateY(50%); opacity: 0; filter: blur(20px); }}
  20% {{ transform: translateY(70%); opacity: 1; }}
  50% {{ transform: translateY(-15%); opacity: 1; filter: blur(0); }}
  100% {{ transform: translateY(0); opacity: 1; }}
}}
@keyframes charDisappear {{
  0% {{ transform: translateY(0); opacity: 1; }}
  100% {{ transform: translateY(-70%); opacity: 0; filter: blur(3px); }}
}}
@keyframes arrow {{
  0% {{ opacity: 1; }}
  50% {{ transform: translateX(60px); opacity: 0; }}
  51% {{ transform: translateX(-200px); opacity: 0; }}
  100% {{ transform: translateX(-165px); opacity: 1; }}
}}
@keyframes swingArrow {{
  50% {{ transform: translateX(5px) scale(0.9); }}
}}
@keyframes rotateArrowLine {{
  50% {{ transform: rotate(30deg); }}
  80% {{ transform: rotate(55deg); }}
}}
@keyframes rotateArrowLine2 {{
  50% {{ transform: rotate(330deg); }}
  80% {{ transform: rotate(300deg); }}
}}
@keyframes resetArrow {{
  0% {{ transform: translateX(-165px); }}
  100% {{ transform: translateX(0); }}
}}
@keyframes path {{
  from {{ stroke: var(--gate-white); }}
  to {{ stroke-dashoffset: -480; stroke: var(--gate-200); }}
}}
@keyframes splash {{
  to {{ stroke-dasharray: 2 60; stroke-dashoffset: -60; }}
}}
.loader {{
  width: 80px;
  height: 50px;
  position: relative;
}}
.loader-text {{
  position: absolute;
  top: 0;
  left: 0;
  padding: 0;
  margin: 0;
  font-family: var(--font-sans);
  color: var(--loader-text);
  animation: text_713 3.5s ease both infinite;
  font-size: 0.82rem;
  font-weight: 600;
  letter-spacing: 0.04em;
}}
.load {{
  background-color: var(--loader-bar);
  border-radius: 50px;
  display: block;
  height: 16px;
  width: 16px;
  bottom: 0;
  position: absolute;
  transform: translateX(64px);
  animation: loading_713 3.5s ease both infinite;
}}
.load::before {{
  position: absolute;
  content: "";
  width: 100%;
  height: 100%;
  background-color: var(--loader-inner);
  border-radius: inherit;
  animation: loading2_713 3.5s ease both infinite;
}}
@keyframes text_713 {{
  0% {{ letter-spacing: 1px; transform: translateX(0px); }}
  40% {{ letter-spacing: 2px; transform: translateX(26px); }}
  80% {{ letter-spacing: 1px; transform: translateX(32px); }}
  90% {{ letter-spacing: 2px; transform: translateX(0px); }}
  100% {{ letter-spacing: 1px; transform: translateX(0px); }}
}}
@keyframes loading_713 {{
  0% {{ width: 16px; transform: translateX(0px); }}
  40% {{ width: 100%; transform: translateX(0px); }}
  80% {{ width: 16px; transform: translateX(64px); }}
  90% {{ width: 100%; transform: translateX(0px); }}
  100% {{ width: 16px; transform: translateX(0px); }}
}}
@keyframes loading2_713 {{
  0% {{ transform: translateX(0px); width: 16px; }}
  40% {{ transform: translateX(0%); width: 80%; }}
  80% {{ width: 100%; transform: translateX(0px); }}
  90% {{ width: 80%; transform: translateX(15px); }}
  100% {{ transform: translateX(0px); width: 16px; }}
}}
.masthead {{
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 6px 2px 14px;
  border-bottom: 1px solid var(--divider);
}}
.masthead-brand {{
  display: flex;
  align-items: baseline;
  gap: 10px;
  flex-wrap: wrap;
  min-width: 0;
}}
.masthead-kicker {{
  font-family: var(--font-sans);
  font-variant-numeric: tabular-nums;
  font-size: 0.78rem;
  font-weight: 700;
  letter-spacing: 0.14em;
  text-transform: uppercase;
  color: var(--accent);
}}
.date-badge {{
  font-family: var(--font-sans);
  font-variant-numeric: tabular-nums;
  font-size: 0.82rem;
  color: var(--muted);
}}
.header-actions {{
  display: flex;
  align-items: center;
  gap: 10px;
  flex-shrink: 0;
}}
.morph-btn {{
  width: 58px;
  height: 58px;
  border-radius: 50%;
  background-color: var(--btn-rest-bg);
  color: var(--btn-rest-ink);
  border: none;
  font-family: var(--font-sans);
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0;
  padding: 0;
  box-shadow: 0 8px 22px rgba(0, 0, 0, 0.35);
  cursor: pointer;
  text-decoration: none;
  white-space: nowrap;
  transition: width 0.3s ease, gap 0.3s ease, padding 0.3s ease, border-radius 0.3s ease, background-color 0.3s ease, color 0.3s ease;
  overflow: hidden;
  position: relative;
  flex-shrink: 0;
}}
.morph-btn .svgIcon {{
  width: 20px;
  height: 20px;
  flex-shrink: 0;
  transition: width 0.3s ease, height 0.3s ease, transform 0.3s ease, opacity 0.3s ease;
}}
.morph-btn .svgIcon path {{
  fill: currentColor;
}}
.morph-btn::before {{
  content: attr(data-label);
  color: var(--btn-hover-ink);
  max-width: 0;
  overflow: hidden;
  opacity: 0;
  transform: translateX(-8px);
  transition: max-width 0.3s ease, opacity 0.25s ease, transform 0.3s ease;
  font-size: 13px;
  font-weight: 700;
  line-height: 1;
  white-space: nowrap;
  pointer-events: none;
}}
.morph-btn:hover,
.morph-btn:focus-visible {{
  width: var(--btn-w, 166px);
  border-radius: 50px;
  gap: 8px;
  padding: 0 18px;
  background-color: var(--btn-hover-bg);
  color: var(--btn-hover-ink);
  outline: none;
}}
.morph-btn:hover .svgIcon,
.morph-btn:focus-visible .svgIcon {{
  width: 14px;
  height: 14px;
  opacity: 1;
  transform: none;
}}
.morph-btn:hover::before,
.morph-btn:focus-visible::before {{
  max-width: 220px;
  opacity: 1;
  transform: translateX(0);
}}
.moment-section {{
  margin: 14px 0;
}}
.moment-section-head {{
  align-items: flex-end;
  gap: 8px 14px;
  flex-wrap: wrap;
}}
.moment-band {{
  background: var(--surface);
  backdrop-filter: blur(20px) saturate(1.15);
  -webkit-backdrop-filter: blur(20px) saturate(1.15);
  border: none;
  border-radius: 0;
  padding: 22px 24px;
  margin: 0;
  box-shadow: var(--shadow);
}}
.moment-title-group {{
  display: flex;
  flex-direction: column;
  gap: 2px;
}}
.moment-sub {{
  display: block;
  margin: 0;
  font-weight: 400;
  color: var(--muted);
  font-size: 0.86rem;
}}
.shared-legend {{
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-family: var(--font-sans);
  font-variant-numeric: tabular-nums;
  font-size: 0.74rem;
  color: var(--shared-ink);
  background: var(--shared-bg);
  padding: 4px 10px;
  border-radius: 999px;
  font-weight: 600;
  letter-spacing: 0.02em;
}}
.shared-dot,
.chip-shared::before {{
  content: "";
  display: inline-block;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent-2);
  flex-shrink: 0;
}}
.moment-grid {{
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 24px;
  align-items: start;
}}
.moment-col + .moment-col {{
  padding-left: 24px;
  border-left: 1px solid var(--divider);
}}
.moment-label {{
  font-family: var(--font-sans);
  font-variant-numeric: tabular-nums;
  font-size: 0.72rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--muted);
  margin-bottom: 8px;
}}
.hero-shell {{
  position: relative;
  overflow: hidden;
  background: var(--surface);
  backdrop-filter: blur(20px) saturate(1.15);
  -webkit-backdrop-filter: blur(20px) saturate(1.15);
  border: none;
  border-radius: 0;
  padding: 28px;
  box-shadow: var(--shadow);
}}
.ambient-bg {{
  position: absolute;
  inset: -60px;
  background-size: cover;
  background-position: center;
  filter: blur(68px) saturate(1.1);
  opacity: 0.14;
  pointer-events: none;
  z-index: 0;
}}
.hero-shell > *:not(.ambient-bg) {{
  position: relative;
  z-index: 1;
}}
.hero-grid {{
  display: grid;
  grid-template-columns: 300px minmax(0, 1fr);
  gap: 24px;
  align-items: center;
}}
.noselect {{
  -webkit-touch-callout: none;
  -webkit-user-select: none;
  -moz-user-select: none;
  -ms-user-select: none;
  user-select: none;
}}
.cover-wrap {{
  display: flex;
  justify-content: center;
  margin: 16px 0 18px;
}}
.cover-hover-box {{
  position: relative;
  transition: 200ms ease;
  cursor: pointer;
  outline: none;
}}
.main-hover-box {{
  width: 300px;
  height: 300px;
  max-width: 100%;
}}
.alt-hover-box {{
  width: 220px;
  height: 220px;
  max-width: 100%;
}}
.cover-hover-box:active {{
  transform: scale(0.97);
}}
.cover-canvas {{
  perspective: 800px;
  inset: 0;
  z-index: 2;
  position: absolute;
  display: grid;
  grid-template-columns: repeat(5, 1fr);
  grid-template-rows: repeat(5, 1fr);
  gap: 0;
  grid-template-areas:
    "tr-1 tr-2 tr-3 tr-4 tr-5"
    "tr-6 tr-7 tr-8 tr-9 tr-10"
    "tr-11 tr-12 tr-13 tr-14 tr-15"
    "tr-16 tr-17 tr-18 tr-19 tr-20"
    "tr-21 tr-22 tr-23 tr-24 tr-25";
}}
.tracker {{
  position: relative;
  z-index: 20;
  width: 100%;
  height: 100%;
}}
.cover-card {{
  position: absolute;
  inset: 0;
  z-index: 0;
  display: flex;
  justify-content: center;
  align-items: center;
  border-radius: 14px;
  transition: 700ms;
  background: linear-gradient(43deg, #691057 0%, #38bcbd 62%, #FFFA72 100%);
}}
.cover-card::before {{
  content: "";
  background: linear-gradient(43deg, #691057 0%, #38bcbd 62%, #FFFA72 100%);
  filter: blur(1.8rem);
  opacity: 0.28;
  width: 100%;
  height: 100%;
  position: absolute;
  z-index: -1;
  transition: 200ms;
  border-radius: inherit;
}}
.cover-hover-box:hover .cover-card::before {{
  opacity: 0.72;
}}
.tracker:hover ~ .cover-card {{
  filter: brightness(1.06);
}}
{_render_hover_tracker_css()}
.cover {{
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
  border-radius: 14px;
  box-shadow: 0 18px 40px rgba(0, 0, 0, 0.34);
}}
.hero-info {{
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  justify-content: center;
  gap: 8px;
}}
.hero-top-row {{
  width: 100%;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
}}
.hero-titles {{
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
}}
.hero-kicker {{
  display: inline-flex;
  align-items: center;
  padding: 4px 11px;
  border-radius: 999px;
  background: var(--surface-alt);
  border: 1px solid var(--divider);
  font-family: var(--font-sans);
  font-variant-numeric: tabular-nums;
  font-size: 0.72rem;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--accent);
}}
.hero-title {{
  margin: 2px 0 0;
  font-family: var(--font-display);
  font-size: clamp(1.65rem, 3vw, 2.25rem);
  font-weight: 600;
  line-height: 1.06;
  letter-spacing: -0.03em;
  text-wrap: balance;
  overflow-wrap: break-word;
}}
.hero-meta-line {{
  margin: 0;
  font-size: 0.94rem;
  color: var(--muted);
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  text-wrap: balance;
  overflow-wrap: break-word;
}}
.score-ring-wrap {{
  position: relative;
  width: 72px;
  height: 72px;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}}
.score-ring {{ transform: rotate(-90deg); }}
.score-ring-track,
.mini-ring-track {{
  fill: none;
  stroke: var(--divider);
  stroke-width: 6;
}}
.ring-stop-1 {{ stop-color: var(--accent); }}
.ring-stop-2 {{ stop-color: var(--accent-2); }}
.score-ring-progress,
.mini-ring-progress {{
  fill: none;
  stroke: url(#nebula-ring-grad);
  stroke-width: 6;
  stroke-linecap: round;
}}
.score-ring-text,
.mini-ring-text {{
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  line-height: 1;
}}
.score-num {{
  font-family: var(--font-sans);
  font-variant-numeric: tabular-nums;
  font-size: 1.18rem;
  font-weight: 700;
}}
.score-denom {{
  font-family: var(--font-sans);
  font-variant-numeric: tabular-nums;
  font-size: 0.64rem;
  color: var(--muted);
  margin-top: 2px;
}}
.mini-ring-wrap {{
  position: relative;
  width: 64px;
  height: 64px;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}}
.mini-ring {{ transform: rotate(-90deg); }}
.mini-num {{
  font-family: var(--font-sans);
  font-variant-numeric: tabular-nums;
  font-size: 1rem;
  font-weight: 700;
}}
.mini-denom {{
  font-family: var(--font-sans);
  font-variant-numeric: tabular-nums;
  font-size: 0.62rem;
  color: var(--muted);
  margin-top: 1px;
}}
.chips {{
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin: 0;
  max-width: 100%;
}}
.alt-card .chips {{
  justify-content: center;
  align-content: flex-start;
  gap: 8px;
  margin: 0 0 18px;
}}
.chip {{
  display: inline-block;
  max-width: 100%;
  white-space: normal;
  overflow-wrap: anywhere;
  text-align: center;
  line-height: 1.3;
  padding: 3px 9px;
  border-radius: 999px;
  background: var(--chip-bg);
  color: var(--chip-ink);
  font-size: 0.76rem;
  font-weight: 600;
}}
.chip-shared {{
  display: inline-flex;
  align-items: center;
  gap: 6px;
  background: var(--shared-bg);
  color: var(--shared-ink);
}}
.embed-slot {{
  position: relative;
  width: 100%;
  margin-top: 24px;
  border-radius: 14px;
  overflow: hidden;
  border: 1px solid var(--divider);
  background: #1f1426;
}}
.hero-shell .embed-slot {{
  margin-top: 32px;
}}
.embed-slot iframe {{
  display: block;
  width: 100%;
  height: 352px;
  border: 0;
  filter: grayscale(0.92) contrast(1.06);
}}
.embed-tint {{
  position: absolute;
  inset: 0;
  background: rgba(105, 16, 87, 0.14);
  pointer-events: none;
  z-index: 1;
}}
.critic-row {{
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 2px;
  max-width: 100%;
}}
.critic-badge {{
  display: inline-block;
  max-width: 100%;
  white-space: normal;
  overflow-wrap: anywhere;
  text-align: center;
  line-height: 1.3;
  padding: 3px 8px;
  border-radius: 8px;
  background: var(--surface-alt);
  border: 1px solid var(--divider);
  font-family: var(--font-sans);
  font-variant-numeric: tabular-nums;
  font-size: 0.73rem;
  font-weight: 600;
}}
.editorial-bento {{
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-height: 0;
}}
.editorial-bento > .editorial-panel {{
  flex: 1 0 auto;
}}
.editorial-bento > .other-albums-panel {{
  flex: 0 0 auto;
}}
.editorial-bento.is-constrained {{
  overflow: hidden;
}}
.editorial-bento.is-constrained > .briefing-panel {{
  flex: 1 1 auto;
  min-height: 88px;
  overflow-y: auto;
  scrollbar-width: thin;
  padding: 16px 22px;
}}
.editorial-bento.is-constrained > .other-albums-panel {{
  flex: 0 0 auto;
  padding: 16px 22px;
}}
.editorial-panel {{
  background: var(--surface);
  backdrop-filter: blur(20px) saturate(1.15);
  -webkit-backdrop-filter: blur(20px) saturate(1.15);
  border: none;
  border-radius: 0;
  padding: 20px 24px;
  box-shadow: var(--shadow);
}}
.panel-heading {{
  font-family: var(--font-display);
  font-size: 1.14rem;
  font-weight: 600;
  letter-spacing: -0.025em;
  margin: 0 0 8px;
  text-wrap: balance;
  overflow-wrap: break-word;
}}
.editorial-panel p {{
  margin: 0;
  max-width: 66ch;
  font-size: 0.92rem;
  font-weight: 400;
  line-height: 1.6;
  overflow-wrap: break-word;
  hyphens: auto;
  text-wrap: pretty;
}}
.other-albums-grid {{
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(0, 1fr));
  gap: 12px;
  margin-top: 4px;
}}
.other-album-tile {{
  display: flex;
  flex-direction: column;
  gap: 6px;
  text-decoration: none;
  color: inherit;
  padding: 8px;
  background: var(--surface-alt);
  transition: transform 0.18s ease, background-color 0.18s ease;
}}
.other-album-tile:hover {{
  transform: translateY(-2px);
  background: rgba(56, 188, 189, 0.14);
}}
.other-cover {{
  display: block;
  width: 100%;
  aspect-ratio: 1 / 1;
  max-height: 108px;
  object-fit: cover;
}}
.other-cover.placeholder {{
  background: var(--surface);
}}
.other-meta {{
  display: flex;
  flex-direction: column;
  gap: 2px;
}}
.other-title {{
  font-size: 0.82rem;
  font-weight: 600;
  line-height: 1.25;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}}
.other-year {{
  font-size: 0.74rem;
  font-variant-numeric: tabular-nums;
  color: var(--muted);
}}
.other-empty {{
  font-size: 0.88rem;
  color: var(--muted);
}}
.score-details summary {{ list-style: none; cursor: pointer; }}
.score-details summary::-webkit-details-marker {{ display: none; }}
.details-summary {{
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}}
.details-summary .panel-heading {{ margin: 0; }}
.summary-hint::after {{
  content: "Ocultar ▾";
  font-family: var(--font-sans);
  font-variant-numeric: tabular-nums;
  font-size: 0.78rem;
  color: var(--muted);
  white-space: nowrap;
}}
.score-details:not([open]) .summary-hint::after {{ content: "Mostrar ▸"; }}
.criteria-list {{
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  margin-top: 14px;
}}
.criteria-item {{
  background: var(--surface-alt);
  border-radius: 0;
  padding: 13px 15px;
}}
.criteria-circular {{
  display: flex;
  align-items: center;
  gap: 14px;
}}
.criteria-copy {{
  flex: 1;
  min-width: 0;
}}
.criteria-item.total-item {{
  grid-column: 1 / -1;
  border-top: 1px solid var(--divider);
}}
.criteria-top {{
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 8px 10px;
  font-size: 0.94rem;
}}
.criteria-name {{
  font-weight: 600;
  font-size: 0.92rem;
  overflow-wrap: break-word;
}}
.criteria-val {{
  font-family: var(--font-sans);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  flex-shrink: 0;
}}
.bar-track {{
  height: 7px;
  border-radius: 999px;
  background: var(--divider);
  margin: 8px 0 2px;
  overflow: hidden;
}}
.bar-fill {{
  height: 100%;
  border-radius: 999px;
  background: var(--accent-grad);
  transition: width 0.9s cubic-bezier(0.22, 1, 0.36, 1);
}}
.criteria-note {{
  font-size: 0.85rem;
  color: var(--muted);
  margin: 4px 0 0;
  line-height: 1.5;
  overflow-wrap: break-word;
  hyphens: auto;
  text-wrap: pretty;
}}
.section-head {{
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  padding: 0 4px;
  margin-bottom: 14px;
}}
.section-head h2 {{
  margin: 0;
  font-family: var(--font-display);
  font-size: clamp(1.25rem, 2.4vw, 1.58rem);
  font-weight: 600;
  letter-spacing: -0.025em;
  text-wrap: balance;
  overflow-wrap: break-word;
}}
.alt-grid {{
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 20px;
  align-items: stretch;
}}
.alt-card {{
  display: flex;
  flex-direction: column;
  background: var(--surface);
  backdrop-filter: blur(20px) saturate(1.15);
  -webkit-backdrop-filter: blur(20px) saturate(1.15);
  border: none;
  border-radius: 0;
  padding: 22px;
  box-shadow: var(--shadow);
  transition: transform 0.22s ease;
}}
.alt-card:hover {{ transform: translateY(-3px); }}
.alt-head {{
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  margin-bottom: 4px;
}}
.alt-title {{
  margin: 4px 0 2px;
  font-family: var(--font-display);
  font-size: 1.32rem;
  font-weight: 600;
  letter-spacing: -0.025em;
  line-height: 1.18;
  text-align: center;
  text-wrap: balance;
  overflow-wrap: break-word;
}}
.alt-subtitle {{
  color: var(--muted);
  font-size: 0.9rem;
  font-weight: 600;
  text-align: center;
  margin: 0 0 6px;
  text-wrap: balance;
  overflow-wrap: break-word;
}}
.score-pill {{
  display: inline-flex;
  align-items: center;
  padding: 4px 10px;
  border-radius: 999px;
  background: var(--surface-alt);
  border: 1px solid var(--divider);
  font-family: var(--font-sans);
  font-variant-numeric: tabular-nums;
  font-weight: 700;
  font-size: 0.82rem;
  white-space: nowrap;
}}
.score-pill.tier-high {{
  background: var(--tier-high-bg);
  color: var(--tier-high-ink);
  border-color: transparent;
}}
.score-pill.tier-mid {{
  background: var(--tier-mid-bg);
  color: var(--tier-mid-ink);
  border-color: transparent;
}}
.meta-line {{
  font-size: 0.88rem;
  margin: 0 0 10px;
  overflow-wrap: break-word;
  hyphens: auto;
  text-wrap: pretty;
}}
.alt-card .meta-line {{
  margin: 0 0 18px;
  line-height: 1.58;
}}
.briefing-text {{
  font-size: 0.92rem;
  line-height: 1.62;
  margin: 0 0 22px;
  padding-top: 18px;
  border-top: 1px solid var(--divider);
  overflow-wrap: break-word;
  hyphens: auto;
  text-wrap: pretty;
}}
.alt-card .embed-slot {{
  margin-top: auto;
}}
.lightbox {{
  position: fixed;
  inset: 0;
  z-index: 1000;
  background: rgba(20, 10, 24, 0.88);
  backdrop-filter: blur(8px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}}
.lightbox[hidden] {{ display: none; }}
.lightbox-inner {{
  position: relative;
  max-width: min(92vw, 560px);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
}}
.lightbox-inner img {{
  width: 100%;
  max-height: 78vh;
  object-fit: contain;
  border-radius: 12px;
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.6);
}}
.lightbox-caption {{
  color: #faf6fc;
  font-size: 0.95rem;
  font-weight: 600;
  text-align: center;
  text-wrap: balance;
}}
.lightbox-close {{
  position: absolute;
  top: -14px;
  right: -10px;
  width: 36px;
  height: 36px;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.28);
  background: rgba(105, 16, 87, 0.94);
  color: #ffffff;
  font-size: 1.15rem;
  cursor: pointer;
}}
@media (max-width: 960px) {{
  .album-showcase {{
    grid-template-columns: 1fr;
  }}
  .editorial-bento {{
    height: auto !important;
    overflow: visible !important;
  }}
  .editorial-bento > .editorial-panel {{
    flex: none !important;
    overflow: visible !important;
  }}
}}
@media (hover: none), (max-width: 760px) {{
  .cover-hover-box,
  .cover-hover-box:active,
  .cover-card,
  .tracker:hover ~ .cover-card {{
    transform: none !important;
    filter: none !important;
  }}
  .cover-hover-box:hover .cover-card::before {{
    opacity: 0.28;
  }}
  .tracker {{
    pointer-events: none;
  }}
}}
@media (max-width: 760px) {{
  body {{ padding: 16px 16px 44px; }}
  .hero-shell {{ padding: 20px 18px; }}
  .hero-grid {{
    grid-template-columns: 1fr;
    gap: 18px;
  }}
  .main-hover-box {{
    width: 260px;
    height: 260px;
    margin: 0 auto;
  }}
  .hero-info {{ align-items: center; text-align: center; }}
  .hero-top-row {{ justify-content: center; flex-direction: column; align-items: center; gap: 10px; }}
  .hero-titles {{ align-items: center; }}
  .hero-info .chips,
  .hero-info .critic-row {{ justify-content: center; }}
  .criteria-list {{
    grid-template-columns: 1fr;
  }}
  .moment-grid {{
    grid-template-columns: 1fr;
    gap: 16px;
  }}
  .moment-col + .moment-col {{
    padding-left: 0;
    padding-top: 14px;
    border-left: none;
    border-top: 1px solid var(--divider);
  }}
}}
@media (max-width: 680px) {{
  body {{ padding: 14px 12px 40px; }}
  .alt-hover-box {{ width: 210px; height: 210px; }}
  .alt-grid {{
    grid-template-columns: 1fr;
    gap: 18px;
  }}
  .alt-card {{
    padding: 18px 16px;
  }}
  .other-albums-grid {{
    grid-template-columns: 1fr;
    gap: 10px;
  }}
  .other-album-tile {{
    flex-direction: row;
    align-items: center;
    gap: 12px;
  }}
  .other-cover {{
    width: 56px;
    height: 56px;
    max-height: none;
    flex-shrink: 0;
  }}
}}
@media (max-width: 520px) {{
  .masthead-brand {{
    flex-direction: column;
    gap: 2px;
  }}
}}
@media (max-width: 480px) {{
  .container {{ gap: 18px; }}
  .masthead {{ padding: 4px 0 12px; }}
  .moment-section {{ margin: 10px 0; }}
  .moment-band,
  .editorial-panel {{ padding: 18px 16px; }}
  .hero-shell {{ padding: 18px 15px; }}
  .criteria-circular {{ gap: 12px; }}
  .criteria-top {{ flex-wrap: wrap; }}
  .editorial-panel p,
  .briefing-text,
  .meta-line {{ font-size: 0.92rem; line-height: 1.62; }}
}}
@media (prefers-reduced-motion: reduce) {{
  html {{ scroll-behavior: auto; }}
  .js-ready .reveal-block {{
    opacity: 1 !important;
    transform: none !important;
  }}
  *, *::before, *::after {{
    animation-duration: 0.001ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.001ms !important;
  }}
}}
""".strip()

_CORE_JS = """
(() => {
  const root = document.documentElement;
  const reducedMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function animateCounterFallback(el, target) {
    if (reducedMotion) {
      el.textContent = String(target);
      return;
    }
    const start = performance.now();
    const duration = 850;
    const step = (now) => {
      const t = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      el.textContent = String(Math.round(target * eased));
      if (t < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  function animateRingSvg(svg, motionApi) {
    const progress = svg.querySelector(".score-ring-progress, .mini-ring-progress");
    if (!progress || !svg.dataset.offset) return;
    const circ = Number(svg.dataset.circumference || 0);
    const target = Number(svg.dataset.offset || 0);
    if (svg.__aotdRingAnim && typeof svg.__aotdRingAnim.stop === "function") {
      try { svg.__aotdRingAnim.stop(); } catch (_) {}
    }
    if (svg.__aotdRingRaf) {
      cancelAnimationFrame(svg.__aotdRingRaf);
      svg.__aotdRingRaf = 0;
    }
    if (reducedMotion || !circ) {
      progress.style.strokeDashoffset = String(target);
      return;
    }
    progress.style.strokeDashoffset = String(circ);
    if (motionApi) {
      svg.__aotdRingAnim = motionApi.animate(0, 1, {
        duration: 0.95,
        ease: [0.22, 1, 0.36, 1],
        onUpdate: (latest) => {
          progress.style.strokeDashoffset = (circ + (target - circ) * latest).toFixed(2);
        },
      });
    } else {
      const start = performance.now();
      const duration = 950;
      const step = (now) => {
        const t = Math.min(1, (now - start) / duration);
        const eased = 1 - Math.pow(1 - t, 3);
        progress.style.strokeDashoffset = (circ + (target - circ) * eased).toFixed(2);
        if (t < 1) {
          svg.__aotdRingRaf = requestAnimationFrame(step);
        } else {
          svg.__aotdRingRaf = 0;
        }
      };
      svg.__aotdRingRaf = requestAnimationFrame(step);
    }
  }

  function animateMetricsInside(container) {
    const motionApi = window.__aotdMotion;
    container.querySelectorAll(".score-ring, .mini-ring").forEach((svg) => {
      animateRingSvg(svg, motionApi);
    });

    container.querySelectorAll(".score-num[data-target], .mini-num[data-target]").forEach((numEl) => {
      const target = Number(numEl.dataset.target || 0);
      if (motionApi && !reducedMotion) {
        motionApi.animate(0, target, {
          duration: 0.9,
          ease: [0.22, 1, 0.36, 1],
          onUpdate: (latest) => {
            numEl.textContent = String(Math.round(latest));
          },
        });
      } else {
        animateCounterFallback(numEl, target);
      }
    });

    container.querySelectorAll(".bar-fill").forEach((bar) => {
      if (bar.dataset.pct) {
        if (motionApi && !reducedMotion) {
          motionApi.animate(bar, { width: ["0%", bar.dataset.pct + "%"] }, { duration: 0.85, ease: [0.22, 1, 0.36, 1] });
        } else {
          bar.style.width = bar.dataset.pct + "%";
        }
      }
    });
  }

  function activateSection(section) {
    if (!section || section.dataset.animated) return;
    section.dataset.animated = "1";
    section.classList.add("is-revealed");

    const motionApi = window.__aotdMotion;
    const children = section.querySelectorAll(".reveal-child");
    if (motionApi && !reducedMotion && children.length) {
      motionApi.animate(
        children,
        { opacity: [0, 1], y: [16, 0] },
        { delay: motionApi.stagger(0.06), type: motionApi.spring, stiffness: 250, damping: 24 }
      );
    }

    const closedDetails = section.querySelector("details.score-details:not([open])");
    if (!closedDetails) {
      animateMetricsInside(section);
    }
  }

  document.querySelectorAll("details.score-details").forEach((details) => {
    details.addEventListener("toggle", () => {
      details.querySelectorAll(".mini-ring").forEach((svg) => {
        if (svg.__aotdRingAnim && typeof svg.__aotdRingAnim.stop === "function") {
          try { svg.__aotdRingAnim.stop(); } catch (_) {}
        }
        if (svg.__aotdRingRaf) {
          cancelAnimationFrame(svg.__aotdRingRaf);
          svg.__aotdRingRaf = 0;
        }
        const progress = svg.querySelector(".mini-ring-progress");
        if (progress && svg.dataset.circumference) {
          progress.style.strokeDashoffset = svg.dataset.circumference;
        }
      });
      details.querySelectorAll(".mini-num[data-target]").forEach((numEl) => {
        numEl.textContent = details.open ? "0" : String(numEl.dataset.target || "0");
      });
      details.querySelectorAll(".bar-fill").forEach((bar) => {
        bar.style.width = "0%";
      });
      if (!details.open) return;
      requestAnimationFrame(() => requestAnimationFrame(() => animateMetricsInside(details)));
    });
  });

  const revealBlocks = Array.from(document.querySelectorAll(".reveal-block"));
  let revealStarted = false;
  let syncRaf = 0;

  function syncLayoutNow() {
    syncRaf = 0;
    const isDesktop = window.innerWidth > 960;
    const heroShell = document.querySelector(".hero-shell");
    const editorialBento = document.querySelector(".editorial-bento");
    if (heroShell && editorialBento) {
      editorialBento.style.height = "";
      editorialBento.classList.remove("is-constrained");
      if (isDesktop) {
        const heroH = Math.round(heroShell.getBoundingClientRect().height);
        if (heroH > 0) {
          if (editorialBento.scrollHeight > heroH + 1) {
            editorialBento.classList.add("is-constrained");
          }
          editorialBento.style.height = heroH + "px";
        }
      }
    }

    const altCards = Array.from(document.querySelectorAll(".alt-grid .alt-card"));
    const altSelectors = [".alt-title", ".alt-subtitle", ".chips", ".meta-line"];
    altSelectors.forEach((sel) => {
      altCards.forEach((card) => {
        const el = card.querySelector(sel);
        if (el) el.style.minHeight = "";
      });
    });
    if (window.innerWidth > 680 && altCards.length > 1) {
      altSelectors.forEach((sel) => {
        const els = altCards.map((c) => c.querySelector(sel)).filter(Boolean);
        if (els.length < 2) return;
        let maxH = 0;
        els.forEach((el) => {
          const h = el.getBoundingClientRect().height;
          if (h > maxH) maxH = h;
        });
        if (maxH > 0) {
          const target = Math.ceil(maxH) + "px";
          els.forEach((el) => {
            el.style.minHeight = target;
          });
        }
      });
    }
  }

  function scheduleSyncLayout() {
    if (syncRaf) cancelAnimationFrame(syncRaf);
    syncRaf = requestAnimationFrame(syncLayoutNow);
  }

  window.addEventListener("resize", scheduleSyncLayout);
  window.addEventListener("load", scheduleSyncLayout);
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(scheduleSyncLayout);
  }
  if ("ResizeObserver" in window) {
    const heroTarget = document.querySelector(".hero-shell");
    const ro = new ResizeObserver(scheduleSyncLayout);
    if (heroTarget) ro.observe(heroTarget);
  }

  function startScrollReveal() {
    if (revealStarted) return;
    revealStarted = true;
    if (reducedMotion || !("IntersectionObserver" in window)) {
      revealBlocks.forEach(activateSection);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            activateSection(entry.target);
            observer.unobserve(entry.target);
          }
        });
      },
      { threshold: 0.12, rootMargin: "0px 0px -24px 0px" }
    );
    revealBlocks.forEach((el) => observer.observe(el));
  }

  let spotifyIframeApi = window.__aotdSpotifyIFrameAPI || null;
  let allEmbedsInitStarted = false;
  const spotifyPlayerEntries = [];

  function notifySpotifyPlayerPlaying(activeEntry) {
    activeEntry.isPlaying = true;
    activeEntry.hasStarted = true;
    spotifyPlayerEntries.forEach((other) => {
      if (other === activeEntry || (!other.isPlaying && !other.hasStarted)) return;
      const wasPlaying = other.isPlaying;
      other.isPlaying = false;
      try {
        if (typeof other.controller.pause === "function") {
          other.controller.pause();
        } else if (wasPlaying && typeof other.controller.togglePlay === "function") {
          other.controller.togglePlay();
        }
      } catch (_) {}
    });
  }

  function hasOtherSpotifyPlaying(entry) {
    return spotifyPlayerEntries.some((other) => other !== entry && other.isPlaying);
  }

  function tryPlayMainEmbed() {
    const mainEntry = spotifyPlayerEntries.find((e) => e.autoPlay);
    if (!mainEntry || !mainEntry.ready || !root.classList.contains("is-opened")) return;
    if (hasOtherSpotifyPlaying(mainEntry)) return;
    try {
      mainEntry.controller.play();
      notifySpotifyPlayerPlaying(mainEntry);
    } catch (_) {}
  }

  function initAllSpotifyEmbeds() {
    if (allEmbedsInitStarted || !spotifyIframeApi) return;
    const slots = Array.from(document.querySelectorAll(".embed-slot[data-spotify-uri]"));
    if (slots.length === 0) return;
    allEmbedsInitStarted = true;

    slots.forEach((slot) => {
      const target = slot.querySelector(".spotify-embed-target");
      const uri = slot.dataset.spotifyUri;
      const autoPlay = slot.dataset.autoplay === "true";
      if (!target || !uri) return;
      try {
        spotifyIframeApi.createController(
          target,
          {
            uri,
            width: "100%",
            height: "352",
          },
          (controller) => {
            const entry = {
              controller,
              autoPlay,
              ready: false,
              isPlaying: false,
              hasStarted: false,
            };
            spotifyPlayerEntries.push(entry);

            controller.addListener("playback_started", () => {
              notifySpotifyPlayerPlaying(entry);
            });

            controller.addListener("playback_update", (event) => {
              const isPaused = event && event.data && event.data.isPaused;
              if (isPaused === false) {
                notifySpotifyPlayerPlaying(entry);
              } else if (isPaused === true) {
                entry.isPlaying = false;
              }
            });

            controller.addListener("ready", () => {
              entry.ready = true;
              if (autoPlay) {
                tryPlayMainEmbed();
              }
            });
          }
        );
      } catch (_) {}
    });
  }

  window.onSpotifyIframeApiReady = (IFrameAPI) => {
    spotifyIframeApi = IFrameAPI;
    window.__aotdSpotifyIFrameAPI = IFrameAPI;
    if (root.classList.contains("is-opened")) {
      initAllSpotifyEmbeds();
    }
  };

  const revealGate = document.getElementById("reveal-gate");
  const revealBtn = document.getElementById("reveal-btn");
  const gateLoader = document.getElementById("gate-loader");
  if (revealGate && revealBtn) {
    const openPage = () => {
      if (gateLoader) gateLoader.hidden = true;
      root.classList.add("is-opened");
      window.scrollTo(0, 0);
      syncLayoutNow();
      requestAnimationFrame(syncLayoutNow);
      initAllSpotifyEmbeds();
      tryPlayMainEmbed();
      if (reducedMotion) {
        startScrollReveal();
      } else {
        setTimeout(() => requestAnimationFrame(() => startScrollReveal()), 320);
      }
    };

    const showLoaderThenOpen = () => {
      revealGate.hidden = true;
      if (!gateLoader) {
        openPage();
        return;
      }
      const motionApi = window.__aotdMotion;
      if (motionApi && !reducedMotion) {
        gateLoader.hidden = false;
        motionApi.animate(
          gateLoader,
          { opacity: [0, 1], scale: [0.92, 1] },
          { duration: 0.35, ease: [0.22, 1, 0.36, 1] }
        );
      } else {
        gateLoader.classList.add("gate-css-anim", "is-entering");
        gateLoader.hidden = false;
        requestAnimationFrame(() => gateLoader.classList.remove("is-entering"));
      }
      setTimeout(() => {
        if (motionApi && !reducedMotion) {
          motionApi.animate(
            gateLoader,
            { opacity: [1, 0], scale: [1, 0.94] },
            { duration: 0.28, ease: [0.22, 1, 0.36, 1] }
          ).finished.then(openPage, openPage);
        } else {
          gateLoader.classList.add("gate-css-anim", "is-exiting");
          setTimeout(openPage, reducedMotion ? 80 : 280);
        }
      }, 2000);
    };

    revealBtn.addEventListener("click", () => {
      if (revealBtn.disabled) return;
      revealBtn.disabled = true;
      revealBtn.classList.add("is-clicked");
      const startExit = () => {
        const motionApi = window.__aotdMotion;
        if (motionApi && !reducedMotion) {
          motionApi.animate(
            revealGate,
            { opacity: [1, 0], y: [0, -12], scale: [1, 0.94] },
            { duration: 0.32, ease: [0.22, 1, 0.36, 1] }
          ).finished.then(showLoaderThenOpen, showLoaderThenOpen);
        } else {
          revealGate.classList.add("gate-css-anim", "is-exiting");
          setTimeout(showLoaderThenOpen, reducedMotion ? 80 : 320);
        }
      };
      setTimeout(startExit, reducedMotion ? 60 : 650);
    });
  } else {
    root.classList.add("is-opened");
    syncLayoutNow();
    initMainEmbedAutoplay();
    startScrollReveal();
  }

  const copyBtn = document.getElementById("copy-summary");
  const summaryNode = document.getElementById("aotd-summary");
  if (copyBtn && summaryNode) {
    const originalLabel = copyBtn.dataset.label || "Copiar resumo";
    let copiedPendingReset = false;
    let resetTimer = null;

    const isBtnExpanded = () => copyBtn.matches(":hover") || copyBtn.matches(":focus-visible");

    const scheduleResetWhenCollapsed = () => {
      if (!copiedPendingReset) return;
      if (isBtnExpanded()) return;
      clearTimeout(resetTimer);
      resetTimer = setTimeout(() => {
        if (!copiedPendingReset || isBtnExpanded()) return;
        if (copyBtn.getBoundingClientRect().width <= 64) {
          copyBtn.dataset.label = originalLabel;
          copyBtn.setAttribute("aria-label", originalLabel);
          copiedPendingReset = false;
        }
      }, 340);
    };

    copyBtn.addEventListener("mouseleave", scheduleResetWhenCollapsed);
    copyBtn.addEventListener("pointerleave", scheduleResetWhenCollapsed);
    copyBtn.addEventListener("blur", scheduleResetWhenCollapsed);
    copyBtn.addEventListener("transitionend", (e) => {
      if (e.propertyName === "width") scheduleResetWhenCollapsed();
    });

    copyBtn.addEventListener("click", async () => {
      let text = "";
      try {
        text = JSON.parse(summaryNode.textContent || '""');
      } catch (_) {
        text = "";
      }
      if (!text) return;
      let copied = false;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text);
          copied = true;
        }
      } catch (_) {}
      if (!copied) {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        try { copied = document.execCommand("copy"); } catch (_) {}
        document.body.removeChild(ta);
      }
      if (copied) {
        clearTimeout(resetTimer);
        copyBtn.dataset.label = "Copiado";
        copyBtn.setAttribute("aria-label", "Copiado");
        copiedPendingReset = true;
        if (!isBtnExpanded()) {
          resetTimer = setTimeout(() => {
            if (!copiedPendingReset || isBtnExpanded()) return;
            copyBtn.dataset.label = originalLabel;
            copyBtn.setAttribute("aria-label", originalLabel);
            copiedPendingReset = false;
          }, 1400);
        }
      }
    });
  }

  const lightbox = document.getElementById("lightbox");
  const lightboxImg = document.getElementById("lightbox-img");
  const lightboxCap = document.getElementById("lightbox-caption");
  const lightboxClose = document.getElementById("lightbox-close");

  function closeLightbox() {
    if (!lightbox) return;
    lightbox.hidden = true;
    if (lightboxImg) lightboxImg.src = "";
  }

  document.querySelectorAll(".cover-hover-box").forEach((trigger) => {
    const openCover = () => {
      if (!lightbox || !lightboxImg) return;
      lightboxImg.src = trigger.dataset.fullSrc || "";
      lightboxImg.alt = trigger.dataset.caption || "Capa do álbum";
      if (lightboxCap) lightboxCap.textContent = trigger.dataset.caption || "";
      lightbox.hidden = false;
    };
    trigger.addEventListener("click", openCover);
    trigger.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        openCover();
      }
    });
  });

  if (lightboxClose) lightboxClose.addEventListener("click", closeLightbox);
  if (lightbox) {
    lightbox.addEventListener("click", (e) => {
      if (e.target === lightbox) closeLightbox();
    });
  }
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && lightbox && !lightbox.hidden) closeLightbox();
  });
})();
""".strip()

_MOTION_JS = """
const reduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
if (!reduced) {
  try {
    const { animate, scroll, stagger, spring } = await import("https://cdn.jsdelivr.net/npm/motion@12/+esm");
    window.__aotdMotion = { animate, stagger, spring };
    const progress = document.getElementById("read-progress");
    if (progress) {
      scroll(animate(progress, { scaleX: [0, 1] }, { ease: "linear" }));
    }
  } catch (_) {}
}
""".strip()


def render_html(date_str: str, payload: dict[str, Any]) -> str:
    main_album = payload["main_album"]
    alternatives = payload["alternatives"]
    profile_snapshot = payload.get("profile_snapshot") or {}

    main_artists = _fmt_artists(main_album)
    genres = main_album.get("genres") or main_album.get("artist_genres") or []
    release_year = main_album.get("release_year") or main_album.get("release_date") or "—"
    total_tracks = main_album.get("total_tracks") or "—"
    cover_url = main_album.get("cover_url") or ""
    album_id = _extract_album_id(main_album)
    total_score = (main_album.get("scores") or {}).get("total", "—")

    moment_html = _render_profile_moment(profile_snapshot)
    ambient_url = cover_url.replace("'", "%27")
    ambient_html = (
        f'  <div class="ambient-bg" style="background-image: url(\'{_esc(ambient_url)}\')" aria-hidden="true"></div>'
        if cover_url
        else ""
    )

    cover_block = (
        _render_cover_hover(str(main_album["title"]), main_artists, cover_url, is_main=True)
        if cover_url
        else ""
    )
    chips_html = _render_genre_chips(genres)
    critic_html = _render_critic_badges(main_album.get("critical_sources") or "")
    main_embed_html = _render_spotify_embed(album_id, str(main_album["title"]), is_main=True)

    hero_info_parts = [
        '<div class="hero-info reveal-child">',
        '  <div class="hero-top-row">',
        '    <div class="hero-titles">',
        '      <span class="hero-kicker">Álbum do Dia</span>',
        f'      <h1 class="hero-title">{_esc(main_album["title"])}</h1>',
        f'      <p class="hero-meta-line">{_esc(main_artists)} · {_esc(release_year)} · {_esc(total_tracks)} faixas</p>',
        "    </div>",
        _render_score_ring(total_score),
        "  </div>",
    ]
    if chips_html:
        hero_info_parts.append(f"  {chips_html}")
    if critic_html:
        hero_info_parts.append(critic_html)
    hero_info_parts.append("</div>")

    hero_html = "\n".join(
        line
        for line in [
            '<section class="hero-shell reveal-block">',
            ambient_html,
            '  <div class="hero-grid">',
            cover_block,
            "\n".join(hero_info_parts),
            "  </div>",
            main_embed_html,
            "</section>",
        ]
        if line
    )

    side_panels: list[str] = []
    if main_album.get("album_briefing"):
        side_panels.append(
            "\n".join(
                [
                    '  <section class="editorial-panel briefing-panel reveal-block">',
                    '    <h2 class="panel-heading reveal-child">Sobre o Álbum</h2>',
                    f'    <p class="reveal-child">{_esc_multiline(main_album["album_briefing"])}</p>',
                    "  </section>",
                ]
            )
        )
    if main_album.get("artist_briefing"):
        side_panels.append(
            "\n".join(
                [
                    '  <section class="editorial-panel briefing-panel reveal-block">',
                    '    <h2 class="panel-heading reveal-child">Sobre o Artista</h2>',
                    f'    <p class="reveal-child">{_esc_multiline(main_album["artist_briefing"])}</p>',
                    "  </section>",
                ]
            )
        )
    other_albums = main_album.get("other_albums") or payload.get("other_albums") or []
    side_panels.append(_render_other_albums_card(other_albums))

    editorial_side_html = "\n".join(['<div class="editorial-bento">', *side_panels, "</div>"])
    showcase_html = "\n".join(['<div class="album-showcase">', hero_html, editorial_side_html, "</div>"])

    breakdown_html = _render_score_breakdown_html(main_album["scores"]) if main_album.get("scores") else ""
    alternatives_html = _render_alternatives_html(alternatives)
    summary_json = json.dumps(_build_share_summary(date_str, main_album, alternatives), ensure_ascii=False).replace(
        "</", "<\\/"
    )

    body_sections = [
        '<header class="masthead">',
        '  <div class="masthead-brand">',
        '    <span class="masthead-kicker">Álbum do Dia</span>',
        f'    <span class="date-badge">{_esc(date_str)}</span>',
        "  </div>",
        '  <div class="header-actions">',
        f'    <button type="button" id="copy-summary" class="morph-btn" style="--btn-w: 166px" data-label="Copiar resumo" aria-label="Copiar resumo" title="Copiar resumo">{_COPY_ICON_SVG}</button>',
        "  </div>",
        "</header>",
        showcase_html,
    ]
    if breakdown_html:
        body_sections.append(breakdown_html)
    if moment_html:
        body_sections.append(moment_html)
    body_sections.append(alternatives_html)

    splash_svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 342 208" height="208" width="342" class="splash" aria-hidden="true">'
        '<path stroke-linecap="round" stroke-width="3" d="M54.1054 99.7837C54.1054 99.7837 40.0984 90.7874 26.6893 97.6362C13.2802 104.485 1.5 97.6362 1.5 97.6362"></path>'
        '<path stroke-linecap="round" stroke-width="3" d="M285.273 99.7841C285.273 99.7841 299.28 90.7879 312.689 97.6367C326.098 104.486 340.105 95.4893 340.105 95.4893"></path>'
        '<path stroke-linecap="round" stroke-width="3" stroke-opacity="0.3" d="M281.133 64.9917C281.133 64.9917 287.96 49.8089 302.934 48.2295C317.908 46.6501 319.712 36.5272 319.712 36.5272"></path>'
        '<path stroke-linecap="round" stroke-width="3" stroke-opacity="0.3" d="M281.133 138.984C281.133 138.984 287.96 154.167 302.934 155.746C317.908 157.326 319.712 167.449 319.712 167.449"></path>'
        '<path stroke-linecap="round" stroke-width="3" d="M230.578 57.4476C230.578 57.4476 225.785 41.5051 236.061 30.4998C246.337 19.4945 244.686 12.9998 244.686 12.9998"></path>'
        '<path stroke-linecap="round" stroke-width="3" d="M230.578 150.528C230.578 150.528 225.785 166.471 236.061 177.476C246.337 188.481 244.686 194.976 244.686 194.976"></path>'
        '<path stroke-linecap="round" stroke-width="3" stroke-opacity="0.3" d="M170.392 57.0278C170.392 57.0278 173.89 42.1322 169.571 29.54C165.252 16.9478 168.751 2.05227 168.751 2.05227"></path>'
        '<path stroke-linecap="round" stroke-width="3" stroke-opacity="0.3" d="M170.392 150.948C170.392 150.948 173.89 165.844 169.571 178.436C165.252 191.028 168.751 205.924 168.751 205.924"></path>'
        '<path stroke-linecap="round" stroke-width="3" d="M112.609 57.4476C112.609 57.4476 117.401 41.5051 107.125 30.4998C96.8492 19.4945 98.5 12.9998 98.5 12.9998"></path>'
        '<path stroke-linecap="round" stroke-width="3" d="M112.609 150.528C112.609 150.528 117.401 166.471 107.125 177.476C96.8492 188.481 98.5 194.976 98.5 194.976"></path>'
        '<path stroke-linecap="round" stroke-width="3" stroke-opacity="0.3" d="M62.2941 64.9917C62.2941 64.9917 55.4671 49.8089 40.4932 48.2295C25.5194 46.6501 23.7159 36.5272 23.7159 36.5272"></path>'
        '<path stroke-linecap="round" stroke-width="3" stroke-opacity="0.3" d="M62.2941 145.984C62.2941 145.984 55.4671 161.167 40.4932 162.746C25.5194 164.326 23.7159 174.449 23.7159 174.449"></path>'
        "</svg>"
    )

    path_svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 221 42" height="42" width="221" class="path" aria-hidden="true">'
        '<path stroke-linecap="round" stroke-width="3" d="M182.674 2H203C211.837 2 219 9.16344 219 18V24C219 32.8366 211.837 40 203 40H18C9.16345 40 2 32.8366 2 24V18C2 9.16344 9.16344 2 18 2H47.8855"></path>'
        "</svg>"
    )

    reveal_gate = "\n".join(
        [
            '<section id="reveal-gate" class="reveal-gate" aria-label="Revelar Álbum do Dia">',
            '  <button type="button" id="reveal-btn" class="gate-btn" aria-label="Qual o álbum do dia?">',
            '    <div class="bg"></div>',
            f"    {splash_svg}",
            '    <div class="wrap">',
            f"      {path_svg}",
            '      <div class="outline"></div>',
            '      <div class="content">',
            f'        <span class="char state-1" aria-hidden="true">{_render_gate_chars("Qual o álbum do dia?")}</span>',
            '        <div class="icon" aria-hidden="true"><div></div></div>',
            f'        <span class="char state-2" aria-hidden="true">{_render_gate_chars("Abrindo...")}</span>',
            "      </div>",
            "    </div>",
            "  </button>",
            "</section>",
            '<section id="gate-loader" class="gate-loader" aria-live="polite" aria-label="Carregando recomendação" hidden>',
            '  <div class="loader">',
            '    <span class="loader-text">loading</span>',
            '    <span class="load"></span>',
            "  </div>",
            "</section>",
        ]
    )

    svg_defs = "\n".join(
        [
            '<svg class="svg-defs" width="0" height="0" aria-hidden="true">',
            "  <defs>",
            '    <linearGradient id="nebula-ring-grad" x1="0%" y1="0%" x2="100%" y2="100%">',
            '      <stop offset="0%" class="ring-stop-1" stop-color="#38bcbd" />',
            '      <stop offset="100%" class="ring-stop-2" stop-color="#FFFA72" />',
            "    </linearGradient>",
            "  </defs>",
            "</svg>",
        ]
    )

    page_backdrop = (
        f'<div class="bg-topo" aria-hidden="true">{_render_topography_svg()}</div>\n'
        '<div class="bg-scrim" aria-hidden="true"></div>'
    )

    lightbox_html = "\n".join(
        [
            '<div id="lightbox" class="lightbox" role="dialog" aria-modal="true" aria-label="Capa ampliada" hidden>',
            '  <div class="lightbox-inner">',
            '    <button type="button" id="lightbox-close" class="lightbox-close" aria-label="Fechar">&times;</button>',
            '    <img id="lightbox-img" src="" alt="" />',
            '    <div id="lightbox-caption" class="lightbox-caption"></div>',
            "  </div>",
            "</div>",
        ]
    )

    return "\n".join(
        [
            "<!DOCTYPE html>",
            '<html lang="pt-BR">',
            "<head>",
            '  <meta charset="utf-8" />',
            '  <meta name="viewport" content="width=device-width, initial-scale=1" />',
            f"  <title>Álbum do Dia — {_esc(date_str)}</title>",
            '  <script>document.documentElement.classList.add("js-ready");</script>',
            '  <link rel="preconnect" href="https://fonts.googleapis.com" />',
            '  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />',
            '  <link href="https://fonts.googleapis.com/css2?family=Outfit:wght@300;400;500;600;700&display=swap" rel="stylesheet" />',
            "  <style>",
            _CSS,
            "  </style>",
            "</head>",
            "<body>",
            f"  {svg_defs}",
            '  <div id="read-progress" aria-hidden="true"></div>',
            f"  {page_backdrop}",
            f"  {reveal_gate}",
            '  <main class="container" id="aotd-content">',
            *body_sections,
            "  </main>",
            lightbox_html,
            f'  <script type="application/json" id="aotd-summary">{summary_json}</script>',
            '  <script>',
            _CORE_JS,
            "  </script>",
            '  <script src="https://open.spotify.com/embed/iframe-api/v1" async></script>',
            '  <script type="module">',
            _MOTION_JS,
            "  </script>",
            "</body>",
            "</html>",
            "",
        ]
    )


def save_recommendation(
    payload: dict[str, Any],
    *,
    date_str: str,
    root: Path,
    overwrite: bool = False,
) -> tuple[Path, Path]:
    if "main_album" not in payload or not isinstance(payload["main_album"], dict):
        raise ValueError("JSON inválido: campo `main_album` obrigatório.")
    alternatives = payload.get("alternatives")
    if not isinstance(alternatives, list) or len(alternatives) != 2:
        raise ValueError("JSON inválido: campo `alternatives` deve conter exatamente 2 álbuns.")

    main_album = dict(payload["main_album"])
    if not main_album.get("other_albums"):
        fetched_other = _fetch_other_artist_albums(main_album, root, limit=3)
        if fetched_other:
            main_album["other_albums"] = fetched_other
    payload = {**payload, "main_album": main_album}

    history_path = root / "data" / "history.json"
    history_path.parent.mkdir(parents=True, exist_ok=True)
    if history_path.is_file():
        history = json.loads(history_path.read_text(encoding="utf-8"))
    else:
        history = {"recommendations": []}

    recs = history.setdefault("recommendations", [])
    record = {
        "date": date_str,
        "generated_at": payload.get("generated_at") or datetime.now().astimezone().isoformat(),
        "profile_snapshot": payload.get("profile_snapshot") or {},
        "main_album": main_album,
        "alternatives": alternatives,
        "user_rating": payload.get("user_rating", None),
        "user_notes": payload.get("user_notes", ""),
    }

    existing_idx = next((i for i, r in enumerate(recs) if r.get("date") == date_str), None)
    if existing_idx is not None:
        if overwrite:
            recs[existing_idx] = record
        else:
            recs.append(record)
    else:
        recs.append(record)

    history_path.write_text(json.dumps(history, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    rec_dir = root / "recommendations"
    rec_dir.mkdir(parents=True, exist_ok=True)
    html_path = rec_dir / f"{date_str}.html"
    html_path.write_text(render_html(date_str, payload), encoding="utf-8")

    return history_path, html_path


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Salva a recomendação do dia em data/history.json e recommendations/YYYY-MM-DD.html."
    )
    parser.add_argument("--input", help="Arquivo JSON com a recomendação. Se omitido, lê da entrada padrão (stdin).")
    parser.add_argument(
        "--date",
        default=datetime.now().strftime("%Y-%m-%d"),
        help="Data da recomendação no formato YYYY-MM-DD (padrão: hoje).",
    )
    parser.add_argument("--root", help="Diretório raiz opcional do workspace.")
    parser.add_argument(
        "--overwrite",
        action="store_true",
        help="Substitui registro existente em data/history.json caso já exista entrada para a mesma data.",
    )
    args = parser.parse_args()

    try:
        raw = Path(args.input).read_text(encoding="utf-8") if args.input else sys.stdin.read()
        payload = json.loads(raw)
        root = find_workspace_root(Path(args.root) if args.root else None)
        history_path, html_path = save_recommendation(
            payload, date_str=args.date, root=root, overwrite=args.overwrite
        )
    except (OSError, json.JSONDecodeError, ValueError) as exc:
        print(f"Erro: {exc}", file=sys.stderr)
        return 1

    print(
        json.dumps(
            {
                "status": "saved",
                "date": args.date,
                "history_path": str(history_path),
                "html_path": str(html_path),
            },
            indent=2,
            ensure_ascii=False,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
