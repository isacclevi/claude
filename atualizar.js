#!/usr/bin/env node
/**
 * Rotina diária do dashboard da Tainá Psiquiatra.
 *
 * Mesmo desenho do B.I. do Depot Meireles: Node puro contra a REST do
 * Windsor.ai. Sem planilha, sem MCP, sem Claude Code no caminho — a rodada
 * depende de três coisas (Node, chave, rede) em vez de cinco.
 *
 *   coleta (Windsor REST) -> ETL (python) -> deploy (wrangler) -> conferência
 *
 * Uso:
 *   node atualizar.js                ciclo completo
 *   node atualizar.js --testar       só valida credenciais e endpoint, não grava
 *   node atualizar.js --sem-deploy   coleta e reprocessa, não publica
 *   node atualizar.js --sem-coleta   reaproveita o que já está em raw/
 */

import { execSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const RAIZ = dirname(fileURLToPath(import.meta.url))
const RAW = join(RAIZ, 'raw')
const PROJETO_PAGES = 'taina-psiquiatra'
const PRODUCAO = `https://${PROJETO_PAGES}.pages.dev`
const BASE = 'https://connectors.windsor.ai'

const CONTA_ADS = '938787845322238'
const CONTA_IG = '17841404734420441'
const PRIMEIRA_ENTREGA = '2026-03-12'

/** Janela móvel das extrações diárias de mídia.
 *
 *  A REST ignora `accounts` E `filters`: toda chamada devolve o workspace
 *  inteiro (56 contas no facebook, 61 no instagram). Duas consequências —
 *  o payload é sempre do workspace todo, e a falha de UMA conta qualquer
 *  derruba a chamada. Em 2026-10-15 a conta 941654155150494, de outro cliente,
 *  matou a extração de 7 meses com "incomplete time-series data".
 *
 *  Por isso a rodada diária puxa só os últimos dias e grava em arquivo com a
 *  data no nome. O histórico fica nos arquivos das rodadas anteriores: o ETL
 *  une tudo e deduplica por (data, id), com o mais recente vencendo. É o mesmo
 *  princípio do B.I. do Depot, cujo data.js cobre semanas, não meses. */
/*  A janela é curta de propósito: cada chamada à REST faz o servidor agregar o
 *  workspace inteiro, e uma de 14 dias passou de 10 minutos em 2026-10-15.
 *  Cinco dias cobrem a revisão retroativa da Meta (uns 3 dias) com margem, e o
 *  histórico não depende disto — está nos arquivos das rodadas anteriores.
 *  Para recuperar um trecho maior de uma vez: JANELA_DIAS=30 node atualizar.js */
const JANELA_DIAS = Number(process.env.JANELA_DIAS || 5)

/*  Nenhuma requisição pode demorar muito: uma conexão que passa de ~5 minutos
 *  é cortada no meio e o Node só diz "fetch failed". Aconteceu em 2026-10-15 e
 *  de novo em 2026-10-30, sempre no mesmo ponto. Como o servidor agrega o
 *  workspace inteiro a cada chamada, o custo cresce com a janela — então a
 *  janela é cortada em fatias e cada fatia vira uma requisição curta. O
 *  resultado é o mesmo; o que muda é não depender de uma conexão longa. */
const FATIA_DIAS = Number(process.env.FATIA_DIAS || 5)

function fatias(de, ate, tamanho) {
  const out = []
  let ini = de
  while (ini <= ate) {
    const fim = new Date(Date.parse(`${ini}T00:00:00Z`) + (tamanho - 1) * 86400000).toISOString().slice(0, 10)
    out.push({ de: ini, ate: fim > ate ? ate : fim })
    ini = new Date(Date.parse(`${ini}T00:00:00Z`) + tamanho * 86400000).toISOString().slice(0, 10)
  }
  return out
}

const flags = new Set(process.argv.slice(2))
const soTestar = flags.has('--testar')
const semDeploy = flags.has('--sem-deploy')
const semColeta = flags.has('--sem-coleta')

const log = (m) => console.log(`[${new Date().toISOString().slice(0, 19).replace('T', ' ')}] ${m}`)

/** Datas sempre no fuso da conta (-03:00). No GitHub Actions o relógio é UTC,
 *  e deixar o fuso implícito trocaria o dia perto da meia-noite. */
function dia(deslocamento = 0) {
  const t = Date.now() - 3 * 3600_000 + deslocamento * 86_400_000
  return new Date(t).toISOString().slice(0, 10)
}

function credencial(arquivo, variavel) {
  const caminho = join(RAIZ, arquivo)
  if (existsSync(caminho)) {
    // Bloco de Notas e PowerShell gravam BOM; ele iria junto do token.
    const valor = readFileSync(caminho, 'utf8').replace(/^﻿/, '').trim()
    if (valor) return valor
  }
  return process.env[variavel]?.trim() || null
}

// --- coleta ----------------------------------------------------------------
// Uma entrada por arquivo de raw/. `data: false` pede uma linha por entidade em
// vez de uma por dia — é assim que vem a lista de criativos.
/** Maior data já guardada para UMA série — só os arquivos daquele prefixo.
 *
 *  Olhar todas as séries juntas foi um erro que custou uma rodada: em
 *  2026-11-26 a tentativa anterior morreu depois de gravar as campanhas até
 *  26/11 e antes de tocar nos anúncios. O máximo entre os dois arquivos deu
 *  26/11, a janela encolheu para o padrão curto, e a série de anúncios teria
 *  ficado com 27 dias de buraco — invisível, porque o total continuaria
 *  plausível. Cada série responde pela sua própria história. */
function ultimaDataGravada(prefixo) {
  let maior = null
  for (const nome of readdirSync(RAW)) {
    if (!nome.startsWith(prefixo)) continue
    const payload = JSON.parse(readFileSync(join(RAW, nome), 'utf8'))
    const linhas = Object.values(payload).find((v) => Array.isArray(v)) || []
    for (const l of linhas) {
      const d = l.date || l.date_start
      if (d && (!maior || d > maior)) maior = d
    }
  }
  return maior
}

/** A janela normal é curta, mas ela pressupõe que a rodada de ontem
 *  aconteceu. Se esta série ficou dias parada, o início recua até um dia antes
 *  do último que ela já tem, sempre com sobreposição. */
function inicioDaJanela(prefixo) {
  const curta = dia(-JANELA_DIAS)
  const ultima = ultimaDataGravada(prefixo)
  if (!ultima) return PRIMEIRA_ENTREGA
  const anterior = new Date(Date.parse(`${ultima}T00:00:00Z`) - 86400000).toISOString().slice(0, 10)
  const escolhida = anterior < curta ? anterior : curta
  if (escolhida < curta) {
    log(`  ${prefixo}: última data guardada ${ultima} — janela começa em ${escolhida}`)
  }
  return escolhida
}

function extracoes() {
  /*  As publicações antigas já estão nos arquivos das rodadas anteriores, e o
   *  ETL une tudo por permalink. Então a rodada diária só precisa alcançar as
   *  recentes — o que custaria 37 requisições a seis meses custa 3 a 45 dias.
   *  O preço: o engajamento de um post com mais de 45 dias fica no valor da
   *  última rodada que o viu. Para refazer tudo: JANELA_MEDIA=183. */
  const janelaMedia = Number(process.env.JANELA_MEDIA || 45)
  const hoje = dia(0)
  return [
    {
      arquivo: `campaign_daily_${hoje}.json`,
      chave: (r) => `${r.date}|${r.campaign_id}`,
      connector: 'facebook',
      conta: CONTA_ADS,
      de: inicioDaJanela('campaign_daily'),
      ate: hoje,
      fields: ['date', 'account_id', 'campaign', 'campaign_id', 'campaign_objective',
        'campaign_effective_status', 'campaign_daily_budget', 'campaign_start_time',
        'campaign_stop_time', 'spend', 'impressions', 'reach', 'clicks',
        'instagram_profile_follow', 'actions_post_engagement'],
    },
    {
      arquivo: `ad_daily_${hoje}.json`,
      chave: (r) => `${r.date}|${r.ad_id}`,
      connector: 'facebook',
      conta: CONTA_ADS,
      de: inicioDaJanela('ad_daily'),
      ate: hoje,
      fields: ['date', 'account_id', 'ad_id', 'ad_name', 'effective_status', 'campaign',
        'campaign_id', 'adset_name', 'creative_id', 'ad_created_time', 'spend',
        'impressions', 'reach', 'clicks', 'instagram_profile_follow',
        'actions_post_engagement'],
    },
    {
      // Sem 'date' de propósito: uma linha por anúncio. Não acrescente
      // image_url, title nem video_asset_video_id — com eles a resposta
      // despenca para duas linhas.
      arquivo: `creatives_${hoje}.json`,
      criativos: true,
      // Esta é a consulta mais cara de todas: sem `date` nos campos, a origem
      // devolve uma linha por anúncio do workspace com o texto completo de
      // cada um. Ela aceita o recorte de datas do mesmo jeito, então também
      // Não entra na quebra adaptativa: partir por data não reduz o trabalho
      // dela, porque a varredura é do workspace e não do intervalo. Em
      // 2026-11-26 a quebra desceu até um único dia e falhou igual, gastando
      // 25 minutos para desistir. Uma tentativa, e segue.
      connector: 'facebook',
      conta: CONTA_ADS,
      de: inicioDaJanela('ad_daily'),
      ate: hoje,
      fields: ['ad_id', 'account_id', 'creative_id', 'body', 'thumbnail_url',
        'instagram_permalink_url', 'effective_instagram_media__media_type'],
    },
    {
      arquivo: `ig_media_${dia(0)}.json`,
      chave: (r) => r.media_permalink || r.media_id,
      fatia: 15,
      connector: 'instagram',
      conta: CONTA_IG,
      de: dia(-janelaMedia),
      ate: dia(0),
      fields: ['account_id', 'media_id', 'media_permalink', 'media_caption', 'media_type',
        'media_thumbnail_url', 'media_url', 'timestamp', 'media_engagement',
        'media_reach', 'media_views', 'media_like_count', 'media_comments_count',
        'media_saved', 'media_shares'],
    },
    {
      // A origem entrega follower_count só nos últimos 30 dias e recusa datas
      // anteriores. O histórico existe porque cada extração fica guardada.
      arquivo: `ig_followers_${dia(0)}.json`,
      chave: (r) => r.date,
      fatia: 15,
      connector: 'instagram',
      conta: CONTA_IG,
      de: dia(-30),
      ate: dia(-1),
      fields: ['date', 'account_id', 'follower_count', 'reach', 'views',
        'total_interactions', 'likes', 'comments', 'shares', 'saves',
        'accounts_engaged'],
      pos: descartarUltimoDiaZerado,
    },
    {
      arquivo: `ig_profile_${dia(0)}.json`,
      connector: 'instagram',
      conta: CONTA_IG,
      de: dia(0),
      ate: dia(0),
      fields: ['date', 'account_id', 'followers_count', 'follows_count', 'media_count', 'username'],
    },
  ]
}

/** O dia mais recente volta com follower_count 0 enquanto alcance e interações
 *  do mesmo dia vêm cheios: a origem ainda não fechou o número. Gravar o zero
 *  derrubaria o custo por seguidor; a extração seguinte traz o valor final. */
function descartarUltimoDiaZerado(linhas) {
  if (linhas.length < 2) return linhas
  const ultima = linhas[linhas.length - 1]
  if (Number(ultima.follower_count) === 0 && Number(ultima.reach) > 0) {
    log(`  ${ultima.date} descartado: follower_count 0 com alcance ${ultima.reach} (ainda não fechou)`)
    return linhas.slice(0, -1)
  }
  return linhas
}

async function puxar(extracao, tentativas = 3) {
  for (let i = 1; ; i += 1) {
    try {
      return await puxarUmaVez(extracao)
    } catch (erro) {
      // A origem pede retry em texto; vale repetir antes de desistir.
      // 'fetch failed' é o que o Node diz para qualquer erro de rede, e foi
      // exatamente o que derrubou a rodada de 2026-10-15. Tudo que não é erro
      // de dado ou de credencial vale repetir.
      const definitivo = /API key|nenhuma linha da conta|sem account_id|nenhuma lista/i.test(erro.message)
      const transitorio = !definitivo
      if (i >= tentativas || !transitorio) throw erro
      const espera = 15_000 * i
      log(`  ${extracao.connector}: ${erro.message.slice(0, 110)} — nova tentativa em ${espera / 1000}s`)
      await new Promise((r) => setTimeout(r, espera))
    }
  }
}

async function puxarUmaVez({ connector, conta, de, ate, fields }) {
  const url = new URL(`${BASE}/${connector}`)
  url.searchParams.set('api_key', CHAVE)
  // `select_accounts` filtra no servidor; `accounts`, que este script usou até
  // 2026-12-02, é ignorado em silêncio. Era essa a origem de quase todo o
  // sofrimento aqui: cada consulta varria o workspace inteiro, estourava o
  // limite de 5 minutos de conexão e obrigava a fatiar e filtrar no cliente.
  // Medido na troca: campanhas de 2 dias caíram de 128 linhas/64 contas para
  // 2 linhas/1 conta, e a consulta de criativos, que nunca completava, passou
  // a voltar em 46s com os 81 criativos da conta.
  url.searchParams.set('select_accounts', conta)
  url.searchParams.set('date_from', de)
  url.searchParams.set('date_to', ate)
  url.searchParams.set('fields', fields.join(','))

  // Sem timeout explícito o fetch do Node espera para sempre, e a rodada
  // agendada ficaria pendurada até o limite do job.
  const r = await fetch(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(Number(process.env.TIMEOUT_MS || 600_000)),
  })
  const texto = await r.text()
  let corpo
  try {
    corpo = JSON.parse(texto)
  } catch {
    throw new Error(`${connector}: resposta não é JSON (http ${r.status}): ${texto.slice(0, 200)}`)
  }
  if (corpo?.error) throw new Error(`${connector}: ${corpo.error}`)
  if (!r.ok) throw new Error(`${connector}: http ${r.status}`)

  // O envelope já mudou de forma uma vez ({result} -> {status,data,total_rows}).
  // Fica com a primeira chave que dá lista, em vez de depender do nome.
  const linhas = Array.isArray(corpo)
    ? corpo
    : Object.values(corpo).find((v) => Array.isArray(v))
  if (!Array.isArray(linhas)) {
    throw new Error(`${connector}: nenhuma lista na resposta (chaves: ${Object.keys(corpo).join(', ')})`)
  }
  // O filtro abaixo fica mesmo com `select_accounts` funcionando: é a rede de
  // segurança contra o parâmetro voltar a ser ignorado. Quando isso aconteceu,
  // a resposta trazia todas as contas do workspace — 61 no Instagram, 56 no
  // Facebook — e somá-las publicaria o crescimento dos outros clientes como se
  // fosse o da Tainá (em 13/10 a conta dela marcava 381 seguidores; a soma de
  // todas dava 2.960). `account_id` é pedido em toda extração e linha sem ele
  // é erro: deixar passar faria o bug voltar calado.
  const semConta = linhas.filter((l) => !l.account_id).length
  if (semConta) {
    throw new Error(
      `${connector}: ${semConta} linhas sem account_id — não há como separar a ` +
        'conta da Tainá das outras do workspace. Inclua account_id em fields.',
    )
  }
  const minhas = linhas.filter((l) => String(l.account_id) === String(conta))
  if (!minhas.length) {
    throw new Error(`${connector}: nenhuma linha da conta ${conta} em ${linhas.length} recebidas`)
  }
  return minhas
}

/** Só estes prefixos podem ser podados: são retratos de atributos, onde a
 *  extração mais nova substitui a anterior inteira.
 *
 *  O que NÃO entra aqui, e por quê:
 *  - `campaign_daily_*` e `ad_daily_*`: a janela é móvel, então um dia só
 *    existe nos arquivos das rodadas que o alcançaram. Podar apagaria dias.
 *  - `ig_followers_*` e `ig_profile_*`: a origem entrega 30 dias e recusa datas
 *    anteriores. Cada arquivo é a única cópia daquele trecho da série. Foi
 *    assim que 2026-09-09 a 2026-09-14 se perderam para sempre. */
const PODAVEIS = ['creatives', 'ig_media']

function podar(manter = 5) {
  const datado = /^(.*?)_(\d{4}-\d{2}-\d{2})\.json$/
  const grupos = new Map()
  for (const nome of readdirSync(RAW)) {
    const m = nome.match(datado)
    if (!m || !PODAVEIS.includes(m[1])) continue
    if (!grupos.has(m[1])) grupos.set(m[1], [])
    grupos.get(m[1]).push({ nome, data: m[2] })
  }
  for (const [, arquivos] of grupos) {
    if (arquivos.length <= manter) continue
    arquivos.sort((a, b) => b.data.localeCompare(a.data))
    for (const { nome } of arquivos.slice(manter)) {
      rmSync(join(RAW, nome))
      log(`  podado ${nome}`)
    }
  }
}

/** Ids de criativo que já estão em raw/. */
function criativosConhecidos() {
  const ids = new Set()
  for (const nome of readdirSync(RAW)) {
    if (!/^creatives.*\.json$/.test(nome)) continue
    const payload = JSON.parse(readFileSync(join(RAW, nome), 'utf8'))
    const linhas = Object.values(payload).find((v) => Array.isArray(v)) || []
    // Windsor identifica o criativo em "creative_id"; o Meta, em "id".
    for (const l of linhas) {
      const id = l.creative_id || l.id
      if (id) ids.add(String(id))
    }
  }
  return ids
}

/** Ids de criativo que aparecem nas séries diárias. */
function criativosNaSerie() {
  const ids = new Set()
  for (const nome of readdirSync(RAW)) {
    if (!/^ad_daily.*\.json$/.test(nome)) continue
    const payload = JSON.parse(readFileSync(join(RAW, nome), 'utf8'))
    const linhas = Object.values(payload).find((v) => Array.isArray(v)) || []
    for (const l of linhas) if (l.creative_id) ids.add(String(l.creative_id))
  }
  return ids
}

async function coletar() {
  mkdirSync(RAW, { recursive: true })
  for (const extracao of extracoes()) {
    // A consulta de criativos não leva `date`, então a origem agrega uma linha
    // por anúncio com o texto completo de cada um: é a mais lenta das seis,
    // cerca de 46s. E ela quase nunca muda, então só vale pagar esse custo
    // quando aparece criativo que ainda não temos. CRIATIVOS=1 força, para
    // reconferir texto e miniatura de todos sem esperar um anúncio novo.
    if (extracao.criativos) {
      const forcado = process.env.CRIATIVOS === '1'
      const novos = [...criativosNaSerie()].filter((id) => !criativosConhecidos().has(id))
      if (forcado) log('  criativos: CRIATIVOS=1, extração forçada')
      if (!novos.length && !forcado) {
        log('  criativos: nada novo, extração dispensada')
        continue
      }
      log(`  criativos: ${novos.length} novo(s) — ${novos.slice(0, 4).join(', ')}`)
    }

    // A consulta de criativos é a única que o fatiamento não resolve: sem
    // `date` nos campos a origem varre o workspace inteiro de qualquer jeito.
    // Quando ela falha, o anúncio novo fica sem texto, miniatura e link até a
    // próxima rodada — e isso é muito melhor que derrubar a atualização
    // inteira, que é o que acontecia. Os números não dependem dela.
    if (extracao.criativos) {
      try {
        await coletarUma(extracao)
      } catch (erro) {
        log(`  criativos: FALHOU (${erro.message}). Seguindo sem eles — os ` +
            'anúncios novos ficam sem texto e miniatura até a próxima rodada.')
      }
      continue
    }
    await coletarUma(extracao)
  }
  podar()
}

/** A velocidade da origem varia muito de um dia para o outro: as mesmas
 *  consultas que saíram em segundos em 2026-10-30 levaram 5 minutos em
 *  2026-11-26, batendo no corte de conexão. Fatia fixa não cobre essa
 *  variação — ou é lenta todo dia, ou quebra no dia ruim. Então: tenta o
 *  intervalo; se cair por tempo, parte no meio e tenta as metades. Cada
 *  tentativa pede menos, até passar. */
async function puxarComQuebra(extracao, de, ate, profundidade = 0) {
  try {
    const parte = await puxar({ ...extracao, de, ate }, profundidade ? 1 : 2)
    log(`    ${de}..${ate}: ${parte.length} linhas`)
    return parte
  } catch (erro) {
    const umDia = de === ate
    const definitivo = /API key|nenhuma linha da conta|sem account_id|nenhuma lista/i.test(erro.message)
    if (umDia || definitivo || profundidade > 4) throw erro
    const meio = new Date(
      (Date.parse(`${de}T00:00:00Z`) + Date.parse(`${ate}T00:00:00Z`)) / 2,
    ).toISOString().slice(0, 10)
    const seguinte = new Date(Date.parse(`${meio}T00:00:00Z`) + 86400000).toISOString().slice(0, 10)
    log(`    ${de}..${ate} não passou (${erro.message.slice(0, 40)}) — partindo em ${de}..${meio} e ${seguinte}..${ate}`)
    const esquerda = await puxarComQuebra(extracao, de, meio, profundidade + 1)
    if (seguinte > ate) return esquerda
    const direita = await puxarComQuebra(extracao, seguinte, ate, profundidade + 1)
    return [...esquerda, ...direita]
  }
}

/** O que já está gravado no arquivo de destino, para a coleta somar em vez de
 *  substituir. Sem isto, uma rodada de janela curta no mesmo dia em que outra
 *  já gravou uma janela longa apaga o trecho antigo: em 2026-11-26 as 59 linhas
 *  de campanha e as 174 de anúncio que cobriam 29/10..26/11 viraram 12 e 36,
 *  abrindo um buraco de três semanas que o total ainda disfarçava. */
function jaGravadas(arquivo) {
  const caminho = join(RAW, arquivo)
  if (!existsSync(caminho)) return []
  try {
    const corpo = JSON.parse(readFileSync(caminho, 'utf8'))
    return Object.values(corpo).find((v) => Array.isArray(v)) || []
  } catch {
    return []
  }
}

async function coletarUma(extracao) {
  {
    let linhas
    if (extracao.chave) {
      // Fatiado: várias requisições curtas no lugar de uma longa, unidas aqui.
      const pedacos = fatias(extracao.de, extracao.ate, extracao.fatia || FATIA_DIAS)
      const vistos = new Map()
      // O que já está no arquivo entra primeiro: a linha nova da mesma chave
      // sobrepõe (número mais fresco), e o que a janela não alcança sobrevive.
      for (const r of jaGravadas(extracao.arquivo)) vistos.set(extracao.chave(r), r)
      const antes = vistos.size
      for (const pedaco of pedacos) {
        const parte = await puxarComQuebra(extracao, pedaco.de, pedaco.ate)
        for (const r of parte) vistos.set(extracao.chave(r), r)
      }
      if (antes) log(`    ${antes} linha(s) já no arquivo preservada(s)`)
      linhas = [...vistos.values()]
    } else {
      linhas = await puxar(extracao)
    }
    if (extracao.pos) linhas = extracao.pos(linhas)
    if (!linhas.length) throw new Error(`${extracao.arquivo}: origem devolveu zero linhas`)
    writeFileSync(
      join(RAW, extracao.arquivo),
      JSON.stringify({ status: 'done', data: linhas, total_rows: linhas.length }),
    )
    log(`  ${extracao.arquivo}: ${linhas.length} linhas`)
  }
}

// --- etapas locais ---------------------------------------------------------
/** Sempre com a string de comando inteira: no Windows `npx` é npx.cmd, e o Node
 *  se recusa a executá-lo sem passar pelo shell. */
function rodar(comando, opcoes = {}) {
  return execSync(comando, { cwd: RAIZ, stdio: ['pipe', 'inherit', 'inherit'], ...opcoes })
}

function publicar() {
  const token = credencial('.cloudflare_token', 'CLOUDFLARE_API_TOKEN')
  if (!token) throw new Error('grave o token em .cloudflare_token ou defina CLOUDFLARE_API_TOKEN')
  const conta = credencial('.cloudflare_account', 'CLOUDFLARE_ACCOUNT_ID')
  const env = { ...process.env, CLOUDFLARE_API_TOKEN: token }
  if (conta) env.CLOUDFLARE_ACCOUNT_ID = conta
  rodar(
    `npx --yes wrangler@4 pages deploy . --project-name=${PROJETO_PAGES} --branch=main --commit-dirty=true`,
    { cwd: join(RAIZ, 'site'), env },
  )
}

/** Deploy que passa não prova que o ar mudou: o cache pode continuar servindo a
 *  versão anterior. A conferência é sobre o dado publicado. */
async function conferir(esperado) {
  for (let tentativa = 1; tentativa <= 4; tentativa += 1) {
    const d = await fetch(`${PRODUCAO}/data/dataset.json?cb=${Date.now()}`).then((r) => r.json())
    if (d.meta.range.end === esperado) {
      log(`no ar: ${d.meta.range.start} a ${d.meta.range.end} | ${d.ads.length} anúncios | extraído ${d.meta.extractedAt}`)
      return
    }
    log(`  ainda servindo ${d.meta.range.end}, esperando ${esperado} (tentativa ${tentativa})`)
    await new Promise((r) => setTimeout(r, 10_000))
  }
  throw new Error(`a produção não passou a servir ${esperado}`)
}

// --- principal -------------------------------------------------------------
const CHAVE = credencial('.windsor_key', 'WINDSOR_API_KEY')

async function principal() {
  if (!CHAVE) {
    throw new Error(
      'chave do Windsor ausente: grave em .windsor_key (está no .gitignore) ' +
        'ou defina WINDSOR_API_KEY',
    )
  }

  if (soTestar) {
    log('teste de credenciais e endpoint — nada é gravado')
    const amostra = await puxar({
      connector: 'facebook', conta: CONTA_ADS, de: dia(-2), ate: dia(0),
      fields: ['date', 'account_id', 'spend', 'impressions'],
    })
    log(`  windsor ok: ${amostra.length} linhas, exemplo ${JSON.stringify(amostra[0] ?? null)}`)
    const ig = await puxar({
      connector: 'instagram', conta: CONTA_IG, de: dia(-2), ate: dia(-1),
      fields: ['date', 'account_id', 'follower_count'],
    })
    log(`  instagram ok: ${ig.length} linhas, exemplo ${JSON.stringify(ig[0] ?? null)}`)
    log(credencial('.cloudflare_token', 'CLOUDFLARE_API_TOKEN') ? '  cloudflare: token presente' : '  cloudflare: TOKEN AUSENTE')
    return
  }

  log(`início — ${RAIZ}`)
  if (semColeta) log('coleta pulada (--sem-coleta)')
  else {
    log('coleta (Windsor REST)')
    await coletar()
  }

  log('ETL')
  rodar('python3 scripts/etl/build_dataset.py')

  const dataset = JSON.parse(readFileSync(join(RAIZ, 'site', 'data', 'dataset.json'), 'utf8'))
  const fim = dataset.meta.range.end

  if (semDeploy) {
    log(`deploy pulado (--sem-deploy). dataset até ${fim}`)
    return
  }

  log('deploy')
  publicar()
  await conferir(fim)
  log(`fim — ${PRODUCAO}`)
}

principal().catch((erro) => {
  console.error(`FALHOU: ${erro.message}`)
  process.exit(1)
})
