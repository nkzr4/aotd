# Álbum do Dia (AOTD)

**Web App / PWA editorial de curadoria musical personalizada via Spotify**, com micro-proxy em **Cloudflare Workers** e geração diária via **Gemini API** — operando **100% em nível gratuito (custo R$ 0)**.

🌐 **Aplicação em produção:** https://nkzr4.github.io/aotd/

> [!NOTE]
> Stack completa: **React 19 + TypeScript + Vite (PWA)** no GitHub Pages · **Cloudflare Workers + KV** como micro-proxy serverless · **Spotify OAuth 2.0 + PKCE** · **Gemini API (roteamento híbrido Free Tier)** · **Playwright + Nodemailer** na fila automática da allowlist.

---

## Visão Geral & Recursos

- **Conexão segura via Spotify OAuth 2.0 + PKCE:** autenticação diretamente no navegador, sem armazenar `CLIENT_SECRET` no servidor e com troca rápida de conta (`show_dialog=true`) ao desconectar.
- **Análise dos últimos 7 dias ativos de escuta:** considera os últimos 7 dias com atividade real no Spotify (mesmo não consecutivos), filtra faixas isoladas/ruído e combina o momento recente com o histórico de longo prazo (**peso 60/40**).
- **Roteamento híbrido no Gemini Free Tier:**
  - **Descoberta de candidatos (Etapa A / *deep cuts*):** `gemini-3.5-flash-lite` (500 RPD / 15 RPM) propõe álbuns de estúdio reais e aclamados, validados e filtrados estritamente na API do Spotify (sem EPs, coletâneas, *live*, singles ou discos já ouvidos).
  - **Curadoria editorial em PT-BR (Etapa B):** prioriza `gemini-3.8-flash` (20 RPD) → `gemini-3.6-flash` (20 RPD) → `gemini-3.5-flash-lite` (500 RPD), com cooldown automático por modelo em respostas HTTP `429`/`404`.
- **Experiência PWA & Editorial:** capa 3D interativa com lightbox, player oficial do Spotify (`352px`), seção *Outros Álbuns do Artista*, **exportação de card visual para Instagram Stories**, histórico sincronizado em nuvem (**Cloudflare KV**) + cache local (`localStorage`) e trava diária pelo fuso horário local com reuso no mesmo dia sem gasto extra de tokens.
- **Fila automática da Allowlist (nuvem ou local):** contorna o limite de 5 contas do *Development Mode* do Spotify Developer Dashboard com rotação FIFO automatizada (`5 min` no ciclo completo ou `~1 min` em nuvem / `~20s` local quando há vaga livre), controle de limite diário do Spotify (5 adições/dia com reset à meia-noite), disparo sob demanda do **GitHub Actions** pelo Worker e notificação opcional por e-mail via **Gmail SMTP**.

---

## Rubrica Editorial (0–100 pontos)

Cada recomendação (#1 Álbum do Dia + 2 alternativas de artistas distintos) é avaliada em quatro eixos:

| Critério | Peso | O que avalia |
| :--- | :---: | :--- |
| **Afinidade & Fusão de Gêneros** | **0–40** | Conexão entre os gêneros dominantes dos últimos 7 dias ativos (60%) e o histórico de longo prazo (40%). |
| **Aclamação Crítica** | **0–30** | Recepção consensual em fontes como *Rate Your Music*, *Album of the Year*, *Metacritic* e *Pitchfork*. |
| **Contemporaneidade** | **0–15** | Prioridade para lançamentos recentes e dos últimos 5–10 anos, mantendo espaço para clássicos essenciais. |
| **Novidade** | **0–15** | Descoberta genuína de artistas inéditos ou discos ainda não explorados pelo usuário no Spotify. |

---

## Arquitetura do Projeto

```text
album-of-the-day/
├── web/                         # Frontend React 19 + TypeScript + Vite (PWA / GitHub Pages)
│   ├── public/                  # manifest.webmanifest, sw.js e ícones PWA
│   └── src/
│       ├── components/          # Gate, Reveal, Capa 3D, Player, Histórico, AllowlistModal, Stories
│       ├── engine/              # Normalização de dados para UI
│       └── services/            # OAuth PKCE, cliente da API, storage local e renderizador de Stories
├── worker/                      # Micro-proxy Cloudflare Workers + KV (aotd-api)
│   ├── src/
│   │   ├── index.ts             # Roteador HTTP, CORS, trava diária, histórico em nuvem e /api/cover
│   │   ├── spotify.ts           # Perfil de 7 dias ativos, filtragem de ruído e lookup de finalistas
│   │   ├── gemini.ts            # Roteamento híbrido (3.5-flash-lite / 3.8-flash / 3.6-flash) + validador
│   │   ├── allowlist.ts         # Estado da fila, heartbeats do daemon e cota diária de 5 adições
│   │   └── fallback.ts          # Curadoria determinística caso o Gemini esteja indisponível
│   └── wrangler.toml
├── allowlist-daemon/            # Automação Playwright para o User Management (GitHub Actions ou local)
│   ├── scripts/                 # Instalador/desinstalador systemd --user (modo local opcional)
│   └── src/                     # Playwright Chromium (storageState/perfil), scheduler FIFO, run:once e Gmail SMTP
└── .github/workflows/
    ├── deploy-pages.yml         # CI/CD: testes, build de produção e publicação no GitHub Pages
    └── allowlist-runner.yml     # Runner sob demanda (workflow_dispatch + cron) da fila da allowlist
```

---

## Desenvolvimento Local

### 1. Subir o Micro-Proxy (`worker/`)

Como o fluxo PKCE do Spotify acontece diretamente no navegador, os segredos do Worker são apenas `GEMINI_API_KEY` e `ALLOWLIST_ADMIN_TOKEN` (este último para o daemon da allowlist).

```bash
cd worker
npm install
cp .dev.vars.example .dev.vars   # preencha GEMINI_API_KEY, ALLOWED_ORIGINS e ALLOWLIST_ADMIN_TOKEN
npm test && npm run typecheck
npm run dev                      # API local em http://127.0.0.1:8787
```

### 2. Rodar o Web App (`web/`)

```bash
cd web
npm install
cp .env.example .env             # defina VITE_API_BASE_URL=http://127.0.0.1:8787 e VITE_SPOTIFY_CLIENT_ID
npm test && npm run build
npm run dev
```

---

## Deploy Gratuito (Custo R$ 0)

### 1. Configurar o Spotify Developer Dashboard

1. Crie um app no [Spotify Developer Dashboard](https://developer.spotify.com/dashboard).
2. Em **Redirect URIs**, adicione a URL do GitHub Pages (ex.: `https://<seu-usuario>.github.io/aotd/`) e, se for testar localmente, `http://127.0.0.1:5173/`.
3. Copie o **Client ID** gerado.

### 2. Publicar o Micro-Proxy na Cloudflare (`worker/`)

Garanta que `ALLOWED_ORIGINS` em [`worker/wrangler.toml`](worker/wrangler.toml) aponte para a origem do seu GitHub Pages (ex.: `https://<seu-usuario>.github.io`) e que o namespace KV `AOTD_STORE` esteja configurado:

```bash
cd worker
npx wrangler login
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put ALLOWLIST_ADMIN_TOKEN
npx wrangler deploy
```

### 3. Publicar o Frontend no GitHub Pages

1. Suba o repositório para a branch `main` no GitHub.
2. Em **Settings → Secrets and variables → Actions → Variables**, crie:
   - `VITE_API_BASE_URL`: URL pública do seu Cloudflare Worker (ex.: `https://aotd-api.<subdominio>.workers.dev`)
   - `VITE_SPOTIFY_CLIENT_ID`: Client ID do seu app no Spotify
3. Em **Settings → Pages → Build and deployment → Source**, selecione **GitHub Actions**.
4. Cada push na `main` executa [`deploy-pages.yml`](.github/workflows/deploy-pages.yml), rodando os testes, compilando `web/dist/` e publicando no GitHub Pages.

---

## Fila Automática da Allowlist (`allowlist-daemon/` + GitHub Actions)

Quando um usuário tenta conectar uma conta que ainda não está entre as 5 vagas do *Development Mode* (erro `403`), o app exibe automaticamente o fluxo da fila da allowlist com nome e e-mail do Spotify.

- **Automação online (nuvem via GitHub Actions):** quando um usuário entra na fila, o Cloudflare Worker dispara imediatamente o workflow [`allowlist-runner.yml`](.github/workflows/allowlist-runner.yml) via `workflow_dispatch` (com *cold start* de ~30–60s). Em ciclo cheio (`5/5`), o tempo de inicialização é absorvido dentro da janela de `5 min` (remove o usuário #1 elegível aos `4:00`, adiciona o novo aos `4:40` e libera aos `5:00`). Se houver vaga livre (`< 5`), conclui em `~1 min`.
- **Limite diário do Spotify (24h):** respeita o teto de 5 adições diárias imposto pelo Spotify Developer Dashboard, informando o horário de reset caso o limite do dia já tenha sido atingido.
- **Notificação por e-mail:** envia aviso ao usuário quando aplicável (e alerta ao administrador caso os cookies da sessão do Spotify expirem) via **Gmail SMTP com Senha de App**.

### Configuração na nuvem (GitHub Actions — custo R$ 0)

1. **Exporte a sessão autenticada do Spotify localmente** (gera `allowlist-daemon/.session-b64.txt`, ignorado pelo git):
   ```bash
   cd allowlist-daemon
   npm run allowlist:login            # faz login no Spotify for Developers e já exporta .session-b64.txt
   # ou, se a sessão local já estiver ativa:
   npm run allowlist:export-session
   ```
2. **Crie um Fine-Grained Personal Access Token no GitHub** restrito apenas a este repositório com permissão **Actions: Read and write** (nenhuma outra permissão necessária).
3. **Salve o token no Cloudflare Worker e faça deploy:**
   ```bash
   cd worker
   npx wrangler secret put GITHUB_DISPATCH_TOKEN
   npx wrangler deploy
   ```
4. **Configure os Secrets no GitHub** (*Settings → Secrets and variables → Actions → Secrets*):
   - `ALLOWLIST_ADMIN_TOKEN`: mesmo valor salvo no Cloudflare Worker
   - `SPOTIFY_STORAGE_STATE_B64`: conteúdo inteiro de `allowlist-daemon/.session-b64.txt`
   - `PROTECTED_EMAILS`: e-mails separados por vírgula que nunca devem ser removidos (ex.: seu e-mail principal)
   - `GMAIL_USER`, `GMAIL_APP_PASSWORD`, `ADMIN_ALERT_EMAIL` (opcional, para e-mails de liberação e alerta de expiração de sessão)
   - `API_BASE_URL`, `SPOTIFY_CLIENT_ID`, `SITE_URL` (opcionais — o workflow já usa os padrões de produção do projeto)
5. **Valide na nuvem:** em *Actions → Allowlist Runner → Run workflow*, marque `force_check = true` e clique em *Run workflow*. Se tudo estiver certo, você pode desligar o serviço local (`cd allowlist-daemon && npm run service:uninstall`).

### Execução local opcional (`systemd --user`)

Se preferir rodar o daemon na própria máquina (sem configurar `GITHUB_DISPATCH_TOKEN` no Worker):

```bash
cd allowlist-daemon
npm install
cp .env.example .env
npm run allowlist:login
npm run allowlist:inspect
npm start
# ou como serviço em segundo plano:
npm run service:install
```
