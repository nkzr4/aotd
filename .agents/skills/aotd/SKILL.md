---
name: aotd
description: >-
  Use this skill whenever the user invokes /aotd or asks for an Album of the Day
  ("álbum do dia", "aotd"), a music album recommendation based on their Spotify
  profile, or wants to discover new well-rated albums matching their last 7 days
  and long-term listening history.
---

# Album of the Day (`aotd`)

Skill para sugerir diariamente **1 Álbum do Dia em destaque** e **2 sugestões alternativas de alta pontuação**, combinando dados reais do seu perfil do Spotify (últimos 7 dias + histórico antigo), descoberta de candidatos, pesquisa crítica na web e briefings detalhados com capas.

---

## Pré-requisitos e Autenticação

> **Execução fora do projeto:** Os scripts desta skill usam `/home/nkzr4/Agência/projects/album-of-the-day` como raiz fixa para `.env`, `.spotify_token.json`, `data/history.json` e `recommendations/`. Se a conversa atual estiver em outro workspace, tente executar no sandbox padrão primeiro e use `BypassSandbox: true` apenas se o acesso a esse diretório ou à rede do Spotify for bloqueado.

1. Verifique se `.spotify_token.json` existe na raiz do projeto (`/home/nkzr4/Agência/projects/album-of-the-day/.spotify_token.json`).
2. Caso **não exista** (ou se algum script retornar erro de autenticação `401` / credencial ausente):
   - Leia [spotify_setup.md](./references/spotify_setup.md) e oriente o usuário passo a passo sobre como preencher `.env` (a partir de `.env.example`) e executar [auth.py](./scripts/auth.py) via [aotd](./scripts/aotd).
   - Se o usuário pedir para você iniciar o fluxo OAuth, execute `/home/nkzr4/Agência/projects/album-of-the-day/.agents/skills/aotd/scripts/aotd auth --no-browser` (precisará de rede/porta local) e apresente a URL de autorização para ele concluir no navegador.

---

## Fluxo de Execução

### Passo 1 — Coletar Perfil e Candidatos do Spotify
Execute o script [fetch_profile.py](./scripts/fetch_profile.py) via `/home/nkzr4/Agência/projects/album-of-the-day/.agents/skills/aotd/scripts/aotd` (ele acessa a Spotify Web API; tente no sandbox padrão primeiro e use `BypassSandbox: true` apenas se o acesso de rede ou ao projeto for bloqueado):

```bash
/home/nkzr4/Agência/projects/album-of-the-day/.agents/skills/aotd/scripts/aotd fetch
```

O script retorna um JSON contendo:
- `profile_summary.last_7_days`: análise dos **últimos 7 dias ativos** de escuta no Spotify (não necessariamente consecutivos), com `active_days_count`, `dominant_genres_by_plays` (estilos mais reproduzidos com afinidade fundamentada, após filtro de ruídos isolados/avulsos), `filtered_noise_genres_count`, artistas guiados pelos estilos dominantes e contagem de plays (com fallback para `short_term` se `< 10` plays).
- `profile_summary.long_term`: artistas e gêneros recorrentes de médio/longo prazo.
- `profile_summary.frequent_genre_pairs`: combinações frequentes e fundamentadas de gêneros para detectar fusões alinhadas ao perfil.
- `candidates`: até 25 álbuns de estúdio elegíveis e inéditos para o usuário, já filtrados contra biblioteca, histórico recente e `data/history.json`, com `cover_url`, `spotify_url` e `preliminary_scores`.

---

### Passo 2 — Ler a Rubrica e Pesquisar Avaliação Crítica
1. Leia [scoring_rubric.md](./references/scoring_rubric.md).
2. Selecione os **8 a 12 melhores candidatos** da lista gerada pelo Spotify (observando equilíbrio entre contemporâneos recentes, fusões de gêneros e eventuais clássicos ou artistas novos).
3. *(Opcional recomendado)* Complemente a lista com **2 ou 3 álbuns aclamados** descobertos via `search_web` nos mesmos gêneros ou fusões do perfil (especialmente se faltarem clássicos de alta nota ou fusões muito específicas nos candidatos do Spotify) e valide todos de uma só vez no Spotify com [lookup_album.py](./scripts/lookup_album.py) via `--batch`:
   ```bash
   /home/nkzr4/Agência/projects/album-of-the-day/.agents/skills/aotd/scripts/aotd lookup --batch "Artista 1|Álbum 1" "Artista 2|Álbum 2"
   ```
   Descarte qualquer álbum retornado com `"eligible": false` ou `"found": false`.
4. Para os candidatos finalistas (~8 a 12 álbuns), use `search_web` para:
   - Verificar notas reais em **Rate Your Music (RYM)**, **Album of the Year (AOTY)**, **Metacritic**, **Pitchfork** ou **AllMusic**.
   - Coletar contexto confiável para o briefing: sonoridade, produção, temática/conceito, importância na discografia e contexto do artista.
   - **Nunca invente notas ou críticas:** se não encontrar avaliação verificável, aplique o teto de 15/30 pts conforme [scoring_rubric.md](./references/scoring_rubric.md) e indique isso claramente.

---

### Passo 3 — Pontuar e Selecionar (#1 + 2 Alternativas)
1. Aplique a pontuação **0–100** de [scoring_rubric.md](./references/scoring_rubric.md):
   - **Afinidade de Gênero & Fusão (40 pts):** 60% últimos 7 dias ativos (24 pts, guiado por `dominant_genres_by_plays` com afinidade real fundamentada) + 40% histórico antigo (16 pts).
   - **Avaliação Crítica / Comunidade (30 pts):** calibrada pelas fontes pesquisadas.
   - **Contemporaneidade (15 pts):** favorece últimos 5–10 anos, mantendo clássicos aclamados competitivos.
   - **Novidade & Descoberta (15 pts):** bônus para artistas novos; artistas conhecidos apenas se o álbum for inédito.
2. Escolha:
   - **#1 — Álbum do Dia:** maior pontuação total.
   - **2 Sugestões Alternativas:** entre os maiores pontuadores, **obrigatoriamente de artistas diferentes do #1 e entre si**, priorizando **variedade útil** (por exemplo: se o `#1` for um disco contemporâneo recente, traga um clássico aclamado ou uma fusão de gêneros que também alcançou pontuação alta).

---

### Passo 4 — Salvar Histórico e Arquivo Diário
Monte um JSON no formato esperado por [save_recommendation.py](./scripts/save_recommendation.py) e envie via stdin ou arquivo temporário para atualizar `data/history.json` e gerar `recommendations/YYYY-MM-DD.html`:

```bash
/home/nkzr4/Agência/projects/album-of-the-day/.agents/skills/aotd/scripts/aotd save --overwrite <<'EOF'
{
  "profile_snapshot": {
    "top_7d_genres": ["..."],
    "top_long_term_genres": ["..."],
    "frequent_genre_pairs": [["...", "..."]]
  },
  "main_album": {
    "album_id": "...",
    "title": "...",
    "artists": ["..."],
    "genres": ["..."],
    "release_year": 2024,
    "total_tracks": 11,
    "cover_url": "https://...",
    "spotify_url": "https://open.spotify.com/album/...",
    "is_new_artist": true,
    "critical_sources": "RYM 3.85/5 · AOTY 84 · Pitchfork 8.3",
    "scores": {
      "genre_fusion_affinity": 37,
      "genre_fusion_note": "...",
      "critical_acclaim": 28,
      "critical_note": "...",
      "contemporaneity": 15,
      "contemporaneity_note": "...",
      "novelty": 15,
      "novelty_note": "...",
      "total": 95
    },
    "album_briefing": "... (conciso para caber junto com Artista e Outros Álbuns na altura do card principal no desktop; não precisa ter o mesmo tamanho de artist_briefing)",
    "artist_briefing": "... (conciso para caber junto com Álbum e Outros Álbuns na altura do card principal no desktop; não precisa ter o mesmo tamanho de album_briefing)",
    "other_albums": [
      {
        "album_id": "...",
        "title": "...",
        "release_year": 2021,
        "cover_url": "...",
        "spotify_url": "..."
      }
    ]
  },
  "alternatives": [
    {
      "album_id": "...",
      "title": "...",
      "artists": ["..."],
      "genres": ["..."],
      "release_year": 1998,
      "total_tracks": 10,
      "cover_url": "https://...",
      "spotify_url": "https://open.spotify.com/album/...",
      "is_new_artist": true,
      "critical_sources": "RYM 3.92/5 · AOTY 87",
      "scores": { "total": 88 },
      "rationale": "Clássico de alta pontuação... (os dois rationale das alternativas devem ter tamanho e número de linhas equivalentes)",
      "mini_briefing": "..."
    },
    {
      "album_id": "...",
      "title": "...",
      "artists": ["..."],
      "genres": ["..."],
      "release_year": 2022,
      "total_tracks": 12,
      "cover_url": "https://...",
      "spotify_url": "https://open.spotify.com/album/...",
      "is_new_artist": true,
      "critical_sources": "RYM 3.74/5 · Metacritic 81",
      "scores": { "total": 87 },
      "rationale": "Fusão entre X e Y...",
      "mini_briefing": "..."
    }
  ]
}
EOF
```

---

### Passo 5 — Apresentar a Resposta no Chat
Responda ao usuário em português com Markdown rico, dando **destaque visual e editorial ao Álbum do Dia** e mantendo as **2 alternativas lado a lado**:

1. **Seu Momento Musical (Últimos 7 Dias Ativos vs. Histórico):** resumo enxuto mantendo **apenas os estilos/gêneros** (sem listar nomes de bandas ou artistas).
2. **Álbum do Dia (em destaque):**
   - Capa centralizada (`<p align="center"><img src="cover_url" alt="Capa" /></p>`)
   - Título, artista, ano, nº de faixas, gêneros, nota total (`/100`) e link clicável do Spotify
   - Tabela de breakdown da pontuação (`40 / 30 / 15 / 15`)
   - **Sobre o álbum** (sonoridade, produção e contexto, mantendo texto enxuto para que o conjunto lateral respeite a altura do card principal no desktop)
   - **Sobre o artista** (quem é, origem, estilo e relevância; pode ter extensão diferente de Sobre o Álbum desde que os três cards laterais não ultrapassem o card principal)
   - **Outros Álbuns do Artista** (até 3 álbuns do mesmo artista no Spotify exibidos no card lateral abaixo de Sobre o Artista no HTML, sem restrições de elegibilidade da recomendação do dia — exibindo 1 ou 2 apenas se o artista não tiver 3 álbuns disponíveis)
3. **Sugestões Alternativas:**
   - Exibidas **lado a lado em uma tabela Markdown** (seguindo o mesmo layout visual do arquivo `recommendations/YYYY-MM-DD.html`), com capas centralizadas (`<p align="center"><img src="cover_url" alt="Capa" /></p>`), título, artista, ano, pontuação (`/100`), gêneros, link do Spotify, notas críticas, motivo da seleção e mini-briefing.
4. Link clicável para o arquivo gerado (`recommendations/YYYY-MM-DD.html`) e confirmação do registro em `data/history.json`.
