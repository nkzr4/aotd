#!/usr/bin/env python3
"""Spotify OAuth 2.0 Authorization Code + PKCE login helper (read-only scopes)."""

from __future__ import annotations

import argparse
import base64
import hashlib
import http.server
import json
import secrets
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from pathlib import Path
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from spotify_client import (
    DEFAULT_REDIRECT_URI,
    SPOTIFY_TOKEN_URL,
    SpotifyClient,
    find_workspace_root,
    load_env,
    write_token,
)

SPOTIFY_AUTH_URL = "https://accounts.spotify.com/authorize"
READ_ONLY_SCOPES = (
    "user-read-recently-played "
    "user-top-read "
    "user-library-read "
    "playlist-read-private "
    "playlist-read-collaborative"
)


def _pkce_pair() -> tuple[str, str]:
    verifier = secrets.token_urlsafe(64)
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    challenge = base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")
    return verifier, challenge


def _exchange_code(
    *,
    code: str,
    redirect_uri: str,
    client_id: str,
    client_secret: str,
    code_verifier: str,
) -> dict[str, Any]:
    payload: dict[str, str] = {
        "grant_type": "authorization_code",
        "code": code,
        "redirect_uri": redirect_uri,
        "client_id": client_id,
        "code_verifier": code_verifier,
    }
    if client_secret:
        payload["client_secret"] = client_secret

    encoded = urllib.parse.urlencode(payload).encode("utf-8")
    req = urllib.request.Request(
        SPOTIFY_TOKEN_URL,
        data=encoded,
        headers={"Content-Type": "application/x-www-form-urlencoded"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"Erro ao trocar código OAuth (HTTP {exc.code}): {body}") from exc


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Autentica sua conta do Spotify (OAuth 2.0 PKCE, somente leitura) para a skill aotd."
    )
    parser.add_argument(
        "--no-browser",
        action="store_true",
        help="Apenas imprime a URL de autorização sem tentar abrir o navegador automaticamente.",
    )
    parser.add_argument(
        "--timeout",
        type=int,
        default=180,
        help="Tempo máximo (em segundos) aguardando o callback OAuth (padrão: 180).",
    )
    args = parser.parse_args()

    root = find_workspace_root()
    env = load_env(root)
    client_id = env.get("SPOTIFY_CLIENT_ID", "").strip()
    client_secret = env.get("SPOTIFY_CLIENT_SECRET", "").strip()
    redirect_uri = env.get("SPOTIFY_REDIRECT_URI", DEFAULT_REDIRECT_URI).strip() or DEFAULT_REDIRECT_URI

    if not client_id:
        print(
            "Erro: SPOTIFY_CLIENT_ID não encontrado.\n"
            "1. Copie `.env.example` para `.env`\n"
            "2. Preencha SPOTIFY_CLIENT_ID (veja `.agents/skills/aotd/references/spotify_setup.md`)",
            file=sys.stderr,
        )
        return 1

    parsed_redirect = urllib.parse.urlparse(redirect_uri)
    host = parsed_redirect.hostname or "127.0.0.1"
    port = parsed_redirect.port or 8888
    expected_path = parsed_redirect.path or "/callback"

    state = secrets.token_urlsafe(24)
    code_verifier, code_challenge = _pkce_pair()

    auth_params = {
        "client_id": client_id,
        "response_type": "code",
        "redirect_uri": redirect_uri,
        "state": state,
        "scope": READ_ONLY_SCOPES,
        "code_challenge_method": "S256",
        "code_challenge": code_challenge,
    }
    auth_url = f"{SPOTIFY_AUTH_URL}?{urllib.parse.urlencode(auth_params)}"

    result: dict[str, str] = {}
    done_event = threading.Event()

    class CallbackHandler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            if parsed.path != expected_path:
                self.send_response(404)
                self.end_headers()
                return
            query = urllib.parse.parse_qs(parsed.query)
            result["state"] = query.get("state", [""])[0]
            result["code"] = query.get("code", [""])[0]
            result["error"] = query.get("error", [""])[0]

            if result["error"]:
                html = (
                    "<html><body><h2>Autorização cancelada ou falhou.</h2>"
                    f"<p>Erro: {result['error']}</p></body></html>"
                )
                self.send_response(400)
            else:
                html = (
                    "<html><body><h2>Spotify conectado com sucesso!</h2>"
                    "<p>Você pode fechar esta aba e voltar ao terminal.</p></body></html>"
                )
                self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.end_headers()
            self.wfile.write(html.encode("utf-8"))
            done_event.set()

        def log_message(self, format: str, *msg_args: Any) -> None:  # noqa: A002
            return

    class ReusableHTTPServer(http.server.HTTPServer):
        allow_reuse_address = True

    server = ReusableHTTPServer((host, port), CallbackHandler)
    server.timeout = 0.5

    def _serve() -> None:
        deadline = time.time() + args.timeout
        while not done_event.is_set() and time.time() < deadline:
            server.handle_request()

    thread = threading.Thread(target=_serve, daemon=True)
    thread.start()

    print("Abra a URL abaixo no seu navegador para autorizar o acesso somente-leitura ao Spotify:\n")
    print(auth_url)
    print(f"\nAguardando callback em {redirect_uri} (timeout: {args.timeout}s)...")

    if not args.no_browser:
        try:
            webbrowser.open(auth_url)
        except Exception:
            pass

    if not done_event.wait(timeout=args.timeout):
        server.server_close()
        print("\nErro: tempo esgotado aguardando autorização no navegador.", file=sys.stderr)
        return 1

    server.server_close()

    if result.get("error"):
        print(f"\nErro retornado pelo Spotify: {result['error']}", file=sys.stderr)
        return 1
    if result.get("state") != state:
        print("\nErro: parâmetro `state` inválido na resposta OAuth.", file=sys.stderr)
        return 1
    code = result.get("code", "")
    if not code:
        print("\nErro: código OAuth ausente na resposta.", file=sys.stderr)
        return 1

    token_resp = _exchange_code(
        code=code,
        redirect_uri=redirect_uri,
        client_id=client_id,
        client_secret=client_secret,
        code_verifier=code_verifier,
    )
    token_resp["expires_at"] = time.time() + int(token_resp.get("expires_in", 3600))
    token_path = root / ".spotify_token.json"
    write_token(token_path, token_resp)

    client = SpotifyClient(root=root)
    me = client.get("/me")
    display_name = me.get("display_name") or me.get("id") or "Usuário"
    print(f"\nAutenticado com sucesso como: {display_name} (id: {me.get('id')})")
    print(f"Token salvo em: {token_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
