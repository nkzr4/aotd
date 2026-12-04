# Album of the Day (`aotd`)

Skill do workspace para sugerir diariamente um **Álbum do Dia** (e 2 sugestões alternativas de alta pontuação) com base no seu perfil do Spotify e pesquisa de avaliação crítica/comunitária.

## Estrutura

- `.agents/skills/aotd/SKILL.md`: fluxo completo da skill `aotd`
- `.agents/skills/aotd/references/scoring_rubric.md`: critérios e pesos de pontuação (0–100)
- `.agents/skills/aotd/references/spotify_setup.md`: passo a passo para configurar o app OAuth no Spotify Developer Dashboard
- `.agents/skills/aotd/scripts/`: scripts Python (apenas biblioteca padrão) para autenticação OAuth, coleta de perfil/candidatos, busca pontual e persistência
- `data/history.json`: histórico local das recomendações feitas para evitar repetições
- `recommendations/`: arquivo HTML responsivo gerado para cada dia (`YYYY-MM-DD.html`)

## Configuração Rápida

1. Copie `.env.example` para `.env` e preencha `SPOTIFY_CLIENT_ID` (e opcionalmente `SPOTIFY_CLIENT_SECRET`):
   ```bash
   cp .env.example .env
   ```
2. Siga as instruções em [.agents/skills/aotd/references/spotify_setup.md](.agents/skills/aotd/references/spotify_setup.md) para criar o app no Spotify Developer Dashboard com Redirect URI `http://127.0.0.1:8888/callback`.
3. Execute a autenticação OAuth somente-leitura:
   ```bash
   python3 .agents/skills/aotd/scripts/auth.py
   ```
4. Peça ao agente no chat: **"Me sugira o álbum do dia usando a skill aotd"**.

---

## Web App / PWA + Micro-Proxy Gratuito (Custo R$ 0)

A pasta `web/` traz a versão web editorial e instalável (PWA) do **Álbum do Dia**, conectada exclusivamente via **Spotify OAuth 2.0 + PKCE** e respaldada por um micro-proxy em `worker/` (**Cloudflare Workers Free Tier**) + **Gemini API Free Tier**:

- **Fluxo único no Gate via Spotify OAuth PKCE:** o usuário conecta sua conta (proprietário + até 4 contas na allowlist do Spotify Developer Dashboard em Development Mode) antes do botão **"Qual o álbum do dia?"** ficar disponível.
- **Trava diária + reuso sem gasto extra:** cada conta pode gerar 1 recomendação inédita por dia (`YYYY-MM-DD`). Caso exclua a recomendação do dia no histórico e clique novamente no Gate no mesmo dia, o app restaura o resultado da primeira busca sem gastar tokens Gemini nem chamadas extras ao Spotify; em dias seguintes ou com o histórico vazio, a nova curadoria começa sem exclusões prévias.
- **Players do Spotify + Curadoria em PT-BR:** o Worker busca candidatos inéditos no Spotify (analisando os últimos 7 dias ativos de escuta com filtro de afinidade real por gênero), aplica a rubrica 40/30/15/15 com `gemini-flash-latest` (failover automático), preenche players oficiais de 352px, capas em 3D e *Outros Álbuns do Artista*.
- **Histórico navegável local:** salvo no `localStorage`, acessível pelo rodapé do Gate e pelo cabeçalho das recomendações.

### 1. Subir o Micro-Proxy (Cloudflare Workers — R$ 0)

Como a autenticação PKCE do Spotify acontece diretamente no navegador, o **único segredo** necessário no Cloudflare Worker é a sua `GEMINI_API_KEY`.

```bash
cd worker
npm install
cp .dev.vars.example .dev.vars   # preencha GEMINI_API_KEY e ALLOWED_ORIGINS
npm test && npm run typecheck
npm run dev                      # local em http://127.0.0.1:8787
```

Para publicar gratuitamente na nuvem Cloudflare (defina `ALLOWED_ORIGINS` com a origem exata do seu GitHub Pages antes do deploy, ex.: `https://<seu-usuario>.github.io`):

```bash
cd worker
npx wrangler login
npx wrangler secret put GEMINI_API_KEY
npx wrangler deploy
```

### 2. Rodar o Front localmente (`web/`)

```bash
cd web
npm install
cp .env.example .env             # preencha VITE_API_BASE_URL=http://127.0.0.1:8787 e VITE_SPOTIFY_CLIENT_ID
npm test && npm run build
npm run dev
```

### 3. Publicar gratuitamente no GitHub Pages

1. No Spotify Developer Dashboard, adicione a URL final do GitHub Pages nas **Redirect URIs** (ex.: `https://<seu-usuario>.github.io/album-of-the-day/`).
2. Suba o repositório para o GitHub na branch `main`.
3. Em **Settings → Secrets and variables → Actions → Variables**, adicione `VITE_API_BASE_URL` (URL do seu Worker) e `VITE_SPOTIFY_CLIENT_ID`.
4. Em **Settings → Pages → Build and deployment → Source**, selecione **GitHub Actions**. O workflow [.github/workflows/deploy-pages.yml](.github/workflows/deploy-pages.yml) testa, compila e publica `web/dist/` automaticamente.
