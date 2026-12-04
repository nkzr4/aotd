# Rubrica de Pontuação e Seleção (`aotd`)

Todos os álbuns candidatos elegíveis são avaliados em uma escala de **0 a 100 pontos**, composta por quatro dimensões complementares.

---

## 1. Elegibilidade Obrigatória (Pré-filtro)

Antes de pontuar qualquer candidato, confirme que o lançamento atende a **todos** os critérios:
- É um **álbum de estúdio completo** (`album_type == "album"` e `total_tracks >= 6`).
- **Não** é single, EP, coletânea (*Greatest Hits*, *Best Of*, *Anthology*), gravação ao vivo (*Live at...*, *Unplugged*), trilha sonora genérica, tributo ou karaokê.
- **Não** foi ouvido pelo usuário (ausente de álbuns salvos, faixas curtidas, histórico recente e top tracks) nem recomendado recentemente em `data/history.json`.

---

## 2. Distribuição de Pesos (0–100 pontos)

### A. Afinidade de Gênero & Fusão — **máx. 40 pontos**
Equilibra o momento imediato com a identidade musical de longo prazo, utilizando **os últimos 7 dias ativos** no Spotify (não necessariamente consecutivos — por exemplo, 7 dias distintos em que houve escuta real, mesmo espalhados por meses diferentes):

1. **Estilos dominantes primeiro + filtro de afinidade real:**
   - Primeiro, contabiliza-se o número de reproduções por estilo nos últimos 7 dias ativos para determinar qual(is) estilo(s) foi(ram) realmente mais escutado(s) (`dominant_genres_by_plays`).
   - Estilos com apenas 1 reprodução isolada (ou 2 reproduções com `< 8%` de participação) em um único dia, por um único artista e sem presença em `short_term`, `medium_term` ou `long_term` são filtrados como ruído incidental (ex.: música avulsa enviada por outra pessoa), evitando distorcer a recomendação.
   - Os estilos dominantes fundamentados servem como **diretriz principal** da análise dos últimos 7 dias ativos e da seleção de artistas/candidatos.
2. **Composição da nota (máx. 40 pontos):**
   - **Últimos 7 dias ativos (60% do peso → até 24 pontos):** alinhamento com os estilos dominantes e fundamentados dessa janela (com fallback para `short_term` quando `< 10` plays). Álbuns fora dos estilos dominantes ficam limitados a no máximo 15 pts nessa parcela.
   - **Histórico antigo (40% do peso → até 16 pontos):** alinhamento com os gêneros recorrentes de `medium_term` (0.45) e `long_term` (0.55).

**Faixas de referência:**
- **35–40 pts:** Forte alinhamento com o(s) estilo(s) dominante(s) dos últimos 7 dias ativos + histórico antigo, **ou** uma fusão explícita de 2+ gêneros fundamentados no perfil.
- **26–34 pts:** Claro alinhamento com gêneros principais do usuário (recente dominante ou histórico) e boa ponte estilística.
- **16–25 pts:** Gênero adjacente ou secundário presente no perfil sem ser dominante nos últimos 7 dias ativos.
- **0–6 pts:** Gênero muito distante sem conexão por fusão com o que o usuário já escuta (deve ser evitado).

---

### B. Avaliação Crítica & Comunitária — **máx. 30 pontos**
Avaliada via pesquisa na web em fontes reconhecidas (**Rate Your Music (RYM)**, **Album of the Year (AOTY)**, **Metacritic**, **Pitchfork**, **AllMusic**).

| Fonte / Referência | Excepcional (27–30 pts) | Muito Bem Avaliado (22–26 pts) | Sólido (16–21 pts) | Abaixo / Misto (0–15 pts) |
| :--- | :--- | :--- | :--- | :--- |
| **Rate Your Music (RYM)** | ≥ 3.80 / 5.0 | 3.55 – 3.79 | 3.30 – 3.54 | < 3.30 |
| **Album of the Year (AOTY)** | ≥ 82 / 100 | 75 – 81 | 68 – 74 | < 68 |
| **Metacritic** | ≥ 82 / 100 | 75 – 81 | 68 – 74 | < 68 |
| **Pitchfork** | ≥ 8.2 / 10 (ou *Best New Music*) | 7.6 – 8.1 | 7.0 – 7.5 | < 7.0 |
| **AllMusic** | 4.5 – 5.0 ★ | 4.0 ★ | 3.5 ★ | ≤ 3.0 ★ |

> **Regra de cautela:** Álbuns sem notas verificáveis em fontes críticas/comunitárias devem ficar **limitados a no máximo 15 pontos** nesta dimensão.

---

### C. Contemporaneidade — **máx. 15 pontos**
Favorece lançamentos contemporâneos sem penalizar excessivamente clássicos essenciais:
- **Últimos 10 anos (ex.: últimos 5 anos = 15 pts; 6–10 anos = 13–14 pts):** **13–15 pts**
- **2000 a ~10 anos atrás:** **10–12 pts**
- **Clássicos pré-2000:** **8–10 pts** (mantém clássicos altamente aclamados competitivos quando superam na crítica e na afinidade)

---

### D. Novidade & Descoberta — **máx. 15 pontos**
Prioriza descobrir novos trabalhos e novos artistas:
- **Artista novo para o perfil do usuário** (`is_new_artist: true`): **12–15 pts** (15 pts para descoberta genuína; 12–14 pts se for artista muito mainstream mesmo ausente do histórico).
- **Artista já conhecido, mas álbum de estúdio nunca ouvido** (`is_new_artist: false`): **6–10 pts**.

---

## 3. Seleção Final: #1 + 2 Alternativas

1. **Álbum do Dia (#1):**
   - Maior pontuação total (0–100) entre os candidatos verificados.
   - Em caso de empate técnico (≤ 1 ponto), priorizar melhor avaliação crítica ou maior alinhamento com os estilos dominantes dos últimos 7 dias ativos.
2. **2 Sugestões Alternativas:**
   - Devem ser de **artistas distintos do #1 e distintos entre si**.
   - Escolhidas entre os maiores pontuadores do ranking (tipicamente ≥ 75 pts), priorizando **variedade útil**:
     - Ex.: se o `#1` for um lançamento contemporâneo recente, procure destacar entre as alternativas um **clássico mais antigo** de alta pontuação **ou** uma **fusão de gêneros** interessante que também pontuou alto.
     - Se o `#1` for de um artista novo, uma alternativa pode ser um álbum não ouvido de um artista querido do histórico, ou vice-versa.
