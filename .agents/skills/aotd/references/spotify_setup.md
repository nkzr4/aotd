# Configuração da Spotify Web API (OAuth Somente-Leitura)

Este guia explica como conectar sua conta do Spotify à skill `aotd` gratuitamente, usando permissões estritamente de leitura.

---

## Passo 1: Criar um App no Spotify Developer Dashboard

1. Acesse [developer.spotify.com/dashboard](https://developer.spotify.com/dashboard) e faça login com sua conta do Spotify.
2. Clique em **Create app**.
3. Preencha os campos:
   - **App name:** `Album of the Day` (ou outro nome de sua preferência)
   - **App description:** `Skill local para sugerir álbuns do dia`
   - **Redirect URI:** `http://127.0.0.1:8888/callback` (use exatamente `127.0.0.1`, conforme exigência atual do Spotify para loopback local)
   - **APIs used:** marque **Web API**
4. Salve o app, abra **Settings** e copie o **Client ID** (e opcionalmente o **Client secret**).

---

## Passo 2: Configurar o `.env` no Workspace

Na raiz do projeto (`/home/nkzr4/Agência/projects/album-of-the-day/`):

```bash
cp .env.example .env
```

Edite o `.env` preenchendo seu `SPOTIFY_CLIENT_ID`:

```ini
SPOTIFY_CLIENT_ID=seu_client_id_aqui
SPOTIFY_CLIENT_SECRET=
SPOTIFY_REDIRECT_URI=http://127.0.0.1:8888/callback
```

> `SPOTIFY_CLIENT_SECRET` é opcional porque o script de login usa OAuth 2.0 com **PKCE**, mas pode ser preenchido se preferir.

---

## Passo 3: Autenticar Localmente

Execute no terminal a partir da raiz do projeto:

```bash
python3 .agents/skills/aotd/scripts/auth.py
```

O script abrirá seu navegador (ou exibirá a URL caso use `--no-browser`), solicitará autorização para os escopos somente-leitura (`user-read-recently-played`, `user-top-read`, `user-library-read`, `playlist-read-private`, `playlist-read-collaborative`) e salvará o token em `.spotify_token.json` com permissão `0600`.

Se precisar apenas da URL sem abrir navegador:

```bash
python3 .agents/skills/aotd/scripts/auth.py --no-browser
```

Depois de autenticado, o cliente renova o `access_token` automaticamente sempre que necessário.
