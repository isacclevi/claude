/* Atualização do painel no padrão da ORD: janela de 30 dias com congelamento,
 * dados no KV, agendamento pelo n8n às 6h. Substitui o par atualizar.js + ETL
 * em Python, que só rodava quando alguém estava na frente do computador.
 *
 * O B.I. não muda: index.html continua lendo `data.js` por <script src>, e é
 * este Worker que serve esse arquivo a partir do KV, no mesmo formato que o
 * ETL gerava (`window.TAINA_DATA = {...}`). Sem fetch no front, sem CORS, sem
 * estado de carregamento.
 *
 * Rotas:
 *   POST /api/atualizar  — janela de 30 dias, trava de 30 min. É o que o n8n chama.
 *   GET  /api/status     — último sync: quando, quantas linhas, quais erros.
 *   GET  /api/dados      — o dataset em JSON puro.
 *   GET  /data.js        — o dataset embrulhado para o <script src> do painel.
 *   GET  /creatives/<id>.jpg — miniatura do KV, caindo para o arquivo estático.
 *   resto                — arquivos do deploy (env.ASSETS).
 *
 * Bindings: DADOS (KV), WINDSOR_KEY (segredo).
 */

const BASE = 'https://connectors.windsor.ai'
const JANELA_DIAS = 30
const TRAVA_MIN = 30
const PRIMEIRA_ENTREGA = '2026-03-12'
const FUSO = -3 // Fortaleza e São Paulo, sem horário de verão

const CONFIG = {
  client: 'Tainá Psiquiatra',
  account: {
    id: '938787845322238',
    name: 'Tainá Josino',
    business: 'Taina Josino',
    currency: 'BRL',
    instagram: {
      id: '17841404734420441',
      username: 'psiquiatra.tainajosino',
      name: 'Dra Tainá Josino | Psiquiatra',
    },
    avatar: 'taina.jpg',
  },
  source: 'Meta Ads e Instagram (Windsor.ai)',
}

const NOTES = {
  followers:
    'Novos seguidores do perfil no Instagram, conforme o Meta Business. Inclui crescimento orgânico e pago.',
  adFollowers:
    'Seguidores atribuídos diretamente aos anúncios (instagram_profile_follow_v2, Meta Ads).',
  followersCoverage:
    'A origem entrega a série de seguidores do perfil apenas nos últimos 30 dias; dias fora dessa janela ficam sem dado.',
  reach: 'Soma do alcance diário. Pessoas alcançadas em dias diferentes podem se repetir.',
  postEngagement:
    'Engajamento da publicação: curtidas, comentários, salvamentos e compartilhamentos do post no Instagram — não do anúncio.',
}

// O Windsor nomeia os campos de um jeito e o Meta de outro. Os nomes internos
// são os do Meta, por serem os primeiros que existiram aqui.
const RENOMEIO = {
  date: 'date_start',
  ad_name: 'name',
  campaign: 'campaign_name',
  ad_created_time: 'created_time',
  campaign_objective: 'objective',
  campaign_start_time: 'start_time',
  campaign_stop_time: 'stop_time',
  instagram_profile_follow: 'instagram_profile_follow_v2',
  actions_post_engagement: 'post_engagement',
}

// --- datas -----------------------------------------------------------------

function hojeLocal() {
  const agora = new Date(Date.now() + FUSO * 3600000)
  return agora.toISOString().slice(0, 10)
}

function maisDias(iso, n) {
  return new Date(Date.parse(`${iso}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10)
}

function agoraLocalISO() {
  const d = new Date(Date.now() + FUSO * 3600000).toISOString().slice(0, 19)
  const sinal = FUSO <= 0 ? '-' : '+'
  const hh = String(Math.abs(FUSO)).padStart(2, '0')
  return `${d}${sinal}${hh}:00`
}

const dia = (v) => (v || '').slice(0, 10) || null

// --- Windsor ---------------------------------------------------------------

/** `select_accounts` filtra no servidor. `accounts`, que este projeto usou até
 *  2026-12-02, é ignorado em silêncio e a resposta vem com o workspace inteiro:
 *  64 contas onde se espera 1. Por isso o filtro por account_id abaixo fica,
 *  como rede de segurança — somar as contas dos outros clientes publicaria o
 *  crescimento deles como se fosse o desta conta. */
async function puxar(env, { connector, conta, de, ate, fields }) {
  const url = new URL(`${BASE}/${connector}`)
  url.searchParams.set('api_key', env.WINDSOR_KEY)
  url.searchParams.set('select_accounts', conta)
  url.searchParams.set('date_from', de)
  url.searchParams.set('date_to', ate)
  url.searchParams.set('fields', fields.join(','))

  const r = await fetch(url, { headers: { accept: 'application/json' } })
  const texto = await r.text()
  let corpo
  try {
    corpo = JSON.parse(texto)
  } catch {
    throw new Error(`${connector}: resposta não é JSON (http ${r.status}): ${texto.slice(0, 160)}`)
  }
  if (corpo?.error) throw new Error(`${connector}: ${corpo.error}`)
  if (!r.ok) throw new Error(`${connector}: http ${r.status}`)

  // O envelope já mudou de forma uma vez ({result} -> {status,data,total_rows}).
  const linhas = Array.isArray(corpo) ? corpo : Object.values(corpo).find((v) => Array.isArray(v))
  if (!Array.isArray(linhas)) {
    throw new Error(`${connector}: nenhuma lista na resposta (chaves: ${Object.keys(corpo).join(', ')})`)
  }
  const semConta = linhas.filter((l) => !l.account_id).length
  if (semConta) throw new Error(`${connector}: ${semConta} linhas sem account_id`)
  const minhas = linhas.filter((l) => String(l.account_id) === String(conta))
  if (!minhas.length) {
    throw new Error(`${connector}: nenhuma linha da conta ${conta} entre ${linhas.length} devolvidas`)
  }
  return minhas
}

// --- extrações -------------------------------------------------------------

function extracoes(hoje, inicio) {
  return [
    {
      nome: 'campaign_daily',
      chave: (r) => `${r.date}|${r.campaign_id}`,
      dataDe: (r) => r.date,
      connector: 'facebook',
      conta: CONFIG.account.id,
      de: inicio,
      ate: hoje,
      fields: ['date', 'account_id', 'campaign_id', 'campaign', 'campaign_objective',
        'campaign_effective_status', 'campaign_daily_budget', 'campaign_start_time',
        'campaign_stop_time', 'spend', 'impressions', 'reach', 'clicks',
        'instagram_profile_follow', 'actions_post_engagement'],
    },
    {
      nome: 'ad_daily',
      chave: (r) => `${r.date}|${r.ad_id}`,
      dataDe: (r) => r.date,
      connector: 'facebook',
      conta: CONFIG.account.id,
      de: inicio,
      ate: hoje,
      fields: ['date', 'account_id', 'ad_id', 'ad_name', 'effective_status', 'campaign',
        'campaign_id', 'adset_name', 'creative_id', 'ad_created_time', 'spend',
        'impressions', 'reach', 'clicks', 'instagram_profile_follow',
        'actions_post_engagement'],
    },
    {
      // Sem `date` de propósito: uma linha por anúncio. Não acrescente image_url,
      // title nem video_asset_video_id — com eles a resposta despenca para duas
      // linhas. Junta por creative_id, acumulando campo preenchido.
      nome: 'creatives',
      chave: (r) => r.creative_id || r.id,
      acumula: true,
      connector: 'facebook',
      conta: CONFIG.account.id,
      de: inicio,
      ate: hoje,
      fields: ['ad_id', 'account_id', 'creative_id', 'body', 'thumbnail_url',
        'instagram_permalink_url', 'effective_instagram_media__media_type'],
    },
    {
      nome: 'ig_media',
      chave: (r) => r.media_permalink || r.media_id,
      connector: 'instagram',
      conta: CONFIG.account.instagram.id,
      de: maisDias(hoje, -45),
      ate: hoje,
      fields: ['account_id', 'media_id', 'media_permalink', 'media_caption', 'media_type',
        'media_thumbnail_url', 'media_url', 'timestamp', 'media_engagement',
        'media_reach', 'media_views', 'media_like_count', 'media_comments_count',
        'media_saved', 'media_shares'],
    },
    {
      // A origem entrega follower_count só nos últimos 30 dias e recusa datas
      // anteriores. O histórico existe porque cada sync guarda o que veio.
      nome: 'ig_followers',
      chave: (r) => r.date,
      dataDe: (r) => r.date,
      connector: 'instagram',
      conta: CONFIG.account.instagram.id,
      de: maisDias(hoje, -JANELA_DIAS),
      ate: maisDias(hoje, -1),
      fields: ['date', 'account_id', 'follower_count', 'reach', 'views',
        'total_interactions', 'likes', 'comments', 'shares', 'saves',
        'accounts_engaged'],
      pos: descartarUltimoDiaZerado,
    },
    {
      nome: 'ig_profile',
      chave: (r) => r.date,
      connector: 'instagram',
      conta: CONFIG.account.instagram.id,
      de: hoje,
      ate: hoje,
      fields: ['date', 'account_id', 'username', 'followers_count', 'follows_count',
        'media_count'],
    },
  ]
}

/** Às 6h o Instagram ainda devolve 0 seguidores novos para ontem, com alcance
 *  já preenchido. Gravar esse zero criaria um vale falso na série. */
function descartarUltimoDiaZerado(linhas) {
  if (!linhas.length) return linhas
  const ultima = linhas.map((r) => r.date).filter(Boolean).sort().at(-1)
  return linhas.filter((r) => {
    if (r.date !== ultima) return true
    const seguidores = Number(r.follower_count || 0)
    const alcance = Number(r.reach || 0)
    return !(seguidores === 0 && alcance > 0)
  })
}

// --- congelamento ----------------------------------------------------------

/** Troca as linhas da janela pelas que vieram agora; as anteriores ficam como
 *  estavam. Janela vazia com dados antigos nela é falha da origem, não "sem
 *  veiculação": aborta em vez de apagar. */
function mesclar(nome, antigas, novas, extracao, cutoff) {
  if (!antigas?.length) return novas

  if (!extracao.dataDe) {
    // Sem data: junta por chave. `acumula` preenche campo vazio com o que já
    // havia, porque o Windsor às vezes devolve um campo em branco numa rodada e
    // preenchido na seguinte.
    const porChave = new Map(antigas.map((r) => [extracao.chave(r), r]))
    for (const r of novas) {
      const k = extracao.chave(r)
      if (!k) continue
      if (extracao.acumula && porChave.has(k)) {
        const juntas = { ...porChave.get(k) }
        for (const [campo, valor] of Object.entries(r)) {
          if (valor !== null && valor !== '' && valor !== undefined) juntas[campo] = valor
        }
        porChave.set(k, juntas)
      } else {
        porChave.set(k, r)
      }
    }
    return [...porChave.values()]
  }

  const foraDaJanela = antigas.filter((r) => (extracao.dataDe(r) || '') < cutoff)
  const dentroAntes = antigas.length - foraDaJanela.length
  if (!novas.length && dentroAntes > 0) {
    throw new Error(`${nome}: origem devolveu a janela vazia, mas havia ${dentroAntes} linhas nela`)
  }
  const porChave = new Map(foraDaJanela.map((r) => [extracao.chave(r), r]))
  for (const r of novas) porChave.set(extracao.chave(r), r)
  return [...porChave.values()]
}

/** O que já havia para esta fonte. Na primeira vez o KV está vazio e o
 *  histórico vem de `seed/<nome>.json`, gravado no deploy a partir dos 240 dias
 *  que o pipeline antigo acumulou em raw/. Semear não é conveniência: a origem
 *  entrega `follower_count` só nos últimos 30 dias e recusa datas anteriores,
 *  então sem a semente os 114 dias da série do perfil se perderiam para sempre,
 *  como já aconteceu com 09/09 a 14/09. */
async function antigas(env, nome, origem) {
  const noKV = await env.DADOS.get(`raw:${nome}`)
  if (noKV) return JSON.parse(noKV)
  try {
    const r = await env.ASSETS.fetch(new Request(`${origem}/seed/${nome}.json`))
    if (r.ok) {
      const dados = await r.json()
      if (Array.isArray(dados) && dados.length) return dados
    }
  } catch {
    /* sem semente: começa do zero */
  }
  return null
}

async function sincronizarUma(env, extracao, cutoff, origem) {
  const vindoDoKV = (await env.DADOS.get(`raw:${extracao.nome}`)) !== null
  let novas = await puxar(env, extracao)
  if (extracao.pos) novas = extracao.pos(novas)
  const anteriores = await antigas(env, extracao.nome, origem)
  const juntas = mesclar(extracao.nome, anteriores, novas, extracao, cutoff)
  await env.DADOS.put(`raw:${extracao.nome}`, JSON.stringify(juntas))
  const r = { novas: novas.length, total: juntas.length }
  if (!vindoDoKV) r.origem = anteriores ? 'semente do deploy' : 'vazio'
  return r
}

// --- ETL (porte de scripts/etl/build_dataset.py) ---------------------------

function normalizar(row) {
  if (!('date' in row) || 'date_start' in row) return row
  if (!(row.ad_id || row.campaign_id)) return row
  const out = { ...row }
  for (const [de, para] of Object.entries(RENOMEIO)) {
    if (de in out) {
      out[para] = out[de]
      delete out[de]
    }
  }
  if (out.ad_id) {
    out.id = out.ad_id
  } else {
    out.id = out.campaign_id
    out.name = out.campaign_name
    if ('campaign_effective_status' in out) {
      out.effective_status = out.campaign_effective_status
      delete out.campaign_effective_status
    }
  }
  if (out.campaign_daily_budget !== null && out.campaign_daily_budget !== undefined &&
      out.campaign_daily_budget !== '') {
    // O Windsor devolve orçamento em centavos.
    out.daily_budget = Number(out.campaign_daily_budget) / 100
    delete out.campaign_daily_budget
  }
  return out
}

/** 'R$1.234,56 BRL' -> 1234.56, e 1234.56 -> 1234.56. O Windsor manda número;
 *  sem o atalho, 20.17 viraria 2017, porque a limpeza de separador de milhar
 *  apaga o ponto decimal. */
function dinheiro(valor) {
  if (valor === null || valor === undefined || valor === '') return 0
  if (typeof valor === 'number') return Math.round(valor * 100) / 100
  let t = String(valor).replace(/ /g, ' ').replace('R$', '').replace('BRL', '').trim()
  t = t.replace(/\./g, '').replace(',', '.')
  const n = Number(t)
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0
}

function inteiro(valor) {
  if (valor === null || valor === undefined || valor === '') return 0
  const n = Number(String(valor).replace(',', '.'))
  return Number.isFinite(n) ? Math.trunc(n) : 0
}

function metricas(r) {
  return {
    spend: dinheiro(r.amount_spent ?? r.spend),
    impressions: inteiro(r.impressions),
    reach: inteiro(r.reach),
    clicks: inteiro(r.clicks),
    follows: inteiro(r.instagram_profile_follow_v2),
    engagement: inteiro(r.post_engagement),
  }
}

/** Sem acento, sem caixa, sem espaço duplo — para comparar legenda. */
function semAcento(texto) {
  if (!texto) return ''
  return String(texto)
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

/** Último vence: extração mais recente corrige a anterior. */
function dedup(linhas, chave) {
  const m = new Map()
  for (const r of linhas) m.set(chave(r), r)
  return [...m.values()]
}

function serie(linhas, campoId) {
  const s = linhas
    .filter((r) => r.date_start && r.id)
    .map((r) => ({ date: r.date_start, [campoId]: r.id, ...metricas(r) }))
  const u = dedup(s, (r) => `${r.date}|${r[campoId]}`)
  u.sort((a, b) => (a.date === b.date ? String(a[campoId]).localeCompare(String(b[campoId])) : a.date < b.date ? -1 : 1))
  return u
}

/** Atributos de cada entidade, tomando a linha mais recente em que apareceu. */
function ultimaPorId(linhas) {
  const out = new Map()
  const ordenadas = [...linhas].sort((a, b) => String(a.date_start || '').localeCompare(String(b.date_start || '')))
  for (const r of ordenadas) if (r.id) out.set(r.id, r)
  return out
}

function formato(criativo) {
  const tipo = criativo.object_type || criativo.effective_instagram_media__media_type
  if (tipo === 'VIDEO') return 'Vídeo'
  return tipo ? 'Imagem' : '—'
}

/** Imagem do criativo: prefere a mídia do Instagram (alta resolução). Sem
 *  publicação vinculada resta a miniatura do anúncio, marcada como "low" para
 *  o cartão não esticar imagem pixelada. Os bytes vão para o KV; as 81 que já
 *  estavam no deploy continuam servidas do arquivo estático. */
async function miniatura(env, criativoId, criativo, post, origem) {
  if (!criativoId) return [null, null]
  const caminho = `/creatives/${criativoId}.jpg`
  // Já existe: no deploy (as 81 que o pipeline antigo baixou) ou no KV (as que
  // este Worker baixou). O marcador `estatica:` evita repetir a consulta ao
  // deploy em todo sync, que custaria 81 subrequisições por rodada.
  if ((await env.DADOS.get(`estatica:${criativoId}`)) === '1') {
    return [caminho, post ? 'high' : 'low']
  }
  if ((await env.DADOS.get(`thumb:${criativoId}`)) !== null) {
    return [caminho, post ? 'high' : 'low']
  }
  try {
    const r = await env.ASSETS.fetch(new Request(`${origem}${caminho}`))
    if (r.ok && Number(r.headers.get('content-length') || 1) > 0) {
      await env.DADOS.put(`estatica:${criativoId}`, '1')
      return [caminho, post ? 'high' : 'low']
    }
  } catch {
    /* não está no deploy: baixa abaixo */
  }
  const candidatos = [
    [post?.media_thumbnail_url, 'high'],
    [post && post.media_type !== 'VIDEO' ? post.media_url : null, 'high'],
    [criativo.thumbnail_url, 'low'],
    [criativo.image_url, 'low'],
  ]
  for (const [url, qualidade] of candidatos) {
    if (!url) continue
    try {
      const r = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0' } })
      if (!r.ok) continue
      const bytes = await r.arrayBuffer()
      if (bytes.byteLength < 512) continue
      await env.DADOS.put(`thumb:${criativoId}`, bytes)
      return [caminho, qualidade]
    } catch {
      /* tenta o próximo candidato */
    }
  }
  return [null, null]
}

async function montarDataset(env, origem) {
  const ler = async (nome) => {
    const bruto = JSON.parse((await env.DADOS.get(`raw:${nome}`)) || '[]')
    return bruto.map(normalizar)
  }

  const linhasCampanha = await ler('campaign_daily')
  const linhasAnuncio = await ler('ad_daily')
  const serieCampanha = serie(linhasCampanha, 'campaignId')
  const serieAnuncio = serie(linhasAnuncio, 'adId')

  const linhasPerfil = await ler('ig_followers')
  const ouNulo = (v) => (v === null || v === undefined ? null : inteiro(v))
  let seriePerfil = dedup(
    linhasPerfil
      .filter((r) => r.date)
      .map((r) => ({
        date: r.date,
        follows: inteiro(r.follower_count),
        reach: inteiro(r.reach),
        views: inteiro(r.views),
        interactions: inteiro(r.total_interactions),
        // Só existem nas extrações a partir de 2026-10-15. Dia sem o dado fica
        // null, e a interface mostra "—" em vez de fingir zero.
        likes: ouNulo(r.likes),
        comments: ouNulo(r.comments),
        shares: ouNulo(r.shares),
        saves: ouNulo(r.saves),
        engaged: ouNulo(r.accounts_engaged),
      })),
    (r) => r.date,
  )
  seriePerfil.sort((a, b) => (a.date < b.date ? -1 : 1))

  const snapshots = (await ler('ig_profile')).sort((a, b) =>
    String(a.date || '').localeCompare(String(b.date || '')))
  const perfilAtual = snapshots.at(-1) || {}

  // conta = soma das campanhas no dia (mesma fonte, um nível acima)
  const porData = new Map()
  for (const r of serieCampanha) {
    const acc = porData.get(r.date) || {
      date: r.date, spend: 0, impressions: 0, reach: 0, clicks: 0, follows: 0, engagement: 0,
    }
    for (const c of ['spend', 'impressions', 'reach', 'clicks', 'follows', 'engagement']) acc[c] += r[c]
    porData.set(r.date, acc)
  }
  const serieConta = [...porData.values()]
    .sort((a, b) => (a.date < b.date ? -1 : 1))
    .map((v) => ({ ...v, spend: Math.round(v.spend * 100) / 100 }))

  const campanhas = [...ultimaPorId(linhasCampanha).entries()].map(([cid, r]) => ({
    id: cid,
    name: r.name || `Campanha ${cid}`,
    objective: r.objective || '—',
    status: r.effective_status || 'COMPLETED',
    dailyBudget: r.daily_budget ? dinheiro(r.daily_budget) : null,
    startTime: dia(r.start_time),
    stopTime: dia(r.stop_time),
  }))

  // Meta identifica o criativo em "id"; Windsor, em "creative_id".
  const criativos = new Map()
  for (const c of JSON.parse((await env.DADOS.get('raw:creatives')) || '[]')) {
    const cid = c.id || c.creative_id
    if (!cid) continue
    const atual = criativos.get(cid) || {}
    for (const [k, v] of Object.entries(c)) {
      if (v !== null && v !== '' && v !== undefined) atual[k] = v
    }
    criativos.set(cid, atual)
  }

  const legendas = JSON.parse((await env.DADOS.get('raw:ig_media')) || '[]')
    .filter((m) => m.media_caption)
    .map((m) => [semAcento(m.media_caption), m])

  /** Vínculo só quando os 80 primeiros caracteres da legenda batem exatamente e
   *  apontam para uma única publicação. O `instagram_permalink_url` do anúncio
   *  seria o vínculo ideal, mas os códigos que ele devolve não batem com
   *  publicação nenhuma do perfil: interseção zero em 69 anúncios contra 142
   *  publicações, reconferido em 2026-12-02 já com a conta filtrada no
   *  servidor. Apontam para outro lugar, então o vínculo sai da legenda. */
  const casarPost = (corpo) => {
    const texto = semAcento(corpo)
    if (texto.length < 80) return null
    const chave = texto.slice(0, 80)
    const achados = new Map()
    for (const [legenda, m] of legendas) {
      if (legenda.startsWith(chave)) achados.set(m.media_permalink, m)
    }
    return achados.size === 1 ? [...achados.values()][0] : null
  }

  const anuncios = []
  for (const [adId, r] of ultimaPorId(linhasAnuncio).entries()) {
    const criativoId = r.creative_id || ''
    const criativo = criativos.get(criativoId) || {}
    const post = casarPost(criativo.body)
    const [thumb, qualidade] = await miniatura(env, criativoId, criativo, post, origem)
    // Métricas da publicação orgânica, não do anúncio: é por elas que os
    // criativos são ranqueados.
    const metricasPost = post
      ? {
          engagement: inteiro(post.media_engagement),
          reach: inteiro(post.media_reach),
          views: inteiro(post.media_views),
          likes: inteiro(post.media_like_count),
          comments: inteiro(post.media_comments_count),
          saved: inteiro(post.media_saved),
          shares: inteiro(post.media_shares),
          publishedAt: dia(post.timestamp),
        }
      : null
    anuncios.push({
      id: adId,
      name: r.name || `Anúncio ${adId}`,
      campaignId: r.campaign_id || '',
      campaignName: r.campaign_name || '',
      adsetName: r.adset_name || '—',
      status: r.effective_status || 'COMPLETED',
      createdTime: dia(r.created_time),
      creativeId: criativoId,
      format: formato(criativo),
      copy: (criativo.body || '').trim(),
      thumb,
      thumbQuality: qualidade,
      instagramUrl: post ? post.media_permalink : null,
      instagramType: post ? post.media_type : null,
      post: metricasPost,
    })
  }

  const vinculados = anuncios.filter((a) => a.instagramUrl).length
  const datas = serieConta.map((r) => r.date)
  if (!datas.length) throw new Error('dataset: série da conta ficou vazia')

  return {
    meta: {
      client: CONFIG.client,
      account: CONFIG.account,
      currency: CONFIG.account.currency,
      source: CONFIG.source,
      range: { start: datas[0], end: datas.at(-1) },
      extractedAt: agoraLocalISO(),
      notes: {
        ...NOTES,
        instagramLink: `${vinculados} de ${anuncios.length} criativos têm publicação vinculada por correspondência exata de legenda.`,
      },
    },
    profile: {
      followersTotal: inteiro(perfilAtual.followers_count),
      snapshotDate: dia(perfilAtual.date),
      username: perfilAtual.username || CONFIG.account.instagram.username,
      coverage: seriePerfil.length
        ? { start: seriePerfil[0].date, end: seriePerfil.at(-1).date }
        : null,
    },
    campaigns: campanhas,
    ads: anuncios,
    daily: {
      account: serieConta,
      campaign: serieCampanha,
      ad: serieAnuncio,
      profile: seriePerfil,
    },
  }
}

// --- sync ------------------------------------------------------------------

async function sincronizar(env, { completo = false, origem }) {
  const hoje = hojeLocal()
  const curta = maisDias(hoje, -JANELA_DIAS)
  const inicio = completo ? PRIMEIRA_ENTREGA : curta > PRIMEIRA_ENTREGA ? curta : PRIMEIRA_ENTREGA
  const cutoff = inicio

  const erros = []
  const linhas = {}
  for (const extracao of extracoes(hoje, inicio)) {
    try {
      linhas[extracao.nome] = await sincronizarUma(env, extracao, cutoff, origem)
    } catch (e) {
      erros.push(`${extracao.nome}: ${e.message}`)
    }
  }

  let dataset = null
  if (!erros.length) {
    try {
      dataset = await montarDataset(env, origem)
      await env.DADOS.put('dataset', JSON.stringify(dataset))
    } catch (e) {
      erros.push(`dataset: ${e.message}`)
    }
  }

  const status = {
    at: new Date().toISOString(),
    modo: completo ? 'completo' : `últimos ${JANELA_DIAS} dias`,
    janela: { de: inicio, ate: hoje },
    linhas,
    erros,
    ...(dataset
      ? {
          range: dataset.meta.range,
          anuncios: dataset.ads.length,
          dias: dataset.daily.account.length,
        }
      : {}),
  }
  await env.DADOS.put('sync_status', JSON.stringify(status))
  // Só marca atualizado quando tudo deu certo.
  if (!erros.length) await env.DADOS.put('updated_at', status.at)
  return status
}

// --- rotas -----------------------------------------------------------------

const json = (corpo, status = 200) =>
  new Response(JSON.stringify(corpo, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })

export default {
  async fetch(req, env) {
    const url = new URL(req.url)
    const rota = url.pathname

    if (rota === '/api/atualizar' && req.method === 'POST') {
      if (!env.WINDSOR_KEY) return json({ ok: false, erro: 'WINDSOR_KEY não configurada' }, 500)
      const anterior = JSON.parse((await env.DADOS.get('sync_status')) || '{}')
      const desde = anterior.at ? Date.now() - Date.parse(anterior.at) : Infinity
      const completo = url.searchParams.get('full') === '1'
      if (!completo && desde < TRAVA_MIN * 60000 && !(anterior.erros || []).length) {
        return json({
          ok: true,
          pulado: `já atualizado há ${Math.round(desde / 60000)} min`,
          sync: anterior,
        })
      }
      const st = await sincronizar(env, { completo, origem: url.origin })
      return json({ ok: st.erros.length === 0, sync: st }, st.erros.length ? 502 : 200)
    }

    if (rota === '/api/status') {
      return json({
        sync: JSON.parse((await env.DADOS.get('sync_status')) || '{}'),
        updated_at: await env.DADOS.get('updated_at'),
      })
    }

    if (rota === '/api/dados') {
      const d = await env.DADOS.get('dataset')
      if (!d) return json({ erro: 'dataset ainda não montado; chame POST /api/atualizar' }, 404)
      return new Response(d, {
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      })
    }

    // O painel lê os dados por <script src="data.js">. Servindo daqui, o B.I.
    // não muda nada; sem dataset no KV ainda, cai para o arquivo do deploy.
    if (rota === '/data.js') {
      const d = await env.DADOS.get('dataset')
      if (!d) return env.ASSETS.fetch(req)
      const quando = (await env.DADOS.get('updated_at')) || ''
      return new Response(
        `/* Servido pelo _worker.js a partir do KV em ${quando} — NÃO editar à mão.\n` +
          `   Fonte: Windsor.ai · facebook ${CONFIG.account.id} · instagram ${CONFIG.account.instagram.id} */\n` +
          `window.TAINA_DATA = ${d}\n`,
        {
          headers: {
            'content-type': 'application/javascript; charset=utf-8',
            'cache-control': 'no-store',
          },
        },
      )
    }

    const img = rota.match(/^\/creatives\/(\d+)\.jpg$/)
    if (img) {
      const bytes = await env.DADOS.get(`thumb:${img[1]}`, 'arrayBuffer')
      if (bytes) {
        return new Response(bytes, {
          headers: { 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=86400' },
        })
      }
      return env.ASSETS.fetch(req) // as 81 que já estão no deploy
    }

    return env.ASSETS.fetch(req)
  },
}
