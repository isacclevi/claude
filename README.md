# Dashboard Tainá Psiquiatra

No ar: https://taina-psiquiatra.pages.dev

## O que está aqui

| pasta | o que é |
|---|---|
| `raw/` | respostas cruas do Windsor.ai, versionadas de propósito — é o rastro de auditoria de onde cada número veio |
| `scripts/etl/build_dataset.py` | monta `site/data/dataset.json` a partir de `raw/` |
| `site/` | o site publicado: `index.html`, o bundle em `assets/`, as miniaturas em `creatives/` e o dataset em `data/` |

## O que NÃO está aqui

O código-fonte React (`src/`), o `package.json` do app e a automação de
Windows. O container da sessão de 2026-09-10 foi reciclado antes de o push
passar, e esses arquivos se perderam — existem só na cópia que está na máquina
do Isac. O que foi reconstruído em 2026-10-15 foi a camada de dados: o ETL, a
partir do formato do `dataset.json` que estava publicado, e o `site/`, baixado
do ar.

Consequência prática: dá para atualizar o dado e republicar, mas mudança de
interface exige o `src/` de volta.

## Atualizar

A atualização diária é do Worker (veja **Uma vez por dia**). O script local
continua aqui para trabalho manual — refazer histórico, conferir uma mudança
antes de publicar — e faz o ciclo inteiro em uma linha: coleta, ETL, build do
dataset, deploy e conferência do que ficou no ar.

```bash
node atualizar.js
```

| comando | para quê |
|---|---|
| `node atualizar.js --testar` | valida chave, endpoint e token sem gravar nada |
| `node atualizar.js --sem-deploy` | coleta e reprocessa, não publica |
| `node atualizar.js --sem-coleta` | reaproveita o que já está em `raw/` |

Credenciais: `.windsor_key` e `.cloudflare_token` como arquivos soltos na raiz
(ambos no `.gitignore`), ou `WINDSOR_API_KEY` e `CLOUDFLARE_API_TOKEN` no
ambiente. É o mesmo desenho do B.I. do Depot Meireles: Node puro contra a REST
do Windsor, sem planilha e sem MCP.

O MCP do Meta Ads não participa: perdeu acesso à conta 938787845322238 em
2026-09-10. E o MCP do Windsor saiu do caminho da rotina em 2026-10-15 — ele
exigia Claude Code instalado, logado e um modelo seguindo uma skill, cinco
peças de pé para uma tarefa que são seis requisições HTTP.

## Uma vez por dia

Quem acorda a atualização é o **n8n**, todo dia às 6h (America/Sao_Paulo),
chamando `POST /api/atualizar` no próprio painel. É o mesmo desenho dos outros
43 painéis da casa.

| peça | onde |
|---|---|
| workflow | `Dashboard Tainá Psiquiatra — atualização diária (6h)` (`w9fFdxfFNYX0xv9B`) |
| atualizador | `site/_worker.js`, publicado com o Pages |
| dados | KV `taina-psiquiatra-dados` (`09ad891e...`), binding `DADOS` |
| chave do Windsor | segredo `WINDSOR_KEY` do projeto Pages, produção e preview |

O Worker faz tudo que o par `atualizar.js` + ETL em Python fazia: puxa os
últimos 30 dias do Windsor, troca esses dias no KV, mantém os anteriores
congelados, monta o dataset e serve `data.js`. O painel não mudou uma linha —
`index.html` continua lendo `<script src="data.js">`, e é o Worker que serve
esse arquivo a partir do KV.

| rota | para quê |
|---|---|
| `POST /api/atualizar` | janela de 30 dias, trava de 30 min. É o que o n8n chama |
| `POST /api/atualizar?full=1` | refaz desde 2026-03-12, ignorando a trava |
| `GET /api/status` | último sync: quando, quantas linhas, quais erros |
| `GET /api/dados` | o dataset em JSON |
| `GET /data.js` | o dataset embrulhado para o `<script src>` do painel |

**Travas:** janela vazia onde havia linhas aborta em vez de apagar; coluna nova
refaz a aba desde o início; nos seguidores do Instagram a janela vai até ontem,
e um zero em ontem fica de fora, porque às 6h o dia ainda não fechou.

**A semente.** O KV nasceu vazio, e um sync de 30 dias teria perdido os 240 dias
de histórico — a série do perfil de forma irrecuperável, porque a origem não
devolve `follower_count` retroativo. Então `site/seed/*.json` carrega o que o
pipeline antigo acumulou em `raw/`, e o Worker usa esses arquivos quando não
encontra nada no KV. Depois do primeiro sync eles são só lastro; ficam como
backup de origem.

### O cron do Actions saiu

`.github/workflows/atualizar.yml` tinha um cron diário que **falhou 47 vezes
seguidas**, da primeira à última, por falta dos três secrets do repositório.
Ninguém notou porque o painel continuava no ar com dados velhos. O cron foi
removido em 2026-12-02; o disparo manual ficou, e serve para o que o Worker não
faz: refazer o histórico inteiro com `JANELA_MEDIA=183`.

Com o n8n no lugar, os secrets do repositório **não são mais necessários** para
a atualização diária.

## `select_accounts`, não `accounts`

O filtro de conta da REST do Windsor é **`select_accounts`**. O parâmetro
`accounts`, que este projeto usou até 2026-12-02, é **ignorado em silêncio**: a
resposta vem com o workspace inteiro. Medido na troca, para dois dias de
campanha, 128 linhas de 64 contas viraram 2 linhas de 1 conta.

Era essa a origem de quase todo o sofrimento deste repositório. Cada consulta
varria o workspace, estourava o limite de ~5 minutos de conexão e obrigou a
fatiar intervalos, quebrar fatias no meio e buscar criativos pelo MCP do Meta.
A consulta de criativos nunca completava — gastava 25 minutos para desistir.
Com o parâmetro certo ela volta em menos de um segundo na janela de 30 dias, e
o ciclo inteiro caiu de ~55 minutos para 66 segundos.

O filtro por `account_id` no cliente **ficou**, nos dois atualizadores, como
rede de segurança: se o parâmetro voltar a ser ignorado, a rodada falha com erro
em vez de somar as contas dos outros clientes como se fossem desta. Já custou
caro uma vez — em 2026-10-15, 2.960 seguidores no lugar de 381 e R$ 84.105,49
no lugar de R$ 12,02.

## A janela de 30 dias

A série diária de seguidores do perfil (`follower_count`) existe apenas nos
últimos 30 dias na origem — ela recusa qualquer data anterior. O histórico só
existe porque cada extração é guardada em `raw/ig_followers_*.json`. Ficar mais
de 30 dias sem extrair abre um buraco irrecuperável: foi o que aconteceu com
2026-09-09 a 2026-09-14.
