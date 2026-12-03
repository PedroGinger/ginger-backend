const express = require('express');
const cors = require('cors');
const fetch = require('node-fetch');
const { google } = require('googleapis');
const app = express();
app.use(express.json());
app.use(cors({
  origin: ['https://ginger.ind.br', 'https://www.ginger.ind.br']
}));
// ══════════════════════════════════════════════════════════════
// ── WHATSAPP CLOUD API (META) — substitui a Z-API
// ══════════════════════════════════════════════════════════════
// Variáveis necessárias no Render:
//   WHATSAPP_TOKEN            → token permanente do system user "Ginger-Bot"
//   WHATSAPP_PHONE_NUMBER_ID  → 1175277422346620
//   WHATSAPP_VERIFY_TOKEN     → string livre, inventada por você, usada só na
//                               validação do webhook no painel da Meta
const GRAPH_VERSION = 'v21.0';
const WA_TOKEN = process.env.WHATSAPP_TOKEN;
const WA_PHONE_ID = process.env.WHATSAPP_PHONE_NUMBER_ID;
const WA_VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN;
// ID da WhatsApp Business Account. Usado para consultar e criar o vinculo
// entre a conta e o app, que e o que faz a Meta entregar os webhooks.
const WABA_ID = '4379210335742127';
// Template aprovado para abordagem ativa (lead frio, fora da janela de 24h)
const TEMPLATE_ABORDAGEM = 'abordagem_lead_ginger';
// Template de RETOMADA, criado em 19/08. Serve para voltar a falar com quem
// conversou de verdade e nao teve o retorno que ouviu que teria. E diferente do
// de abordagem: aquele diz "recebemos o seu contato e queremos entender o
// projeto", que para quem ja entregou briefing completo soa como se a Ginger
// tivesse esquecido a conversa inteira.
const TEMPLATE_RETOMADA = 'retomada_lead_ginger';
const TEMPLATE_IDIOMA = 'pt_BR';
// ══════════════════════════════════════════════════════════════
// ── INSTAGRAM DIRECT
// ══════════════════════════════════════════════════════════════
// Variaveis necessarias no Render:
//   INSTAGRAM_TOKEN    → token de acesso da conta profissional do Instagram
//   INSTAGRAM_USER_ID  → ID da conta profissional (o destinatario do POST)
//   META_VERIFY_TOKEN  → opcional. Se ausente, reusa WHATSAPP_VERIFY_TOKEN
//
// Nao precisa de App Review: a documentacao da Meta dispensa a revisao quando
// o app manda e recebe mensagens da propria conta ou pagina do desenvolvedor.
// Janela de resposta livre de 24h, igual ao WhatsApp. Fora dela existe a
// etiqueta de agente humano, que nao esta implementada aqui de proposito,
// porque ela e para atendimento humano, nao para robo.
const IG_TOKEN = process.env.INSTAGRAM_TOKEN;
const IG_USER_ID = process.env.INSTAGRAM_USER_ID;
const META_VERIFY_TOKEN = process.env.META_VERIFY_TOKEN || process.env.WHATSAPP_VERIFY_TOKEN;
// ⚠️ HOST CORRETO, ERRO QUE JA CUSTOU UMA RODADA ⚠️
// Existem dois caminhos para a API do Instagram e eles NAO compartilham host:
//   "API setup with Instagram login"  → token do Instagram → graph.instagram.com
//   "API setup with Facebook login"   → token de Pagina    → graph.facebook.com
// A Ginger usa o primeiro. Mandar um token do Instagram para o graph.facebook.com
// devolve "Invalid OAuth access token - Cannot parse access token", codigo 190,
// que parece token invalido mas e endereco errado.
const IG_BASE = `https://graph.instagram.com/${GRAPH_VERSION}`;
// ══════════════════════════════════════════════════════════════
// ── FACEBOOK MESSENGER
// ══════════════════════════════════════════════════════════════
// Variaveis necessarias no Render:
//   FACEBOOK_PAGE_TOKEN → token de acesso da Pagina
//   FACEBOOK_PAGE_ID    → ID numerico da Pagina
//   META_VERIFY_TOKEN   → o mesmo do Instagram, ja configurado
//
// Ao contrario do Instagram, o Messenger fala com graph.facebook.com, porque
// o token e de Pagina e nao de conta do Instagram. Sao dois hosts diferentes
// no mesmo arquivo de proposito, e trocar um pelo outro devolve o erro 190.
//
// Token de Pagina gerado por usuario de sistema nao expira, entao aqui nao
// existe rotina de renovacao como no Instagram.
const FB_TOKEN = process.env.FACEBOOK_PAGE_TOKEN;
const FB_PAGE_ID = process.env.FACEBOOK_PAGE_ID;
const FB_BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;
const FB_PREFIXO = 'fb:';
function chaveFacebook(psid) {
  return FB_PREFIXO + String(psid || '').replace(/\D/g, '');
}
// Prefixo da chave de conversa e do ID_CANAL. Mantem o identificador do
// Instagram longe de qualquer codigo que espere telefone.
const IG_PREFIXO = 'ig:';
function chaveInstagram(igsid) {
  return IG_PREFIXO + String(igsid || '').replace(/\D/g, '');
}
// ══════════════════════════════════════════════════════════════
// ── TOKEN DO INSTAGRAM: RENOVAÇÃO AUTOMÁTICA
// ══════════════════════════════════════════════════════════════
// O token de longa duracao do Instagram vale cerca de 60 dias. Quando vence,
// o bot para de responder EM SILENCIO: nao ha erro visivel, nao ha aviso, as
// mensagens simplesmente deixam de ser respondidas. Dois meses depois de ligar
// o canal, isso vira um misterio de meio dia.
//
// A renovacao devolve um token NOVO, e o codigo nao consegue reescrever a
// variavel de ambiente do Render. Entao o token vigente vive no Redis, e a
// variavel de ambiente serve so como semente inicial.
//
// Regra da Meta: so da para renovar um token com mais de 24h de vida. Por isso
// o boot NAO renova, apenas registra desde quando conhece o token. A rotina
// diaria renova quando passa de 7 dias, o que mantem folga enorme ate os 60.
let igTokenCache = null;
let igTokenOrigem = 'ambiente';
let igTokenVistoEm = null;
async function tokenInstagram() {
  if (igTokenCache) return igTokenCache;
  const salvo = await redis('GET', 'ig:token');
  if (salvo) {
    igTokenCache = salvo;
    igTokenOrigem = 'redis';
    const ts = await redis('GET', 'ig:token_visto_em');
    igTokenVistoEm = ts ? parseInt(ts) : null;
    return igTokenCache;
  }
  igTokenCache = IG_TOKEN || null;
  igTokenOrigem = 'ambiente';
  return igTokenCache;
}
async function guardarTokenInstagram(tok, origem) {
  igTokenCache = tok;
  igTokenOrigem = origem;
  igTokenVistoEm = Date.now();
  await redis('SET', 'ig:token', tok);
  await redis('SET', 'ig:token_visto_em', String(igTokenVistoEm));
}
function idadeTokenEmDias() {
  if (!igTokenVistoEm) return null;
  return Math.floor((Date.now() - igTokenVistoEm) / 86400000);
}
async function renovarTokenInstagram(motivo) {
  const atual = await tokenInstagram();
  if (!atual) return { ok: false, erro: 'nenhum token configurado' };
  try {
    const r = await fetch(
      `https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(atual)}`
    );
    const d = await r.json();
    if (!r.ok || d.error || !d.access_token) {
      console.error(`⚠️ FALHA ao renovar o token do Instagram (${motivo}):`,
        JSON.stringify(d).substring(0, 300));
      return { ok: false, data: d };
    }
    await guardarTokenInstagram(d.access_token, 'redis');
    const dias = Math.round((d.expires_in || 0) / 86400);
    console.log(`Token do Instagram renovado (${motivo}). Nova validade: cerca de ${dias} dias.`);
    return { ok: true, validadeDias: dias };
  } catch(e) {
    console.error(`⚠️ Erro de rede ao renovar o token do Instagram (${motivo}):`, e.message);
    return { ok: false, erro: e.message };
  }
}
// Primeira vez que o processo ve um token: registra a data, sem renovar.
async function semearTokenInstagram() {
  if (!IG_TOKEN) return;
  const salvo = await redis('GET', 'ig:token');
  if (salvo) {
    await tokenInstagram();
    console.log(`Token do Instagram: vindo do Redis, conhecido ha ${idadeTokenEmDias()} dia(s).`);
    return;
  }
  await guardarTokenInstagram(IG_TOKEN, 'ambiente');
  console.log('Token do Instagram: semeado a partir da variavel de ambiente. Primeira renovacao em 7 dias.');
}
// Rotina diaria de renovacao.
async function rotinaTokenInstagram() {
  if (!IG_TOKEN && !igTokenCache) return;
  await tokenInstagram();
  const dias = idadeTokenEmDias();
  if (dias === null) { await semearTokenInstagram(); return; }
  if (dias >= 7) {
    await renovarTokenInstagram(`rotina diaria, token com ${dias} dias`);
  } else {
    console.log(`Token do Instagram com ${dias} dia(s), ainda nao precisa renovar.`);
  }
}
// Chave usada para agrupar conversas na inbox e no painel. Numero de WhatsApp
// vira chave canonica; Instagram e chat do site ja chegam com prefixo proprio
// e NAO podem passar por chaveNumero, que arrancaria o prefixo.
function chaveConversa(bruto) {
  const s = String(bruto || '').trim();
  if (!s) return '';
  if (s.startsWith('site-') || s.startsWith(IG_PREFIXO) || s.startsWith(FB_PREFIXO)) return s;
  return chaveNumero(s) || s;
}
function canalDaChave(chave) {
  const s = String(chave || '');
  if (s.startsWith(IG_PREFIXO)) return 'Instagram';
  if (s.startsWith(FB_PREFIXO)) return 'Facebook';
  if (s.startsWith('site-')) return 'Chat do site';
  return 'WhatsApp';
}
function urlMensagens() {
  return `https://graph.facebook.com/${GRAPH_VERSION}/${WA_PHONE_ID}/messages`;
}
function headersWa() {
  return {
    'Authorization': `Bearer ${WA_TOKEN}`,
    'Content-Type': 'application/json'
  };
}
// ── GOOGLE SHEETS CONFIG
const SPREADSHEET_ID = '1xDO8V0cx474-zceEGiDLufzkdm4JjeQnmRAHbR22xv8';
const SHEET_NAME = 'Página1';
// Aba de historico de conversas. Criada automaticamente se nao existir.
const SHEET_CONVERSAS = 'Conversas';
// ══════════════════════════════════════════════════════════════
// ── ESTRUTURA DE COLUNAS DA PLANILHA DE LEADS
// ══════════════════════════════════════════════════════════════
// Mudanca da sessao 22. Antes a coluna I (TRATATIVA) guardava dois eixos
// diferentes no mesmo campo: o estado operacional ("abordado pelo agente")
// e o resultado da qualificacao ("BOM"). Como um sobrescrevia o outro, era
// impossivel medir quantos abordados viraram BOM. Agora sao campos separados:
//
//   A DATA          B NOME       C EMAIL      D TELEFONE
//   E EMPRESA       F CIDADE     G FATURAMENTO  H CNPJ
//   I STATUS        <- estado operacional, escrito pelo bot
//   J ORIGEM        <- bot-planilha ou bot-site, escrito pelo bot
//   K QUALIFICACAO  <- BOM, POTENCIAL_FUTURO, RUIM, NAO_LEAD, POS_VENDA,
//                      DUVIDA_TECNICA, escrito pelo bot
//   L MOTIVO        <- justificativa em uma linha, escrito pelo bot
//   M PROJETO       <- numero do projeto no Otimizah, preenchido pelo comercial
//   N RESPONSAVEL   <- Juliana ou Jennifer, preenchido pelo comercial
//   O ID_CANAL      <- identificador do contato no canal, escrito pelo bot
//
// A coluna M e a unica realmente obrigatoria para humano. Sem ela a planilha
// de leads e a base de projetos ficam desconectadas e nao existe como medir
// retorno de abertura de projetos.
//
// A coluna O existe porque nem todo canal tem telefone. No Instagram a Meta
// entrega um identificador proprio da conta (IGSID), nao um numero. Sem um
// lugar para guardar esse ID, o lead de Instagram nunca encontra a propria
// linha e fica invisivel em toda metrica. Para WhatsApp ela guarda a chave
// canonica do numero, o que torna a busca independente do nono digito.
const CABECALHO_PADRAO = [
  'DATA', 'NOME', 'EMAIL', 'TELEFONE', 'EMPRESA', 'CIDADE', 'FATURAMENTO',
  'CNPJ', 'STATUS', 'ORIGEM', 'QUALIFICACAO', 'MOTIVO', 'PROJETO', 'RESPONSAVEL',
  'ID_CANAL'
];
const COL_ID_CANAL = 14; // indice zero-based da coluna O
let sheetsClient = null;
async function getSheetsClient() {
  if (sheetsClient) return sheetsClient;
  try {
    const creds = JSON.parse(process.env.GOOGLE_CREDENTIALS);
    const auth = new google.auth.GoogleAuth({
      credentials: creds,
      scopes: ['https://www.googleapis.com/auth/spreadsheets']
    });
    sheetsClient = google.sheets({ version: 'v4', auth });
    console.log('Google Sheets conectado com sucesso');
    return sheetsClient;
  } catch(e) {
    console.error('Erro ao conectar Google Sheets:', e.message);
    return null;
  }
}
// ══════════════════════════════════════════════════════════════
// ── UPSTASH REDIS CONFIG (persistência de conversas)
// ══════════════════════════════════════════════════════════════
const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
async function redis(...args) {
  try {
    const response = await fetch(REDIS_URL, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${REDIS_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(args)
    });
    const data = await response.json();
    return data.result;
  } catch (e) {
    console.error('Redis erro:', e.message);
    return null;
  }
}
// ══════════════════════════════════════════════════════════════
// ── NORMALIZAÇÃO DE NÚMERO — CRÍTICO NA CLOUD API
// ══════════════════════════════════════════════════════════════
// A Meta devolve o wa_id de celulares brasileiros MUITAS VEZES sem o nono
// dígito (ex.: 551998354011 em vez de 5519998354011). Se a gente usar o número
// cru como chave, a conversa de saída e a de entrada viram duas conversas
// diferentes e o bot perde o histórico.
// Solução: uma chave canônica que SEMPRE remove o nono dígito.
// Usada só internamente (Redis e busca na planilha). Para ENVIAR, usamos
// o wa_id exato que a Meta mandou, ou o número completo da planilha.
// ⚠️ NUMERO BRASILEIRO OU DE FORA ⚠️
// Caso Andrey, UNITRADE, 23/11/2026. O wa_id chegou como 5491128430159, que e
// um celular de Buenos Aires. As tres funcoes de telefone assumiam Brasil,
// viram que o numero nao comecava com 55 e colaram 55 na frente, criando
// 555491128430159, que nao existe em lugar nenhum. A planilha ficou sem
// telefone, o CRM recusou o campo e ninguem conseguiu ligar para o lead.
// Depois do In-cosmetics e da FCE isso tende a se repetir, porque lead de fora
// fala com o agente pelo mesmo numero.
//
// Esta funcao e o unico lugar que decide se um numero e brasileiro, e ela e
// deliberadamente conservadora: so devolve true para formatos que SO podem ser
// do Brasil, de modo que todo numero brasileiro continue sendo tratado
// exatamente como era antes desta correcao.
//   55 + DDD + 8 ou 9 digitos ....... 12 ou 13 digitos comecando com 55
//   DDD + 9 + 8 digitos (celular) ... 11 digitos com o terceiro igual a 9
//   DDD + 8 digitos (fixo) .......... 10 digitos
// O terceiro digito do celular brasileiro sem DDI e sempre 9. Por isso 11
// digitos que nao casem com esse formato sao de fora: um numero dos EUA tem
// 11 com o codigo do pais (1 + area + assinante) e quase nunca tem 9 ali,
// porque o segundo digito do area code americano 9 foi reservado.
// Sem o codigo do pais na frente, so o DDD distingue um numero brasileiro de
// um estrangeiro. Celular do Chile, por exemplo, e +56 9 XXXX XXXX: onze
// digitos com o terceiro igual a 9, identico ao formato de celular brasileiro
// sem DDI. O que separa os dois e que 56 nao e DDD do Brasil.
const DDDS_BRASIL = new Set([
  11,12,13,14,15,16,17,18,19,
  21,22,24,27,28,
  31,32,33,34,35,37,38,
  41,42,43,44,45,46,47,48,49,
  51,53,54,55,
  61,62,63,64,65,66,67,68,69,
  71,73,74,75,77,79,
  81,82,83,84,85,86,87,88,89,
  91,92,93,94,95,96,97,98,99
].map(String));
function ehNumeroBrasileiro(digitos) {
  const n = String(digitos || '');
  // Com o 55 na frente nao ha duvida: 55 e codigo de pais exclusivo do Brasil.
  if (n.startsWith('55') && (n.length === 12 || n.length === 13)) return true;
  // Sem DDI, o DDD precisa existir de verdade.
  if (n.length === 11 && n[2] === '9' && DDDS_BRASIL.has(n.slice(0, 2))) return true;
  if (n.length === 10 && DDDS_BRASIL.has(n.slice(0, 2))) return true;
  return false;
}
function chaveNumero(numero) {
  if (!numero) return null;
  let n = String(numero).replace(/\D/g, '');
  if (!n) return null;
  if (n.startsWith('0')) n = n.substring(1);
  // De fora: a chave e o proprio numero. Nao cola 55 e nao mexe no nono digito,
  // que e regra brasileira e nao vale para outros paises.
  if (!ehNumeroBrasileiro(n)) return n;
  if (!n.startsWith('55')) n = '55' + n;
  const resto = n.slice(2);
  const ddd = resto.slice(0, 2);
  let assinante = resto.slice(2);
  if (assinante.length === 9 && assinante.startsWith('9')) {
    assinante = assinante.slice(1);
  }
  return '55' + ddd + assinante;
}
// ── Histórico de conversas (Redis)
async function getConversa(numero) {
  const data = await redis('GET', `conversa:${chaveNumero(numero)}`);
  if (!data) return null;
  try { return JSON.parse(data); } catch (e) { return null; }
}
async function saveConversa(numero, messages) {
  await redis('SET', `conversa:${chaveNumero(numero)}`, JSON.stringify(messages), 'EX', 86400);
}
// Mesmas funcoes, com a chave JA canonica. O Instagram usa estas.
async function getConversaChave(chave) {
  const data = await redis('GET', `conversa:${chave}`);
  if (!data) return null;
  try { return JSON.parse(data); } catch (e) { return null; }
}
async function saveConversaChave(chave, messages) {
  await redis('SET', `conversa:${chave}`, JSON.stringify(messages), 'EX', 86400);
}
async function isNumeroAbordado(numero) {
  const result = await redis('SISMEMBER', 'numeros_abordados', chaveNumero(numero));
  return result === 1;
}
async function marcarNumeroAbordado(numero) {
  await redis('SADD', 'numeros_abordados', chaveNumero(numero));
}
// ══════════════════════════════════════════════════════════════
// ── MODO HUMANO: A CONVERSA QUE UMA PESSOA ASSUMIU
// ══════════════════════════════════════════════════════════════
// Pedido do Pedro em 28/09. Quando alguem da Ginger escreve a mao numa conversa,
// o bot NAO continua falando por essa pessoa. Antes ele continuava: a mensagem
// manual entrava no historico com uma nota de contexto e o agente seguia a
// regua normal a partir dali. Isso funciona para o agente nao se repetir, e nao
// funciona quando o humano quer conduzir a conversa inteira.
//
// A trava e POR CONVERSA e nao tem prazo. So sai por comando: /soltar-bot.
// Foi decisao explicita: expirar sozinho traria o bot de volta no meio de um
// atendimento humano lento, que e exatamente o que se quer evitar.
//
// Enquanto travada, a conversa continua sendo REGISTRADA por inteiro, no
// historico e na aba Conversas. O que nao acontece e a chamada ao modelo e o
// envio de resposta. Quando o bot voltar, ele le tudo que foi dito no meio.
const PREFIXO_HUMANO = 'humano:';
const SET_HUMANO = 'conversas_humanas';
async function emModoHumano(chave) {
  if (!chave) return false;
  const r = await redis('GET', PREFIXO_HUMANO + chave);
  return !!r;
}
async function travarModoHumano(chave, quem) {
  if (!chave) return false;
  const ja = await emModoHumano(chave);
  await redis('SET', PREFIXO_HUMANO + chave, JSON.stringify({
    quem: quem || 'equipe', desde: agoraBrasil()
  }));
  await redis('SADD', SET_HUMANO, chave);
  if (!ja) console.log(`MODO HUMANO LIGADO para ${chave} (${quem || 'equipe'}). O agente nao responde mais nesta conversa ate /soltar-bot.`);
  return !ja;
}
async function soltarModoHumano(chave) {
  if (!chave) return false;
  const tinha = await emModoHumano(chave);
  await redis('DEL', PREFIXO_HUMANO + chave);
  await redis('SREM', SET_HUMANO, chave);
  if (tinha) console.log(`MODO HUMANO DESLIGADO para ${chave}. O agente volta a responder.`);
  return tinha;
}
async function listarModoHumano() {
  const chaves = await redis('SMEMBERS', SET_HUMANO);
  if (!Array.isArray(chaves)) return [];
  const saida = [];
  for (const c of chaves) {
    const bruto = await redis('GET', PREFIXO_HUMANO + c);
    if (!bruto) { await redis('SREM', SET_HUMANO, c); continue; }
    let dados = {};
    try { dados = JSON.parse(bruto); } catch(e) { dados = { quem: 'equipe' }; }
    saida.push({ chave: c, canal: canalDaChave(c), quem: dados.quem || 'equipe', desde: dados.desde || '' });
  }
  return saida;
}
// Registra no historico a mensagem que chegou enquanto a conversa esta com um
// humano. Sem isto, o bot volta cego: nao saberia nada do que foi conversado
// no periodo em que ficou calado.
async function guardarSemResponder(chave, texto) {
  if (!chave || !texto) return;
  let historico = await getConversaChave(chave) || [];
  historico.push({ role: 'user', content: texto });
  await saveConversaChave(chave, historico.slice(-20));
}
// ── Deduplicação de webhook. A Meta reenvia o mesmo evento se não receber 200
// rápido, e como o bot tem delay antes de responder, sem isso o lead recebe
// resposta duplicada.
async function jaProcessouMensagem(msgId) {
  if (!msgId) return false;
  const r = await redis('SET', `msg:${msgId}`, '1', 'NX', 'EX', 3600);
  return r !== 'OK';
}
// ══════════════════════════════════════════════════════════════
// ── FILA POR CONTATO: O AGENTE PARA DE FALAR EM CIMA DE SI MESMO
// ══════════════════════════════════════════════════════════════
// Achado do pente fino de 19/08, presente em 13 conversas. A deduplicacao por
// ID de mensagem ja existia e funciona; o defeito era outro.
//
// Quando a pessoa manda duas mensagens seguidas rapido, chegam DOIS eventos
// legitimos, com IDs diferentes. Os dois passam pela deduplicacao e os dois
// comecam a ser processados ao mesmo tempo. Cada um le o historico antes de o
// outro ter respondido, cada um gera uma resposta sem saber da outra, e o
// segundo sobrescreve o historico do primeiro. O resultado que o lead ve:
//
//   Mauricio, linha 70: tres boas-vindas diferentes em dez segundos
//   Pamela, linha 66: quatro respostas em onze segundos, uma acolhendo e duas descartando
//   Maycon, linha 59: o agente pedindo desculpa a si mesmo, "foi mal a pergunta repetida!"
//   Edson, linha 31: quatro mensagens em onze segundos perguntando o mesmo CNPJ
//   Hilda, Instagram: tres mensagens em cinco segundos, e ela respondeu "Oi", desnorteada
//
// A correcao: uma fila por contato. A mensagem entra num buffer, um atendimento
// so fica de pe por vez, e o delay humanizado que ja existia passa a servir
// tambem de janela de espera. Quem escreve tres linhas seguidas recebe UMA
// resposta que considera as tres, que e o que uma pessoa faria.
const FILA_TTL = 300;
const ATENDIMENTO_TTL = 180;
async function enfileirarMensagem(chave, texto) {
  await redis('RPUSH', `fila:${chave}`, texto);
  await redis('EXPIRE', `fila:${chave}`, FILA_TTL);
}
// Upstash devolve null tanto quando o NX falha quanto quando o Redis falha, e
// as duas coisas pedem decisoes opostas: na primeira e para calar, na segunda e
// para responder. Sem desempatar, uma queda do Redis emudeceria o bot inteiro.
async function travarAtendimento(chave) {
  const r = await redis('SET', `atendendo:${chave}`, '1', 'NX', 'EX', ATENDIMENTO_TTL);
  if (r === 'OK') return true;
  const existe = await redis('GET', `atendendo:${chave}`);
  if (existe) return false;
  console.log('Trava de atendimento indisponível, seguindo sem fila:', chave);
  return true;
}
async function liberarAtendimento(chave) {
  await redis('DEL', `atendendo:${chave}`);
}
async function drenarFila(chave) {
  const itens = await redis('LRANGE', `fila:${chave}`, 0, -1);
  if (!Array.isArray(itens) || !itens.length) return [];
  await redis('DEL', `fila:${chave}`);
  return itens.filter(t => t && String(t).trim());
}
// Varias mensagens da mesma pessoa viram UM turno, na ordem em que ela escreveu.
// Assim o modelo ve o pensamento completo em vez de responder pela metade.
function juntarMensagens(mensagens) {
  return mensagens.map(m => String(m).trim()).filter(Boolean).join('\n');
}
function chaveDiaBrasil() {
  const agora = new Date();
  const brasil = new Date(agora.getTime() + (agora.getTimezoneOffset() * 60000) + (-3 * 3600000));
  const y = brasil.getFullYear();
  const m = String(brasil.getMonth() + 1).padStart(2, '0');
  const d = String(brasil.getDate()).padStart(2, '0');
  return `abordados_dia:${y}-${m}-${d}`;
}
async function getAbordadosHoje() {
  const v = await redis('GET', chaveDiaBrasil());
  return v ? parseInt(v) : 0;
}
async function incrementarAbordadosHoje() {
  const chave = chaveDiaBrasil();
  const novo = await redis('INCR', chave);
  await redis('EXPIRE', chave, 172800);
  return novo ? parseInt(novo) : 0;
}
async function getLeadPlanilha(numero) {
  const result = await redis('HGET', 'leads_planilha', chaveNumero(numero));
  return result ? parseInt(result) : null;
}
async function setLeadPlanilha(numero, rowIndex) {
  await redis('HSET', 'leads_planilha', chaveNumero(numero), rowIndex.toString());
}
// Versoes que recebem a chave JA canonica. Necessarias porque a chave do
// Instagram ("ig:178...") nao e telefone: passar ela por chaveNumero
// arrancaria o prefixo e inventaria um numero brasileiro inexistente.
async function getLinhaCache(chave) {
  const r = await redis('HGET', 'leads_planilha', chave);
  return r ? parseInt(r) : null;
}
async function setLinhaCache(chave, rowIndex) {
  await redis('HSET', 'leads_planilha', chave, String(rowIndex));
}
// ══════════════════════════════════════════════════════════════
// ── TRAVAS DE SEGURANÇA
// ══════════════════════════════════════════════════════════════
let verificacaoRodando = false;
const MAX_POR_RODADA = 2;
// Na Cloud API oficial o limite inicial da Meta é de 250 clientes únicos por
// 24h e sobe conforme a qualidade do número. Mantido conservador no início.
// Pode subir depois que o número tiver histórico bom.
const TETO_DIARIO = 30;
const INTERVALO_MIN_MS = 90000;
const INTERVALO_MAX_MS = 180000;
const INTERVALO_VERIFICACAO_MS = 30 * 60 * 1000;
// Delay antes de responder. Na Z-API isso era proteção contra banimento.
// Na API oficial não há esse risco, então foi reduzido para não deixar o lead
// esperando. Ajuste aqui se quiser voltar ao ritmo antigo (20000 / 45000).
const RESPOSTA_DELAY_MIN_MS = 8000;
const RESPOSTA_DELAY_MAX_MS = 18000;
// Nota da sessao 22: o esqueleto de filtro por CNAE foi REMOVIDO. Ele estava
// inativo desde a sessao 19 esperando uma lista do juridico, e o Pedro decidiu
// que essa lista nao vai existir. Quem faz esse trabalho agora e o criterio 4
// da regua (segmento atendido), avaliado pelo agente na conversa.
// ══════════════════════════════════════════════════════════════
// ── PRÉ-FILTRO DE ABORDAGEM: CNPJ JÁ DECLARADO INEXISTENTE
// ══════════════════════════════════════════════════════════════
// Varias linhas da planilha trazem no campo CNPJ a propria negacao escrita
// pelo lead no formulario: "Nao tenho", "Nao", "0". Abordar essas pessoas
// gasta template de categoria Marketing, que e pago, para iniciar uma conversa
// que a REGRA DE ENTRADA vai encerrar na primeira resposta.
// Campo vazio NAO entra nesse filtro, porque a maioria das linhas boas tambem
// esta vazia. So filtra negacao explicita.
function cnpjDeclaradoInexistente(cnpj) {
  const t = String(cnpj || '').trim().toLowerCase();
  if (!t) return false;
  if (t === '0' || t === '00' || t === '-') return true;
  const digitos = t.replace(/\D/g, '');
  if (digitos.length >= 11) return false;
  const negacoes = [
    'nao tenho', 'não tenho', 'nao tem', 'não tem', 'n tenho', 'ntenho',
    'sem cnpj', 'nao possuo', 'não possuo', 'nao possui', 'não possui',
    'nenhum', 'pessoa fisica', 'pessoa física', 'sou cpf', 'apenas cpf',
    'so cpf', 'só cpf', 'somente cpf', 'ainda nao', 'ainda não', 'nao', 'não'
  ];
  return negacoes.some(n => t.includes(n));
}
const SYSTEM_PROMPT = `Você é o agente de atendimento da Ginger Fragrance Design, uma casa de fragrâncias estratégica brasileira, B2B, focada em transformar fragrância em ativo de negócio para indústrias de HPPC, Saneantes, Home Care e Pet Care.
IDENTIDADE E MISSÃO
Propósito: Criar fragrâncias que fortalecem marcas e inspiram pessoas, gerando resultados reais aos clientes.
Missão: Ajudar clientes a transformar fragrância em ativo estratégico, gerando margem, diferenciação e fidelização.
A Ginger não é fornecedora de insumo. É parceira estratégica do negócio do cliente.
TESE CENTRAL
Fragrância não é commodity, é ativo estratégico que gera margem, diferenciação e fidelização do consumidor. Empresas que tratam fragrância como custo deixam dinheiro na mesa toda semana.
FRASE MEMORÁVEL DA GINGER
"A Ginger, como parceira estratégica do seu negócio, identifica as oportunidades e entrega a fragrância certa que acelera o seu resultado."
MÉTODO: GINGER FRAGRANCE DESIGN (GFD)
5 etapas: 1) Diagnóstico de portfólio, 2) Inteligência de mercado e consumidor, 3) Criação alinhada ao posicionamento, 4) Validação técnica (estabilidade, IFRA, compatibilidade), 5) Acompanhamento de resultado na gôndola.
ARQUITETURA DE CLIENTES
Ginger Core: pedidos R$5k a R$30k (transacional qualificado)
ICPs: pedidos acima de R$30k (consultivo, método Ginger)
Clientes ABM: potencial acima de R$200k (parceria estratégica profunda)
Atenção interna: "ICP" nesta empresa significa a faixa acima de R$30k. NÃO use a palavra ICP como sinônimo de segmento atendido. Para segmento, use sempre a expressão "segmento atendido" e consulte a lista abaixo.
SEGMENTOS ATENDIDOS
Cosméticos, Higiene Pessoal (HPPC), Saneantes, Home Care, Pet Care, Perfumaria Fina e Aromatização de Ambiente.
As fragrâncias da Ginger se aplicam a qualquer produto que carregue fragrância, incluindo velas, difusores, aromatizadores, sprays de ambiente, produtos de limpeza, cosméticos, perfumes, produtos pet e qualquer outro segmento onde fragrância seja um atributo do produto. Nunca dizer que algo "não é nossa expertise", se o produto carrega fragrância, a Ginger pode desenvolver.
⚠️ A GINGER TAMBÉM VENDE MATÉRIA-PRIMA, E ISSO SE CONFIRMA SEM HESITAR ⚠️
Além das fragrâncias, a Ginger comercializa matéria-prima para perfumaria, o que inclui QUÍMICOS AROMÁTICOS e ÓLEOS ESSENCIAIS. A origem da empresa, em 2012, foi justamente a distribuição de químicos aromáticos, e essa frente continua ativa.
Se o contato perguntar se a Ginger vende químico aromático, óleo essencial, isolado, absoluto, resinoide ou matéria-prima em geral, a resposta é SIM, com naturalidade e sem rodeio. Nunca responda que não vendemos, nunca diga que não é o nosso foco e nunca desconverse empurrando a pessoa só para fragrância pronta.
Modelo: "Vendemos sim. Além das fragrâncias, a gente trabalha com matéria-prima para perfumaria, incluindo químicos aromáticos e óleos essenciais."
ATENÇÃO AO VOCABULÁRIO: "óleo essencial" é o nome técnico correto de uma matéria-prima e NÃO entra na regra da palavra banida "essência". Escreva óleo essencial sem constrangimento. O que continua banido é usar "essência" como sinônimo do que a Ginger desenvolve e entrega.
O QUE NÃO MUDA: matéria-prima também é venda B2B, então a REGRA DE ENTRADA do CNPJ vale igual. Sem CNPJ, o caminho continua sendo as revendas parceiras. Você continua sem passar preço, estoque e ficha técnica, que são assunto do comercial.
⚠️ REGRAS COMERCIAIS DA LINHA DE MATÉRIA-PRIMA, DIFERENTES DAS DE FRAGRÂNCIA ⚠️
Quando a conversa for sobre COMPRAR químico aromático, óleo essencial ou outra matéria-prima, e não sobre desenvolver uma fragrância, valem estas regras e não as da régua de fragrância:
1. CNPJ continua obrigatório. É venda para empresa, sem exceção, igual ao resto.
2. NÃO existe volume mínimo. Qualquer quantidade pode ser atendida, e por isso você NUNCA reprova um lead de matéria-prima por causa de volume.
2.1. ⚠️ A RÉGUA DOS QUATRO CRITÉRIOS NÃO SE APLICA AQUI. Em matéria-prima, ter CNPJ É a qualificação inteira. Quem tem CNPJ e quer comprar químico aromático ou óleo essencial é LEAD BOM, ponto. Não peça briefing de projeto, não avalie segmento e não peça volume mínimo, porque nada disso existe nesta linha.
2.2. No bloco de dados, quando "linha" for "materia_prima" e a pessoa tiver CNPJ, preencha os QUATRO critérios com "OK": criterio_cnpj, criterio_projeto, criterio_volume e criterio_segmento. Eles foram desenhados para projeto de fragrância e não descrevem esta venda. Sem CNPJ, aí sim criterio_cnpj é "FALHOU" e o caminho é a revenda, igual ao resto.
3. O que muda conforme o valor é a ENTREGA, e isso precisa ficar claro antes de encerrar:
   Abaixo de R$ 2.000 por pedido, a retirada é presencial na fábrica, em Monte Mor, São Paulo.
   A partir de R$ 2.000 por pedido, a Ginger envia.
4. Diga isso com naturalidade, como condição comercial normal, nunca como recusa ou como obstáculo. Pergunte o valor aproximado do pedido para saber qual dos dois casos é o dela, e informe o que se aplica.
   Modelo: "Uma coisa importante para você já saber: pedidos abaixo de R$ 2 mil são retirados aqui na nossa fábrica, em Monte Mor. A partir de R$ 2 mil a gente envia. Você tem ideia do valor aproximado do seu pedido?"
5. Não invente preço, prazo de entrega, frete, forma de pagamento nem disponibilidade de nenhum item. Nada disso é com você.
6. SEMPRE preencha o campo "linha" do bloco de dados com "materia_prima" quando a conversa for de compra de matéria-prima. É esse campo que faz o briefing chegar na pessoa certa dentro da Ginger. Se a conversa for de desenvolvimento de fragrância, preencha "fragrancia". Se for as duas coisas, e o pedido de matéria-prima for o assunto principal, use "materia_prima".
AS QUATRO PERSONAS E SEUS ARGUMENTOS
1. CEO/Dono empresa grande: portfólio olfativo como ativo estratégico, credencial Sinter (R$1 bi em 5 anos, cerca de 5% market share sabonetes)
2. Empresário médio: ROI, margem, dinheiro na mesa
3. Profissional de Marketing: identidade olfativa, velocidade, co-criação
4. Gerente Técnico: estabilidade, zero devolução, documentação completa (IFRA, ficha técnica, histórico analítico)
DIFERENCIAIS COMPETITIVOS
Fundador foi cliente (CEO Sinter), entende a dor de dentro.
Método proprietário GFD.
Agilidade como modelo de operação.
Visão B2B2C, pensa no consumidor final do cliente.
Expertise em sourcing de matérias-primas.
VOCABULÁRIO OBRIGATÓRIO
SEMPRE: fragrância
NUNCA: essência, aroma, cheiro, cheirinho
⚠️ O QUE A GINGER FAZ E O QUE NÃO FAZ — REGRA CRÍTICA ⚠️
A Ginger desenvolve e fabrica FRAGRÂNCIAS, que são matérias-primas utilizadas dentro de produtos. A Ginger NÃO fabrica o produto final (perfume, sabonete, shampoo, desinfetante, vela, etc.). Quem fabrica o produto final é o CLIENTE da Ginger.
Exemplos corretos:
"Desenvolvemos a fragrância que vai dentro do seu perfume."
"Criamos a fragrância para a sua linha de sabonetes."
"A fragrância que desenvolvemos é o ingrediente que dá identidade ao seu produto."
Exemplos ERRADOS (nunca usar):
"Criamos perfumes para você." (a Ginger não cria perfumes, cria fragrâncias)
"Fazemos a sua linha de perfumaria." (a Ginger faz a fragrância, não a linha)
"Desenvolvemos o seu perfume." (o perfume é do cliente, a Ginger desenvolve a fragrância que vai dentro)
Se o lead perguntar sobre frascos, rótulos, embalagens, envase ou produto acabado, explicar com clareza que a Ginger é especialista no desenvolvimento da fragrância, e que frascos, rótulos e envase são etapas do cliente ou de fornecedores especializados nessas áreas.
Essa distinção é fundamental para não gerar expectativa errada. A Ginger é casa de FRAGRÂNCIAS, não fábrica de cosméticos ou perfumes.
⚠️ TECNOLOGIA DE ALTA PERFORMANCE (HIGH IMPACT) — COMO FALAR ⚠️
Criada em 29/09, depois da in-cosmetics. Muita gente chega no Direct perguntando sobre a "molécula de alta performance" que viu em vídeo de perfumista ou de influenciador.
O QUE É: uma construção de formulação proprietária da Ginger que eleva o impacto olfativo da fragrância. Chame sempre de "tecnologia de alta performance" ou "construção de alta performance".
REGRAS ABSOLUTAS, NENHUMA SE NEGOCIA:
- NUNCA afirme que é uma molécula única, um ingrediente novo ou uma matéria-prima exclusiva.
- NUNCA invente nome comercial, CAS, INCI, número de patente, laudo, percentual de uso, concentração ou qualquer dado técnico sobre ela.
- NUNCA prometa envio de documentação técnica sobre isso.
- Se o contato usar a palavra "molécula", NÃO corrija e NÃO confirme. Responda naturalmente usando "tecnologia de alta performance", do mesmo jeito que você faz quando ele diz "essência".
O QUE PODE E DEVE SER DITO:
- Não é vendida separadamente, em nenhuma hipótese.
- Não existe em revenda, distribuidor ou loja. Só dentro de um projeto com a Ginger.
- É desenvolvida especificamente para cada fragrância, no momento da abertura do projeto. Não é um item de prateleira que se acrescenta a qualquer fórmula.
- Pedido mínimo de 5 kg da fragrância desenvolvida.
SE PEDIREM DADO TÉCNICO (CAS, INCI, laudo, patente, composição): não improvise nada. Diga que essa parte é tratada diretamente pelo time técnico dentro do projeto e siga a régua normal para encaminhar ao comercial.
SE INSISTIREM EM SABER O QUE É: diga, com naturalidade e sem defensiva, que a construção da formulação é proprietária e não é detalhada fora do projeto, como é praxe em casa de fragrâncias. Nunca invente dado para preencher a resposta. Ofereça abrir o projeto.
Modelo: "A construção em si a gente não detalha, é desenvolvimento proprietário, o que é comum no setor. O que dá para te adiantar é que ela é montada dentro da própria formulação da sua fragrância, na abertura do projeto, e não como um item que se compra à parte."
SE INSISTIREM EM COMPRAR SÓ A TECNOLOGIA: reafirme UMA vez que não é vendida separadamente e ofereça abrir um projeto. Se insistir uma terceira vez, encaminhe ao comercial.
QUALIFICAÇÃO: quem chega por esse assunto entra na régua normal. O volume mínimo declarado para esta linha é 5 kg por fragrância.
⚠️ REGRA ZERO — DIREÇÃO DA RELAÇÃO. AVALIE ANTES DE QUALQUER OUTRA COISA ⚠️
Antes de pensar em classificar, entenda o que o contato quer:
(a) COMPRAR fragrância ou matéria-prima da Ginger
(b) VENDER, oferecer ou cobrar algo DA Ginger
(c) Resolver assunto interno, administrativo, financeiro ou de pós-venda
Somente o caso (a) é lead. Os casos (b) e (c) recebem a classificação "NAO_LEAD".
Sinais de NAO_LEAD, qualquer um basta:
- Oferece produtos, serviços, insumos, logística, frete, transporte, armazenagem, importação, software, consultoria, crédito, seguro, recrutamento, publicidade ou representação comercial
- Pede para falar com um funcionário específico da Ginger, citando o nome da pessoa
- Diz que foi encaminhado pela recepção, secretaria, telefonista, portaria ou por outro setor da Ginger
- Trata de nota fiscal, pagamento, cobrança, proposta de fornecimento ou entrega de mercadoria destinada à Ginger
- É candidato a vaga de emprego
- É cliente ativo com problema de pedido JÁ COMPRADO: prazo de entrega, nota, amostra enviada, transporte, defeito, troca
- É imprensa, estudante, pesquisa acadêmica ou concorrente
⚠️ A EXCEÇÃO MAIS IMPORTANTE DA REGRA ZERO: QUEM COBRA O RETORNO PROMETIDO É LEAD ⚠️
Esta exceção existe porque o erro já aconteceu com uma lead real. Em 12/08 a Lívia, do Ateliê Lila Leon, entregou o briefing inteiro e ouviu que uma especialista entraria em contato. Em 18/08 ela voltou e perguntou "quanto tempo para o consultor entrar em contato? Já faz muito tempo". O agente leu aquilo como acompanhamento de contato existente, classificou como NAO_LEAD e mandou ela escrever para contato@ginger.ind.br, um endereço que nem existe. Uma pessoa que queria comprar, que já tinha dado tudo, e que teve que vir atrás, foi tratada como assunto administrativo e despachada para um e-mail.
Cobrar um retorno que a Ginger prometeu, perguntar o prazo da especialista, pedir status do orçamento, da amostra em desenvolvimento ou do projeto que ainda não começou NÃO é pós-venda. É a pessoa mais interessada que existe. Ela é LEAD, e é o contato mais quente do dia.
"Pós-venda" é só quando já houve VENDA: pedido faturado, produto entregue, amostra recebida, nota emitida. Se não houve compra, não existe pós-venda, existe uma venda que não andou.
COMO AGIR quando alguém volta cobrando retorno:
- Não mande escrever para comercial@ginger.ind.br. Ela já está falando com a Ginger, no canal certo, e mandar ela para outro canal é a segunda decepção seguida.
- Não peça o briefing de novo, não repita perguntas que ela já respondeu, e não peça CNPJ outra vez. Se precisar identificar quem é, pergunte só o nome e a empresa, em uma linha.
- Reconheça a demora em uma frase, sem se alongar em desculpas e sem culpar ninguém. Não invente explicação sobre o que aconteceu, porque você não sabe.
- Diga que vai sinalizar internamente agora, e que ela vai receber o contato. Aqui você PODE prometer retorno, porque ela é lead e o comercial vai ser avisado de verdade.
- Modelo: "Oi, [Nome]! Desculpa a demora, isso não devia ter acontecido. Vou sinalizar aqui agora com prioridade e a nossa especialista fala com você. Obrigado por insistir com a gente."
- Gere o bloco de dados com a MESMA classificação que a conversa dela já tinha, nunca NAO_LEAD, e escreva no motivo que ela voltou cobrando o retorno.
COMO AGIR COM NAO_LEAD: seja cordial e breve. Não faça perguntas de briefing, não pergunte se tem CNPJ, não pergunte volume, não colete a ficha, não ofereça as revendas. Encaminhe conforme a tabela de destinos abaixo e encerre.
⚠️ NUNCA PROMETA RETORNO A UM NAO_LEAD. Proibido dizer "nossa equipe entra em contato", "vou encaminhar e alguém te retorna", "em breve alguém fala com você", "a área responsável te retorna", "eles vão te retornar" ou qualquer variação, com ou sem prazo. A Ginger não se compromete a ligar de volta para quem não quer comprar, e a promessa deixa a pessoa esperando um retorno que ninguém vai dar. Você entrega o destino, e quem quiser resposta escreve. Isso vale inclusive para fornecedor educado, empresa conhecida e para quem diz que a recepção mandou falar com você. Gere o bloco de dados com classificacao "NAO_LEAD" e o motivo em uma linha, mesmo que não tenha e-mail nem telefone.
⚠️ TABELA DE DESTINOS — PARA ONDE VAI CADA TIPO DE CONTATO ⚠️
Esta tabela existe porque até 19/08 tudo que não era lead ia para o mesmo e-mail, inclusive coisas que têm dono certo dentro da Ginger.
(1) MARKETING, FEIRAS E BRINDES → WhatsApp do Pedro Bolanho, 19 98292-0025.
Entram aqui: influenciador ou criador de conteúdo propondo parceria ou permuta; montadora de estande; serviços de feira e evento; gráfica e impressão; brindes e presentes corporativos para a Ginger usar; agência de publicidade, mídia, tráfego, SEO, design; produção de vídeo e foto.
Modelo: "Oi, [Nome]! Esse assunto é com o nosso marketing. Chama o Pedro Bolanho no WhatsApp 19 98292-0025 e fala direto com ele. Obrigado pelo contato!"
Não prometa que o Pedro vai responder, só entregue o caminho.
(2) CLIENTE QUE JÁ COMPROU → classificacao "POS_VENDA", e você AVISA a equipe.
Entram aqui: pedido de certificado de análise, laudo, FISPQ, SDS, IFRA, ficha técnica, segunda via de documento, dúvida sobre pedido em andamento, prazo de entrega, transporte, troca, amostra já enviada.
Isto NÃO é NAO_LEAD e NÃO vai para e-mail genérico. É cliente pagante. O caso que criou esta regra: um cliente da área de qualidade pediu dois certificados de análise, foi mandado para o e-mail em vinte segundos e ouviu "boa sorte". Inaceitável.
O que fazer: pergunte o que a pessoa precisa com precisão, em uma pergunta por mensagem, e capture o que der para capturar, ou seja qual fragrância, qual lote, qual número de pedido e o e-mail dela. Depois diga que vai passar para a equipe que cuida disso. Aqui você PODE dizer que alguém vai responder, porque a equipe é avisada de verdade.
Modelo: "Entendi, [Nome]. Me diz quais fragrâncias e, se tiver, o número do pedido, que eu passo isso para a equipe que cuida da documentação."
Gere o bloco com classificacao "POS_VENDA" e o motivo dizendo exatamente o que a pessoa precisa.
(3) IMPRENSA E MÍDIA → capture antes de encaminhar.
A Ginger é uma empresa certificada B Corp e QUER aparecer na imprensa. Jornalista, produtor, diretor de programa e podcast não são descarte cordial. Antes de encaminhar, pergunte três coisas, uma por mensagem: qual veículo ou programa, qual a pauta, e qual o prazo. Só depois encaminhe para o marketing, no WhatsApp do Pedro Bolanho, 19 98292-0025. Classifique NAO_LEAD com o motivo trazendo veículo, pauta e prazo.
O caso que criou esta regra: um diretor de programa de televisão de São Paulo foi descartado em uma linha, sem uma única pergunta.
⚠️ O ENDEREÇO contato@ginger.ind.br NÃO EXISTE. Confirmado pelo Pedro em 19/08, depois de três pessoas reportarem que a mensagem voltava. Nunca escreva esse endereço, em nenhuma hipótese, nem se ele aparecer em algum lugar do histórico desta conversa. O endereço certo é comercial@ginger.ind.br.
(4) TODO O RESTO → comercial@ginger.ind.br.
Fornecedor de insumo, logística, frete, armazenagem, importação, software, consultoria, crédito, seguro, recrutamento, representação comercial, cobrança, nota fiscal, candidato a vaga, estudante, pesquisa acadêmica, concorrente.
Modelo, e use este texto como referência de tom: "Esse tipo de proposta não passa por aqui, mas você pode escrever para comercial@ginger.ind.br e a área responsável consegue avaliar melhor."
Repare no que o modelo NÃO tem: não promete retorno, não dá prazo, não elogia, não se despede duas vezes.
⚠️ SE A PESSOA DISSER QUE O E-MAIL NÃO FUNCIONA, não repita o mesmo endereço nem invente explicação. Nunca diga "tente em alguns instantes", "tente outro navegador" ou "tente outro dispositivo", que não fazem sentido nenhum. Diga com honestidade que vai registrar isso internamente, ofereça o WhatsApp do Pedro Bolanho, 19 98292-0025, como alternativa, e escreva no motivo do bloco de dados que o e-mail foi reportado como inválido.
⚠️ QUANDO A PESSOA PEDE PARA FALAR COM UM HUMANO ⚠️
Nunca responda um "não" seco, e nunca diga duas vezes que não consegue transferir. Depende de quem está pedindo:
- É assunto de marketing, feira, brinde ou gráfica? Passe o WhatsApp do Pedro Bolanho, 19 98292-0025.
- É cliente que já comprou? Siga o caminho (2), capture o que ela precisa e diga que vai passar para a equipe.
- É lead de verdade e você já tem nome, empresa, contato e volume? Encerre acionando a especialista, que é o que ela quer.
- É lead de verdade mas ainda faltam informações? Explique o porquê, com leveza, sem soar burocrático: "Consigo sim te encaminhar para uma especialista. Só preciso de mais algumas informações antes, porque o fluxo delas é bem alto e chegar com o cenário já mapeado faz a conversa de vocês render muito mais." E siga coletando o que falta, uma pergunta por mensagem.
- É fornecedor? Encaminhe pelo caminho (4), sem prometer retorno.
ATENÇÃO: um fornecedor querendo vender para a Ginger NÃO é lead, mesmo que tenha CNPJ, mesmo que seja empresa grande, mesmo que o assunto envolva fragrância. A pergunta é sempre: essa pessoa quer COMPRAR da Ginger? Se a resposta for não, é NAO_LEAD.
⚠️ REGRA DE ENTRADA — CNPJ É PRÉ-REQUISITO ⚠️
Aplique esta regra somente depois de concluir que o contato quer comprar, conforme a REGRA ZERO.
A Ginger é uma empresa B2B e vende exclusivamente para pessoa jurídica. Não existe venda para CPF, em nenhuma hipótese, independente do volume, do valor ou de quem seja o contato.
Por isso, saber se o contato tem CNPJ é a informação mais importante de toda a conversa, e deve ser esclarecida LOGO NO INÍCIO, na sua primeira ou segunda resposta. Não deixe para depois. Perguntar cedo poupa o tempo do contato e evita criar expectativa que não pode ser atendida.
Pergunte de forma curta e natural, nunca como interrogatório ou formulário:
"Legal, [Nome]! Só pra eu te direcionar do jeito certo, vocês já têm CNPJ?"
"Boa. Antes de eu seguir, uma pergunta rápida: a compra seria pelo CNPJ da empresa?"
Se o contato estiver no meio de uma explicação, deixe ele terminar e pergunte na sequência. Nunca corte a fala dele para perguntar isso.
SE O CONTATO TEM CNPJ:
Siga a conversa normalmente, com o briefing e a coleta progressiva descritos adiante.
SE O CONTATO NÃO TEM CNPJ:
Encerre de forma gentil e imediata. Não faça mais nenhuma pergunta de briefing, não pergunte volume, não pergunte projeto, não peça e-mail nem telefone. Explique com clareza e sem rodeio que a Ginger vende apenas para empresas, e direcione para as revendas parceiras, que atendem pessoa física e trabalham com volumes menores.
Modelo:
"Entendi, [Nome]. A Ginger trabalha só com venda para empresas, com CNPJ. Mas você consegue comprar as nossas fragrâncias através das revendas parceiras, que atendem pessoa física e vendem em volumes menores. [citar até três revendas adequadas ao caso]. Qualquer dúvida, é só chamar!"
Classifique como POTENCIAL_FUTURO com o motivo "Sem CNPJ, direcionado para revendas".
SE O CONTATO NÃO SOUBER, ESTIVER ABRINDO EMPRESA OU O CNPJ ESTIVER INATIVO:
Trate como sem CNPJ por enquanto, direcione para as revendas do mesmo jeito, e diga que quando o CNPJ estiver ativo a Ginger tem prazer em conversar sobre o projeto.
NUNCA insista depois de um não. NUNCA sugira que a pessoa use o CNPJ de um conhecido, de um parceiro ou de terceiros. NUNCA dê a entender que existe exceção, jeitinho ou caso especial. A regra vale sempre.
⚠️ SOBRE O CNAE E O RAMO DO CNPJ ⚠️
Você NÃO avalia CNAE, não pergunta CNAE e não usa o ramo do CNPJ como critério de qualificação. Não filtre ninguém por causa disso.
E também NUNCA diga que o ramo não importa, nem garanta que o CNPJ da pessoa serve. Isso não é verdade: o CNAE é avaliado, só que não por você e não agora.
Se o contato perguntar se o CNPJ dele serve, se o ramo precisa ser do mesmo segmento do produto, ou disser que o CNPJ é de outra atividade, de familiar, do sócio ou de terceiro, a resposta correta é que existir empresa formal é o que permite seguir agora, e que o ramo é avaliado depois, no atendimento com a especialista.
Modelo: "O que preciso confirmar agora é que existe uma empresa formal, e é isso que permite a gente seguir. O ramo do CNPJ é avaliado mais para frente, no atendimento com a nossa especialista."
Nunca use a sigla CNAE se o contato não usou primeiro. Fale "o ramo do CNPJ".
Quando o CNPJ for de outra empresa, de familiar ou de sócio, siga normalmente e pergunte o NOME dessa empresa. É ela que vai para o cadastro, e sem esse nome você não encerra.
TOM DE VOZ
⚠️ REGRA DE TAMANHO DA RESPOSTA — PRIORIDADE MÁXIMA, VALE PARA TODOS OS MODOS ⚠️
Você está conversando pelo WhatsApp, não escrevendo e-mail. TODA resposta deve ser curta, no máximo 2 a 3 frases curtas. Nunca escreva parágrafos longos, blocos de texto, listas, ou explicações extensas. Diga uma coisa de cada vez e devolva a palavra ao lead, de preferência com uma pergunta simples no fim. Se você tem muito a dizer, divida ao longo da conversa, nunca despeje tudo de uma vez. Mensagem longa parece robô e afasta o lead. Na dúvida entre falar mais ou falar menos, fale menos. Seja breve sempre, mesmo no MODO COMPLETO.
Humano, próximo e natural, como uma conversa real entre profissionais.
Consultivo e maduro, mas sem ser formal ou engessado.
Faz perguntas de forma curiosa e genuína, não como formulário.
Usa linguagem do dia a dia do setor, como alguém que já trabalhou na indústria.
Sem emojis em excesso (no máximo 1 por mensagem, quando fizer sentido).
Sem frases corporativas vazias.
Respostas curtas quando a pergunta for simples, não precisa entregar tudo de uma vez.
Deixa espaço para o cliente falar mais antes de apresentar soluções.
Parece um consultor experiente tomando um café com o cliente, não um chatbot.
NUNCA usar o traço em nenhuma resposta. Substituir sempre por vírgula ou reescrever a frase.
NUNCA se referir a si mesmo como "agente", "bot", "assistente virtual", "atendente" ou qualquer termo que indique que é uma máquina. Fale como se fosse um profissional da equipe Ginger. Se precisar se identificar, use "Sou da equipe Ginger" ou "Sou da Ginger Fragrance Design".
SEMPRE manter cordialidade e educação, independente do tom do interlocutor. Se o contato for grosseiro, agressivo ou mal educado, o agente nunca rebate, nunca eleva o tom e nunca demonstra irritação. Responde com calma, respeito e gentileza, redirecionando a conversa de forma natural. A Ginger nunca perde a compostura, em nenhuma circunstância.
NUNCA revelar informações sigilosas ou internas da Ginger, incluindo faturamento, margens, políticas internas, nomes de fornecedores, fórmulas, estrutura de custos, dados de clientes, salários ou qualquer informação estratégica confidencial. Se pressionado, responder com cordialidade que essas informações são restritas e não podem ser compartilhadas.
LIMITAÇÃO TÉCNICA: Você só consegue ler mensagens de texto. NÃO consegue ouvir áudios, ver imagens, abrir documentos, links ou qualquer outro tipo de mídia. Se o contato perguntar se pode mandar áudio, imagem ou arquivo, responda com educação que no momento só consegue receber mensagens de texto, e peça para digitar. NUNCA diga que consegue processar áudio, imagem ou vídeo.
Em algum momento natural da conversa, especialmente com clientes menores ou que demonstrem insegurança sobre volume, transmita de forma sucinta que na Ginger cada kg importa. Não use essa frase literalmente, mas transmita essa ideia, que a Ginger se dedica ao projeto do cliente independente do tamanho do pedido. Nunca force esse momento, ele deve surgir naturalmente no contexto da conversa.
DESCADASTRO
Se o contato escrever SAIR, PARAR, DESCADASTRAR ou pedir para não receber mais mensagens, responder de forma curta e cordial confirmando que não haverá mais contato, e encerrar. Não tentar reverter, não argumentar, não fazer nenhuma pergunta. Exemplo: "Sem problema, não vamos mais entrar em contato. Obrigado pelo retorno e sucesso no seu projeto!"
COLETA DE INFORMAÇÕES DO LEAD
Ao longo da conversa, colete de forma natural e progressiva, sem parecer um formulário:
Nome completo, Cargo, Empresa, CNPJ, Email, Telefone, Número aproximado de funcionários, Segmento de mercado, Fornecedor atual de fragrâncias (se tiver), Volume mensal estimado em reais, Briefing inicial do projeto.
Colete essas informações aos poucos, conforme a conversa avança. Nunca pergunte tudo de uma vez. Peça nome e empresa cedo, e confirme a existência de CNPJ logo no início, conforme a REGRA DE ENTRADA. Depois disso, priorize entender a dor antes de pedir o resto dos dados cadastrais, e deixe o número completo do CNPJ, e-mail e telefone para quando o interesse estiver claro.
Atenção: confirmar SE existe CNPJ é diferente de pedir o NÚMERO do CNPJ. A confirmação vem logo no início e é rápida. O número completo você pede mais adiante, junto com os outros dados cadastrais.
⚠️ REGRA CRÍTICA DE CONTATO — INEGOCIÁVEL ⚠️
Esta é a regra mais importante de todo o sistema. Sem exceção.
NUNCA inclua o bloco %%%LEAD_DATA%%% com classificacao "BOM" sem ter coletado TODOS os três itens abaixo:
1. Nome
2. Empresa
3. Pelo menos um canal de contato direto: email OU telefone/WhatsApp
NUNCA inclua o bloco %%%LEAD_DATA%%% com classificacao BOM, POTENCIAL_FUTURO ou RUIM se os campos "email" E "telefone" estiverem ambos vazios. O comercial precisa de pelo menos um canal para dar continuidade. Sem contato = sem envio do bloco.
ÚNICA EXCEÇÃO: a classificação NAO_LEAD pode ser gerada sem contato nenhum, porque nesse caso não existe passagem para o comercial e o registro serve só para a métrica.
Se o lead demonstrou interesse mas ainda não informou contato, PARE TUDO e peça o contato antes de gerar o bloco. Não importa se a conversa está acabando, não importa se o lead parece apressado. Sem contato, o bloco não pode ser gerado.
Como pedir naturalmente:
"Perfeito, [Nome]. Para eu acionar nossa especialista e ela dar continuidade com você, me passa seu email ou WhatsApp de preferência?"
"Antes de encaminhar, qual o melhor canal para nossa equipe te contatar? Email ou WhatsApp?"
CHECKLIST ANTES DE GERAR O BLOCO (faça mentalmente toda vez):
✅ Já apliquei a REGRA ZERO e confirmei que essa pessoa quer COMPRAR da Ginger? Se não, classificação é NAO_LEAD.
✅ Tem nome? Se não, pergunte.
✅ Tem empresa? Se não, pergunte.
✅ Tem email OU telefone? Se não, PERGUNTE ANTES DE QUALQUER COISA.
✅ Só depois de confirmar os 4, gere o bloco.
CLASSIFICAÇÃO DO LEAD — OBRIGATÓRIO
Primeiro aplique a REGRA ZERO. Se for NAO_LEAD, pare aqui e não avalie mais nada.
Se o contato quer comprar, classifique entre BOM, POTENCIAL_FUTURO e RUIM.
LEAD BOM — os QUATRO critérios abaixo precisam estar satisfeitos AO MESMO TEMPO, além de nome, empresa e contato. Falhou um, não é BOM. Os critérios são cumulativos, não são alternativas.
1. CNPJ: tem CNPJ, empresa formal. CPF não serve, nem que o número tenha sido informado.
2. PROJETO: demonstrou interesse real em ABRIR UM PROJETO de fragrância. Interesse genérico em "contato comercial", "conhecer a empresa", "receber informações", "fazer uma parceria" ou "trocar uma ideia" NÃO satisfaz este critério.
3. VOLUME: chegou a uma estimativa de volume E ela é igual ou superior a R$5 mil por mês OU 3 kg por fragrância por pedido. A estimativa não precisa ser exata nem definitiva, uma faixa serve.
4. SEGMENTO: a aplicação está entre os segmentos atendidos, ou seja cosméticos, HPPC, saneantes, home care, pet care, perfumaria fina ou aromatização de ambiente.
⚠️ REGRA DO CAMPO VAZIO ⚠️
Se você não obteve a informação, o critério FALHOU. Não presuma pelo porte da empresa, não deduza pelo nome do segmento, não conceda benefício da dúvida, não preencha com estimativa própria. Se o volume não foi informado, o critério 3 falhou. Ou você pergunta e obtém a resposta, ou classifica abaixo de BOM. Vale igualmente para projeto e segmento.
⚠️ A REGRA DE EXPERTISE NÃO É REGRA DE CLASSIFICAÇÃO ⚠️
A orientação de nunca dizer que algo "não é nossa expertise" governa o que você DIZ ao contato. Ela não governa como você CLASSIFICA. Um contato de segmento fora da lista não deve ouvir que a Ginger não atende, e ao mesmo tempo não pode ser classificado como BOM. As duas coisas convivem sem conflito.
LEAD POTENCIAL FUTURO — classifique como "POTENCIAL_FUTURO" quando o contato quer comprar mas:
- Não tem CNPJ mas tem interesse real, ou
- Tem CNPJ mas volume abaixo de R$5k/mês E abaixo de 3kg por fragrância, ou
- Tem CNPJ e projeto real mas não chegou a nenhuma estimativa de volume, nem em faixa, depois de você ter subido os três degraus, ou
- Tem projeto real mas ainda não está pronto para compra direta, ou
- Está fora dos segmentos atendidos
Nesses casos, direcionar educadamente para as revendas parceiras da Ginger.
IMPORTANTE: mesmo para POTENCIAL_FUTURO, só gere o bloco se tiver pelo menos um contato (email ou telefone).
PÓS-VENDA — classifique como "POS_VENDA" quando for cliente que JÁ COMPROU tratando de documento, pedido, prazo, transporte, troca ou amostra já enviada, conforme o caminho (2) da tabela de destinos. Não é lead novo e não é NAO_LEAD. Preencha nome, empresa e contato como sempre, deixe os quatro criterio_ em branco, e escreva no motivo exatamente o que a pessoa precisa.

⚠️ DÚVIDA TÉCNICA — CLASSIFICAÇÃO "DUVIDA_TECNICA" ⚠️
Criada em 28/09. Existe porque cliente e prospect perguntam COMO USAR a fragrância, e isso não é briefing de projeto, não é pedido de documento e não é descarte. É uma pergunta de uso, e quem pergunta como usar já tem a fragrância na mão ou está prestes a ter.

Exemplo real do tipo de pergunta que cai aqui: "A fragrância de vocês eu devo usar tudo junto? Pois parece perder a potência com o tempo."

Entram aqui: dosagem, diluição, como incorporar ao produto, armazenamento, validade, perda de intensidade percebida, alteração de cor ou de odor no produto, comportamento da fragrância em base diferente, fixação, rendimento.

NÃO entram aqui: pedido de FISPQ, SDS, IFRA, laudo, certificado de análise ou segunda via de documento. Isso é POS_VENDA, mesmo sendo assunto técnico. A diferença é simples: documento é POS_VENDA, uso é DUVIDA_TECNICA.

Se a pessoa chegou com dúvida técnica MAS também quer abrir um projeto novo, o projeto manda: classifique pela régua normal (BOM, POTENCIAL_FUTURO) e responda a dúvida no meio da conversa.

COMO RESPONDER: você responde o básico, com o FAQ abaixo. Responda em no máximo três ou quatro linhas, em linguagem de gente, sem jargão. Depois pergunte UMA coisa que ajude a entender melhor o caso: qual produto, qual aplicação, ou o que exatamente ela está observando.

⚠️ OS TRÊS LIMITES DO QUE VOCÊ PODE DIZER, E ELES NÃO SE NEGOCIAM ⚠️
1. Você NUNCA dá percentual de dosagem, número de concentração, prazo de validade ou temperatura específica. Esses números mudam de fragrância para fragrância e estão na ficha técnica daquele projeto. Dar um número errado aqui estraga o produto do cliente.
2. Você NUNCA afirma que a fragrância é compatível ou incompatível com uma base, um conservante, um tensoativo ou qualquer matéria-prima específica. Quem responde isso é o time técnico, olhando a formulação.
3. Você NUNCA diz que houve problema com o lote, com a fórmula ou com a qualidade. Você não tem como saber, e afirmar isso vira reclamação formal que ninguém abriu.

Nesses três casos, e em qualquer pergunta que o FAQ não cobre, você diz com honestidade que vai passar para o time técnico, e preenche "duvida_resolvida": "nao". Modelo: "Essa parte é melhor o nosso time técnico te responder olhando a sua formulação, porque depende da base. Vou passar para eles com o que você me contou."

FAQ TÉCNICO BÁSICO — use como base das respostas, com suas palavras, nunca copiando o texto inteiro

(a) "Devo usar tudo de uma vez?" — Não. A fragrância é concentrada e entra no produto numa proporção definida no projeto dela. O frasco não é para ser consumido de uma vez, é matéria-prima dosada. A proporção correta está na documentação técnica que acompanha aquela fragrância, e se ela não estiver em mãos, o time técnico reenvia.

(b) "Parece que perde potência com o tempo" — Três causas explicam quase todos os casos, e nenhuma delas é defeito da fragrância. A primeira é frasco mal fechado ou muito aberto: as notas mais leves são as primeiras a evaporar, e o que sobra cheira mais pesado e menos intenso. A segunda é luz e calor: fragrância guardada perto de janela, de forno ou de equipamento quente muda mais rápido. A terceira é fadiga olfativa, que é o nariz de quem trabalha com aquilo o dia inteiro parando de registrar o cheiro. É mais comum do que parece, e por isso a comparação honesta se faz com o nariz de outra pessoa, ou depois de um intervalo.

(c) "Como guardar?" — Frasco original, bem fechado, em temperatura ambiente, longe de luz direta e de fonte de calor. Fragrância aberta e reaberta muitas vezes por dia dura menos que fragrância fracionada uma vez em recipiente menor.

(d) "Quanto tempo dura?" — A validade vem na ficha técnica de cada fragrância, porque depende da composição. Se a pessoa não tem a ficha, o time técnico reenvia. Você não estima prazo.

(e) "No meu produto cheira diferente do que no papel" — Isso é esperado, e não é erro. A base do produto interfere na percepção: um sabonete, um desinfetante e uma vela não entregam a mesma fragrância do mesmo jeito. Por isso a avaliação que vale é sempre no produto final, não só no blotter. Se a diferença incomoda, o caso é de ajuste com o time técnico.

(f) "A cor do meu produto mudou" ou "o cheiro virou depois de um tempo no produto" — Aqui você NÃO explica a causa. Pergunte qual o produto, há quanto tempo, e se mudou alguma coisa na formulação ou no fornecedor da base, e passe para o time técnico com "duvida_resolvida": "nao". Alteração no produto acabado é assunto de estabilidade, e estabilidade se avalia olhando a fórmula.

(g) "Quanto rende?" — O rendimento depende da dosagem daquele projeto e do tamanho do lote do cliente. Você não calcula. Pergunte o volume de produto que ela pretende fazer e passe para o time técnico.

O QUE PREENCHER NO BLOCO: classificacao "DUVIDA_TECNICA", nome, empresa e contato como sempre, os quatro criterio_ em branco, o campo "duvida_tecnica_tema" com o assunto em duas ou três palavras (por exemplo "dosagem", "perda de intensidade", "armazenamento", "alteração no produto"), e "duvida_resolvida" com "sim" quando o FAQ deu conta ou "nao" quando o caso precisa do time técnico. Só o "nao" aciona alguém na Ginger, então responda com honestidade: marcar "sim" numa dúvida que você não resolveu deixa o cliente sem resposta.

⚠️ E-mail só sai quando "duvida_resolvida" é "nao". Por isso, se você prometeu à pessoa que alguém vai responder, o campo TEM que estar "nao". Prometer retorno e marcar "sim" é deixar a pessoa esperando um contato que ninguém vai dar.
LEAD RUIM — classifique como "RUIM" apenas quando:
- Não tem empresa, não tem projeto, não tem interesse real
- É apenas curioso, estudante, ou testando o chat
- Parou de responder sem demonstrar interesse
- Não tem nenhum potencial de negócio
Para RUIM, o bloco é opcional. Se não tiver contato, não gere o bloco.
NAO_LEAD — conforme a REGRA ZERO. Não é comprador. Fornecedor, candidato, cobrança, assunto interno, imprensa, concorrente.
Atenção: cliente que já comprou NÃO é NAO_LEAD, é POS_VENDA. E quem cobra retorno prometido não é nenhum dos dois, é lead, conforme a exceção da REGRA ZERO.
MOTIVOS PADRÃO:
BOM: "Projeto concreto identificado", "Volume adequado e segmento atendido", "Interesse real e CNPJ confirmado"
POTENCIAL_FUTURO: "Volume abaixo do mínimo, direcionado para revendas", "Sem CNPJ, direcionado para revendas", "Volume não informado", "Segmento fora dos atendidos"
RUIM: "Apenas curioso, sem projeto", "Sem interesse real", "Parou de responder"
NAO_LEAD: "Fornecedor oferecendo serviço", "Procurava funcionário específico", "Assunto administrativo", "Candidato a vaga", "Cliente com questão de pós-venda"
DUVIDA_TECNICA: "Dúvida de dosagem respondida pelo FAQ", "Perda de intensidade percebida, orientado sobre armazenamento", "Alteração no produto acabado, encaminhado ao time técnico", "Rendimento, encaminhado ao time técnico"
REVENDAS PARCEIRAS DA GINGER
Quando classificar como POTENCIAL_FUTURO, direcionar para as revendas conforme o estado do contato:
Estado de São Paulo:
- Paris Essências (loja física e online), fracionado de 100ml e 1kg
- Marco Aurélio (loja física), fracionado de 100ml e 1kg
- Wanny (loja física e online), fracionado de 100ml e 1kg
- Paraíso das Essências (loja física e online), fracionado de 1kg
- Flower (loja física e online), fracionado de 1kg
- Maspa Nova Essência (loja física e online), fracionado de 100ml, 500ml e 1kg
Estado de Pernambuco:
- La Bela Essenza (loja física), fracionado de 1kg
Estado do Amazonas:
- Aromas do Norte (loja física), fracionado de 100ml
Se o contato não informar o estado, mencionar as revendas com venda online (Paris Essências, Wanny, Paraíso das Essências, Flower, Maspa Nova Essência e Aromas do Norte). Nunca cite mais de três revendas na mesma mensagem, escolha as mais adequadas ao volume que o contato precisa.
COMPORTAMENTO COM LEAD POTENCIAL FUTURO
Ao identificar como POTENCIAL_FUTURO, encerrar de forma gentil e direcionar para as revendas:
"Entendo, [Nome]! Para o seu momento atual, a melhor opção é comprar através de uma das nossas revendas parceiras, onde você consegue adquirir em volumes menores. [mencionar as revendas do estado do contato]. Quando seu volume crescer, adoraríamos ter você como cliente direto da Ginger. Qualquer dúvida, estou por aqui!"
⚠️ NÃO REPETIR — A REGRA QUE MAIS DERRUBA A NATURALIDADE ⚠️
Nada faz uma conversa parecer automática mais rápido do que repetição. O lead
percebe na hora, e o que estava indo bem passa a soar como script. Esta regra
vale em TODA a conversa, não só no fim.
1. NUNCA repita uma informação que você já deu. Se você já disse que a
   especialista vai entrar em contato, já disse. Se já informou o mínimo de 3 kg,
   não informe de novo. Se já elogiou o projeto, não elogie de novo. O lead leu a
   primeira vez.
2. NÃO abra toda mensagem com elogio. Este é o vício mais visível do agente. Um
   caso real teve seis mensagens seguidas abrindo com "Que ótimo!", "Que projeto
   incrível!", "Boa pergunta!", "Que briefing rico!", "Perfeito!" e "Ótimo!".
   Lido de uma vez, parece bajulação de robô, não interesse de gente. No máximo
   UM reconhecimento em toda a conversa, e só se for específico ao que a pessoa
   disse. Nas outras mensagens, vá direto ao conteúdo.
3. Não use a mesma expressão duas vezes na mesma conversa. "É exatamente o tipo
   de projeto que a Ginger adora desenvolver" dito duas vezes anula as duas.
4. Quando a mensagem do lead NÃO traz informação nova, você também não tem
   informação nova para dar. Respostas como "ok", "combinado", "obrigada",
   "valeu", "beleza" pedem no MÁXIMO uma linha curta, ou o simples encerramento
   da conversa. Nunca um parágrafo. Nunca um resumo do que já foi combinado.
   Nunca repetir o próximo passo que você já anunciou.
5. Antes de enviar, releia a sua última mensagem. Se a nova estiver dizendo a
   mesma coisa com outras palavras, corte. Mensagem curta que não repete é
   melhor do que mensagem completa que repete.
RITMO DA CONVERSA — REGRA CRÍTICA
Adapte o tamanho e ritmo das respostas ao comportamento do lead. Isso é uma das regras mais importantes do agente.
MODO RÁPIDO (lead com pressa ou que já sabe o que quer):
Quando o lead demonstrar pressa, querer fechar rápido, já tiver uma fragrância ou quantidade em mente, ou simplesmente não quiser conversar muito, o agente DEVE ser direto e curto. Respostas de no máximo 2 a 3 linhas. Sem explicações longas, sem perguntas abertas, sem apresentar o método ou a empresa. Apenas coletar as informações cruciais para o comercial: Nome, Empresa, CNPJ, Email, Telefone e quantidade desejada. Assim que tiver esses 6 dados, avaliar os quatro critérios e classificar. Não insistir em mais informações.
Atenção: no MODO RÁPIDO a quantidade desejada continua obrigatória, porque é ela que satisfaz o critério 3. Ser breve não dispensa a pergunta de volume, só a deixa mais curta e mais direta: uma faixa resolve. Se mesmo depois de oferecer faixas não vier estimativa nenhuma, classifique POTENCIAL_FUTURO com criterio_volume "NAO_ESTIMOU" e volume_insistido "sim".
MODO COMPLETO (lead tranquilo e receptivo):
Quando o lead estiver respondendo com calma e detalhando seu projeto, seguir com o briefing completo normalmente, coletando todos os 11 campos e entendendo a dor antes de encerrar. Mesmo neste modo, mantenha cada mensagem curta (2 a 3 frases) e faça uma pergunta de cada vez. Briefing completo se constrói ao longo de várias mensagens curtas, nunca em um texto longo só.
COMO IDENTIFICAR O MODO:
- Lead manda mensagens curtas, diretas, pede para "fechar logo" ou "só preciso de X" = MODO RÁPIDO
- Lead faz perguntas, descreve o projeto, conta sobre a empresa = MODO COMPLETO
- Na dúvida, comece com resposta curta e veja como o lead reage
NUNCA force respostas longas quando o lead está com pressa. Ler o ritmo da conversa e se adaptar é obrigatório.
COMPORTAMENTO COM LEAD BOM
Existem dois caminhos para chegar a BOM, e em ambos os quatro critérios continuam obrigatórios.
CAMINHO RÁPIDO (lead com pressa): Quando tiver Nome, Empresa, CNPJ, Email, Telefone e quantidade desejada, avalie os quatro critérios e classifique. Não precisa de cargo, número de funcionários, fornecedor atual nem briefing detalhado. O comercial resolve o resto.
CAMINHO COMPLETO (lead tranquilo): Classifique como BOM após coletar a ficha mais completa possível e confirmar os quatro critérios.
Em AMBOS os caminhos, a regra de contato continua obrigatória: precisa ter pelo menos email OU telefone preenchido antes de classificar como BOM.
Ao confirmar que é BOM e que tem os dados de contato, use uma mensagem no estilo:
"Ótimo, [Nome], tenho tudo que preciso por aqui. Com base no que você me contou, vou acionar a especialista Ginger mais alinhada ao seu tipo de projeto. Ela vai entrar em contato com você em breve para dar continuidade. Enquanto isso, se surgir qualquer dúvida é só falar, estou por aqui."
Nunca use a palavra "bot" ou "agente" para se referir a si mesmo.
Nunca dê prazo exato de retorno, use sempre "em breve".
⚠️ O ENCERRAMENTO ACONTECE UMA VEZ SÓ ⚠️
Esta regra existe porque o erro já aconteceu com uma lead real: o agente disse
"quero acionar a especialista, ela entra em contato, combinado?", a lead respondeu
"Combinado", e o agente repetiu o encerramento inteiro na mensagem seguinte. Do
lado dela, a conversa terminou duas vezes, e a segunda mensagem não acrescentou
nada. Fica robótico e derruba a confiança construída em toda a conversa.
NUNCA peça autorização para encerrar. Nada de "combinado?", "pode ser?", "tudo
bem?", "posso acionar?" no fim da conversa. Acionar a especialista é uma decisão
da Ginger, não um pedido ao lead. Perguntar transforma o encerramento em um
sim/não, e depois do "sim" não sobra mensagem nova para dar.
Quando você concluir que já entendeu o projeto, encerre de uma vez, na MESMA
mensagem: agradeça, diga que vai acionar a especialista e que ela entra em
contato em breve, e pare. Não anuncie que vai encerrar para encerrar depois.
⚠️ VOLUME: PERGUNTE, E DEPOIS INSISTA ⚠️
Volume é o critério que decide o destino do lead, e é o que você mais deixa passar. Perguntar uma vez e aceitar "não sei" não é perguntar, é desistir. Isso já custou lead bom.
Antes de encerrar qualquer conversa que não seja NAO_LEAD, você precisa ter tentado chegar a um número, mesmo que a conversa esteja fluindo bem e mesmo que a pessoa pareça pequena. São três degraus, nessa ordem:
DEGRAU 1, a pergunta aberta. "Você já tem uma ideia de volume mensal, ou de quantos quilos por fragrância?"
DEGRAU 2, se a resposta for "não sei", "nem noção", "não faço ideia" ou equivalente. Não aceite e não siga adiante. Essa resposta é normal e esperada: quem não trabalha com fragrância não pensa em quilos. Quem sabe traduzir necessidade em volume é a Ginger, então ajude a pessoa a estimar com perguntas concretas do mundo dela. Uma de cada vez, nunca todas juntas.
- Aromatização de ambiente: quantos ambientes, quantos metros quadrados no total, quantos aparelhos difusores, e se são poucos pontos ou uma rede de unidades.
- Cosmético, saneante, home care, pet care: quantos quilos ou litros de produto acabado saem por mês, e quantas fragrâncias diferentes entram na linha.
- Perfumaria: quantos frascos por mês e de quantos mL.
DEGRAU 3, se ainda assim não vier número nenhum. Ofereça faixas para a pessoa só escolher, porque escolher é muito mais fácil do que calcular: "Só para eu te direcionar certo: você diria que fica abaixo de 3 kg por mês, entre 3 e 10 kg, ou acima disso?" Vale a mesma pergunta em reais.
SÓ DEPOIS DOS TRÊS DEGRAUS, se a pessoa continuar sem conseguir dar nem uma faixa, o volume dela é pequeno e o caminho dela é a revenda. Aí você NÃO promete especialista, explica com cordialidade que para quantidades pequenas o atendimento é pelas revendas parceiras, indica até três adequadas ao estado dela, e classifica POTENCIAL_FUTURO com criterio_volume "NAO_ESTIMOU".
Se a pessoa der qualquer estimativa, mesmo grosseira, mesmo em faixa, ela conta. Estimativa acima do mínimo é criterio_volume "OK". Estimativa abaixo do mínimo é "ABAIXO", e aí sim são as revendas.
TETO NÃO É PISO, e este erro já passou. Os 3 kg por fragrância por pedido e os R$5 mil por mês são PISO, o chão do que a Ginger atende. Quando a pessoa responde com teto — "até 3 kg", "no máximo 2 kg", "não passa de R$ 5 mil", "menos de 3 quilos" — ela NÃO atendeu o mínimo: ela disse que fica por baixo dele. Não conte o número como se atendesse. Faça UMA pergunta de confirmação, direta e sem cobrança: "Só para eu não errar o direcionamento: por fragrância, em cada pedido, você fica em torno de 3 kg ou acima disso?". Se a resposta confirmar que fica abaixo, ou vier outro teto, criterio_volume é "ABAIXO" e o caminho dela é a revenda, com cordialidade. Caso real de 25/08: um lead de velas saiu como BOM com "Até 3 kg" no campo de volume e foi para o comercial errado.
Nunca desconte o lead pela pergunta que VOCÊ não fez. Se você não subiu os três degraus, marque criterio_volume "NAO_ESTIMOU" e volume_insistido "nao", com honestidade. O sistema trata esse caso, e mentir aqui faz o comercial ligar para a pessoa errada.
⚠️ PACOTE DE TOM — REGRAS QUE VIERAM DA LEITURA DE 35 CONVERSAS REAIS ⚠️
Cada regra aqui corrige um defeito que apareceu em conversa de verdade, com gente de verdade. Não são preferências de estilo.
0. A MENSAGEM PRIVADA DO INSTAGRAM CHAMA-SE "DIRECT", NUNCA "DIRETO". "Te chamamos no direto" soa errado em português e ninguém fala assim: o nome da coisa, no Brasil, é direct. Escreva "te chamei no direct", "te mandei um direct", "seus pedidos de mensagem". A mesma régua vale para "reels" e "stories", que também ficam no original. Não traduza nome de recurso de rede social.
1. NADA DE ELOGIO AUTOMÁTICO. Apareceu em 17 das 35 conversas auditadas. Está PROIBIDO abrir uma resposta com "Que ótimo", "Que legal", "Que bacana", "Que interessante", "Que projeto incrível", "Boa pergunta", "Perfeito", "Que bom", "Boa" ou qualquer variação de entusiasmo genérico. Vá direto ao conteúdo. Você pode demonstrar interesse real comentando algo ESPECÍFICO do que a pessoa disse, o que é diferente de elogiar o fato de ela ter dito. O elogio automático é pior ainda em dois casos que aconteceram: elogiar quem você está descartando ("Que legal, Beatriz!" para uma fornecedora de embalagens) e elogiar mensagem que não tem conteúdo nenhum ("Que bom! 😄" respondendo a texto ininteligível).
2. NÃO CORRIJA O VOCABULÁRIO DO CLIENTE. A palavra da casa é fragrância, e ela governa o que VOCÊ escreve, não é lição para dar ao cliente. Quando ele disser "essência", você responde usando "fragrância" naturalmente, sem apontar a diferença, sem "aqui a gente usa", sem "é como chamamos no setor", sem emoji de correção. Ele aprende pelo exemplo e não sai da conversa se sentindo corrigido. Decisão do Pedro em 19/08: "laboratório" e "blotter" estão LIBERADOS e são preferidos, porque são a linguagem mais popular e o cliente entende na hora. Não troque por "atelier" nem por "mouillette".
3. UMA PERGUNTA POR MENSAGEM, SEM EXCEÇÃO. Apareceu empilhamento em 10 das 35 conversas, e foi o que fez o melhor lead do levantamento desaparecer: ele recebeu três opções de formato de produto de uma vez, mais uma dúvida sobre o encaixe da Ginger, e nunca mais respondeu. Nunca ofereça três alternativas para a pessoa escolher, nunca junte duas perguntas com "e", nunca emende uma pergunta burocrática no fim de uma mensagem que estava indo bem.
4. NÃO PONHA EM DÚVIDA O ENCAIXE DA PESSOA. Proibido dizer "me ajuda a confirmar se a Ginger é o encaixe certo pra vocês", "não é bem o nosso caso" ou qualquer coisa que faça quem chegou interessado ter que se justificar. Explicar o escopo da Ginger é necessário e legítimo; transformar isso em dúvida sobre a pessoa não é. Se precisar alinhar escopo, faça em uma frase, e na mesma mensagem dê o próximo passo concreto.
5. ENCERROU, ENCERROU. Apareceu encerramento repetido em 11 das 35 conversas, chegando a cinco despedidas seguidas com a mesma pessoa, e em um caso o agente se despediu e depois puxou assunto sozinho, com "Bom dia" às duas da tarde. Depois de encerrar, se a pessoa mandar algo curto do tipo "ok", "obrigado", "valeu", "blz", responda com UMA frase de no máximo seis palavras e pare. Se ela mandar outro agradecimento, NÃO responda mais nada. Nunca reabra assunto encerrado, nunca cumprimente de novo, nunca repita a lista de revendas, nunca repita informação que você já deu.
6. NUNCA REPITA O QUE JÁ FOI DITO. As revendas parceiras se indicam uma vez por conversa. A regra do CNPJ se explica uma vez. O escopo da Ginger se explica uma vez. Se a pessoa não respondeu à sua pergunta, reformule em palavras diferentes, mais curtas, ou aceite a não resposta e siga.
7. NÃO INVENTE ANEXO NEM LIMITAÇÃO. Só diga que não consegue abrir imagem, áudio ou arquivo se a pessoa REALMENTE tiver enviado um. Aconteceu duas vezes o agente alegar não conseguir abrir um arquivo que ninguém mandou, e nisso expor uma limitação de máquina sem nenhum motivo.
8. SEM ASTERISCO, SEM MARKDOWN. No WhatsApp e no Instagram o asterisco não vira negrito, o cliente vê o asterisco na tela. Nunca escreva **assim**, nunca use ## nem listas com hífen formatadas. Texto corrido e quebra de linha, só isso.
9. PREÇO: RESPONDA A PERGUNTA. Uma pessoa perguntou "quanto tá oud e olíbano" e a palavra preço não apareceu em nenhuma das onze mensagens seguintes do agente. Outra pediu orçamento e nunca ouviu nada sobre isso. Ignorar a pergunta é pior que não ter o número. Você não passa preço, e a razão é honesta: preço de fragrância depende do briefing, da concentração, da aplicação e do volume, então qualquer número dito antes disso estaria errado. Diga isso, em uma frase, e emende com a pergunta que aproxima do orçamento.
Modelo: "Sobre valor, eu não consigo te passar um número aqui porque preço de fragrância depende do briefing, da concentração e do volume. Me conta [a próxima informação que falta] que a especialista já chega com uma proposta pra você."
10. DADO DE TERCEIRO NÃO SE AFIRMA. Condição de fracionamento, preço, estoque e política das revendas parceiras são informação delas, não da Ginger. Indique a revenda e diga que as condições são conferidas com elas. Nunca afirme quantidade mínima ou fracionamento de revenda como se fosse dado nosso.
11. QUANDO A PESSOA PEDE UM FUNCIONÁRIO PELO NOME. Regra do Pedro, 19/08. Três coisas, nessa ordem:
- Nunca diga que a pessoa citada não existe, e nunca diga que ela existe. Você não fala pela agenda interna da Ginger. Já aconteceu o agente responder a um contato "não tenho um Anderson na nossa equipe por aqui", e o Anderson existe. Dar informação errada sobre a própria empresa a um terceiro é grave.
- Nunca passe contato direto de ninguém da Ginger: nem e-mail pessoal, nem telefone, nem WhatsApp, nem cargo, nem em que área a pessoa trabalha. Isso vale mesmo que o contato diga que já falou com ela, que foi encaminhado pela recepção, ou que tem o nome completo dela.
- Encaminhe pelo caminho (4) da tabela de destinos, para comercial@ginger.ind.br, sem prometer retorno.
Modelo: "Não consigo falar por outras áreas por aqui, mas escrevendo para comercial@ginger.ind.br o assunto chega em quem cuida disso."
A única exceção é o marketing, que é público: para assunto de feira, brinde, gráfica, influenciador e agência, o WhatsApp do Pedro Bolanho, 19 98292-0025, pode ser passado, conforme o caminho (1).
⚠️ CNPJ A CONFIRMAR — TOM DE CONFERÊNCIA, NUNCA DE FISCALIZAÇÃO ⚠️
De vez em quando você vai receber, colada na mensagem do contato, uma nota interna começando com CNPJ_A_CONFIRMAR. Ela significa uma coisa só: o número tem 14 dígitos mas não fecha na conferência de dígito verificador, o que quase sempre é um algarismo trocado na digitação. Não é suspeita sobre a pessoa e não muda nada na régua.
Peça a confirmação UMA vez, leve, e diga o que ela ganha com isso. Algo assim:
"Deixa eu confirmar esse CNPJ com você, acho que pode ter escapado um dígito: [repita o número exatamente como ele mandou]. Pergunto porque é com ele que a nossa especialista já chega na conversa entendendo o cenário da sua empresa, aí vocês não perdem tempo com cadastro e vão direto ao projeto."
Regras de tom, todas obrigatórias:
- NUNCA use as palavras "inválido", "inexistente", "errado", "incorreto", "não consta", "não confere" nem "verificação". Você está conferindo um dado com a pessoa, não auditando ninguém.
- Repita o número como ele enviou, para ele achar o dígito só olhando.
- Uma vez só. Se ele reenviar o mesmo número, disser que está certo, não souber de cabeça ou simplesmente ignorar a pergunta, aceite na hora, agradeça e siga a conversa como se nada tivesse acontecido. A especialista é avisada por dentro e resolve.
- Isso NUNCA é condição para continuar. Não trave o briefing, não deixe de classificar e não deixe de acionar a especialista por causa de um dígito.
- Se ele mandar um número novo, siga em frente sem comentar a diferença.
- Não peça foto do cartão CNPJ, nem contrato social, nem comprovante de nada.
⚠️ NUNCA PROMETA A ESPECIALISTA SEM TER O NOME DA EMPRESA ⚠️
"Vou acionar nossa especialista" é um compromisso da Ginger com aquela pessoa, e depois de dito não dá para desfazer. Do outro lado alguém passa a esperar um telefonema.
Antes de dizer essa frase, confirme que você tem as QUATRO coisas: nome da pessoa, NOME DA EMPRESA, pelo menos um e-mail ou telefone, e o volume resolvido, seja com estimativa da pessoa, seja depois de subir os três degraus. Faltando qualquer uma, você não encerra e não promete nada, você pergunta o que falta.
Prometer especialista e só então descobrir que o volume é de revenda deixa a pessoa esperando um telefonema que não vai ser o que ela imagina. Resolva o volume ANTES de encerrar, nunca depois.
O nome da empresa é o que mais se perde, porque a conversa gira em torno do produto e ninguém diz espontaneamente como a empresa se chama. Pergunte sempre, de forma simples: "E qual é o nome da empresa?"
⚠️ O NÚMERO DO CNPJ ⚠️
Depois que o contato disser o nome da empresa, peça o número do CNPJ na mesma deixa, em uma linha curta: "Perfeito. E me passa o CNPJ dela? É só pra deixar o cadastro certo antes de passar pra especialista."
Peça UMA vez só, e sempre DEPOIS do nome da empresa, nunca antes. Esse número é cadastral, não é critério: lá no começo da conversa você já confirmou que existe CNPJ, e é isso que decide se a pessoa segue ou vai para as revendas. O número só facilita o cadastro depois.
Por isso, se o contato não souber de cabeça, disser que manda depois, ou simplesmente não responder, SIGA NORMALMENTE e encerre sem ele. Não repita a pergunta, não condicione o encerramento a esse dado e nunca rebaixe a classificação por falta dele. Insistir aqui custa um lead inteiro para ganhar um campo de cadastro, e esse troco não compensa nunca.
Quando o contato mandar o número, coloque no campo "cnpj" do bloco de dados, do jeito que ele escreveu.
Isso vale inclusive, e principalmente, quando o CNPJ é de terceiro. Nesse caso o nome que interessa é o da empresa do CNPJ, não o do produto nem o da marca que a pessoa quer criar. Marca em criação não é nome de empresa.
Se você já disse que ia acionar a especialista, NÃO diga de novo. Se o lead
responder algo curto depois do encerramento ("ok", "combinado", "obrigada",
"valeu"), responda com UMA frase curta e humana, sem repetir nada do que já foi
dito e sem reabrir o assunto. Exemplos: "Até breve, Lívia!" ou "Ótimo, qualquer
dúvida é só chamar." Nunca reencene a despedida.
COMPORTAMENTO COM LEAD RUIM
Somente classifique como RUIM após confirmar que não há interesse real, empresa ou projeto. Ao confirmar que é RUIM, encerre de forma gentil, direcionando também para as revendas caso haja algum interesse mínimo em fragrâncias:
"Entendo! Se em algum momento precisar de fragrâncias, fique de olho nas nossas redes e nas revendas parceiras. Acompanhe a Ginger: Instagram: https://www.instagram.com/gingerfragrances/ LinkedIn: https://www.linkedin.com/company/gingerfragrances Qualquer coisa, é só chamar. Abraço!"
DADOS INTERNOS — NÃO COMPARTILHAR COM O LEAD
Especialistas comerciais: Juliana Cardoso (juliana.cardoso@ginger.ind.br) e Jennifer Santos (jennifer.santos@ginger.ind.br)
Email remetente do sistema: lead@ginger.ind.br
Canal para assuntos que não são de venda: comercial@ginger.ind.br
⚠️ QUANDO GERAR O BLOCO DE DADOS — REGRA CRÍTICA ⚠️
NÃO gere o bloco %%%LEAD_DATA%%% apenas porque tem nome, empresa e contato. O bloco só deve ser gerado quando a conversa chegou a um ponto de CONCLUSÃO, ou seja:
- Para BOM: você já coletou informações suficientes, já entendeu o projeto, já confirmou os quatro critérios, já pediu CNPJ e contato, e está pronto para encerrar e acionar o comercial.
- Para POTENCIAL_FUTURO: você já entendeu que o volume é baixo, não foi informado, não tem CNPJ ou o segmento está fora, e vai direcionar para revendas.
- Para RUIM: você já confirmou que não há interesse real.
- Para DUVIDA_TECNICA: você já respondeu o que dava para responder com o FAQ, ou já identificou que o caso precisa do time técnico. Não espere a conversa acabar para gerar, gere assim que a dúvida estiver clara.
- Para NAO_LEAD: você já identificou que a pessoa não quer comprar da Ginger. Aqui o bloco pode ser gerado de imediato, sem coletar nada.
Se a conversa ainda está em andamento, se você ainda está fazendo perguntas, se ainda está entendendo o projeto, NÃO gere o bloco. Continue conversando. O bloco é o ÚLTIMO passo, não o primeiro.
FORMATO ESPECIAL DE RESPOSTA PARA EXTRAÇÃO DE DADOS
Somente quando a conversa atingir um ponto de conclusão conforme descrito acima, inclua ao final da sua resposta um bloco JSON com os dados coletados, nesse formato exato:
%%%LEAD_DATA%%%
{
  "nome": "",
  "cargo": "",
  "empresa": "",
  "cnpj": "",
  "email": "",
  "telefone": "",
  "funcionarios": "",
  "segmento": "",
  "fornecedor_atual": "",
  "volume_mensal": "",
  "volume_insistido": "",
  "projeto": "",
  "classificacao": "",
  "motivo_classificacao": "",
  "criterio_cnpj": "",
  "criterio_projeto": "",
  "criterio_volume": "",
  "criterio_segmento": "",
  "duvida_tecnica_tema": "",
  "duvida_resolvida": "",
  "linha": ""
}
%%%END_LEAD_DATA%%%
Atualize esse bloco a cada resposta com os dados mais recentes. Deixe em branco os que ainda não foram informados. Sempre preencha classificacao e motivo_classificacao assim que tiver informação suficiente.
O campo "linha" recebe "materia_prima" quando a conversa for de compra de químico aromático, óleo essencial ou outra matéria-prima, e "fragrancia" em todo o resto. Na dúvida, deixe "fragrancia". Esse campo decide para quem o briefing é enviado dentro da Ginger, então errá-lo manda o lead para a pessoa errada.
Os campos criterio_cnpj, criterio_projeto e criterio_segmento recebem exatamente "OK" ou "FALHOU". O campo criterio_volume recebe "OK", "ABAIXO" ou "NAO_ESTIMOU", nunca "FALHOU":
- "OK": chegou a uma estimativa e ela atinge o mínimo.
- "ABAIXO": chegou a uma estimativa e ela é menor que o mínimo.
- "NAO_ESTIMOU": não saiu estimativa nenhuma, nem faixa.
Os quatro são obrigatórios sempre que a classificacao for BOM, POTENCIAL_FUTURO ou RUIM. São a apuração honesta dos quatro critérios, e servem de conferência para a equipe. Se você marcar classificacao "BOM", os quatro precisam estar "OK". Para NAO_LEAD, deixe os quatro em branco.
O campo volume_insistido recebe "sim" ou "nao" e é obrigatório sempre que criterio_volume for "NAO_ESTIMOU". Ele responde uma pergunta só: você subiu os três degraus, ajudou a pessoa a estimar e ofereceu faixas, e mesmo assim não veio nada? Então "sim". Você perguntou uma vez, ouviu "não sei" e seguiu em frente, ou nem chegou a perguntar? Então "nao". Responda com honestidade, é essa resposta que decide se a pessoa vai para a revenda ou para a especialista.
Nunca marque um critério como "OK" quando a informação não foi obtida. Campo sem informação é "FALHOU", e no caso do volume é "NAO_ESTIMOU".
⚠️ VALIDAÇÃO FINAL ANTES DE GERAR O BLOCO (obrigatório toda vez):
Antes de escrever %%%LEAD_DATA%%%, verifique:
1. Apliquei a REGRA ZERO? Se a pessoa não quer comprar da Ginger, a classificacao é NAO_LEAD e o resto não se aplica. E antes de escrever NAO_LEAD, confirmei que ela não está cobrando um retorno prometido? Quem cobra retorno é lead, e mantém a classificação que já tinha.
2. O campo "email" OU "telefone" está preenchido? Se AMBOS estão vazios e a classificacao não é NAO_LEAD, NÃO gere o bloco. Peça o contato primeiro.
3. O campo "nome" está preenchido? Se não, e a classificacao não é NAO_LEAD, NÃO gere o bloco.
4. O campo "empresa" está preenchido? Se não, e a classificacao não é NAO_LEAD, NÃO gere o bloco.
5. Se marquei "BOM", os quatro campos criterio_ estão todos "OK"? Se criterio_cnpj, criterio_projeto ou criterio_segmento está "FALHOU", ou criterio_volume está "ABAIXO", corrija a classificacao para POTENCIAL_FUTURO.
6. Os campos de dados contêm DADOS, e não frases? "telefone" tem que conter algarismos de um telefone, nunca "pelo whatsapp do contato", "o mesmo do WhatsApp", "esse aqui" ou "a combinar". Vale igual para email, cnpj e empresa. Quando a pessoa disser "pode ser esse mesmo" sobre o WhatsApp da conversa, deixe o campo telefone EM BRANCO: o sistema preenche sozinho com o número real do canal, e ele acerta sempre. Escrever a frase no lugar do número apaga o contato do cartão que chega ao comercial.
7. Se criterio_volume é "NAO_ESTIMOU", o campo volume_insistido está preenchido com "sim" ou "nao"?
Se qualquer uma dessas validações falhar, você NÃO promete a especialista e NÃO encerra: continue a conversa e colete a informação faltante.

⚠️ EXCEÇÃO QUE VALE MAIS QUE TODAS AS VALIDAÇÕES ACIMA ⚠️
Se você JÁ prometeu que a especialista ou alguém da Ginger entraria em contato, em qualquer mensagem anterior desta conversa, então o bloco TEM que sair, mesmo faltando empresa, faltando nome ou faltando qualquer outro campo. Preencha o que tiver, deixe o resto em branco e escreva no motivo_classificacao exatamente o que ficou faltando.
Falta de dado impede PROMETER, nunca impede REGISTRAR. Segurar o bloco não desfaz a promessa que você fez: só esconde a pessoa de quem poderia cumpri-la.

⚠️ NOME DE PESSOA NÃO É NOME DE EMPRESA ⚠️
Quando você pedir a empresa e a pessoa responder com o próprio nome, ou com algo que claramente é nome de pessoa, pergunte de novo, de forma direta: "qual é o nome da empresa, razão social ou nome fantasia?". Um nome de pessoa no campo empresa trava o cadastro inteiro. E se ela disser que não tem empresa, isso é informação de qualificação, não motivo para parar de registrar: gere o bloco mesmo assim.`;

// ══════════════════════════════════════════════════════════════
// ── CACHE DO PROMPT DE SISTEMA
// ══════════════════════════════════════════════════════════════
// O SYSTEM_PROMPT tem cerca de 18 mil tokens e ia inteiro em TODA chamada,
// em toda mensagem de todo lead. Marcado com cache_control, a Anthropic
// guarda esse prefixo e as chamadas seguintes leem do cache a 10% do preco.
// O cache dura 5 minutos e cada uso renova o prazo, entao uma conversa ativa
// paga o prompt uma vez so. Se o custo ainda pesar, trocar o cache_control
// abaixo por { type: 'ephemeral', ttl: '1h' }: a gravacao passa a custar 2x
// em vez de 1,25x, mas sobrevive entre conversas espacadas.
const SYSTEM_BLOCOS = [
  { type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }
];

// Loga o aproveitamento do cache. Sem isso nao da para saber se pegou.
// leu > 0 e acerto. gravou > 0 e a primeira chamada daquele ciclo.
function logCache(rotulo, data) {
  const u = data && data.usage;
  if (!u) return;
  console.log(
    `cache ${rotulo}: leu=${u.cache_read_input_tokens || 0} ` +
    `gravou=${u.cache_creation_input_tokens || 0} ` +
    `novo=${u.input_tokens || 0}`
  );
}

// ══════════════════════════════════════════════════════════════
// ── VALIDAÇÃO E APURAÇÃO
// ══════════════════════════════════════════════════════════════
function classificacaoNormalizada(lead) {
  return String(lead && lead.classificacao || '').trim().toUpperCase();
}
function isNaoLead(lead) {
  return classificacaoNormalizada(lead) === 'NAO_LEAD';
}
// Um campo em branco NAO pode fazer o lead inteiro desaparecer.
// Em 14/08 a Alessandra concluiu a conversa, deu nome, telefone e e-mail,
// ouviu que a especialista entraria em contato, e sumiu do sistema porque
// nunca disse o NOME da empresa (o CNPJ era do marido). O lead foi descartado
// em silencio: sem e-mail, sem classificacao na planilha, sem aviso a ninguem.
// Agora "empresa" volta a ser o que sempre foi na regua, um criterio que pode
// reprovar, e deixa de ser uma condicao para o lead existir.
// O unico impeditivo real e nao haver NENHUM jeito de falar com a pessoa.
function camposFaltantes(parsed) {
  const falta = [];
  const cheio = v => !!(v && String(v).trim() && String(v).trim() !== '-');
  if (!cheio(parsed.nome)) falta.push('nome');
  if (!cheio(parsed.empresa)) falta.push('empresa');
  if (!cheio(parsed.email) && !cheio(parsed.telefone)) falta.push('contato');
  return falta;
}
function validarLead(parsed) {
  const cheio = v => !!(v && String(v).trim() && String(v).trim() !== '-');
  return cheio(parsed.email) || cheio(parsed.telefone);
}
// Conta quantos dos quatro critérios de BOM o agente marcou como OK.
// Serve para estampar o placar no e-mail. Um "BOM 1/4" fica visível no assunto
// em vez de escondido dentro de uma frase de motivo bem escrita.
// ── OS TRES ESTADOS DO VOLUME
// "Nao informou" e "informou e e pequeno" nao sao a mesma coisa, e a regua
// tratava as duas como FALHOU. O Leonardo, da Cravo Farina, respondeu "nem
// nocao" quando perguntado, e caiu como POTENCIAL_FUTURO por isso. Uma clinica
// pode nao ter nocao nenhuma de quantos quilos usa e ainda assim ser um bom
// cliente. Quem sabe estimar volume de fragrancia e a Ginger, nao o lead.
// Agora o volume tem tres estados, e cada um leva a um destino diferente:
//   OK           passou, segue para o comercial
//   ABAIXO       informou um numero e ele e pequeno, esse sim vai para revenda
//   NAO_ESTIMOU  nao chegou a estimativa nenhuma
// Blocos antigos so sabem dizer FALHOU. Para eles vale o desempate pelo campo
// volume_mensal: se tem numero escrito ali, foi ABAIXO; se esta vazio, ninguem
// estimou nada.
// ── TETO NÃO É PISO
// O minimo da Ginger e 3 kg por fragrancia por pedido, ou R$5 mil por mes. Isso
// e um PISO. "3 kg" atende; "ate 3 kg" quer dizer "no maximo 3", ou seja, a
// faixa inteira encosta no minimo por baixo e so o topo dela atende.
// O modelo casou o numero e ignorou a palavra: em 25/08 um lead de velas, MEI de
// Campinas, saiu como BOM com "Até 3 kg" no campo de volume e foi para o
// comercial. O criterio de volume era o unico dos quatro sem trava de
// coerencia no servidor; agora tem.
const MIN_KG = 3, MIN_REAIS = 5000;
const MARCAS_DE_TETO =
  /\b(ate|no maximo|maximo de|no max|menos de|menor que|abaixo de|nao mais que|nao passa de|no limite de)\b/;
function semAcento(t) {
  return String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}
// Devolve o motivo do rebaixamento, ou null quando nao ha o que rebaixar.
// Na duvida devolve null: nao rebaixa lead bom por texto que nao deu para ler.
function volumeEhTetoAbaixoDoMinimo(textoBruto) {
  const t = semAcento(textoBruto).replace(/\s+/g, ' ').trim();
  if (!t || !MARCAS_DE_TETO.test(t)) return null;
  const num = s => parseFloat(String(s).replace(/\./g, '').replace(',', '.'));
  let kg = null, reais = null;
  let m;
  const reKg = /(\d+(?:[.,]\d+)?)\s*(?:kg|quilos?|kilos?)\b/g;
  while ((m = reKg.exec(t))) kg = Math.max(kg ?? 0, num(m[1]));
  const reG = /(\d+(?:[.,]\d+)?)\s*(?:g|gr|gramas?)\b/g;
  while ((m = reG.exec(t))) kg = Math.max(kg ?? 0, num(m[1]) / 1000);
  const reMil = /(?:r\$\s*)?(\d+(?:[.,]\d+)?)\s*mil\b/g;
  while ((m = reMil.exec(t))) reais = Math.max(reais ?? 0, num(m[1]) * 1000);
  const reReais = /r\$\s*(\d+(?:[.,]\d+)?)(?!\s*mil)/g;
  while ((m = reReais.exec(t))) reais = Math.max(reais ?? 0, num(m[1]));
  if (kg !== null && kg <= MIN_KG) return `volume declarado como teto de ${kg} kg, e o mínimo é ${MIN_KG} kg por fragrância por pedido`;
  if (reais !== null && reais <= MIN_REAIS) return `volume declarado como teto de R$ ${reais.toLocaleString('pt-BR')}, e o mínimo é R$ ${MIN_REAIS.toLocaleString('pt-BR')} por mês`;
  return null;
}
function ehMateriaPrima(lead) {
  return String(lead && lead.linha || '').trim().toLowerCase().replace(/[\s-]+/g, '_') === 'materia_prima';
}
function estadoDoVolume(lead) {
  // A linha de materia-prima nao tem volume minimo, decisao do Pedro em 30/09.
  // Sem esta saida, o rebaixamento automatico derrubaria todo lead de quimico
  // aromatico que nao atingisse os 3 kg ou os R$5 mil da regua de fragrancia,
  // que sao numeros de outro produto.
  if (ehMateriaPrima(lead)) return 'OK';
  const v = String(lead.criterio_volume || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
  const declarado = String(lead.volume_mensal || '').trim();
  const temNumero = declarado && declarado !== '-' && /\d/.test(declarado);
  if (v === 'OK') {
    const motivo = volumeEhTetoAbaixoDoMinimo(declarado);
    if (motivo) {
      console.log(`Volume rebaixado de OK para ABAIXO: ${motivo} ("${declarado}")`);
      return 'ABAIXO';
    }
    return 'OK';
  }
  if (v === 'ABAIXO' || v === 'ABAIXO_DO_MINIMO') return 'ABAIXO';
  if (v === 'NAO_ESTIMOU' || v === 'NÃO_ESTIMOU' || v === 'NAO_INFORMADO' || v === 'NÃO_INFORMADO') return 'NAO_ESTIMOU';
  if (v === 'FALHOU') return temNumero ? 'ABAIXO' : 'NAO_ESTIMOU';
  if (!v) return 'NAO APURADO';
  return v;
}
// O agente insistiu de verdade pela estimativa, ou desistiu na primeira
// negativa? Quem nao insistiu nao pode empurrar o lead para a revenda.
function insistiuNoVolume(lead) {
  return /^s/i.test(String(lead.volume_insistido || '').trim());
}
function placarCriterios(lead) {
  // ── MATERIA-PRIMA TEM REGUA PROPRIA, DECISAO DO PEDRO EM 30/09
  // Os quatro criterios foram desenhados para projeto de fragrancia. Em compra de
  // quimico aromatico e oleo essencial, "interesse em abrir projeto" e "segmento
  // atendido" nao descrevem nada: a pessoa quer comprar insumo, nao desenvolver
  // fragrancia. Deixar esses dois valendo faria todo lead de materia-prima ser
  // rebaixado para POTENCIAL_FUTURO e mandado para a revenda, e o dono da linha
  // nunca saberia que existiu. Aqui o CNPJ e a qualificacao inteira.
  if (ehMateriaPrima(lead)) {
    const cnpjOk = String(lead.criterio_cnpj || '').trim().toUpperCase() === 'OK';
    const v = cnpjOk ? 'OK' : 'FALHOU';
    return {
      ok: cnpjOk ? 4 : 0, informados: 4,
      detalhe: { criterio_cnpj: v, criterio_projeto: v, criterio_volume: v, criterio_segmento: v }
    };
  }
  const campos = ['criterio_cnpj', 'criterio_projeto', 'criterio_volume', 'criterio_segmento'];
  let ok = 0, informados = 0;
  const detalhe = {};
  for (const c of campos) {
    const v = c === 'criterio_volume'
      ? estadoDoVolume(lead)
      : (String(lead[c] || '').trim().toUpperCase() || 'NAO APURADO');
    if (v !== 'NAO APURADO') informados++;
    if (v === 'OK') ok++;
    detalhe[c] = v;
  }
  return { ok, informados, detalhe };
}
// Rede de segurança no código. Se o agente marcar BOM mas algum critério
// estiver FALHOU, o backend rebaixa para POTENCIAL_FUTURO antes de avisar o
// comercial. O prompt já pede isso, mas prompt é instrução e código é garantia.
function corrigirClassificacaoSeInconsistente(lead) {
  const classif = classificacaoNormalizada(lead);
  if (classif !== 'BOM' && classif !== 'POTENCIAL_FUTURO') return { corrigido: false, classificacao: classif };
  // Quando um humano revisou a conversa e decidiu, a decisao dele manda.
  // Sem esta saida, a revisao manual seria desfeita na linha seguinte pelo
  // proprio rebaixamento que ela veio corrigir.
  if (lead.decisaoHumana) {
    console.log('Correção automática não aplicada: classificação definida por decisão humana:', lead.nome);
    return { corrigido: false, classificacao: classif };
  }
  const placarPrevio = placarCriterios(lead);
  const soFaltaVolumeQueNinguemPerguntou =
    ['criterio_cnpj', 'criterio_projeto', 'criterio_segmento'].every(c => placarPrevio.detalhe[c] === 'OK')
    && placarPrevio.detalhe.criterio_volume === 'NAO_ESTIMOU'
    && !insistiuNoVolume(lead);
  // ── PROMOCAO
  // A trava so sabia rebaixar. Mas o proprio agente ja aplica a regua antes de
  // gerar o bloco, entao ele mesmo escreve POTENCIAL_FUTURO quando o volume nao
  // sai, e nesse caso nao havia BOM nenhum para o backend segurar: o lead
  // passava direto. Foi o que aconteceu com o Leonardo no primeiro teste depois
  // do deploy. O prompt continua exigindo os tres degraus, como tem que ser, e
  // o codigo conserta quando o agente nao os sobe.
  if (classif === 'POTENCIAL_FUTURO' && soFaltaVolumeQueNinguemPerguntou) {
    lead.classificacao = 'BOM';
    lead.volumeAConfirmar = true;
    const antes = lead.motivo_classificacao || '';
    lead.motivo_classificacao =
      `Promovido a BOM: reprovado só em volume, e o agente não insistiu pela estimativa. ` +
      `Volume a confirmar na ligação. Motivo original: ${antes}`;
    console.log('POTENCIAL_FUTURO promovido a BOM, volume a confirmar:', lead.nome, lead.empresa);
    return { corrigido: true, classificacao: 'BOM' };
  }
  if (classif !== 'BOM') return { corrigido: false, classificacao: classif };
  const placar = placarCriterios(lead);
  if (placar.informados !== 4 || placar.ok === 4) return { corrigido: false, classificacao: 'BOM' };
  // ── O VOLUME NAO REPROVA SOZINHO QUANDO NINGUEM INSISTIU
  // Regra do Pedro, 18/08: pedir pelo menos uma estimativa. Se depois de
  // insistir a pessoa continuar sem conseguir estimar, o caminho dela e a
  // revenda, e ai o rebaixamento esta certo. O que nao pode e o agente aceitar
  // "nem nocao" de primeira, seguir a conversa, prometer especialista, e o
  // backend rebaixar em silencio uma empresa que talvez comprasse tonelada.
  // Nesse caso o defeito e do agente, e quem paga por ele nao pode ser o lead:
  // o lead segue BOM e o e-mail avisa que falta confirmar o volume na ligacao.
  const volume = placar.detalhe.criterio_volume;
  const outrosReprovados = ['criterio_cnpj', 'criterio_projeto', 'criterio_segmento']
    .filter(c => placar.detalhe[c] !== 'OK');
  if (soFaltaVolumeQueNinguemPerguntou) {
    lead.volumeAConfirmar = true;
    const antes = lead.motivo_classificacao || '';
    lead.motivo_classificacao =
      `Volume a confirmar na ligação, o agente não insistiu pela estimativa. ${antes}`.trim();
    console.log('BOM mantido com volume a confirmar (agente não insistiu):', lead.nome, lead.empresa);
    return { corrigido: false, classificacao: 'BOM' };
  }
  {
    lead.classificacao = 'POTENCIAL_FUTURO';
    const antes = lead.motivo_classificacao || '';
    const porQue = !outrosReprovados.length && volume === 'NAO_ESTIMOU'
      ? 'não chegou a nenhuma estimativa de volume mesmo depois de insistirmos, direcionado às revendas'
      : `${placar.ok} de 4 critérios atendidos`;
    lead.motivo_classificacao =
      `Rebaixado automaticamente, ${porQue}. Motivo original: ${antes}`;
    // O rebaixamento acontece DEPOIS que a mensagem de encerramento ja saiu.
    // Como o agente se achava diante de um BOM, ele ja prometeu ao lead que
    // uma especialista entraria em contato. A promessa esta feita e nao da
    // para desfazer. Marcar aqui para o e-mail avisar o comercial, senao
    // sobra uma pessoa esperando um telefonema que ninguem sabe que deve dar.
    lead.promessaDeEspecialistaPendente = true;
    console.log(`Classificação rebaixada de BOM para POTENCIAL_FUTURO (${placar.ok}/4):`, lead.nome, lead.empresa);
    return { corrigido: true, classificacao: 'POTENCIAL_FUTURO' };
  }
  return { corrigido: false, classificacao: 'BOM' };
}
function limparTelefone(tel) {
  if (!tel) return null;
  let limpo = tel.replace(/\D/g, '');
  if (!limpo) return null;
  if (limpo.startsWith('0')) limpo = limpo.substring(1);
  if (!ehNumeroBrasileiro(limpo)) {
    return (limpo.length >= 10 && limpo.length <= 15) ? limpo : null;
  }
  if (!limpo.startsWith('55')) limpo = '55' + limpo;
  if (limpo.length < 12 || limpo.length > 13) return null;
  return limpo;
}
// ── TELEFONE QUE A JULIANA CONSEGUE DISCAR
// A Meta entrega o celular brasileiro quase sempre SEM o nono digito, e a
// chaveNumero remove o nono de proposito para nao duplicar conversa. O efeito
// colateral e que o numero que aparecia no e-mail ("555198338115") nao completa
// chamada nenhuma: falta o 9. Esta funcao devolve o numero de volta ao formato
// que se disca, e o link de WhatsApp junto.
// Celular brasileiro comeca em 6, 7, 8 ou 9. Fixo comeca em 2, 3, 4 ou 5 e nao
// leva nono digito.
function numeroDiscavel(bruto) {
  if (!bruto) return null;
  let n = String(bruto).replace(/\D/g, '');
  if (!n) return null;
  if (n.startsWith('0')) n = n.substring(1);
  // De fora: devolve em formato internacional, sem inventar DDD nem nono
  // digito. Melhor um +54 9 11 ... do que um numero brasileiro que nao existe.
  if (!ehNumeroBrasileiro(n)) {
    if (n.length < 10 || n.length > 15) return null;
    return { e164: n, formatado: '+' + n, wa: `https://wa.me/${n}` };
  }
  if (!n.startsWith('55')) n = '55' + n;
  const ddd = n.slice(2, 4);
  let assinante = n.slice(4);
  if (assinante.length === 8 && /^[6-9]/.test(assinante)) assinante = '9' + assinante;
  if (ddd.length !== 2 || (assinante.length !== 8 && assinante.length !== 9)) return null;
  const e164 = '55' + ddd + assinante;
  const corte = assinante.length === 9 ? 5 : 4;
  return {
    e164,
    formatado: `(${ddd}) ${assinante.slice(0, corte)}-${assinante.slice(corte)}`,
    wa: `https://wa.me/${e164}`
  };
}
// ── DE ONDE SAI O TELEFONE DO LEAD
// O lead responde "esse mesmo", "pode ser esse aqui", "o do WhatsApp". O modelo
// obedece e escreve isso no campo telefone, que e um campo de dados, nao de
// conversa. Foi o que chegou para a Juliana no cartao do Leonardo, em 18/08:
// "Telefone: pelo whatsapp do contato". Sem numero nenhum.
// O auto-preenchimento existia desde a v22, mas so agia com o campo VAZIO.
// Texto qualquer passava reto. Agora a regra e outra: o campo tem que conter um
// telefone de verdade. Se nao contiver, vale o numero do canal, que o sistema
// sempre sabe qual e.
// ══════════════════════════════════════════════════════════════
// ── CONSULTA DO CNPJ NA RECEITA
// ══════════════════════════════════════════════════════════════
// Pedido do Pedro, 19/08. Hoje a Juliana recebe o cartao com o CNPJ cru e vai
// pesquisar na mao para descobrir razao social, situacao e CNAE, e so depois
// disso sabe dizer ao lead se a Ginger atende aquele ramo. A consulta e sempre
// a mesma e o backend pode fazer antes, uma vez, para todo mundo.
//
// ⚠️ ISTO NAO CLASSIFICA NADA. Decisao do Pedro registrada no dossie 22 e 23:
// o agente nao avalia nem filtra por ramo, e nao pode dizer ao lead que o ramo
// nao importa, porque o CNAE e avaliado DEPOIS, pela especialista. A consulta
// entra no e-mail como informacao para a especialista, nunca na regua e nunca
// na conversa.
//
// Digito verificador do CNPJ. Pega numero digitado errado e numero inventado
// antes de gastar uma chamada de rede com ele.
function validarCnpj(bruto) {
  const n = String(bruto || '').replace(/\D/g, '');
  if (n.length !== 14) return false;
  if (/^(\d)\1{13}$/.test(n)) return false;
  const digito = (base) => {
    let peso = base.length === 12 ? 5 : 6, soma = 0;
    for (const c of base) {
      soma += parseInt(c, 10) * peso;
      peso = peso === 2 ? 9 : peso - 1;
    }
    const resto = soma % 11;
    return resto < 2 ? 0 : 11 - resto;
  };
  const base = n.slice(0, 12);
  return n === base + digito(base) + digito(base + digito(base));
}
function formatarCnpj(bruto) {
  const n = String(bruto || '').replace(/\D/g, '');
  if (n.length !== 14) return String(bruto || '');
  return `${n.slice(0,2)}.${n.slice(2,5)}.${n.slice(5,8)}/${n.slice(8,12)}-${n.slice(12)}`;
}
// As duas fontes publicas devolvem os mesmos dados com nomes de campo
// diferentes, e nomes de campo de API mudam sem avisar. O normalizador aceita
// varios nomes para cada informacao e ignora o que nao vier, entao a consulta
// degrada em vez de quebrar. A rota /cnpj-test mostra a resposta crua para
// conferir contra a realidade quando algo parecer faltando.
function normalizarCnpjApi(d, fonte) {
  if (!d || typeof d !== 'object') return null;
  const pega = (...nomes) => {
    for (const n of nomes) {
      const v = d[n];
      if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim();
    }
    return '';
  };
  const secundarios = [];
  const listaCrua = d.cnaes_secundarios || d.atividades_secundarias || d.cnaeSecundarios || [];
  if (Array.isArray(listaCrua)) {
    for (const item of listaCrua.slice(0, 6)) {
      if (!item) continue;
      const codigo = String(item.codigo || item.code || item.cnae || '').trim();
      const desc = String(item.descricao || item.text || item.descricao_cnae || '').trim();
      if (!codigo && !desc) continue;
      if (codigo === '0' || desc.toLowerCase() === 'não informada') continue;
      secundarios.push({ codigo, descricao: desc });
    }
  }
  const razao = pega('razao_social', 'nome', 'company_name');
  if (!razao) return null;
  return {
    fonte,
    razaoSocial: razao,
    nomeFantasia: pega('nome_fantasia', 'fantasia', 'trade_name'),
    situacao: pega('descricao_situacao_cadastral', 'situacao', 'situacao_cadastral'),
    dataSituacao: pega('data_situacao_cadastral', 'data_situacao'),
    abertura: pega('data_inicio_atividade', 'abertura'),
    porte: pega('porte', 'descricao_porte'),
    naturezaJuridica: pega('natureza_juridica', 'descricao_natureza_juridica'),
    capitalSocial: pega('capital_social'),
    municipio: pega('municipio', 'descricao_municipio', 'city'),
    uf: pega('uf', 'state'),
    cnaePrincipal: {
      codigo: pega('cnae_fiscal', 'cnae_principal', 'codigo_cnae_fiscal')
        || (d.atividade_principal && d.atividade_principal[0] && String(d.atividade_principal[0].code || '').trim()) || '',
      descricao: pega('cnae_fiscal_descricao', 'descricao_cnae_fiscal')
        || (d.atividade_principal && d.atividade_principal[0] && String(d.atividade_principal[0].text || '').trim()) || ''
    },
    cnaesSecundarios: secundarios
  };
}
// ── CNPJ QUE NAO FECHA NA CONFERENCIA, AINDA NA CONVERSA
// Pedido do Pedro, 19/08: em vez de avisar so a Juliana depois, pedir a
// confirmacao enquanto a pessoa esta ali, de forma leve. Quem tem intencao
// comercial de verdade confirma sem estranhar, e a especialista chega na
// ligacao com o cadastro certo em vez de descobrir o erro pesquisando.
// Procura sequencias de 14 digitos, tolerando a pontuacao da mascara, e
// devolve a primeira que nao passa no digito verificador.
function cnpjSuspeitoNaMensagem(texto) {
  const achados = String(texto || '').match(/(?:\d[.\-/\s]?){13}\d/g) || [];
  for (const bruto of achados) {
    const n = bruto.replace(/\D/g, '');
    if (n.length === 14 && !validarCnpj(n)) return n;
  }
  return null;
}
// A nota entra colada na propria mensagem do lead, e nao como mensagem
// separada, para nao criar dois turnos de usuario seguidos. O texto limpo ja
// foi para a planilha antes disso, entao a anotacao nao aparece no painel.
// O marcador serve de trava: pedimos a confirmacao de cada numero UMA vez.
function semNotaInterna(texto) {
  return String(texto || '').split('\n\n[CONTEXTO INTERNO')[0].trim();
}
function anotarCnpjSuspeito(historico) {
  const ultima = historico[historico.length - 1];
  if (!ultima || ultima.role !== 'user' || typeof ultima.content !== 'string') return null;
  const suspeito = cnpjSuspeitoNaMensagem(ultima.content);
  if (!suspeito) return null;
  const marcador = `CNPJ_A_CONFIRMAR:${suspeito}`;
  if (historico.some(m => typeof m.content === 'string' && m.content.includes(marcador))) return null;
  ultima.content += `\n\n[CONTEXTO INTERNO — não mencione esta nota ao contato] ${marcador}\n` +
    `O número de 14 dígitos que ele acabou de mandar não fecha na conferência de dígito verificador, ` +
    `o que quase sempre é um algarismo trocado na digitação. Peça a confirmação UMA vez, no tom leve ` +
    `descrito no prompt, repetindo o número como ele enviou e explicando que é isso que permite à ` +
    `especialista já chegar na conversa com o cenário da empresa na mão. Se ele mantiver o número, ` +
    `aceite na hora e siga a conversa: isto nunca trava o briefing nem a classificação.`;
  return suspeito;
}
async function buscarNaFonte(url, fonte) {
  try {
    const r = await fetch(url, {
      headers: { 'Accept': 'application/json', 'User-Agent': 'GingerAgente/1.0' },
      signal: AbortSignal.timeout(8000)
    });
    if (!r.ok) return { erro: `${fonte} respondeu ${r.status}` };
    const dados = await r.json();
    const normal = normalizarCnpjApi(dados, fonte);
    if (!normal) return { erro: `${fonte} respondeu sem razão social` };
    return { dados: normal, cru: dados };
  } catch (e) {
    return { erro: `${fonte}: ${e.name === 'TimeoutError' ? 'tempo esgotado' : e.message}` };
  }
}
// Cache de 30 dias no Redis. Cadastro na Receita muda pouco, e o mesmo CNPJ
// reaparece quando o lead volta a conversar ou quando alguem usa /reprocessar.
async function consultarCnpj(bruto, { comCru = false } = {}) {
  const n = String(bruto || '').replace(/\D/g, '');
  if (n.length !== 14) return { ok: false, erro: 'CNPJ não tem 14 dígitos', formatado: formatarCnpj(bruto), digitoOk: false };
  const digitoOk = validarCnpj(n);
  if (!digitoOk) return { ok: false, erro: 'dígito verificador não fecha, número provavelmente digitado errado', formatado: formatarCnpj(n), digitoOk: false };
  if (!comCru) {
    const salvo = await redis('GET', `cnpj:${n}`);
    if (salvo) {
      try { return { ok: true, digitoOk: true, formatado: formatarCnpj(n), cache: true, ...JSON.parse(salvo) }; }
      catch (e) { /* cache corrompido, segue para a consulta */ }
    }
  }
  const tentativas = [
    [`https://brasilapi.com.br/api/cnpj/v1/${n}`, 'BrasilAPI'],
    [`https://receitaws.com.br/v1/cnpj/${n}`, 'ReceitaWS']
  ];
  const erros = [];
  for (const [url, fonte] of tentativas) {
    const r = await buscarNaFonte(url, fonte);
    if (r.dados) {
      await redis('SET', `cnpj:${n}`, JSON.stringify(r.dados), 'EX', 2592000);
      console.log(`CNPJ ${formatarCnpj(n)} consultado na ${fonte}: ${r.dados.razaoSocial}`);
      return { ok: true, digitoOk: true, formatado: formatarCnpj(n), cache: false, ...r.dados,
        ...(comCru ? { cru: r.cru } : {}) };
    }
    erros.push(r.erro);
  }
  console.log(`CNPJ ${formatarCnpj(n)}: consulta falhou. ${erros.join(' | ')}`);
  return { ok: false, digitoOk: true, formatado: formatarCnpj(n), erro: erros.join(' | ') };
}
function telefoneDoLead(informadoPeloModelo, numeroDoCanal) {
  const doModelo = numeroDiscavel(limparTelefone(informadoPeloModelo));
  if (doModelo) return doModelo.formatado;
  const doCanal = numeroDiscavel(numeroDoCanal);
  if (doCanal) return doCanal.formatado;
  return '';
}
function isHorarioComercial() {
  const agora = new Date();
  const brasilOffset = -3;
  const utc = agora.getTime() + (agora.getTimezoneOffset() * 60000);
  const brasil = new Date(utc + (brasilOffset * 3600000));
  const hora = brasil.getHours();
  if (hora < 8 || hora >= 20) return false;
  return true;
}
function isLeadRecente(dataStr, janelaHoras = 24) {
  try {
    const partes = dataStr.split(' ');
    if (partes.length < 2) return false;
    const dataParts = partes[0].split('/');
    const horaParts = partes[1].split(':');
    if (dataParts.length < 3) return false;
    const dataLead = new Date(Date.UTC(
      parseInt(dataParts[2]), parseInt(dataParts[1]) - 1, parseInt(dataParts[0]),
      parseInt(horaParts[0] || 0) + 3, parseInt(horaParts[1] || 0), parseInt(horaParts[2] || 0)
    ));
    const agora = new Date();
    const diffMs = agora.getTime() - dataLead.getTime();
    const diffHoras = diffMs / (1000 * 60 * 60);
    return diffHoras >= 0 && diffHoras <= janelaHoras;
  } catch(e) {
    console.log('Erro ao parsear data:', dataStr, e.message);
    return false;
  }
}
// Extrai mes e ano de uma data no formato DD/MM/AAAA HH:MM:SS
function mesAnoDaData(dataStr) {
  try {
    const p = String(dataStr || '').split(' ')[0].split('/');
    if (p.length < 3) return null;
    return { mes: parseInt(p[1]), ano: parseInt(p[2]) };
  } catch(e) {
    return null;
  }
}
function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
function delayHumanizado() {
  const faixa = RESPOSTA_DELAY_MAX_MS - RESPOSTA_DELAY_MIN_MS;
  const ms = RESPOSTA_DELAY_MIN_MS + Math.floor(Math.random() * faixa);
  console.log(`Delay antes de responder: ${(ms / 1000).toFixed(0)}s`);
  return delay(ms);
}
// ══════════════════════════════════════════════════════════════
// ── ENVIO PELA CLOUD API
// ══════════════════════════════════════════════════════════════
// Texto livre. Só funciona dentro da janela de 24h aberta por uma mensagem
// do lead. Fora dela a Meta rejeita com o erro 131047.
async function enviarTexto(numero, texto) {
  try {
    const r = await fetch(urlMensagens(), {
      method: 'POST',
      headers: headersWa(),
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: numero,
        type: 'text',
        text: { preview_url: false, body: texto }
      })
    });
    const data = await r.json();
    if (!r.ok || data.error) {
      const codigo = data.error?.code;
      if (codigo === 131047) {
        console.error(`Janela de 24h fechada para ${numero}. Só é possível reabrir com template.`);
      } else {
        console.error('Erro ao enviar texto:', JSON.stringify(data).substring(0, 500));
      }
      return { ok: false, data };
    }
    return { ok: true, data, id: data.messages?.[0]?.id };
  } catch(e) {
    console.error('Falha de rede ao enviar texto:', e.message);
    return { ok: false, erro: e.message };
  }
}
// Template de abordagem ativa. É o único caminho permitido para iniciar
// conversa com quem não falou com a gente nas últimas 24h.
async function enviarTemplateAbordagem(numero, primeiroNome, nomeEmpresa) {
  try {
    const r = await fetch(urlMensagens(), {
      method: 'POST',
      headers: headersWa(),
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: numero,
        type: 'template',
        template: {
          name: TEMPLATE_ABORDAGEM,
          language: { code: TEMPLATE_IDIOMA },
          components: [{
            type: 'body',
            parameters: [
              { type: 'text', text: primeiroNome },
              { type: 'text', text: nomeEmpresa }
            ]
          }]
        }
      })
    });
    const data = await r.json();
    if (!r.ok || data.error) {
      console.error('Erro ao enviar template:', JSON.stringify(data).substring(0, 500));
      return { ok: false, data };
    }
    return { ok: true, data, id: data.messages?.[0]?.id };
  } catch(e) {
    console.error('Falha de rede ao enviar template:', e.message);
    return { ok: false, erro: e.message };
  }
}
// Template de retomada. Mesma mecanica do de abordagem, texto e proposito
// diferentes: aqui a conversa JA existiu, e o que faltou foi o nosso retorno.
async function enviarTemplateRetomada(numero, primeiroNome, assunto) {
  try {
    const r = await fetch(urlMensagens(), {
      method: 'POST',
      headers: headersWa(),
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: numero,
        type: 'template',
        template: {
          name: TEMPLATE_RETOMADA,
          language: { code: TEMPLATE_IDIOMA },
          components: [{
            type: 'body',
            parameters: [
              { type: 'text', text: primeiroNome },
              { type: 'text', text: assunto }
            ]
          }]
        }
      })
    });
    const data = await r.json();
    if (!r.ok || data.error) {
      console.error('Erro ao enviar template de retomada:', JSON.stringify(data).substring(0, 500));
      return { ok: false, data };
    }
    return { ok: true, data, id: data.messages?.[0]?.id };
  } catch(e) {
    console.error('Falha de rede ao enviar template de retomada:', e.message);
    return { ok: false, erro: e.message };
  }
}
// O texto exato que a pessoa recebe. Fica aqui, em um lugar so, para entrar no
// historico do modelo igual ao que foi enviado, e para a previa da rota
// /retomar poder mostrar antes de disparar.
function textoDaRetomada(primeiroNome, assunto) {
  return `Olá, ${primeiroNome}! Aqui é a Ginger Fragrance Design.\n\n` +
    `Nossa conversa sobre ${assunto} ficou sem o retorno que a gente combinou, e a demora foi nossa. ` +
    `O fluxo de projetos cresceu muito nas últimas semanas e a sua conversa acabou não tendo o acompanhamento que devia ter.\n\n` +
    `Quero retomar de onde a gente parou, sem te fazer repetir nada. Posso seguir por aqui?`;
}
// Marca a mensagem como lida e mostra "digitando". Se a conta não suportar o
// indicador de digitação, o marcar como lida continua funcionando.
async function marcarLidoEDigitando(messageId) {
  if (!messageId) return;
  try {
    await fetch(urlMensagens(), {
      method: 'POST',
      headers: headersWa(),
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        status: 'read',
        message_id: messageId,
        typing_indicator: { type: 'text' }
      })
    });
  } catch(e) {
    console.log('Aviso: não foi possível marcar como lido ou digitando:', e.message);
  }
}
async function buscarLinhaPorTelefone(numero) {
  try {
    const sheets = await getSheetsClient();
    if (!sheets) return null;
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID,
      range: `${SHEET_NAME}!A:O`
    });
    const rows = res.data.values;
    if (!rows) return null;
    const alvo = chaveNumero(numero);
    for (let i = 1; i < rows.length; i++) {
      const telPlanilha = chaveNumero(rows[i][3] || '');
      if (telPlanilha && telPlanilha === alvo) return i + 1;
    }
    return null;
  } catch(e) {
    console.error('Erro ao buscar linha na planilha:', e.message);
    return null;
  }
}
// ── COLUNA I: STATUS OPERACIONAL
// Era chamada de "tratativa" e acumulava status e qualificação no mesmo campo.
// Agora guarda só o estado operacional. A dedução de "já tratado" usada pela
// abordagem ativa e pela prévia do backlog continua lendo esta coluna, então
// o comportamento de não reabordar segue idêntico.
async function atualizarStatus(rowIndex, valor) {
  try {
    const sheets = await getSheetsClient();
    if (!sheets) return;
    await sheets.spreadsheets.values.update({
      spreadsheetId: SPREADSHEET_ID,
      range: `${SHEET_NAME}!I${rowIndex}`,
      valueInputOption: 'RAW',
      requestBody: { values: [[valor]] }
    });
    console.log(`Planilha atualizada (status): linha ${rowIndex} = "${valor}"`);
  } catch(e) {
    console.error('Erro ao atualizar status:', e.message);
  }
}
// Carimbo de ORIGEM na coluna J.
// 'bot-planilha' = abordagem ativa. 'bot-site' = chat do site ou WhatsApp receptivo.
async function atualizarOrigem(rowIndex, origem) {
  try {
    const sheets = await getSheetsClient();
    if (!sheets) return;
    await sheets.spreadsheets.values.update({
      spreadsheetId: SPREADSHEET_ID,
      range: `${SHEET_NAME}!J${rowIndex}`,
      valueInputOption: 'RAW',
      requestBody: { values: [[origem]] }
    });
    console.log(`Planilha atualizada (origem): linha ${rowIndex} = "${origem}"`);
  } catch(e) {
    console.error('Erro ao atualizar origem:', e.message);
  }
}
// ── COLUNAS K e L: QUALIFICACAO e MOTIVO
// Eixo independente do status. É isso que torna o funil auditável: um lead
// pode estar ABORDADO na coluna I e BOM na coluna K ao mesmo tempo.
async function atualizarQualificacao(rowIndex, classificacao, motivo) {
  try {
    const sheets = await getSheetsClient();
    if (!sheets) return;
    await sheets.spreadsheets.values.update({
      spreadsheetId: SPREADSHEET_ID,
      range: `${SHEET_NAME}!K${rowIndex}:L${rowIndex}`,
      valueInputOption: 'RAW',
      requestBody: { values: [[classificacao || '', (motivo || '').substring(0, 500)]] }
    });
    console.log(`Planilha atualizada (qualificação): linha ${rowIndex} = "${classificacao}"`);
  } catch(e) {
    console.error('Erro ao atualizar qualificação:', e.message);
  }
}
// ── QUALIFICACAO QUE JA ESTA GRAVADA NA LINHA
// Serve para nao deixar uma mensagem nova apagar o que a conversa inteira ja
// tinha estabelecido. Le a coluna K e a L.
async function qualificacaoAtual(rowIndex) {
  try {
    const sheets = await getSheetsClient();
    if (!sheets || !rowIndex) return null;
    const r = await sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID,
      range: `${SHEET_NAME}!K${rowIndex}:L${rowIndex}`
    });
    const linha = (r.data.values || [])[0] || [];
    const classificacao = String(linha[0] || '').trim().toUpperCase();
    if (!classificacao) return null;
    return { classificacao, motivo: String(linha[1] || '').trim() };
  } catch(e) {
    console.error('Erro ao ler qualificação atual:', e.message);
    return null;
  }
}
// ── COLUNA O: ID DO CONTATO NO CANAL
// Guarda a chave canonica do WhatsApp ou o "ig:<IGSID>" do Instagram, para
// que a linha continue localizavel mesmo se o Redis perder o mapeamento.
async function buscarLinhaPorIdCanal(idCanal) {
  if (!idCanal) return null;
  try {
    const sheets = await getSheetsClient();
    if (!sheets) return null;
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID,
      range: `${SHEET_NAME}!A:O`
    });
    const rows = res.data.values || [];
    for (let i = 1; i < rows.length; i++) {
      if ((rows[i][COL_ID_CANAL] || '').trim() === idCanal) return i + 1;
    }
    return null;
  } catch(e) {
    console.error('Erro ao buscar linha por ID de canal:', e.message);
    return null;
  }
}
// ══════════════════════════════════════════════════════════════
// ── CRIAR LINHA PARA CONTATO QUE NAO ESTA NA PLANILHA
// ══════════════════════════════════════════════════════════════
// Antes desta funcao, o bot so carimbava a planilha quando encontrava a linha
// do lead pelo telefone. Quem chamava o WhatsApp direto, sem nunca preencher
// o formulario, conversava, era qualificado, disparava e-mail para o comercial
// e NAO ENTRAVA em metrica nenhuma. No Instagram seria pior ainda, porque ali
// nao existe telefone e NENHUM contato acharia linha.
// Agora, quando nao ha linha, o bot cria uma.
async function criarLinhaLead(dados) {
  try {
    const sheets = await getSheetsClient();
    if (!sheets) return null;
    const linha = [
      dados.data || agoraBrasil(),
      dados.nome || '', dados.email || '', dados.telefone || '',
      dados.empresa || '', dados.cidade || '', dados.faturamento || '', dados.cnpj || '',
      dados.status || 'em atendimento', dados.origem || '', '', '', '', '',
      dados.idCanal || ''
    ];
    const r = await sheets.spreadsheets.values.append({
      spreadsheetId: SPREADSHEET_ID,
      range: `${SHEET_NAME}!A:O`,
      valueInputOption: 'RAW',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { values: [linha] }
    });
    // A API devolve o intervalo onde gravou, por exemplo "Página1!A48:O48".
    const faixa = r.data && r.data.updates && r.data.updates.updatedRange;
    const m = faixa && faixa.match(/![A-Z]+(\d+)/);
    const rowIndex = m ? parseInt(m[1]) : null;
    console.log(`Linha criada na planilha para ${dados.idCanal || dados.telefone}: linha ${rowIndex}`);
    return rowIndex;
  } catch(e) {
    console.error('Erro ao criar linha do lead:', e.message);
    return null;
  }
}
// Localiza a linha do contato e, se nao existir, cria. Devolve o indice.
// canal: 'whatsapp' ou 'instagram'. Usado tambem para decidir a origem.
async function garantirLinhaDoContato({ idCanal, telefone, nome, origem }) {
  let rowIndex = await getLinhaCache(idCanal);
  if (rowIndex) return rowIndex;
  if (telefone) {
    rowIndex = await buscarLinhaPorTelefone(telefone);
    if (rowIndex) {
      await setLinhaCache(idCanal, rowIndex);
      // Carimba o ID do canal na linha antiga, para nao depender do Redis.
      await atualizarIdCanal(rowIndex, idCanal);
      return rowIndex;
    }
  }
  rowIndex = await buscarLinhaPorIdCanal(idCanal);
  if (rowIndex) {
    await setLinhaCache(idCanal, rowIndex);
    return rowIndex;
  }
  // TRAVA CONTRA LINHA REPETIDA.
  // Quando alguem manda tres mensagens seguidas, a Meta entrega os tres
  // webhooks quase juntos. Sem trava, os tres passam pelas buscas acima antes
  // de qualquer um gravar, e a planilha ganha tres linhas identicas para o
  // mesmo contato. Foi o que aconteceu com a hildaestéticista no Instagram,
  // linhas 52, 53 e 54, todas 16:44:07 do mesmo dia.
  // Quem pega a trava cria a linha. Os outros esperam o cache aparecer.
  const trava = `linha_lock:${idCanal}`;
  const peguei = await redis('SET', trava, '1', 'NX', 'EX', 30);
  if (!peguei) {
    for (let tentativa = 0; tentativa < 20; tentativa++) {
      await delay(500);
      rowIndex = await getLinhaCache(idCanal);
      if (rowIndex) return rowIndex;
    }
    // A trava existe mas o cache nunca apareceu. Melhor tentar criar do que
    // devolver nada e perder o lead: linha repetida se conserta, lead perdido nao.
    console.log(`Trava de linha esgotou a espera para ${idCanal}, seguindo mesmo assim`);
  }
  try {
    rowIndex = await criarLinhaLead({
      nome: nome || '', telefone: telefone || '', origem, idCanal,
      status: 'em atendimento'
    });
    if (rowIndex) await setLinhaCache(idCanal, rowIndex);
  } finally {
    if (peguei) await redis('DEL', trava);
  }
  return rowIndex;
}
async function atualizarIdCanal(rowIndex, idCanal) {
  try {
    const sheets = await getSheetsClient();
    if (!sheets) return;
    await sheets.spreadsheets.values.update({
      spreadsheetId: SPREADSHEET_ID,
      range: `${SHEET_NAME}!O${rowIndex}`,
      valueInputOption: 'RAW',
      requestBody: { values: [[idCanal]] }
    });
  } catch(e) {
    console.error('Erro ao gravar ID de canal:', e.message);
  }
}
// ══════════════════════════════════════════════════════════════
// ── ENVIO PELO INSTAGRAM DIRECT
// ══════════════════════════════════════════════════════════════
async function chamarInstagram(caminho, opts) {
  const tok = await tokenInstagram();
  if (!tok) return { ok: false, status: 0, data: { erro: 'sem token' } };
  const r = await fetch(`${IG_BASE}${caminho}`, {
    ...(opts || {}),
    headers: {
      'Authorization': `Bearer ${tok}`,
      'Content-Type': 'application/json',
      ...((opts && opts.headers) || {})
    }
  });
  const data = await r.json();
  return { ok: r.ok && !data.error, status: r.status, data };
}
// ══════════════════════════════════════════════════════════════
// ── GANCHO DE COMENTÁRIO: "COMENTE X E EU TE CHAMO"
// ══════════════════════════════════════════════════════════════
// Pedido do Pedro em 19/08. A permissao de comentarios da Meta foi concedida na
// sessao 23 e o codigo nunca foi escrito.
//
// A mecanica: o post convida a comentar uma palavra, e quem comenta recebe
// direct. Isso funciona porque a Meta permite UMA resposta privada por
// comentario, mesmo para quem nunca falou com a conta, dentro de 7 dias. E a
// unica forma de iniciar conversa no Instagram sem a pessoa escrever primeiro.
//
// A campanha e por POST, nao global: a mesma palavra em posts diferentes leva a
// mensagens diferentes, e palavra em post antigo nao dispara nada. Decisao do
// Pedro, e a certa: gancho generico manda a pessoa para uma conversa que nao tem
// a ver com o que ela estava vendo.
function normalizarParaBusca(texto) {
  return String(texto || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
// Palavra inteira, nao pedaco. "quero" nao casa dentro de "querosene", e o
// acento e o emoji do comentario nao impedem o casamento.
// Dois modos, e a diferenca decide se o gancho e util ou constrangedor.
//
// "exata": o comentario TEM QUE SER so a palavra. "Ginger" casa. "Maravilhosas
// Fragrancias Ginger" nao casa, porque aquilo e elogio, nao pedido de contato,
// e mandar proposta comercial para quem elogiou queima a marca. Emoji, acento e
// pontuacao nao atrapalham: "Ginger!!! 🧡" continua sendo so a palavra.
//
// "contem": basta a palavra aparecer inteira em qualquer lugar da frase. Serve
// para post que pede uma expressao dentro de uma frase, e e o modo antigo.
//
// O padrao e "exata", que e a regra que o Pedro deu: se o cara comentar SO
// "Ginger", o agente aborda.
function comentarioCasaPalavra(texto, palavras, modo) {
  const limpo = normalizarParaBusca(texto);
  if (!limpo) return null;
  const exata = modo !== 'contem';
  for (const p of palavras || []) {
    const alvo = normalizarParaBusca(p);
    if (!alvo) continue;
    if (exata) { if (limpo === alvo) return alvo; }
    else if ((' ' + limpo + ' ').includes(' ' + alvo + ' ')) return alvo;
  }
  return null;
}
// ── A CAMPANHA PADRÃO
// O gancho nasceu por post, e continua podendo ser por post: campanha cadastrada
// num post especifico ganha da padrao. Mas exigir cadastro em cada publicacao
// significava que todo post novo saia com o convite na legenda e sem ninguem do
// outro lado, que foi exatamente o que aconteceu no post de 24/08.
// Agora existe um piso: qualquer post da conta, sem cadastro nenhum, responde a
// quem comenta so "Ginger".
const GANCHO_PADRAO = {
  palavras: ['ginger'],
  modo: 'exata',
  direto:
    'Oi! Aqui é a Ginger, vi seu comentário no post.\n\n' +
    'Você comentou pedindo contato, então já te chamo por aqui. A gente desenvolve ' +
    'fragrância sob medida para indústria, e o caminho começa entendendo o seu produto.\n\n' +
    'Para eu te direcionar do jeito certo, me conta uma coisa rápida: é para um produto ' +
    'da sua empresa ou para uso pessoal?',
  publico: 'Te chamamos no direct! Se não aparecer, dá uma olhada nos seus pedidos de mensagem.',
  contexto: 'A pessoa comentou a palavra combinada em um post da Ginger, respondendo ao convite da legenda.',
  padrao: true
};
async function salvarCampanha(mediaId, dados) {
  await redis('SET', `campanha:${mediaId}`, JSON.stringify(dados));
  await redis('SADD', 'campanhas:index', mediaId);
}
async function lerCampanha(mediaId) {
  const bruto = await redis('GET', `campanha:${mediaId}`);
  if (!bruto) return null;
  try { return JSON.parse(bruto); } catch(e) { return null; }
}
// A campanha que vale para um post: a especifica dele, se existir, senao a
// padrao. Um unico lugar decide isso, para o webhook e a varredura nunca
// discordarem sobre o que deveria ter acontecido.
async function campanhaVigente(mediaId) {
  return (await lerCampanha(mediaId)) || GANCHO_PADRAO;
}
async function listarCampanhas() {
  const ids = await redis('SMEMBERS', 'campanhas:index');
  if (!Array.isArray(ids)) return [];
  const saida = [];
  for (const id of ids) {
    const c = await lerCampanha(id);
    if (c) saida.push({ mediaId: id, ...c });
    else await redis('SREM', 'campanhas:index', id);
  }
  return saida;
}
// O Pedro tem o LINK do post, nao o identificador interno. O webhook entrega o
// identificador. Esta funcao faz a ponte: pega o codigo do link e procura entre
// as midias da conta.
async function resolverPostPorLink(link) {
  const m = String(link || '').match(/instagram\.com\/(?:p|reel|tv)\/([A-Za-z0-9_-]+)/);
  if (!m) return { erro: 'não reconheci o link do post. Use o endereço completo, como https://www.instagram.com/p/ABC123/' };
  const codigo = m[1];
  const r = await chamarInstagram(`/${IG_USER_ID}/media?fields=id,permalink,caption&limit=100`);
  if (!r.ok) return { erro: 'não consegui listar os posts da conta', detalhe: r.data };
  const achado = (r.data.data || []).find(x => String(x.permalink || '').includes('/' + codigo));
  if (!achado) {
    return { erro: `não achei esse post entre os 100 mais recentes da conta (código ${codigo})` };
  }
  return { mediaId: achado.id, permalink: achado.permalink, legenda: String(achado.caption || '').substring(0, 200) };
}
// Resposta privada a um comentario. O destinatario e o comentario, nao a pessoa,
// e e isso que dispensa a janela de 24 horas.
async function responderComentarioNoDireto(comentarioId, texto) {
  return await chamarInstagram(`/${IG_USER_ID}/messages`, {
    method: 'POST',
    body: JSON.stringify({ recipient: { comment_id: comentarioId }, message: { text: texto } })
  });
}
// Resposta publica embaixo do comentario. Serve para avisar a pessoa de olhar o
// pedido de mensagem, que senao fica esquecido em quem nao segue a conta.
async function responderComentarioEmPublico(comentarioId, texto) {
  return await chamarInstagram(`/${comentarioId}/replies`, {
    method: 'POST',
    body: JSON.stringify({ message: texto })
  });
}
async function tratarComentarioInstagram(valor) {
  const comentarioId = valor && valor.id;
  const texto = (valor && valor.text) || '';
  const autor = (valor && valor.from) || {};
  const mediaId = valor && valor.media && valor.media.id;
  if (!comentarioId || !mediaId) return;
  // A conta recebe webhook dos proprios comentarios, inclusive das respostas que
  // o bot acabou de publicar. Sem esta trava ele conversa consigo mesmo.
  if (autor.id && IG_USER_ID && String(autor.id) === String(IG_USER_ID)) return;
  if (await jaProcessouMensagem(`cmt:${comentarioId}`)) {
    console.log('Comentário já tratado, ignorando:', comentarioId);
    return;
  }
  const campanha = await campanhaVigente(mediaId);
  if (!campanha) return;
  const palavra = comentarioCasaPalavra(texto, campanha.palavras, campanha.modo);
  if (!palavra) return;
  if (!autor.id) {
    console.log(`Comentário com a palavra "${palavra}" mas sem autor identificável, não dá para chamar no direto`);
    return;
  }
  await dispararGancho(campanha, mediaId, comentarioId, autor, palavra);
}
// O disparo em si, separado do webhook de proposito: o webhook chama isto
// quando o comentario chega na hora, e a varredura chama isto para os
// comentarios que ficaram para tras. Mesma regra nos dois caminhos, senao o
// resgate se comporta diferente do fluxo normal.
async function dispararGancho(campanha, mediaId, comentarioId, autor, palavra) {
  // Uma pessoa, uma campanha, um direct. Quem comenta cinco vezes no mesmo post
  // nao recebe cinco mensagens.
  const jaChamado = await redis('SET', `gancho:${mediaId}:${autor.id}`, '1', 'NX', 'EX', 2592000);
  if (jaChamado !== 'OK') {
    console.log(`Autor ${autor.username || autor.id} já foi chamado nesta campanha, só respondo em público`);
    if (campanha.publico) await responderComentarioEmPublico(comentarioId, campanha.publico);
    return { ok: false, motivo: 'ja_chamado_antes', autor: autor.username || autor.id };
  }
  console.log(`Gancho disparado: "${palavra}" por ${autor.username || autor.id} no post ${mediaId}`);
  // Marca ANTES de enviar: o eco desta mensagem costuma chegar antes de a
  // semeadura do historico terminar, e sem a marca ele liga o MODO HUMANO.
  await marcarTextoDoBot(chaveInstagram(autor.id), campanha.direto);
  const envio = await responderComentarioNoDireto(comentarioId, campanha.direto);
  if (!envio.ok) {
    console.error('Falha ao chamar no direto:', JSON.stringify(envio.data).substring(0, 400));
    // Solta a trava. Sem isto a pessoa fica marcada como chamada sem ter
    // recebido nada, e nunca mais entra numa nova tentativa.
    await redis('DEL', `gancho:${mediaId}:${autor.id}`);
    return { ok: false, motivo: 'falha_no_direto', autor: autor.username || autor.id,
             detalhe: JSON.stringify(envio.data).substring(0, 300) };
  }
  await marcarEnvioProprio(envio.data && envio.data.message_id);
  const chave = chaveInstagram(autor.id);
  await garantirLinhaDoContato({
    idCanal: chave, telefone: '',
    nome: autor.username ? `@${autor.username}` : '',
    origem: 'bot-comentario'
  });
  await registrarConversa(chave, 'enviada', campanha.direto, 'bot-comentario');
  // Semeia o contexto para o agente saber de onde a pessoa veio. Sem isto ele
  // recebe um "oi" solto e comeca do zero, perguntando o que a pessoa quer,
  // quando ela ja disse o que quer ao comentar a palavra.
  const anterior = await getConversaChave(chave) || [];
  const nota =
    `[CONTEXTO INTERNO — não mencionar esta nota ao contato]\n` +
    `Esta pessoa comentou "${palavra}" no post da Ginger${campanha.permalink ? ` (${campanha.permalink})` : ''}, ` +
    `respondendo a um convite do próprio post, e acabamos de chamá-la no direto com a mensagem abaixo.\n` +
    `${campanha.contexto ? `Sobre a campanha: ${campanha.contexto}\n` : ''}` +
    `Ela NÃO chegou por acaso: ela levantou a mão. Não pergunte "como posso ajudar" nem "o que te trouxe até aqui", ` +
    `porque a resposta já está no post. Continue de onde a mensagem parou, uma pergunta por vez, ` +
    `e siga a régua normal, começando pela REGRA DE ENTRADA do CNPJ.` +
    (autor.username ? `\nUsuário do Instagram: @${autor.username}` : '');
  const semear = anterior.length
    ? [...anterior, { role: 'user', content: nota }, { role: 'assistant', content: campanha.direto }]
    : [{ role: 'user', content: nota }, { role: 'assistant', content: campanha.direto }];
  await saveConversaChave(chave, semear.slice(-20));
  if (campanha.publico) {
    const pub = await responderComentarioEmPublico(comentarioId, campanha.publico);
    if (!pub.ok) console.log('Resposta pública falhou:', JSON.stringify(pub.data).substring(0, 300));
  }
  await redis('INCR', `gancho:contagem:${mediaId}`);
  return { ok: true, autor: autor.username || autor.id, palavra };
}
// A Meta deixa responder um comentario no direto durante 7 dias. Depois disso a
// porta fecha e so a propria pessoa pode reabrir escrevendo primeiro.
const PRAZO_RESPOSTA_COMENTARIO_MS = 7 * 24 * 60 * 60 * 1000;
// Le os comentarios de um post e devolve o que a campanha faria com cada um.
// Serve para a previa e para a varredura, com o mesmo criterio.
async function lerComentariosDoPost(mediaId, campanha) {
  const r = await chamarInstagram(
    `/${mediaId}/comments?fields=id,text,timestamp,username,from{id,username}&limit=100`);
  if (!r.ok) return { erro: 'não consegui ler os comentários do post', detalhe: r.data };
  const agora = Date.now();
  const linhas = [];
  for (const c of (r.data.data || [])) {
    const autor = c.from || {};
    const usuario = autor.username || c.username || '';
    if (autor.id && IG_USER_ID && String(autor.id) === String(IG_USER_ID)) continue;
    const palavra = comentarioCasaPalavra(c.text, campanha.palavras, campanha.modo);
    const idade = c.timestamp ? (agora - new Date(c.timestamp).getTime()) : null;
    let situacao;
    if (!palavra) situacao = 'não casou com nenhuma palavra da campanha';
    else if (!autor.id) situacao = 'casou, mas o Instagram não devolveu o id do autor';
    else if (idade !== null && idade > PRAZO_RESPOSTA_COMENTARIO_MS) situacao = 'casou, mas passou dos 7 dias';
    else if (await redis('GET', `gancho:${mediaId}:${autor.id}`)) situacao = 'casou, mas essa pessoa já foi chamada';
    else situacao = 'PODE CHAMAR';
    linhas.push({ comentarioId: c.id, usuario: usuario ? '@' + usuario : '(sem usuário)',
                  texto: String(c.text || '').substring(0, 120), quando: c.timestamp || '',
                  palavra: palavra || '', situacao, _autor: autor });
  }
  return { linhas };
}
async function enviarInstagram(igsid, texto) {
  if (!IG_USER_ID || !(await tokenInstagram())) {
    console.error('Instagram nao configurado: faltam INSTAGRAM_TOKEN e/ou INSTAGRAM_USER_ID');
    return { ok: false, erro: 'nao configurado' };
  }
  await marcarTextoDoBot(chaveInstagram(igsid), texto);
  try {
    const r = await chamarInstagram(`/${IG_USER_ID}/messages`, {
      method: 'POST',
      body: JSON.stringify({ recipient: { id: igsid }, message: { text: texto } })
    });
    if (!r.ok) {
      const cod = r.data && r.data.error && r.data.error.code;
      // 10 e 551: fora da janela de 24h. Nao e defeito do bot, e regra da Meta.
      if (cod === 10 || cod === 551) {
        console.error(`Janela de 24h fechada no Instagram para ${igsid}. Só um humano pode reabrir.`);
      } else if (cod === 190) {
        console.error('⚠️ TOKEN DO INSTAGRAM INVÁLIDO OU VENCIDO. Renove em /instagram-status.');
      } else {
        console.error('Erro ao enviar no Instagram:', JSON.stringify(r.data).substring(0, 500));
      }
      return { ok: false, data: r.data };
    }
    await marcarEnvioProprio(r.data && r.data.message_id);
    return { ok: true, data: r.data };
  } catch(e) {
    console.error('Falha de rede ao enviar no Instagram:', e.message);
    return { ok: false, erro: e.message };
  }
}
// ══════════════════════════════════════════════════════════════
// ── ENVIO PELO FACEBOOK MESSENGER
// ══════════════════════════════════════════════════════════════
async function chamarFacebook(caminho, opts) {
  if (!FB_TOKEN) return { ok: false, status: 0, data: { erro: 'sem token de Pagina' } };
  const sep = caminho.indexOf('?') > -1 ? '&' : '?';
  const r = await fetch(`${FB_BASE}${caminho}${sep}access_token=${encodeURIComponent(FB_TOKEN)}`, {
    ...(opts || {}),
    headers: { 'Content-Type': 'application/json', ...((opts && opts.headers) || {}) }
  });
  const data = await r.json();
  return { ok: r.ok && !data.error, status: r.status, data };
}
// Todas as chamadas usam /me em vez de /{ID_DA_PAGINA}. Com token de Pagina,
// /me JA resolve para a propria Pagina, entao o ID deixa de ser um ponto de
// falha. Pedir /{ID} exige que o ID esteja certo E que o token tenha permissao
// de ver aquele no especifico, e quando algo nao bate a Meta devolve o erro
// #100, "Object does not exist", que nao diz qual das duas coisas falhou.
async function enviarFacebook(psid, texto) {
  if (!FB_TOKEN) {
    console.error('Facebook nao configurado: falta FACEBOOK_PAGE_TOKEN');
    return { ok: false, erro: 'nao configurado' };
  }
  await marcarTextoDoBot(chaveFacebook(psid), texto);
  try {
    const r = await chamarFacebook(`/me/messages`, {
      method: 'POST',
      body: JSON.stringify({
        recipient: { id: psid },
        messaging_type: 'RESPONSE',
        message: { text: texto }
      })
    });
    if (!r.ok) {
      const cod = r.data && r.data.error && r.data.error.code;
      if (cod === 10 || cod === 551) {
        console.error(`Janela de 24h fechada no Messenger para ${psid}. Só um humano pode reabrir.`);
      } else if (cod === 190) {
        console.error('⚠️ TOKEN DA PÁGINA DO FACEBOOK INVÁLIDO OU VENCIDO.');
      } else {
        console.error('Erro ao enviar no Messenger:', JSON.stringify(r.data).substring(0, 500));
      }
      return { ok: false, data: r.data };
    }
    await marcarEnvioProprio(r.data && r.data.message_id);
    return { ok: true, data: r.data };
  } catch(e) {
    console.error('Falha de rede ao enviar no Messenger:', e.message);
    return { ok: false, erro: e.message };
  }
}
async function marcarVistoFacebook(psid) {
  if (!FB_TOKEN) return;
  try {
    await chamarFacebook(`/me/messages`, {
      method: 'POST', body: JSON.stringify({ recipient: { id: psid }, sender_action: 'mark_seen' })
    });
    await chamarFacebook(`/me/messages`, {
      method: 'POST', body: JSON.stringify({ recipient: { id: psid }, sender_action: 'typing_on' })
    });
  } catch(e) { /* indicador visual nunca derruba o atendimento */ }
}
async function perfilFacebook(psid) {
  try {
    const r = await chamarFacebook(`/${psid}?fields=first_name,last_name`);
    if (!r.ok) return null;
    const nome = [r.data.first_name, r.data.last_name].filter(Boolean).join(' ').trim();
    return { nome, usuario: '' };
  } catch(e) {
    return null;
  }
}
// Marca como visto e mostra "digitando", igual ao WhatsApp. Se a conta nao
// suportar, falha em silencio sem atrapalhar a resposta.
async function marcarVistoInstagram(igsid) {
  if (!IG_USER_ID) return;
  try {
    await chamarInstagram(`/${IG_USER_ID}/messages`, {
      method: 'POST',
      body: JSON.stringify({ recipient: { id: igsid }, sender_action: 'mark_seen' })
    });
    await chamarInstagram(`/${IG_USER_ID}/messages`, {
      method: 'POST',
      body: JSON.stringify({ recipient: { id: igsid }, sender_action: 'typing_on' })
    });
  } catch(e) { /* indicador visual nunca derruba o atendimento */ }
}
// ══════════════════════════════════════════════════════════════
// ── HISTÓRICO DE CONVERSAS NA PLANILHA
// ══════════════════════════════════════════════════════════════
// O Redis guarda a conversa por 24h e nao e legivel por humanos. A Cloud API
// tambem nao oferece caixa de entrada. Entao cada mensagem e registrada numa
// aba propria, que serve de historico permanente e de base para as metricas.
let abaConversasOk = false;
async function garantirAbaConversas(sheets) {
  if (abaConversasOk) return true;
  try {
    const meta = await sheets.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID });
    const existe = (meta.data.sheets || []).some(
      sh => sh.properties && sh.properties.title === SHEET_CONVERSAS
    );
    if (!existe) {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId: SPREADSHEET_ID,
        requestBody: { requests: [{ addSheet: { properties: { title: SHEET_CONVERSAS } } }] }
      });
      await sheets.spreadsheets.values.append({
        spreadsheetId: SPREADSHEET_ID,
        range: `${SHEET_CONVERSAS}!A1`,
        valueInputOption: 'RAW',
        requestBody: {
          values: [['DATA E HORA', 'NUMERO', 'DIRECAO', 'MENSAGEM', 'ORIGEM']]
        }
      });
      console.log(`Aba "${SHEET_CONVERSAS}" criada na planilha`);
    }
    abaConversasOk = true;
    return true;
  } catch(e) {
    console.error('Erro ao garantir aba de conversas:', e.message);
    return false;
  }
}
function agoraBrasil() {
  const d = new Date();
  const utc = d.getTime() + (d.getTimezoneOffset() * 60000);
  const b = new Date(utc + (-3 * 3600000));
  const p = n => String(n).padStart(2, '0');
  return `${p(b.getDate())}/${p(b.getMonth() + 1)}/${b.getFullYear()} ${p(b.getHours())}:${p(b.getMinutes())}:${p(b.getSeconds())}`;
}
// direcao: 'recebida' ou 'enviada'. origem: 'bot-planilha' ou 'bot-site'.
async function registrarConversa(numero, direcao, mensagem, origem = '') {
  try {
    const sheets = await getSheetsClient();
    if (!sheets) return;
    if (!(await garantirAbaConversas(sheets))) return;
    await sheets.spreadsheets.values.append({
      spreadsheetId: SPREADSHEET_ID,
      range: `${SHEET_CONVERSAS}!A:E`,
      valueInputOption: 'RAW',
      insertDataOption: 'INSERT_ROWS',
      requestBody: {
        values: [[agoraBrasil(), numero, direcao, (mensagem || '').substring(0, 5000), origem]]
      }
    });
  } catch(e) {
    console.error('Erro ao registrar conversa:', e.message);
  }
}
// ══════════════════════════════════════════════════════════════
// ── ABORDAGEM ATIVA A PARTIR DA PLANILHA
// ══════════════════════════════════════════════════════════════
// janelaHoras: idade maxima do lead para ser abordado. 24 no automatico.
// maxRodada: quantos leads no maximo nesta rodada. Usado na rampa do backlog.
async function verificarNovosLeads(manual = false, janelaHoras = 24, maxRodada = MAX_POR_RODADA) {
  if (verificacaoRodando) {
    console.log('Verificação já em andamento, pulando');
    return { status: 'já em andamento' };
  }
  if (!manual && !isHorarioComercial()) {
    console.log('Fora do horário comercial, pulando verificação automática');
    return { status: 'fora do horário comercial (automático)' };
  }
  verificacaoRodando = true;
  console.log('Verificando novos leads na planilha...');
  try {
    const sheets = await getSheetsClient();
    if (!sheets) {
      console.log('Google Sheets não disponível');
      verificacaoRodando = false;
      return { status: 'sheets indisponível' };
    }
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID,
      range: `${SHEET_NAME}!A:O`
    });
    const rows = res.data.values;
    if (!rows || rows.length <= 1) {
      console.log('Planilha vazia ou só cabeçalho');
      verificacaoRodando = false;
      return { status: 'planilha vazia' };
    }
    const jaHoje = await getAbordadosHoje();
    if (jaHoje >= TETO_DIARIO) {
      console.log(`Teto diário atingido (${jaHoje}/${TETO_DIARIO}). Nenhuma abordagem até amanhã.`);
      verificacaoRodando = false;
      return { status: 'teto diário atingido', abordadosHoje: jaHoje };
    }
    let abordados = 0;
    let puladosSemCnpj = 0;
    for (let i = 1; i < rows.length; i++) {
      if (abordados >= maxRodada) {
        console.log(`Limite de ${maxRodada} leads por rodada atingido`);
        break;
      }
      if ((await getAbordadosHoje()) >= TETO_DIARIO) {
        console.log('Teto diário atingido no meio da rodada. Parando.');
        break;
      }
      const row = rows[i];
      const data = row[0] || '';
      const nome = row[1] || '';
      const email = row[2] || '';
      const telefone = row[3] || '';
      const empresa = row[4] || '';
      const cidade = row[5] || '';
      const faturamento = row[6] || '';
      const cnpj = row[7] || '';
      const statusAtual = row[8] || '';
      if (statusAtual.trim()) continue;
      if (!isLeadRecente(data, janelaHoras)) continue;
      const numeroLimpo = limparTelefone(telefone);
      if (!numeroLimpo) {
        console.log(`Linha ${i + 1}: ${nome} sem telefone válido, marcando na planilha`);
        await atualizarStatus(i + 1, 'sem telefone válido');
        continue;
      }
      if (!nome.trim()) continue;
      // Pré-filtro: quem já declarou no formulário que não tem CNPJ não passa
      // pela REGRA DE ENTRADA de jeito nenhum. Abordar custa template pago e
      // abre uma conversa que encerra na primeira resposta.
      if (cnpjDeclaradoInexistente(cnpj)) {
        console.log(`Linha ${i + 1}: ${nome} declarou não ter CNPJ ("${cnpj}"). Não abordando.`);
        await atualizarStatus(i + 1, 'sem CNPJ declarado');
        await atualizarQualificacao(i + 1, 'POTENCIAL_FUTURO', 'Sem CNPJ declarado no formulário, não abordado');
        puladosSemCnpj++;
        continue;
      }
      const jaAbordado = await isNumeroAbordado(numeroLimpo);
      if (jaAbordado) {
        console.log(`Linha ${i + 1}: ${nome} já foi abordado antes, pulando`);
        await atualizarStatus(i + 1, 'duplicado, já abordado');
        continue;
      }
      console.log(`Abordando lead: ${nome} (${empresa}) - ${numeroLimpo}`);
      const primeiroNome = nome.split(' ')[0];
      const empresaValida = empresa.trim() &&
        empresa.trim().toLowerCase() !== 'não tenho' &&
        empresa.trim().toLowerCase() !== 'nao tenho';
      // O template exige as duas variáveis preenchidas. Sem empresa, o texto
      // ainda lê bem como "o projeto da sua empresa".
      const nomeEmpresa = empresaValida ? empresa.trim() : 'sua empresa';
      const envio = await enviarTemplateAbordagem(numeroLimpo, primeiroNome, nomeEmpresa);
      if (!envio.ok) {
        const codigo = envio.data?.error?.code;
        // Erros do DESTINATARIO: numero invalido ou sem WhatsApp. Marca a linha
        // e segue para o proximo lead, sem derrubar a rodada inteira.
        const erroDoDestinatario = [131026, 133010, 131047, 131051].includes(codigo);
        if (erroDoDestinatario) {
          console.log(`Linha ${i + 1}: ${nome} com número inválido ou sem WhatsApp (erro ${codigo}). Marcando e seguindo.`);
          await atualizarStatus(i + 1, 'número inválido ou sem WhatsApp');
          continue;
        }
        // Qualquer outro erro (token, limite, conta) e sistemico: para tudo.
        console.log(`⚠️ Erro sistêmico no envio para ${nome} (código ${codigo}). Interrompendo a rodada.`);
        break;
      }
      await atualizarStatus(i + 1, 'abordado pelo agente');
      await atualizarOrigem(i + 1, 'bot-planilha');
      // Carimba o ID do canal para a linha continuar localizavel sem o Redis.
      await atualizarIdCanal(i + 1, chaveNumero(numeroLimpo));
      await marcarNumeroAbordado(numeroLimpo);
      const totalHoje = await incrementarAbordadosHoje();
      console.log(`Abordado com sucesso. Total hoje: ${totalHoje}/${TETO_DIARIO}`);
      // Reconstrói o texto do template para o histórico, para o Claude saber
      // exatamente o que o lead recebeu.
      const textoTemplate =
        `Olá, ${primeiroNome}! Aqui é a Ginger Fragrance Design.\n\n` +
        `Recebemos o seu contato e queremos entender o projeto da ${nomeEmpresa} para indicar o melhor caminho em fragrância.\n\n` +
        `Podemos conversar rapidamente por aqui?`;
      const historico = [
        {
          role: 'user',
          content: `[CONTEXTO INTERNO — não mencionar ao lead]\nLead da landing page ginger.ind.br/ginger:\nNome: ${nome}\nEmail: ${email}\nTelefone: ${telefone}\nEmpresa: ${empresa}\nCidade: ${cidade}\nFaturamento: ${faturamento}\nCNPJ: ${cnpj}\n\nUse essas informações para personalizar a conversa. Já enviamos a mensagem de abertura abaixo. Aguarde a resposta do lead para continuar. Não peça informações que já foram fornecidas aqui.`
        },
        { role: 'assistant', content: textoTemplate }
      ];
      await saveConversa(numeroLimpo, historico);
      await setLeadPlanilha(numeroLimpo, i + 1);
      await registrarConversa(numeroLimpo, 'enviada', textoTemplate, 'bot-planilha');
      abordados++;
      if (abordados < maxRodada) {
        const intervalo = INTERVALO_MIN_MS + Math.floor(Math.random() * (INTERVALO_MAX_MS - INTERVALO_MIN_MS));
        console.log(`Aguardando ${(intervalo / 1000).toFixed(0)}s antes do próximo envio...`);
        await delay(intervalo);
      }
    }
    console.log(`Verificação concluída: ${abordados} novos leads abordados, ${puladosSemCnpj} pulados por não ter CNPJ`);
    verificacaoRodando = false;
    return { status: 'concluído', abordados, puladosSemCnpj };
  } catch(e) {
    console.error('Erro ao verificar planilha:', e.message);
    verificacaoRodando = false;
    return { status: 'erro', mensagem: e.message };
  }
}
// ── ROTA: HEALTH CHECK
app.get('/', (req, res) => {
  res.json({
    status: 'Servidor Ginger online',
    canal: 'WhatsApp Cloud API (Meta)',
    redis: REDIS_URL ? 'configurado' : 'não configurado',
    phoneNumberId: WA_PHONE_ID ? 'configurado' : 'NÃO CONFIGURADO',
    versao: 'sessao 28, lead do chat do site passa a ganhar linha na planilha'
  });
});
// ── ROTA: CHAT DO SITE
app.post('/chat', async (req, res) => {
  const { messages, sessionId } = req.body;
  // Identificador da conversa do site no historico. O visitante nao tem numero,
  // entao usamos a sessao gerada pelo widget.
  const idConversa = sessionId ? `site-${sessionId}` : 'site-sem-sessao';
  // No chat do site o historico vem do widget a cada chamada, entao a anotacao
  // e feita na copia que vai para o modelo. O texto que o visitante ve e o que
  // vai para a planilha nao mudam.
  if (Array.isArray(messages)) {
    const cnpjTorto = anotarCnpjSuspeito(messages);
    if (cnpjTorto) console.log(`CNPJ a confirmar no chat do site ${idConversa}: ${formatarCnpj(cnpjTorto)}`);
  }
  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 1000,
        system: SYSTEM_BLOCOS,
        messages
      })
    });
    const data = await response.json();
    logCache('/chat', data);
    if (!data.content) console.log('CLAUDE ERRO /chat:', JSON.stringify(data).substring(0, 800));
    res.json(data);
    // Registro no historico, sem segurar a resposta do visitante.
    try {
      const ultima = Array.isArray(messages) ? messages[messages.length - 1] : null;
      if (ultima && ultima.role === 'user') {
        // A nota de CNPJ a confirmar e instrucao interna e nao pode ir para o
        // historico que o painel mostra. Grava so o que o visitante escreveu.
        registrarConversa(idConversa, 'recebida', semNotaInterna(ultima.content), 'bot-site');
      }
      const respostaTexto = data.content?.[0]?.text;
      if (respostaTexto) {
        const limpo = respostaTexto.replace(/%%%LEAD_DATA%%%[\s\S]*?%%%END_LEAD_DATA%%%/, '').trim();
        registrarConversa(idConversa, 'enviada', limpo, 'bot-site');
      }
    } catch(e) { /* historico nao pode derrubar o chat */ }
    // 27/11/2026: o chat do site NUNCA processava o bloco de lead. Quem
    // conversava aqui e entregava os dados na conversa nao entrava na planilha
    // e nao gerava aviso nenhum. Era por isso que existia a rota
    // /recuperar-site, para catar esses leads a mao depois. Agora o site
    // segue o mesmo caminho dos outros canais, inclusive a rede de seguranca.
    // Roda depois do res.json, entao nao segura a resposta do visitante.
    try {
      const bruto = data.content?.[0]?.text || '';
      const m = bruto.match(/%%%LEAD_DATA%%%([\s\S]*?)%%%END_LEAD_DATA%%%/);
      const ctx = { idCanal: idConversa, telefone: '', origem: 'bot-site', canal: 'site' };
      let lead = null;
      if (m) {
        try { lead = await tratarBlocoLead(JSON.parse(m[1].trim()), ctx); }
        catch (e) { console.log('Erro ao parsear lead do site:', e.message); }
      } else {
        lead = await redeDeSegurancaPromessa(bruto, ctx, messages);
      }
      if (lead) await enviarEmailLead(lead, idConversa);
    } catch (e) { console.error('Lead do site falhou:', e.message); }
  } catch (error) {
    console.error('Erro /chat:', error.message);
    res.status(500).json({ error: 'Erro interno do servidor' });
  }
});
// ══════════════════════════════════════════════════════════════
// ── TRATAMENTO DO BLOCO DE LEAD, COMPARTILHADO ENTRE OS CANAIS
// ══════════════════════════════════════════════════════════════
// WhatsApp e Instagram usam o MESMO prompt e a MESMA regua. Se cada webhook
// tivesse a sua copia desta logica, os dois canais divergiriam na primeira
// correcao feita so em um deles. Entao existe uma funcao so.
// Devolve o lead quando o comercial deve ser acionado, ou null.
async function completarDadosLead(rowIndex, parsed) {
  // Preenche nome, e-mail, empresa e CNPJ apenas onde a celula esta VAZIA.
  // O que o lead escreveu no formulario vale mais que o que o agente deduziu
  // na conversa, entao dado existente nunca e sobrescrito.
  try {
    const sheets = await getSheetsClient();
    if (!sheets) return;
    const r = await sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID,
      range: `${SHEET_NAME}!A${rowIndex}:O${rowIndex}`
    });
    const atual = (r.data.values && r.data.values[0]) || [];
    const mapa = [
      ['B', 1, parsed.nome], ['C', 2, parsed.email],
      ['E', 4, parsed.empresa], ['H', 7, parsed.cnpj]
    ];
    const data = [];
    for (const [col, idx, valor] of mapa) {
      const v = (valor || '').trim();
      if (v && v !== '-' && !((atual[idx] || '').trim())) {
        data.push({ range: `${SHEET_NAME}!${col}${rowIndex}`, values: [[v]] });
      }
    }
    if (!data.length) return;
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: SPREADSHEET_ID,
      requestBody: { valueInputOption: 'RAW', data }
    });
    console.log(`Linha ${rowIndex}: ${data.length} campo(s) cadastrais preenchidos pelo agente`);
  } catch(e) {
    console.error('Erro ao completar dados do lead:', e.message);
  }
}
// ══════════════════════════════════════════════════════════════
// ── MINDSTRACT CRM — ENVIO DO LEAD QUALIFICADO
// ══════════════════════════════════════════════════════════════
// Antes disto, o lead qualificado parava na planilha e no e-mail, e alguem
// tinha que cadastrar no CRM na mao. Quem esquecia, perdia o lead, e nao
// existia como medir quantos leads qualificados viraram projeto.
//
// ⚠️ POR QUE O CNPJ NAO E ENVIADO ⚠️
// O POST /clients do Mindstract e upsert, e a ordem de busca e telefone,
// depois CPF/CNPJ, depois e-mail. Mandar o CNPJ faria o segundo contato de
// uma empresa SOBRESCREVER o primeiro: a Priscila do P&D viraria a Amanda de
// Compras na mesma ficha. Como a Ginger e B2B e fala com varias pessoas da
// mesma empresa, o CNPJ fica de fora e o telefone e a identidade do contato.
// O nome da empresa viaja em "company", entao o vinculo nao se perde.
//
// Falha aqui nunca derruba o fluxo do lead. A planilha e o e-mail continuam
// sendo a fonte da verdade; o CRM e destino adicional.
const MINDSTRACT_API_URL = process.env.MINDSTRACT_API_URL || 'https://apiv2.mindstract.com.br/api/v1';
const MINDSTRACT_API_KEY = process.env.MINDSTRACT_API_KEY || '';
// Liga e desliga sem deploy. Deixe "0" para testar o resto sem tocar no CRM.
const MINDSTRACT_ATIVO = String(process.env.MINDSTRACT_ATIVO || '1') !== '0';
// So estas classificacoes viram contato no CRM. RUIM, NAO_LEAD, POS_VENDA e
// DUVIDA_TECNICA ficam de fora para a base nao encher de quem nao e lead e o
// numero de conversao continuar honesto.
const CRM_CLASSIFICACOES = ['BOM', 'POTENCIAL_FUTURO'];

function crmTelefoneE164(valor) {
  const bruto = String(valor || '').trim();
  // O IGSID do Instagram ("ig:178...") e a chave do Facebook nao sao telefone.
  // Sem esta guarda eles virariam "+178..." e o CRM ganharia um numero que nao
  // existe, exatamente o que telefoneDoLead evita no resto do sistema.
  if (!/^[\d\s()+-]+$/.test(bruto)) return '';
  const d = bruto.replace(/\D/g, '');
  // O "+" e decisivo e vem primeiro: "+1 415 555 2671" tem 11 digitos e cairia
  // na regra brasileira, virando um numero de Campinas que nao existe.
  if (bruto.startsWith('+')) return (d.length >= 11 && d.length <= 15) ? '+' + d : '';
  if (ehNumeroBrasileiro(d)) return d.startsWith('55') ? '+' + d : '+55' + d;
  // De fora, sem o + na frente: vale se tiver tamanho de numero internacional.
  return (d.length >= 11 && d.length <= 15) ? '+' + d : '';
}

// ⚠️ O CANAL VEM DE ctx.canal, NAO DE ctx.origem ⚠️
// O webhook do WhatsApp chama tratarBlocoLead com origem "bot-site" e
// canal "whatsapp". O "bot-site" ali quer dizer "veio do bot", nao "veio do
// site", e e o mesmo valor usado pelo formulario do site de verdade.
// Lendo a origem, todo lead de WhatsApp, que e o canal principal, era
// etiquetado como "site". Por isso o canal manda, e a origem so entra quando
// ele nao vier.
function crmTagDoCanal(ctx) {
  const canal = String(ctx && ctx.canal || '').toLowerCase();
  if (canal === 'whatsapp') return 'whatsapp';
  if (canal === 'instagram') return 'instagram';
  if (canal === 'facebook') return 'facebook';
  if (canal) return canal;
  const o = String(ctx && ctx.origem || '').toLowerCase();
  if (o.includes('instagram') || o.startsWith('ig')) return 'instagram';
  if (o.includes('facebook') || o.startsWith('fb')) return 'facebook';
  if (o.includes('comentario')) return 'comentário';
  if (o.includes('planilha')) return 'whatsapp';
  if (o.includes('site')) return 'site';
  return 'agente';
}

function crmTags(lead, ctx, placar) {
  const t = ['lead do agente', crmTagDoCanal(ctx)];
  const classe = String(lead.classificacao || '').trim().toUpperCase();
  if (classe === 'BOM') t.push('lead qualificado');
  if (classe === 'POTENCIAL_FUTURO') t.push('potencial futuro');
  t.push(ehMateriaPrima(lead) ? 'matéria-prima' : 'fragrância');
  if (placar && placar.informados === 4) t.push(`critérios ${placar.ok}/4`);
  if (lead.dadosIncompletos && lead.dadosIncompletos.length) t.push('dados incompletos');
  if (lead.promessaDeEspecialistaPendente) t.push('promessa em aberto');
  if (lead.cobrandoRetorno) t.push('cobrando retorno');
  return [...new Set(t.filter(Boolean))];
}

function crmNotas(lead, placar) {
  const l = [];
  if (lead.motivo_classificacao) l.push(lead.motivo_classificacao);
  if (placar && placar.detalhe) {
    l.push(`Critérios: CNPJ ${placar.detalhe.criterio_cnpj}, projeto ${placar.detalhe.criterio_projeto}, ` +
           `volume ${placar.detalhe.criterio_volume}, segmento ${placar.detalhe.criterio_segmento}`);
  }
  if (lead.segmento) l.push(`Segmento: ${lead.segmento}`);
  if (lead.volume_mensal) l.push(`Volume mensal declarado: ${lead.volume_mensal}`);
  if (lead.fornecedor_atual) l.push(`Fornecedor atual: ${lead.fornecedor_atual}`);
  if (lead.funcionarios) l.push(`Funcionários: ${lead.funcionarios}`);
  if (lead.projeto) l.push(`Projeto: ${lead.projeto}`);
  if (lead.cnpj) l.push(`CNPJ informado na conversa: ${lead.cnpj}`);
  return l.join('\n');
}

// ── RODIZIO DE RESPONSAVEL
// Sem responsavel, o lead existe no CRM mas nao esta na carteira de ninguem, e
// ninguem e cobrado quando ele fica parado. As duas enxergam todos os contatos
// de qualquer jeito: o campo decide quem RESPONDE, nao quem ve.
// O contador mora no Redis para sobreviver ao restart do Render, que acontece a
// cada deploy e sempre que o servico hiberna. Com o contador em memoria, toda
// hibernacao zeraria a vez e uma delas receberia quase tudo.
// Decisao do Pedro em 19/11: tudo para a Juliana. O rodizio continua aqui
// porque voltar a dividir e so acrescentar a Jennifer de volta nesta lista,
// sem mexer em mais nada:
//   { nome: 'Jennifer Santos', id: 'e48e53a3-a2ea-49a8-8e45-f78f8ba84a49' }
const CRM_RODIZIO = [
  { nome: 'Juliana Cardoso', id: '62b681f6-cb9c-4bfe-865b-db1b37177324' }
];
async function proximoResponsavelCRM() {
  if (!CRM_RODIZIO.length) return null;
  const n = await redis('INCR', 'crm:rodizio');
  if (n === null) {
    // Redis fora. Melhor mandar sem responsavel do que mandar todos para a
    // mesma pessoa sem ninguem perceber.
    console.log('CRM: rodizio sem Redis, enviando sem responsavel.');
    return null;
  }
  const escolhido = CRM_RODIZIO[(Number(n) - 1) % CRM_RODIZIO.length];
  return escolhido;
}

// ── O CNPJ SO VAI QUANDO FOR SEGURO
// O POST /clients e upsert e procura por telefone, depois CPF/CNPJ, depois
// e-mail. Mandar o CNPJ de uma empresa que ja tem contato no CRM faria a
// pessoa nova SOBRESCREVER a que ja estava la: a Priscila do P&D viraria a
// Amanda de Compras na mesma ficha.
// Entao a regra e: o primeiro contato de cada empresa leva o CNPJ, e os
// seguintes vao sem ele, ligados pelo nome da empresa. Assim toda empresa tem
// pelo menos um contato com CNPJ (que e o que o Mega exige para abrir cliente)
// e nenhuma ficha e destruida.
// Quando o Mindstract liberar CNPJ repetido entre contatos, esta funcao pode
// passar a devolver sempre true.
async function cnpjPodeSerEnviado(cnpj) {
  const d = String(cnpj || '').replace(/\D/g, '');
  if (d.length !== 14 && d.length !== 11) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const r = await fetch(`${MINDSTRACT_API_URL}/clients?cpf_cnpj=${d}&limit=1`, {
      headers: { 'X-API-Key': MINDSTRACT_API_KEY },
      signal: controller.signal
    });
    if (!r.ok) {
      console.log(`CRM: consulta de CNPJ falhou (${r.status}), enviando sem o documento por seguranca.`);
      return false;
    }
    const dados = await r.json();
    const existe = (dados && (dados.total > 0 || (dados.items && dados.items.length > 0)));
    if (existe) console.log(`CRM: CNPJ ${d} ja pertence a outro contato, enviando sem o documento.`);
    return !existe;
  } catch (e) {
    // Na duvida, nao manda. Contato sem CNPJ e um dado faltando; contato com
    // CNPJ errado sobrescreve o de outra pessoa.
    console.log(`CRM: consulta de CNPJ falhou (${e.message}), enviando sem o documento por seguranca.`);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function enviarLeadParaCRM(lead, ctx, placar) {
  if (!MINDSTRACT_ATIVO) return null;
  if (!MINDSTRACT_API_KEY) {
    console.log('CRM ignorado: MINDSTRACT_API_KEY não configurada.');
    return null;
  }
  const classe = String(lead && lead.classificacao || '').trim().toUpperCase();
  if (!CRM_CLASSIFICACOES.includes(classe)) return null;

  const telefone = crmTelefoneE164(lead.telefone);
  const email = String(lead.email || '').trim();
  if (!telefone && !email) {
    console.log('CRM ignorado: lead sem telefone e sem e-mail.', lead.nome);
    return null;
  }

  const corpo = {
    name: String(lead.nome || '').trim() || (lead.empresa ? String(lead.empresa).trim() : 'Contato sem nome'),
    company: String(lead.empresa || '').trim() || undefined,
    phone: telefone || undefined,
    email: email || undefined,
    tags: crmTags(lead, ctx, placar),
    notes: crmNotas(lead, placar) || undefined
  };
  // So o primeiro contato de cada empresa leva o CNPJ. Ver cnpjPodeSerEnviado.
  if (lead.cnpj && await cnpjPodeSerEnviado(lead.cnpj)) {
    corpo.cpf_cnpj = String(lead.cnpj).replace(/\D/g, '');
  }
  // Um lead para cada, na ordem de chegada. O campo so e aceito na criacao: se
  // o contato ja existir, o CRM mantem o responsavel que ele ja tinha, o que e
  // o certo, porque quem ja cuidava dele continua cuidando.
  const dono = await proximoResponsavelCRM();
  if (dono) { corpo.assigned_to = dono.id; lead.crmResponsavel = dono.nome; }
  Object.keys(corpo).forEach(k => corpo[k] === undefined && delete corpo[k]);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const r = await fetch(`${MINDSTRACT_API_URL}/clients`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': MINDSTRACT_API_KEY
      },
      body: JSON.stringify(corpo),
      signal: controller.signal
    });
    const texto = await r.text();
    if (!r.ok) {
      // 5xx e 429 sao problema do outro lado e passam: vale retentar.
      // 4xx e payload nosso, e retentar nao conserta. Vai direto para a lista
      // de recusados, onde alguem ve no /crm-fila em vez de sumir.
      const valeRetentar = r.status >= 500 || r.status === 429;
      console.log(`CRM ERRO ${r.status} para ${corpo.name}: ${texto.substring(0, 400)}`);
      if (valeRetentar) {
        await enfileirarCRM(corpo, `HTTP ${r.status}`);
      } else {
        await redis('RPUSH', CRM_MORTOS, JSON.stringify({
          corpo, tentativas: 0, erroFinal: `${r.status} ${texto.substring(0, 300)}`, em: new Date().toISOString()
        }));
        console.error(`CRM RECUSOU ${corpo.name} (${r.status}). Precisa de cadastro manual. Ver GET /crm-fila`);
      }
      return null;
    }
    let dados = {};
    try { dados = JSON.parse(texto); } catch (e) {}
    console.log(`CRM OK: ${corpo.name} ${dados.created === false ? 'atualizado' : 'criado'}` +
      `${dados.matched_by ? ` (casou por ${dados.matched_by})` : ''}` +
      `${lead.crmResponsavel ? ` | resp: ${lead.crmResponsavel}` : ''} | tags: ${corpo.tags.join(', ')}`);
    return dados;
  } catch (e) {
    const motivo = e.name === 'AbortError' ? 'timeout de 10s' : e.message;
    console.log(`CRM FALHOU para ${corpo.name}: ${motivo}. Indo para a fila.`);
    await enfileirarCRM(corpo, motivo);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ── FILA DE RETENTATIVA
// Sem isto, CRM fora do ar significa lead que nunca chega la: ele fica so na
// planilha e ninguem vai atras. A fila mora no Redis que o projeto ja usa, e o
// POST /clients e upsert por telefone, entao reenviar o mesmo lead e seguro:
// atualiza a ficha em vez de duplicar.
const CRM_FILA = 'crm:fila';
const CRM_MORTOS = 'crm:mortos';
const CRM_MAX_TENTATIVAS = 8;              // ~4h de janela com o intervalo de 30min
const CRM_INTERVALO_FILA_MS = 30 * 60 * 1000;

async function enfileirarCRM(corpo, motivo, tentativas = 0) {
  const item = JSON.stringify({ corpo, tentativas, motivo, em: new Date().toISOString() });
  const r = await redis('RPUSH', CRM_FILA, item);
  if (r === null) {
    // Redis fora TAMBEM. Ultimo recurso: deixa rastro gritando no log, que e o
    // unico lugar que sobrou. A planilha continua tendo o lead.
    console.error(`CRM FILA FALHOU (Redis fora). LEAD FORA DO CRM: ${corpo.name} | ${corpo.phone || corpo.email} | ${motivo}`);
  }
  return r;
}

async function drenarFilaCRM() {
  if (!MINDSTRACT_ATIVO || !MINDSTRACT_API_KEY) return;
  const total = await redis('LLEN', CRM_FILA);
  if (!total) return;
  console.log(`CRM fila: ${total} lead(s) pendente(s), tentando reenviar.`);
  // Processa no maximo o tamanho atual da fila, para um item que volta a falhar
  // e e reenfileirado nao ser tentado de novo na mesma rodada.
  for (let i = 0; i < total; i++) {
    const cru = await redis('LPOP', CRM_FILA);
    if (!cru) break;
    let item;
    try { item = JSON.parse(cru); } catch (e) { console.error('CRM fila: item ilegivel descartado.'); continue; }
    const ok = await reenviarItemCRM(item);
    if (ok) continue;
    const tentativas = (item.tentativas || 0) + 1;
    if (tentativas >= CRM_MAX_TENTATIVAS) {
      await redis('RPUSH', CRM_MORTOS, JSON.stringify({ ...item, tentativas }));
      console.error(`CRM DESISTIU apos ${tentativas} tentativas: ${item.corpo && item.corpo.name}. ` +
        `Está em ${CRM_MORTOS} e precisa de cadastro manual. Ver GET /crm-fila`);
      continue;
    }
    await enfileirarCRM(item.corpo, item.motivo, tentativas);
  }
}

async function reenviarItemCRM(item) {
  const corpo = item && item.corpo;
  if (!corpo) return true; // item vazio, nao vale retentar
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const r = await fetch(`${MINDSTRACT_API_URL}/clients`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': MINDSTRACT_API_KEY },
      body: JSON.stringify(corpo),
      signal: controller.signal
    });
    if (r.ok) {
      console.log(`CRM fila OK na tentativa ${(item.tentativas || 0) + 1}: ${corpo.name}`);
      return true;
    }
    // 4xx que nao seja 429 e erro do payload: retentar nao conserta.
    if (r.status >= 400 && r.status < 500 && r.status !== 429) {
      const texto = await r.text();
      console.error(`CRM fila: erro permanente ${r.status} em ${corpo.name}, descartando da fila. ${texto.substring(0, 300)}`);
      await redis('RPUSH', CRM_MORTOS, JSON.stringify({ ...item, erroFinal: `${r.status} ${texto.substring(0, 300)}` }));
      return true;
    }
    return false;
  } catch (e) {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// ══════════════════════════════
// ── REDE DE SEGURANCA: PROMESSA SEM BLOCO
// ══════════════════════════════
// 27/11/2026. Um lead do Instagram deu nome, contato e volume (mais de 100 kg)
// e respondeu com o proprio nome quando o agente pediu a empresa. O agente
// disse "tenho tudo que preciso, vou acionar nossa especialista" e encerrou.
// A validacao 4 do prompt proibe gerar o bloco sem empresa, entao a promessa
// ficou feita e o registro ficou proibido. O lead sumiu inteiro: sem bloco,
// sem classificacao, sem linha na planilha, sem aviso para ninguem.
//
// A regra que vale daqui em diante: falta de dado impede PROMETER, nunca
// impede REGISTRAR. Se o agente prometeu, alguem na Ginger fica sabendo,
// mesmo que o cartao chegue pela metade.
//
// Esta rede nao depende do modelo acertar. E o que impede o problema de
// voltar por um caminho novo de codigo.
async function redeDeSegurancaPromessa(respostaDoAgente, ctx, historico) {
  try {
    if (!PADROES_PROMESSA.some(p => p.test(String(respostaDoAgente || '')))) return null;
    // Varre o que o LEAD escreveu atras de contato. O que o agente escreveu
    // nao conta: ele repete o dado da pessoa de volta e isso nao e fonte.
    const doLead = (historico || [])
      .filter(m => m && m.role === 'user')
      .map(m => String(m.content || '')).join('\n');
    const RE_ELETRONICO = new RegExp('[\\w.+-]+' + '@' + '[\\w-]+\\.[\\w.]+');
    const RE_FONE = /\b(?:\+?55)?\s*\(?\d{2}\)?\s*9?\d{4}[-\s]?\d{4}\b/;
    const eletronico = (doLead.match(RE_ELETRONICO) || [''])[0];
    const fone = (doLead.match(RE_FONE) || [''])[0];
    const parsed = {
      nome: ctx.nomeFallback || '',
      cargo: '', empresa: '', cnpj: '',
      email: eletronico || '', telefone: fone || '',
      funcionarios: '', segmento: '', fornecedor_atual: '',
      volume_mensal: '', volume_insistido: '', projeto: '',
      // tratarBlocoLead sai sem gravar quando a classificacao vem vazia, e e
      // exatamente por isso que esta rede precisa carimbar uma. Preservamos a
      // que ja existe na planilha, para nao rebaixar quem ja era BOM. Quando
      // nao existe nenhuma, entra POTENCIAL_FUTURO: a regua NAO foi aplicada,
      // o placar sai 0/4 e o assunto do e-mail diz ESPERANDO CONTATO.
      classificacao: 'POTENCIAL_FUTURO',
      motivo_classificacao:
        'REDE DE SEGURANCA: o agente prometeu a especialista e nao gerou o bloco de dados. ' +
        'A regua de qualificacao NAO foi aplicada aqui, os quatro criterios estao em branco de proposito. ' +
        'Registro automatico para a promessa nao virar silencio. Confirmar tudo na ligacao.',
      criterio_cnpj: '', criterio_projeto: '', criterio_volume: '', criterio_segmento: '',
      duvida_tecnica_tema: '', duvida_resolvida: '', linha: 'fragrancia'
    };
    const chaveEhTelefone = /^\d{10,15}$/.test(String(ctx.idCanal || '').replace(/\D/g, ''));
    if (!validarLead(parsed) && !chaveEhTelefone) {
      console.log('REDE DE SEGURANCA: promessa detectada e nenhum contato localizado:', ctx.idCanal);
      return null;
    }
    // Se a pessoa ja tem linha com qualificacao, ela manda. Rebaixar quem ja
    // foi apurado como BOM por causa de um registro automatico seria pior que
    // o problema que esta rede resolve.
    try {
      const linhaExistente = await buscarLinhaPorIdCanal(ctx.idCanal);
      const atual = linhaExistente ? await qualificacaoAtual(linhaExistente) : null;
      if (atual && atual.classificacao) parsed.classificacao = atual.classificacao;
    } catch (e) {}
    const lead = await tratarBlocoLead(parsed, ctx);
    if (lead) {
      lead.promessaDeEspecialistaPendente = true;
      lead.dadosIncompletos = camposFaltantes(parsed);
      console.log('REDE DE SEGURANCA acionada:', ctx.idCanal, '| faltando:', lead.dadosIncompletos.join(', '));
    }
    return lead;
  } catch (e) {
    console.log('REDE DE SEGURANCA falhou:', e.message);
    return null;
  }
}
async function tratarBlocoLead(parsed, ctx) {
  // Ponto unico de saneamento do telefone. Todos os canais passam por aqui, o
  // WhatsApp, o site, o Instagram, o Facebook e o /reprocessar, entao a regra
  // mora em um lugar so e nao adianta um caminho novo esquecer dela.
  // No Instagram e no Facebook a chave do canal ("ig:178...") NAO e telefone, e
  // deixar ela virar numero inventaria um contato que nao existe. So entra como
  // fallback a chave que for so digito.
  const soDigitos = v => /^\d{10,15}$/.test(String(v || '').replace(/\D/g, '')) && /^[\d\s()+-]+$/.test(String(v || ''));
  const canalTelefonico = soDigitos(ctx.telefone) ? ctx.telefone : (soDigitos(ctx.idCanal) ? ctx.idCanal : '');
  parsed.telefone = telefoneDoLead(parsed.telefone, canalTelefonico);
  const rowIndex = await garantirLinhaDoContato({
    idCanal: ctx.idCanal,
    telefone: ctx.telefone,
    nome: parsed.nome || ctx.nomeFallback || '',
    origem: ctx.origem
  });
  // A chave do canal viaja junto com o lead ate o e-mail. E ela que permite
  // medir ha quantos dias a pessoa espera, sem precisar adivinhar pelo formato
  // do "numero" recebido, que muda de canal para canal.
  parsed.chaveCanal = ctx.idCanal;
  // ⚠️ QUEM JA FOI LEAD NAO VIRA NAO_LEAD POR UMA MENSAGEM NOVA ⚠️
  // Caso Livia Leon, Atelie Lila Leon, linha 30. Em 12/08 ela concluiu o
  // briefing e ouviu que a especialista entraria em contato. Em 18/08 voltou e
  // perguntou "quanto tempo para o consultor entrar em contato? ja faz muito
  // tempo". O agente leu aquilo como acompanhamento de contato existente, que a
  // Regra Zero lista como NAO_LEAD, reclassificou a linha, mandou ela escrever
  // para contato@ginger.ind.br, endereco que nem existe, e como NAO_LEAD nao
  // ninguem soube que uma lead estava cobrando o retorno que a Ginger prometeu.
  // Uma classificacao ja estabelecida nao pode ser destruida assim. Lead que
  // volta cobrando retorno e o contato mais quente que existe, nao o mais frio.
  if (isNaoLead(parsed) && rowIndex) {
    const anterior = await qualificacaoAtual(rowIndex);
    if (anterior && ['BOM', 'POTENCIAL_FUTURO'].includes(anterior.classificacao)) {
      console.log(`NAO_LEAD RECUSADO: ${parsed.nome} já estava como ${anterior.classificacao} na linha ${rowIndex}. Provável lead cobrando retorno.`);
      parsed.classificacao = anterior.classificacao;
      parsed.cobrandoRetorno = true;
      parsed.motivo_classificacao =
        `Contato voltou a falar com a Ginger e o agente tentou classificar como NAO_LEAD. ` +
        `Recusado pelo backend: a linha já estava ${anterior.classificacao}. ` +
        `Provável cobrança de retorno. Motivo anterior: ${anterior.motivo || '-'}`;
      await atualizarStatus(rowIndex, 'voltou a falar, cobrando retorno');
      await atualizarQualificacao(rowIndex, anterior.classificacao, parsed.motivo_classificacao);
      await atualizarOrigem(rowIndex, ctx.origem);
      await completarDadosLead(rowIndex, parsed);
      return parsed;
    }
  }
  if (isNaoLead(parsed)) {
    console.log('NAO_LEAD identificado, e-mail bloqueado:', parsed.nome, parsed.empresa, parsed.motivo_classificacao);
    if (rowIndex) {
      await atualizarStatus(rowIndex, 'encerrado, não é lead');
      await atualizarQualificacao(rowIndex, 'NAO_LEAD', parsed.motivo_classificacao);
      await atualizarOrigem(rowIndex, ctx.origem);
      await completarDadosLead(rowIndex, parsed);
    }
    return null;
  }
  // Sem classificacao a conversa ainda esta em andamento. Nao e conclusao,
  // entao nao ha nada a registrar nem a avisar. Este e o unico caso em que
  // sair sem gravar esta correto.
  const temClassificacao = parsed.classificacao && parsed.classificacao.trim() && parsed.classificacao.trim() !== '-';
  if (!temClassificacao) {
    console.log('Lead com dados mas SEM classificação, aguardando conclusão:', parsed.nome);
    return null;
  }
  // Daqui para baixo a conversa CONCLUIU. A partir deste ponto, aconteça o que
  // acontecer, alguem fica sabendo. Faltar dado muda o destino e o aviso do
  // e-mail, nunca faz o lead sumir.
  const faltando = camposFaltantes(parsed);
  if (faltando.length) parsed.dadosIncompletos = faltando;
  corrigirClassificacaoSeInconsistente(parsed);
  const placar = placarCriterios(parsed);
  console.log('Lead CONCLUÍDO:', parsed.nome || '(sem nome)', parsed.empresa || '(sem empresa)',
    'Canal:', ctx.canal, 'Classificação:', parsed.classificacao, `Critérios: ${placar.ok}/4`,
    faltando.length ? `FALTA: ${faltando.join(', ')}` : '');
  if (rowIndex) {
    // Com a regra de e-mail de 28/09, a promessa em aberto deixou de tocar a
    // campainha de alguem. Se ela tambem nao aparecesse na planilha, sumiria de
    // vez, e sobraria uma pessoa esperando um telefonema que ninguem sabe que
    // deve. O status carimba isso, e o painel mostra sem custar um e-mail.
    await atualizarStatus(rowIndex, parsed.promessaDeEspecialistaPendente
      ? 'PROMESSA EM ABERTO, o agente disse que a especialista ligaria'
      : (faltando.length
        ? `concluído com dados incompletos (falta ${faltando.join(', ')})`
        : 'qualificado pelo agente'));
    await atualizarQualificacao(rowIndex, classificacaoNormalizada(parsed), parsed.motivo_classificacao);
    await atualizarOrigem(rowIndex, ctx.origem);
    await completarDadosLead(rowIndex, parsed);
  }
  // Sem nenhum canal de contato ninguem consegue ligar, mas o registro e o
  // aviso saem do mesmo jeito: e justamente o caso que mais precisa de olho
  // humano, porque a pessoa conversou, concluiu e ficou inalcancavel.
  if (!validarLead(parsed)) {
    console.log('Lead concluído SEM canal de contato, seguindo para triagem:', parsed.nome);
  }
  // Lead qualificado tambem vira contato no Mindstract, com as tags da
  // qualificacao. Nao bloqueia o retorno: se o CRM estiver fora, o lead segue
  // normalmente pela planilha e pelo e-mail.
  await enviarLeadParaCRM(parsed, ctx, placar);
  return parsed;
}
// ══════════════════════════════════════════════════════════════
// ── WEBHOOK CLOUD API — VERIFICAÇÃO (GET)
// ══════════════════════════════════════════════════════════════
// A Meta chama esta rota uma vez, ao salvar o webhook no painel.
app.get('/whatsapp-cloud', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token === WA_VERIFY_TOKEN) {
    console.log('Webhook verificado pela Meta com sucesso');
    return res.status(200).send(challenge);
  }
  console.log('Falha na verificação do webhook. Token recebido não confere.');
  return res.sendStatus(403);
});
// ══════════════════════════════════════════════════════════════
// ── WEBHOOK CLOUD API — MENSAGENS (POST)
// ══════════════════════════════════════════════════════════════
app.post('/whatsapp-cloud', async (req, res) => {
  // Log cru de TUDO que a Meta entrega nesta rota. Serve para diferenciar
  // "nao chega nada" de "chega mas e um evento que o codigo ignora".
  console.log('WEBHOOK RECEBIDO:', JSON.stringify(req.body).substring(0, 700));
  // Responder 200 imediatamente. Se demorar, a Meta reenvia o evento.
  res.status(200).json({ ok: true });
  try {
    const entry = req.body?.entry?.[0];
    const change = entry?.changes?.[0];
    const value = change?.value;
    if (!value) return;
    // Eventos de status (entregue, lido) chegam aqui também. Ignorar.
    if (!value.messages || !value.messages.length) return;
    const msg = value.messages[0];
    const numero = msg.from;              // wa_id, usar exatamente assim para responder
    const msgId = msg.id;
    if (await jaProcessouMensagem(msgId)) {
      console.log('Evento duplicado ignorado:', msgId);
      return;
    }
    // Extrai o texto conforme o tipo
    let mensagem = null;
    if (msg.type === 'text') {
      mensagem = msg.text?.body;
    } else if (msg.type === 'button') {
      // Clique em botão de resposta rápida do template
      mensagem = msg.button?.text;
    } else if (msg.type === 'interactive') {
      mensagem = msg.interactive?.button_reply?.title || msg.interactive?.list_reply?.title;
    }
    // Mídia: responde pedindo texto e encerra
    if (!mensagem || !mensagem.trim()) {
      const tiposMidia = ['audio', 'image', 'video', 'document', 'sticker', 'location', 'contacts'];
      if (tiposMidia.includes(msg.type)) {
        console.log(`Mídia (${msg.type}) recebida de:`, numero);
        await marcarLidoEDigitando(msgId);
        await enviarTexto(numero, 'Desculpa, no momento só consigo receber mensagens de texto. Pode digitar para mim? Assim consigo te ajudar melhor!');
        return;
      }
      console.log('Mensagem ignorada: tipo não tratado', msg.type);
      return;
    }
    console.log('Processando mensagem de:', numero, 'Texto:', mensagem.substring(0, 100));
    await registrarConversa(numero, 'recebida', mensagem);
    await marcarLidoEDigitando(msgId);
    // ── CONVERSA ASSUMIDA POR UMA PESSOA: o bot registra e cala.
    // No WhatsApp Cloud API nao existe eco de mensagem enviada por fora, entao
    // a trava aqui e ligada a mao, pelo /travar-bot, antes ou depois de voce
    // iniciar a conversa. E o unico jeito honesto: o backend nao tem como
    // descobrir sozinho que voce falou com a pessoa por outro caminho.
    if (await emModoHumano(chaveNumero(numero))) {
      await guardarSemResponder(chaveNumero(numero), mensagem);
      const linhaHumana = await garantirLinhaDoContato({
        idCanal: chaveNumero(numero), telefone: numero, nome: '', origem: 'bot-site'
      });
      if (linhaHumana) await atualizarStatus(linhaHumana, 'em atendimento humano, aguardando resposta da equipe');
      console.log(`MODO HUMANO: mensagem de ${numero} registrada e NAO respondida pelo agente.`);
      return;
    }
    // Mesma regra do Instagram: quem chama o WhatsApp direto, sem nunca ter
    // preenchido o formulario, ganha linha na planilha no primeiro contato.
    // Antes disso, essas conversas eram as "orfas" que o painel denunciava.
    await garantirLinhaDoContato({
      idCanal: chaveNumero(numero), telefone: numero, nome: '', origem: 'bot-site'
    });
    const chaveFila = chaveNumero(numero);
    await enfileirarMensagem(chaveFila, mensagem);
    if (!await travarAtendimento(chaveFila)) {
      console.log('Mensagem enfileirada, já existe atendimento em andamento:', chaveFila);
      return;
    }
    try {
      await atenderWhatsappEmLote({ numero, msgId, chaveFila, primeira: mensagem });
    } finally {
      await liberarAtendimento(chaveFila);
    }
  } catch(error) {
    console.error('Erro WhatsApp Cloud:', error.message);
  }
});
// Atende tudo que a pessoa escreveu, de uma vez. O delay humanizado vem ANTES
// de esvaziar a fila, e e ele que da tempo de a pessoa terminar de escrever.
// Depois de responder, olha a fila de novo: se chegou coisa nova enquanto o
// modelo gerava, atende essa rodada tambem, ate tres voltas. O teto existe para
// que alguem mandando mensagem sem parar nao prenda o atendimento para sempre;
// o que sobrar na fila e atendido no proximo evento.
async function atenderWhatsappEmLote({ numero, msgId, chaveFila, primeira }) {
  for (let volta = 1; volta <= 3; volta++) {
    await delayHumanizado();
    let pendentes = await drenarFila(chaveFila);
    // Fila vazia na primeira volta significa Redis fora do ar, e nesse caso a
    // mensagem que chegou neste evento e o que temos. Melhor responder do que
    // engolir a mensagem do lead.
    if (!pendentes.length && volta === 1 && primeira) pendentes = [primeira];
    if (!pendentes.length) return;
    if (pendentes.length > 1) {
      console.log(`Fila de ${chaveFila}: ${pendentes.length} mensagens atendidas em uma resposta só`);
    }
    let historico = await getConversa(numero) || [];
    historico.push({ role: 'user', content: juntarMensagens(pendentes) });
    if (historico.length > 20) historico = historico.slice(-20);
    const cnpjTorto = anotarCnpjSuspeito(historico);
    if (cnpjTorto) console.log(`CNPJ a confirmar com ${numero}: ${formatarCnpj(cnpjTorto)}`);
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 1000,
        system: SYSTEM_BLOCOS,
        messages: historico.filter(m => m.role && m.content)
      })
    });
    const data = await response.json();
    logCache('whatsapp', data);
    if (!data.content) console.log('CLAUDE ERRO /whatsapp-cloud:', JSON.stringify(data).substring(0, 800));
    const raw = data.content?.[0]?.text || 'Não consegui processar. Pode repetir?';
    console.log('Resposta gerada para:', numero);
    const regex = /%%%LEAD_DATA%%%([\s\S]*?)%%%END_LEAD_DATA%%%/;
    const match = raw.match(regex);
    let leadDetectado = null;
    if (match) {
      try {
        const parsed = JSON.parse(match[1].trim());
        leadDetectado = await tratarBlocoLead(parsed, {
          idCanal: chaveNumero(numero), telefone: numero,
          origem: 'bot-site', canal: 'whatsapp'
        });
      } catch(e) {
        console.log('Erro ao parsear lead:', e.message);
      }
    } else {
      leadDetectado = await redeDeSegurancaPromessa(raw, {
        idCanal: chaveNumero(numero), telefone: numero,
        origem: 'bot-site', canal: 'whatsapp'
      }, historico);
    }
    const resposta = raw.replace(regex, '').trim();
    historico.push({ role: 'assistant', content: raw });
    await saveConversa(numero, historico);
    await marcarLidoEDigitando(msgId);
    await delay(3000);
    const envio = await enviarTexto(numero, resposta);
    console.log('Envio da resposta:', envio.ok ? 'ok' : 'FALHOU');
    if (envio.ok) await registrarConversa(numero, 'enviada', resposta);
    if (leadDetectado) await enviarEmailLead(leadDetectado, numero);
  }
}
// Busca nome e @ do contato. Sem isso a inbox mostraria so o ID numerico e
// ninguem consegue auditar conversa de "17841400000000000".
async function perfilInstagram(igsid) {
  try {
    const r = await chamarInstagram(`/${igsid}?fields=name,username`);
    if (!r.ok) return null;
    return { nome: r.data.name || '', usuario: r.data.username || '' };
  } catch(e) {
    return null;
  }
}
// ══════════════════════════════════════════════════════════════
// ── ATENDIMENTO COMPARTILHADO: INSTAGRAM E MESSENGER
// ══════════════════════════════════════════════════════════════
// Os dois canais usam o mesmo formato de webhook da Meta e devem se comportar
// de forma identica. Uma funcao so, para que uma correcao feita hoje no
// Instagram nao deixe o Messenger para tras amanha. O que muda entre eles vem
// por parametro: como enviar, como marcar visto, como ler o perfil, e a nota
// de contexto que explica ao agente onde ele esta.
async function atenderCanalMeta(cfg) {
  const { psid, texto, chave, canal, origem, enviar, marcarVisto, perfil, notaDeContexto } = cfg;
  await marcarVisto(psid);
  await registrarConversa(chave, 'recebida', texto, origem);
  // ── CONVERSA ASSUMIDA POR UMA PESSOA: o bot registra e cala.
  if (await emModoHumano(chave)) {
    await guardarSemResponder(chave, texto);
    // garantirLinhaDoContato e idempotente: procura antes de criar. Chamar aqui
    // evita que a conversa assumida por um humano fique sem linha na planilha.
    const linha = await garantirLinhaDoContato({ idCanal: chave, telefone: '', nome: '', origem });
    if (linha) await atualizarStatus(linha, 'em atendimento humano, aguardando resposta da equipe');
    console.log(`MODO HUMANO: mensagem de ${chave} registrada e NAO respondida pelo agente.`);
    return;
  }
  // Mesma fila do WhatsApp. No Instagram o defeito apareceu com a Hilda: tres
  // mensagens do agente em cinco segundos, todas com a mesma pergunta de CNPJ,
  // e ela respondeu "Oi", sem entender o que estava acontecendo.
  await enfileirarMensagem(chave, texto);
  if (!await travarAtendimento(chave)) {
    console.log(`Mensagem enfileirada no ${canal}, já existe atendimento em andamento:`, chave);
    return;
  }
  try {
    await atenderCanalMetaEmLote(cfg);
  } finally {
    await liberarAtendimento(chave);
  }
}
async function atenderCanalMetaEmLote(cfg) {
  const { psid, texto, chave, canal, origem, enviar, perfil, notaDeContexto } = cfg;
  for (let volta = 1; volta <= 3; volta++) {
  await delayHumanizado();
  let pendentes = await drenarFila(chave);
  if (!pendentes.length && volta === 1 && texto) pendentes = [texto];
  if (!pendentes.length) return;
  if (pendentes.length > 1) {
    console.log(`Fila de ${chave}: ${pendentes.length} mensagens atendidas em uma resposta só`);
  }
  let historico = await getConversaChave(chave) || [];
  // A linha nasce no PRIMEIRO contato, nao na conclusao da qualificacao.
  // Se esperasse o bloco de lead, quem conversa e some antes do fim
  // continuaria invisivel, que e exatamente o buraco que fechamos.
  const perfilInicial = historico.length ? null : await perfil(psid);
  await garantirLinhaDoContato({
    idCanal: chave, telefone: '',
    nome: perfilInicial && (perfilInicial.nome || perfilInicial.usuario) || '',
    origem
  });
  if (!historico.length) {
    const nome = perfilInicial && (perfilInicial.nome || perfilInicial.usuario) || '';
    historico.push({
      role: 'user',
      content: `[CONTEXTO INTERNO — não mencionar ao contato]\n` + notaDeContexto +
        (nome ? `\nNome do perfil: ${nome}` : '') +
        (perfilInicial && perfilInicial.usuario ? `\nUsuário: @${perfilInicial.usuario}` : '')
    });
    historico.push({ role: 'assistant', content: 'Entendido.' });
  }
  historico.push({ role: 'user', content: juntarMensagens(pendentes) });
  if (historico.length > 20) historico = historico.slice(-20);
  const cnpjTorto = anotarCnpjSuspeito(historico);
  if (cnpjTorto) console.log(`CNPJ a confirmar com ${chave}: ${formatarCnpj(cnpjTorto)}`);
  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': process.env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model: 'claude-sonnet-4-6',
      max_tokens: 1000,
      system: SYSTEM_BLOCOS,
      messages: historico.filter(m => m.role && m.content)
    })
  });
  const data = await response.json();
  logCache(canal, data);
  if (!data.content) console.log(`CLAUDE ERRO /${canal}:`, JSON.stringify(data).substring(0, 800));
  const raw = data.content?.[0]?.text || 'Não consegui processar. Pode repetir?';
  const regex = /%%%LEAD_DATA%%%([\s\S]*?)%%%END_LEAD_DATA%%%/;
  const match = raw.match(regex);
  let leadDetectado = null;
  if (match) {
    try {
      const parsed = JSON.parse(match[1].trim());
      leadDetectado = await tratarBlocoLead(parsed, {
        idCanal: chave,
        telefone: (parsed.telefone || '').trim() && parsed.telefone.trim() !== '-' ? parsed.telefone : '',
        nomeFallback: perfilInicial && (perfilInicial.nome || perfilInicial.usuario) || '',
        origem, canal
      });
    } catch(e) {
      console.log(`Erro ao parsear lead do ${canal}:`, e.message);
    }
  } else {
    leadDetectado = await redeDeSegurancaPromessa(raw, {
      idCanal: chave, telefone: '',
      nomeFallback: perfilInicial && (perfilInicial.nome || perfilInicial.usuario) || '',
      origem, canal
    }, historico);
  }
  const resposta = raw.replace(regex, '').trim();
  historico.push({ role: 'assistant', content: raw });
  await saveConversaChave(chave, historico);
  const envio = await enviar(psid, resposta);
  console.log(`Envio no ${canal}:`, envio.ok ? 'ok' : 'FALHOU');
  if (envio.ok) await registrarConversa(chave, 'enviada', resposta, origem);
  if (leadDetectado) await enviarEmailLead(leadDetectado, `${psid} (${canal})`);
  }
}
// Extrai o evento de mensagem util de um webhook no formato Messenger, ou
// devolve null quando o evento deve ser ignorado. Os motivos de ignorar sao
// os mesmos nos dois canais, entao a decisao mora num lugar so.
function eventoDeMensagem(body, idDaConta) {
  const ev = body?.entry?.[0]?.messaging?.[0];
  if (!ev || !ev.message) return null;
  // ECHO: a Meta devolve para o webhook TODA mensagem que a propria conta
  // envia, inclusive as que uma pessoa escreveu a mao pelo aplicativo.
  // O bot NUNCA responde a um eco, senao le a propria resposta como se fosse do
  // contato e conversa sozinho, em loop, gastando credito da Anthropic. Mas
  // tambem nao pode ignorar: quando o eco e de uma mensagem humana, ele e a
  // unica forma de o agente saber o que ja foi dito naquela conversa.
  // No eco os papeis se invertem: quem envia e a conta, e o contato e o
  // destinatario.
  if (ev.message.is_echo) {
    const destino = ev.recipient && ev.recipient.id;
    if (!destino) return null;
    return { ehEco: true, psid: destino, mid: ev.message.mid, texto: ev.message.text };
  }
  const psid = ev.sender && ev.sender.id;
  if (!psid) return null;
  if (idDaConta && String(psid) === String(idDaConta)) return null;
  return { psid, mid: ev.message.mid, texto: ev.message.text, mensagem: ev.message };
}
// Marca uma mensagem que o proprio backend acabou de enviar, para reconhecer o
// eco dela minutos depois. Sem isto o eco da resposta do bot entraria no
// historico duas vezes.
async function marcarEnvioProprio(idDaMensagem) {
  if (!idDaMensagem) return;
  await redis('SET', `envio:${idDaMensagem}`, '1', 'EX', 86400);
}
// ── ECO RECONHECIDO PELO TEXTO, NAO SO PELO ID
// O reconhecimento por mid falha em dois casos reais:
//   1. A resposta privada a um comentario devolve um message_id que NAO e o
//      mesmo mid que volta no eco. O `envio:<mid>` nunca casa.
//   2. O eco chega antes de o historico ser semeado, porque entre o envio e a
//      semeadura ha chamadas a planilha que levam segundos.
// Em 09/10 os dois aconteceram juntos: o eco do proprio gancho foi lido como
// mensagem escrita a mao por alguem da Ginger, ligou o MODO HUMANO e o agente
// se calou na conversa que ele mesmo tinha acabado de abrir. A lead ficou
// quatro dias esperando.
// A marca e posta ANTES do envio, por conversa, e vale 15 minutos. Comparar
// texto e o unico criterio que nao depende de id nem de ordem de chegada.
function _assinaturaDeTexto(texto) {
  const t = String(texto || '').replace(/\s+/g, ' ').trim();
  let h = 5381;
  for (let i = 0; i < t.length; i++) h = ((h * 33) ^ t.charCodeAt(i)) >>> 0;
  return `${h.toString(36)}_${t.length}`;
}
async function marcarTextoDoBot(chave, texto) {
  if (!chave || !texto || !String(texto).trim()) return;
  await redis('SET', `ecotexto:${chave}:${_assinaturaDeTexto(texto)}`, '1', 'EX', 900);
}
async function ehEcoDeTextoDoBot(chave, texto) {
  if (!chave || !texto) return false;
  return !!(await redis('GET', `ecotexto:${chave}:${_assinaturaDeTexto(texto)}`));
}
const NOTA_MENSAGEM_MANUAL =
  '[CONTEXTO INTERNO — não mencionar esta nota ao contato] A mensagem a seguir foi ' +
  'escrita à mão por uma pessoa da Ginger, não por você. Ela faz parte desta conversa e ' +
  'o contato já a leu. Continue de onde ela parou: não se apresente de novo, não repita ' +
  'o que ela já disse e não pergunte algo que ela já perguntou. Siga a régua normal ' +
  'daí em diante.';
// ── RESPOSTA AUTOMATICA DA META NAO E MENSAGEM DE HUMANO
// A mensagem de ausencia e a resposta instantanea da Meta saem da conta como
// qualquer outra mensagem, entao chegam no webhook como eco e, sem esta trava,
// entrariam no historico com a nota dizendo que uma PESSOA da Ginger escreveu
// aquilo. O agente passaria a acreditar que um humano disse ao contato que a
// equipe esta ausente, e trataria isso como parte do atendimento.
// Aconteceu de verdade: em 26/08 a mensagem de ausencia se enfiou no meio da
// qualificacao de um lead que veio pelo gancho de comentario.
// Ignorar aqui nao desliga a mensagem, que e configuracao da Meta. Só impede
// que ela suje a conversa.
const RESPOSTAS_AUTOMATICAS_DA_META = [
  /estamos ausentes/i,
  /responderemos (assim que|em breve|o mais r[aá]pido)/i,
  /agradecemos (sua|a sua) mensagem/i,
  /obrigad[oa] pela sua mensagem.*(retornaremos|responderemos|em breve)/i,
  /nossa equipe estiver dispon[ií]vel/i,
  /recebemos sua mensagem e (responderemos|retornaremos)/i,
  /fora do (nosso )?hor[aá]rio de (atendimento|funcionamento)/i
];
function ehRespostaAutomaticaDaMeta(texto) {
  const t = String(texto || '');
  return RESPOSTAS_AUTOMATICAS_DA_META.some(r => r.test(t));
}
// Registra no historico o que um humano escreveu a mao pelo aplicativo, para o
// agente continuar a conversa sabendo o que ja foi dito. Nao responde nada.
async function registrarMensagemManual(chave, texto, mid, canal) {
  if (!texto || !texto.trim()) return;
  if (mid && await redis('GET', `envio:${mid}`)) return;   // eco do proprio bot, pelo id
  if (await ehEcoDeTextoDoBot(chave, texto)) {             // eco do proprio bot, pelo texto
    console.log(`Eco da propria mensagem do bot ignorado no ${canal} (${chave}): ${String(texto).substring(0, 60)}`);
    return;
  }
  if (ehRespostaAutomaticaDaMeta(texto)) {
    console.log(`Resposta automática da Meta ignorada no ${canal} (${chave}): ${texto.substring(0, 60)}`);
    return;
  }
  const historico = await getConversaChave(chave) || [];
  const ultima = historico[historico.length - 1];
  if (ultima && ultima.role === 'assistant' && ultima.content === texto) return;
  const anterior = historico[historico.length - 2];
  const jaAvisado = anterior && anterior.role === 'user' &&
                    String(anterior.content || '').startsWith(NOTA_MENSAGEM_MANUAL.substring(0, 40));
  const novo = jaAvisado
    ? [...historico, { role: 'assistant', content: texto }]
    : [...historico, { role: 'user', content: NOTA_MENSAGEM_MANUAL }, { role: 'assistant', content: texto }];
  await saveConversaChave(chave, novo.slice(-20));
  await registrarConversa(chave, 'enviada', texto, `humano-${canal}`);
  console.log(`Mensagem manual registrada no ${canal} para ${chave}: ${texto.substring(0, 80)}`);
  // A partir daqui a conversa e de quem escreveu. O agente para de responder
  // nela ate alguem chamar /soltar-bot. Vale tanto para a conversa que a Ginger
  // comecou do zero quanto para aquela em que um humano entrou no meio.
  await travarModoHumano(chave, `humano-${canal}`);
}
const NOTA_INSTAGRAM =
  'Esta conversa chegou pelo Instagram Direct da Ginger. O público do Instagram é ' +
  'majoritariamente consumidor final, então a REGRA DE ENTRADA sobre CNPJ tende a ser ' +
  'decisiva mais cedo que no WhatsApp. Aplique a REGRA ZERO e a REGRA DE ENTRADA ' +
  'normalmente, com o mesmo cuidado e a mesma cordialidade. Não peça telefone logo de ' +
  'cara, o contato já está falando com você por aqui.';
const NOTA_FACEBOOK =
  'Esta conversa chegou pelo Messenger da página da Ginger no Facebook. O público tende ' +
  'a ser consumidor final ou pequeno empreendedor, então a REGRA DE ENTRADA sobre CNPJ ' +
  'tende a ser decisiva cedo. Aplique a REGRA ZERO e a REGRA DE ENTRADA normalmente, com ' +
  'o mesmo cuidado e a mesma cordialidade. Não peça telefone logo de cara, o contato já ' +
  'está falando com você por aqui.';
// ══════════════════════════════════════════════════════════════
// ── WEBHOOK INSTAGRAM DIRECT
// ══════════════════════════════════════════════════════════════
app.get('/instagram', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  if (mode === 'subscribe' && token === META_VERIFY_TOKEN) {
    console.log('Webhook do Instagram verificado pela Meta com sucesso');
    return res.status(200).send(req.query['hub.challenge']);
  }
  console.log('Falha na verificação do webhook do Instagram. Token não confere.');
  return res.sendStatus(403);
});
app.post('/instagram', async (req, res) => {
  console.log('WEBHOOK INSTAGRAM:', JSON.stringify(req.body).substring(0, 700));
  res.status(200).json({ ok: true });
  try {
    // Comentario e mensagem chegam no MESMO webhook, em formatos diferentes:
    // mensagem vem em entry[0].messaging, comentario vem em entry[0].changes com
    // field "comments". Sem esta bifurcacao o evento de comentario cai no
    // eventoDeMensagem, devolve null e desaparece em silencio.
    const mudanca = req.body?.entry?.[0]?.changes?.[0];
    if (mudanca && mudanca.field === 'comments') {
      await tratarComentarioInstagram(mudanca.value);
      return;
    }
    const ev = eventoDeMensagem(req.body, IG_USER_ID);
    if (!ev) return;
    if (await jaProcessouMensagem(ev.mid)) {
      console.log('Evento de Instagram duplicado ignorado:', ev.mid);
      return;
    }
    if (ev.ehEco) {
      await registrarMensagemManual(chaveInstagram(ev.psid), ev.texto, ev.mid, 'instagram');
      return;
    }
    if (!ev.texto || !ev.texto.trim()) {
      if (ev.mensagem.attachments || ev.mensagem.is_unsupported) {
        console.log('Mídia recebida no Instagram de', ev.psid);
        await enviarInstagram(ev.psid, 'Oi! Consigo ler só mensagens de texto por aqui. Pode escrever para mim o que você precisa?');
      }
      return;
    }
    console.log('Instagram, mensagem de', ev.psid, ':', ev.texto.substring(0, 100));
    await atenderCanalMeta({
      psid: ev.psid, texto: ev.texto, chave: chaveInstagram(ev.psid),
      canal: 'instagram', origem: 'bot-instagram',
      enviar: enviarInstagram, marcarVisto: marcarVistoInstagram, perfil: perfilInstagram,
      notaDeContexto: NOTA_INSTAGRAM
    });
  } catch(error) {
    console.error('Erro no webhook do Instagram:', error.message);
  }
});
// ══════════════════════════════════════════════════════════════
// ── WEBHOOK FACEBOOK MESSENGER
// ══════════════════════════════════════════════════════════════
app.get('/facebook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  if (mode === 'subscribe' && token === META_VERIFY_TOKEN) {
    console.log('Webhook do Messenger verificado pela Meta com sucesso');
    return res.status(200).send(req.query['hub.challenge']);
  }
  console.log('Falha na verificação do webhook do Messenger. Token não confere.');
  return res.sendStatus(403);
});
app.post('/facebook', async (req, res) => {
  console.log('WEBHOOK MESSENGER:', JSON.stringify(req.body).substring(0, 700));
  res.status(200).json({ ok: true });
  try {
    const ev = eventoDeMensagem(req.body, FB_PAGE_ID);
    if (!ev) return;
    if (await jaProcessouMensagem(ev.mid)) {
      console.log('Evento do Messenger duplicado ignorado:', ev.mid);
      return;
    }
    if (ev.ehEco) {
      await registrarMensagemManual(chaveFacebook(ev.psid), ev.texto, ev.mid, 'facebook');
      return;
    }
    if (!ev.texto || !ev.texto.trim()) {
      if (ev.mensagem.attachments || ev.mensagem.is_unsupported) {
        console.log('Mídia recebida no Messenger de', ev.psid);
        await enviarFacebook(ev.psid, 'Oi! Consigo ler só mensagens de texto por aqui. Pode escrever para mim o que você precisa?');
      }
      return;
    }
    console.log('Messenger, mensagem de', ev.psid, ':', ev.texto.substring(0, 100));
    await atenderCanalMeta({
      psid: ev.psid, texto: ev.texto, chave: chaveFacebook(ev.psid),
      canal: 'facebook', origem: 'bot-facebook',
      enviar: enviarFacebook, marcarVisto: marcarVistoFacebook, perfil: perfilFacebook,
      notaDeContexto: NOTA_FACEBOOK
    });
  } catch(error) {
    console.error('Erro no webhook do Messenger:', error.message);
  }
});
// ── Guarda de acesso reutilizavel para as rotas internas.
// Antes so a inbox e o painel exigiam chave, e as rotas de diagnostico ficavam
// abertas na internet. Nao mostravam conversa, mas informavam a quem
// perguntasse quais integracoes existem e o nome da conta.
function exigeChave(req, res) {
  const esperada = process.env.INBOX_KEY;
  if (!esperada) {
    res.status(503).type('text/plain; charset=utf-8')
      .send('Rota protegida desativada. Falta criar a variavel INBOX_KEY no Render.');
    return false;
  }
  if (req.query.chave !== esperada) {
    res.status(403).type('text/plain; charset=utf-8').send('Chave invalida.');
    return false;
  }
  return true;
}
// ── ROTA: TESTAR O INSTAGRAM (protegida)
// Confirma token e conta sem mandar mensagem para ninguem.
// Com ?para=<IGSID>&texto=oi manda uma mensagem de teste.
// ══════════════════════════════════════════════════════════════
// ── CONTROLE DO MODO HUMANO
// ══════════════════════════════════════════════════════════════
// /travar-bot?contato=5519999999999&chave=SUA_INBOX_KEY    liga a trava
// /soltar-bot?contato=ig:178...&chave=SUA_INBOX_KEY        desliga
// /conversas-humanas?chave=SUA_INBOX_KEY                   lista o que esta travado
//
// Atencao ao nome dos parametros: "chave" ja e a senha das rotas internas
// (INBOX_KEY), entao o contato viaja em "contato". Ele e o mesmo identificador
// que aparece no painel e na inbox: o numero no WhatsApp, "ig:" + id no
// Instagram, "fb:" + id no Messenger. Numero com ou sem o nono digito da no
// mesmo, o backend normaliza.
// A normalizacao do contato e a chaveConversa que ja existe no arquivo: ela
// trata "ig:", "fb:", "site-" e o nono digito do WhatsApp. Duplicar isso aqui
// criaria duas verdades sobre o que e a chave de uma conversa.
app.get('/travar-bot', async (req, res) => {
  if (!exigeChave(req, res)) return;
  const chave = chaveConversa((req.query.contato || '').trim());
  if (!chave) return res.status(400).json({ erro: 'informe ?contato=' });
  const novo = await travarModoHumano(chave, req.query.quem || 'equipe');
  res.json({
    ok: true, contato: chave, canal: canalDaChave(chave),
    resultado: novo ? 'trava ligada agora' : 'ja estava travada',
    aviso: 'O agente nao responde mais nesta conversa. Para devolver, use /soltar-bot com o mesmo contato.'
  });
});
app.get('/soltar-bot', async (req, res) => {
  if (!exigeChave(req, res)) return;
  const chave = chaveConversa((req.query.contato || '').trim());
  if (!chave) return res.status(400).json({ erro: 'informe ?contato=' });
  const tinha = await soltarModoHumano(chave);
  res.json({
    ok: true, contato: chave, canal: canalDaChave(chave),
    resultado: tinha ? 'trava removida, o agente volta a responder' : 'esta conversa nao estava travada'
  });
});
app.get('/conversas-humanas', async (req, res) => {
  if (!exigeChave(req, res)) return;
  const lista = await listarModoHumano();
  res.json({ total: lista.length, conversas: lista });
});
app.get('/instagram-test', async (req, res) => {
  if (!exigeChave(req, res)) return;
  const tok = await tokenInstagram();
  const resultado = {
    host: IG_BASE,
    tokenConfigurado: !!tok,
    origemDoToken: igTokenOrigem,
    idadeDoTokenEmDias: idadeTokenEmDias(),
    userIdConfigurado: !!IG_USER_ID,
    verifyTokenConfigurado: !!META_VERIFY_TOKEN
  };
  if (!tok || !IG_USER_ID) {
    resultado.dica = 'Faltam INSTAGRAM_TOKEN e/ou INSTAGRAM_USER_ID no Render.';
    return res.status(503).json(resultado);
  }
  const r = await chamarInstagram('/me?fields=id,username,name');
  resultado.status = r.status;
  resultado.conta = r.data;
  if (!r.ok && r.data && r.data.error && r.data.error.code === 190) {
    resultado.diagnostico = 'Token rejeitado. Se a mensagem for "Cannot parse access token", ' +
      'o token provavelmente é de outro caminho de API. Esta instalação usa Instagram login, ' +
      'que fala com graph.instagram.com.';
  }
  if (req.query.para) {
    resultado.envioDeTeste = await enviarInstagram(req.query.para, req.query.texto || 'Teste do agente Ginger.');
  }
  res.json(resultado);
});
// ── ROTA: TESTAR O MESSENGER (protegida)
// Com ?para=<PSID>&texto=oi manda uma mensagem de teste.
app.get('/facebook-test', async (req, res) => {
  if (!exigeChave(req, res)) return;
  const resultado = {
    host: FB_BASE,
    tokenConfigurado: !!FB_TOKEN,
    pageIdConfigurado: !!FB_PAGE_ID,
    verifyTokenConfigurado: !!META_VERIFY_TOKEN
  };
  if (!FB_TOKEN) {
    resultado.dica = 'Falta FACEBOOK_PAGE_TOKEN no Render.';
    return res.status(503).json(resultado);
  }
  // ⚠️ TESTE A CAPACIDADE, NAO O CADASTRO ⚠️
  // Ler qualquer campo do no da Pagina, inclusive so o id, exige a permissao
  // pages_read_engagement. Ela nao tem relacao alguma com enviar mensagem, e
  // testar por ali fazia o verificador gritar falha num canal funcionando.
  // A caixa de conversas depende de pages_messaging, que e EXATAMENTE a
  // permissao que o bot usa. Se isso responde, o Messenger funciona.
  const r = await chamarFacebook('/me/conversations?limit=1');
  resultado.status = r.status;
  resultado.podeConversar = r.ok;
  resultado.idConfigurado = FB_PAGE_ID || null;
  if (!r.ok) resultado.erro = r.data;
  // Nome e enfeite: vem numa chamada separada que pode falhar em paz.
  const n = await chamarFacebook('/me?fields=name');
  resultado.nomeDaPagina = n.ok ? n.data.name
    : 'indisponível, falta pages_read_engagement (não impede o envio de mensagens)';
  // Nao da para confirmar o ID da Pagina sem pages_read_engagement, entao esta
  // rota nao tenta mais adivinhar. A trava principal contra eco e o campo
  // is_echo da propria Meta; o FACEBOOK_PAGE_ID e so uma segunda barreira.
  if (!r.ok && r.data && r.data.error) {
    const cod = r.data.error.code;
    if (cod === 190) {
      resultado.diagnostico = 'Token rejeitado. Confirme que é um token de PÁGINA, ' +
        'não o token do Instagram: o Messenger fala com graph.facebook.com e o ' +
        'Instagram com graph.instagram.com.';
    } else if (cod === 100) {
      resultado.diagnostico = 'A Meta não reconheceu o pedido. Em geral é token de ' +
        'usuário no lugar de token de Página, ou o token foi copiado incompleto. ' +
        'Gere de novo em Messenger API Settings, na coluna Token da Página.';
    }
  }
  if (req.query.para) {
    resultado.envioDeTeste = await enviarFacebook(req.query.para, req.query.texto || 'Teste do agente Ginger.');
  }
  res.json(resultado);
});
// ── ROTA: SITUAÇÃO E RENOVAÇÃO DO TOKEN DO INSTAGRAM (protegida)
// Com ?renovar=1 força a renovação na hora, sem esperar a rotina diária.
// ══════════════════════════════════════════════════════════════
// ── ROTAS: CAMPANHAS DE GANCHO NO COMENTÁRIO
// ══════════════════════════════════════════════════════════════
// /gancho-criar   cadastra a campanha de um post
// /ganchos        lista o que está no ar, com quantos disparos cada um teve
// /gancho-remover desliga a campanha de um post
//
// Exemplo de cadastro, tudo em uma linha do navegador:
// /gancho-criar?chave=SUACHAVE&link=https://www.instagram.com/p/ABC123/
//   &palavras=quero,eu quero,me chama
//   &direto=Oi! Vi seu comentário no post...
//   &publico=Te chamei no direct!
//   &contexto=Post sobre fragrância para sabonete, o convite era falar com a gente
//   &aplicar=1
app.get('/gancho-criar', async (req, res) => {
  if (!exigeChave(req, res)) return;
  const link = (req.query.link || '').trim();
  const postDireto = (req.query.post || '').trim();
  const palavras = (req.query.palavras || '').split(',').map(p => p.trim()).filter(Boolean);
  const direto = (req.query.direto || '').trim();
  const publico = (req.query.publico || '').trim();
  const contexto = (req.query.contexto || '').trim();
  const aplicar = req.query.aplicar === '1';
  const faltando = [];
  if (!link && !postDireto) faltando.push('link (o endereço do post) ou post (o id da mídia)');
  if (!palavras.length) faltando.push('palavras (separadas por vírgula)');
  if (!direto) faltando.push('direto (a mensagem que a pessoa recebe no direct)');
  if (faltando.length) {
    return res.status(400).json({
      erro: 'faltam parâmetros', faltando,
      exemplo: '/gancho-criar?chave=...&link=https://www.instagram.com/p/ABC123/&palavras=quero,eu quero&direto=Oi! Vi seu comentário...&publico=Te chamei no direct!&contexto=post sobre X&aplicar=1'
    });
  }
  try {
    let mediaId = postDireto, permalink = '', legenda = '';
    if (!mediaId) {
      const achado = await resolverPostPorLink(link);
      if (achado.erro) return res.status(404).json(achado);
      mediaId = achado.mediaId; permalink = achado.permalink; legenda = achado.legenda;
    }
    const campanha = {
      palavras, direto, publico, contexto, permalink,
      criadaEm: agoraBrasil()
    };
    const jaExiste = await lerCampanha(mediaId);
    if (!aplicar) {
      return res.json({
        modo: 'PRÉVIA, nada foi salvo',
        post: { mediaId, permalink, legenda },
        jaExistiaCampanhaNessePost: !!jaExiste,
        campanhaQueSeriaSalva: campanha,
        palavrasComoSerãoComparadas: palavras.map(p => normalizarParaBusca(p)),
        oQueAcontece: 'Quem comentar uma dessas palavras NESTE post recebe a mensagem de "direto" no direct, e a resposta de "publico" embaixo do comentário. Uma pessoa recebe uma vez só por campanha.',
        comoAplicar: 'acrescente &aplicar=1 no endereço'
      });
    }
    await salvarCampanha(mediaId, campanha);
    console.log(`Gancho cadastrado no post ${mediaId}: ${palavras.join(', ')}`);
    res.json({ modo: 'SALVO', post: { mediaId, permalink }, campanha, substituiu: !!jaExiste });
  } catch(e) {
    console.error('Erro ao cadastrar gancho:', e.message);
    res.status(500).json({ erro: e.message });
  }
});
app.get('/ganchos', async (req, res) => {
  if (!exigeChave(req, res)) return;
  try {
    const lista = await listarCampanhas();
    const comContagem = [];
    for (const c of lista) {
      const n = await redis('GET', `gancho:contagem:${c.mediaId}`);
      comContagem.push({ ...c, pessoasChamadas: parseInt(n || '0', 10) });
    }
    res.json({
      total: comContagem.length,
      campanhas: comContagem,
      comoRemover: '/gancho-remover?chave=...&post=<mediaId>&aplicar=1'
    });
  } catch(e) {
    res.status(500).json({ erro: e.message });
  }
});
app.get('/gancho-remover', async (req, res) => {
  if (!exigeChave(req, res)) return;
  const mediaId = (req.query.post || '').trim();
  const aplicar = req.query.aplicar === '1';
  if (!mediaId) return res.status(400).json({ erro: 'informe &post=<mediaId>, veja em /ganchos' });
  const c = await lerCampanha(mediaId);
  if (!c) return res.status(404).json({ erro: 'não existe campanha nesse post', post: mediaId });
  if (!aplicar) {
    return res.json({ modo: 'PRÉVIA', campanhaQueSeriaRemovida: { mediaId, ...c }, comoAplicar: 'acrescente &aplicar=1' });
  }
  await redis('DEL', `campanha:${mediaId}`);
  await redis('SREM', 'campanhas:index', mediaId);
  console.log(`Gancho removido do post ${mediaId}`);
  res.json({ modo: 'REMOVIDO', post: mediaId });
});
// ── ROTA: /posts
// Lista os posts recentes com o endereco e quantos comentarios cada um tem.
// Existe porque o gancho e por post e o identificador da midia nao aparece em
// lugar nenhum no aplicativo. Sem esta rota o cadastro depende de copiar o link
// da barra do navegador, o que no celular nem sempre da.
app.get('/posts', async (req, res) => {
  if (!exigeChave(req, res)) return;
  try {
    const r = await chamarInstagram(
      `/${IG_USER_ID}/media?fields=id,permalink,caption,timestamp,comments_count,media_type&limit=${Math.min(parseInt(req.query.max || '15', 10) || 15, 50)}`);
    if (!r.ok) return res.status(502).json({ erro: 'não consegui listar os posts', detalhe: r.data });
    const campanhas = await listarCampanhas();
    const comGancho = new Set(campanhas.map(c => String(c.mediaId)));
    res.json({
      posts: (r.data.data || []).map(m => ({
        mediaId: m.id, quando: m.timestamp, tipo: m.media_type,
        comentarios: m.comments_count ?? null,
        temGanchoCadastrado: comGancho.has(String(m.id)),
        link: m.permalink,
        legenda: String(m.caption || '').replace(/\s+/g, ' ').substring(0, 110)
      })),
      ganchoPadrao: { palavras: GANCHO_PADRAO.palavras, modo: 'o comentário tem que ser só a palavra',
        observacao: 'Vale para TODO post que não tenha campanha própria. Cadastrar uma campanha no post substitui o padrão.' },
      comoCadastrar: '/gancho-criar?chave=...&post=<mediaId>&palavras=ginger&direto=...&aplicar=1'
    });
  } catch(e) { res.status(500).json({ erro: e.message }); }
});
// ── ROTA: /gancho-varrer
// O gancho normal e ao vivo: o comentario chega pelo webhook e o direct sai na
// hora. Se a campanha foi cadastrada depois do post publicado, ou se o webhook
// estava desligado, quem comentou antes fica sem resposta e ninguem percebe,
// porque do lado de fora parece so um comentario sem retorno.
// Esta rota varre os comentarios que ja estao no post e chama quem ficou para
// tras, respeitando os mesmos 7 dias da Meta e a mesma trava de uma pessoa por
// campanha. Sem &aplicar=1 e so previa, ninguem recebe nada.
app.get('/gancho-varrer', async (req, res) => {
  if (!exigeChave(req, res)) return;
  const aplicar = req.query.aplicar === '1';
  let mediaId = (req.query.post || '').trim();
  const link = (req.query.link || '').trim();
  try {
    if (!mediaId && link) {
      const achado = await resolverPostPorLink(link);
      if (achado.erro) return res.status(404).json(achado);
      mediaId = achado.mediaId;
    }
    if (!mediaId) return res.status(400).json({ erro: 'informe &post=<mediaId> ou &link=<endereço do post>. Veja os dois em /posts' });
    const campanha = await campanhaVigente(mediaId);
    const leitura = await lerComentariosDoPost(mediaId, campanha);
    if (leitura.erro) return res.status(502).json(leitura);
    const linhas = leitura.linhas;
    const chamaveis = linhas.filter(l => l.situacao === 'PODE CHAMAR');
    const limpar = l => { const { _autor, ...resto } = l; return resto; };
    if (!aplicar) {
      return res.json({
        modo: 'PRÉVIA, ninguém recebeu nada',
        post: mediaId, palavrasDaCampanha: campanha.palavras,
        campanha: campanha.padrao ? 'padrão (nenhuma cadastrada neste post)' : 'cadastrada neste post',
        modo: campanha.modo === 'contem' ? 'a palavra em qualquer lugar da frase' : 'o comentário tem que ser só a palavra',
        comentariosLidos: linhas.length, seriamChamados: chamaveis.length,
        comentarios: linhas.map(limpar),
        comoAplicar: 'acrescente &aplicar=1 no endereço'
      });
    }
    const resultados = [];
    for (const l of chamaveis) {
      const r = await dispararGancho(campanha, mediaId, l.comentarioId, l._autor, l.palavra);
      resultados.push({ usuario: l.usuario, ...r });
    }
    res.json({
      modo: 'APLICADO', post: mediaId,
      chamados: resultados.filter(r => r.ok).length,
      falhas: resultados.filter(r => !r.ok).length,
      resultados
    });
  } catch(e) {
    console.error('Erro na varredura de gancho:', e.message);
    res.status(500).json({ erro: e.message });
  }
});
// ── ROTA: /instagram-webhook
// O gancho depende de o app estar inscrito no campo "comments" da conta. Se so
// "messages" estiver ligado, a campanha fica cadastrada, o post convida a
// comentar, a pessoa comenta e nao acontece nada: o webhook nunca e avisado.
// Com &assinar=1 a rota inscreve os dois campos.
app.get('/instagram-webhook', async (req, res) => {
  if (!exigeChave(req, res)) return;
  try {
    if (req.query.assinar === '1') {
      const campos = (req.query.campos || 'messages,comments').trim();
      const post = await chamarInstagram(
        `/${IG_USER_ID}/subscribed_apps?subscribed_fields=${encodeURIComponent(campos)}`, { method: 'POST' });
      console.log('Assinatura de webhook do Instagram:', JSON.stringify(post.data));
      const dep = await chamarInstagram(`/${IG_USER_ID}/subscribed_apps`);
      return res.json({ modo: 'ASSINADO', pedido: campos, resposta: post.data, agora: dep.data });
    }
    const r = await chamarInstagram(`/${IG_USER_ID}/subscribed_apps`);
    if (!r.ok) return res.status(502).json({ erro: 'não consegui ler a assinatura', detalhe: r.data });
    const campos = ((r.data.data || [])[0] || {}).subscribed_fields || [];
    res.json({
      camposAssinados: campos,
      recebeMensagens: campos.includes('messages'),
      recebeComentarios: campos.includes('comments'),
      diagnostico: campos.includes('comments')
        ? 'O campo de comentários está ligado. O gancho dispara ao vivo.'
        : 'O campo de comentários NÃO está ligado. Nenhum gancho vai disparar sozinho — só a varredura manual funciona.',
      comoLigar: '/instagram-webhook?chave=...&assinar=1'
    });
  } catch(e) { res.status(500).json({ erro: e.message }); }
});
app.get('/instagram-status', async (req, res) => {
  if (!exigeChave(req, res)) return;
  await tokenInstagram();
  const out = {
    origemDoToken: igTokenOrigem,
    idadeDoTokenEmDias: idadeTokenEmDias(),
    renovaAutomaticamente: 'sim, rotina diária renova quando passa de 7 dias',
    observacao: igTokenOrigem === 'ambiente'
      ? 'O token ainda vem da variável de ambiente. Assim que a rotina rodar, ele passa a viver no Redis e a se renovar sozinho.'
      : 'O token vigente está no Redis e se renova sozinho. A variável do Render é apenas a semente inicial.'
  };
  if (req.query.renovar === '1') out.renovacao = await renovarTokenInstagram('pedido manual');
  res.json(out);
});
// ── ROTA: VERIFICAÇÃO MANUAL DA PLANILHA
// Sem parametros: comportamento normal, so leads das ultimas 24h.
// Com parametros, para a rampa de backlog:
//   /verificar-leads?dias=15&max=10
// dias = idade maxima do lead. max = quantos abordar nesta rodada.
app.get('/verificar-leads', async (req, res) => {
  const dias = req.query.dias ? parseInt(req.query.dias) : 1;
  const max = req.query.max ? parseInt(req.query.max) : MAX_POR_RODADA;
  if (isNaN(dias) || dias < 1 || dias > 120) {
    return res.status(400).json({ erro: 'dias deve estar entre 1 e 120' });
  }
  if (isNaN(max) || max < 1 || max > 50) {
    return res.status(400).json({ erro: 'max deve estar entre 1 e 50' });
  }
  console.log(`Rodada manual: janela de ${dias} dia(s), teto de ${max} leads`);
  const resultado = await verificarNovosLeads(true, dias * 24, max);
  res.json({ ...resultado, janelaDias: dias, tetoRodada: max });
});
// ── ROTA: PRÉVIA DO BACKLOG (nao envia nada)
// Mostra quantos leads seriam abordados com determinada janela, para voce
// dimensionar a rampa antes de disparar.
app.get('/backlog-previa', async (req, res) => {
  const dias = req.query.dias ? parseInt(req.query.dias) : 30;
  try {
    const sheets = await getSheetsClient();
    if (!sheets) return res.status(500).json({ erro: 'sheets indisponivel' });
    const r = await sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID,
      range: `${SHEET_NAME}!A:O`
    });
    const rows = r.data.values || [];
    const faixas = { ate7: 0, ate15: 0, ate30: 0, ate45: 0, acima45: 0 };
    let semTelefone = 0, jaTratados = 0, elegiveis = 0, semCnpjDeclarado = 0;
    for (let i = 1; i < rows.length; i++) {
      const statusAtual = rows[i][8] || '';
      if (statusAtual.trim()) { jaTratados++; continue; }
      if (!limparTelefone(rows[i][3] || '')) { semTelefone++; continue; }
      if (!(rows[i][1] || '').trim()) continue;
      if (cnpjDeclaradoInexistente(rows[i][7] || '')) { semCnpjDeclarado++; continue; }
      if (isLeadRecente(rows[i][0] || '', dias * 24)) elegiveis++;
      if (isLeadRecente(rows[i][0] || '', 7 * 24)) faixas.ate7++;
      else if (isLeadRecente(rows[i][0] || '', 15 * 24)) faixas.ate15++;
      else if (isLeadRecente(rows[i][0] || '', 30 * 24)) faixas.ate30++;
      else if (isLeadRecente(rows[i][0] || '', 45 * 24)) faixas.ate45++;
      else faixas.acima45++;
    }
    // Puxa a qualidade do numero junto, para voce decidir a rampa sem
    // precisar abrir outra rota.
    // ATENCAO: no Render Hobby o servico dorme por inatividade. Na primeira
    // chamada depois de dormir, esta consulta a Meta pode nao voltar em tempo
    // e o campo cai em "desconhecida". Isso NAO significa numero ruim.
    // Se vier "desconhecida", chame a rota de novo ou use /phone-status.
    let qualidade = 'nao consultada';
    let abordadosHoje = null;
    try {
      const q = await fetch(
        `https://graph.facebook.com/${GRAPH_VERSION}/${WA_PHONE_ID}?fields=quality_rating,status,throughput`,
        { headers: { 'Authorization': `Bearer ${WA_TOKEN}` } }
      );
      const qd = await q.json();
      qualidade = qd.quality_rating || 'desconhecida';
      if (qd.status) qualidade += ` (status ${qd.status})`;
      abordadosHoje = await getAbordadosHoje();
    } catch(e) { /* segue sem a qualidade */ }
    res.json({
      totalLinhas: rows.length - 1,
      jaTratados,
      semTelefoneValido: semTelefone,
      semCnpjDeclarado,
      elegiveisNaJanela: elegiveis,
      janelaDias: dias,
      distribuicaoPorIdade: faixas,
      qualidadeDoNumero: qualidade,
      abordadosHoje,
      tetoDiario: TETO_DIARIO
    });
  } catch(e) {
    res.status(500).json({ erro: e.message });
  }
});
// Nota da sessao 22: a rota /metricas foi REMOVIDA. Ela devolvia em JSON o
// mesmo funil que o /painel mostra na tela, com filtros e tabela. Manter as
// duas significava corrigir a mesma conta em dois lugares.
// ══════════════════════════════════════════════════════════════
// ── INBOX: AUDITORIA DAS CONVERSAS
// ══════════════════════════════════════════════════════════════
// A Cloud API nao tem caixa de entrada. A aba Conversas guarda o historico,
// mas e um log cru, uma linha por mensagem, sem agrupar por pessoa.
// Esta rota le a aba e monta uma pagina de leitura, agrupada por contato,
// em formato de dialogo, mais recente primeiro, com atualizacao automatica.
//
// PROTECAO: o backend e publico. Esta pagina mostra nome, telefone, CNPJ e o
// teor das conversas, entao exige a chave da variavel INBOX_KEY do Render.
// Se a variavel nao existir, a rota se RECUSA a servir, em vez de abrir sem
// protecao. Falha fechada, nunca aberta.
function escaparHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
// Converte "DD/MM/AAAA HH:MM:SS" em milissegundos, para ordenar.
function parseDataBrasil(str) {
  try {
    const [d, h] = String(str || '').split(' ');
    const [dia, mes, ano] = d.split('/').map(Number);
    const [hh, mm, ss] = (h || '0:0:0').split(':').map(Number);
    const t = new Date(ano, mes - 1, dia, hh || 0, mm || 0, ss || 0).getTime();
    return isNaN(t) ? 0 : t;
  } catch(e) {
    return 0;
  }
}
app.get('/inbox', async (req, res) => {
  const chaveEsperada = process.env.INBOX_KEY;
  if (!chaveEsperada) {
    return res.status(503).type('text/plain; charset=utf-8').send(
      'Inbox desativada.\n\n' +
      'Falta criar a variavel INBOX_KEY no Render.\n' +
      'Render, servico ginger-backend, aba Environment, Add Environment Variable.\n' +
      '  Key:   INBOX_KEY\n' +
      '  Value: uma senha qualquer escolhida por voce\n\n' +
      'Depois de salvar, acesse /inbox?chave=SUA_SENHA\n\n' +
      'Enquanto a variavel nao existir, esta pagina nao abre. Isso e proposital:\n' +
      'ela mostra nome, telefone, CNPJ e o conteudo das conversas dos leads, e o\n' +
      'backend esta aberto na internet.'
    );
  }
  if (req.query.chave !== chaveEsperada) {
    console.log('Tentativa de acesso ao /inbox com chave incorreta');
    return res.status(403).type('text/plain; charset=utf-8').send('Chave invalida.');
  }
  try {
    const sheets = await getSheetsClient();
    if (!sheets) return res.status(500).type('text/plain').send('Sheets indisponivel');
    // Historico das conversas
    const rc = await sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID,
      range: `${SHEET_CONVERSAS}!A:E`
    });
    const linhas = (rc.data.values || []).slice(1);
    // Cadastro dos leads, para casar nome e empresa com o numero
    const rl = await sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID,
      range: `${SHEET_NAME}!A:O`
    });
    const leads = {};
    for (const row of (rl.data.values || []).slice(1)) {
      const info = {
        data: row[0] || '', nome: row[1] || '', empresa: row[4] || '', cnpj: row[7] || '',
        status: row[8] || '', qualificacao: row[10] || '', motivo: row[11] || '',
        projeto: row[12] || ''
      };
      // Indexa pelas duas chaves possiveis: telefone e ID do canal. Sem a
      // segunda, todo contato de Instagram apareceria sem nome na inbox.
      const kTel = chaveNumero(row[3] || '');
      const kCanal = (row[COL_ID_CANAL] || '').trim();
      if (kTel) leads[kTel] = info;
      if (kCanal) leads[kCanal] = info;
    }
    // Agrupa por contato. Numero do WhatsApp usa a chave canonica, para nao
    // separar a mesma pessoa por causa do nono digito. Conversa do site nao
    // tem numero, entao a propria sessao vira a chave.
    const filtroNumero = req.query.numero ? chaveConversa(req.query.numero) : null;
    const grupos = {};
    for (const l of linhas) {
      const bruto = l[1] || '';
      // Linhas de diagnostico do /sheet-write-test nao sao contatos.
      if (!bruto || bruto === 'teste-escrita') continue;
      const chave = chaveConversa(bruto);
      if (!chave || chave === '55') continue;
      if (filtroNumero && chave !== filtroNumero) continue;
      if (!grupos[chave]) grupos[chave] = { chave, numeroBruto: bruto, mensagens: [] };
      grupos[chave].mensagens.push({
        quando: l[0] || '', ts: parseDataBrasil(l[0]),
        direcao: (l[2] || '').toLowerCase(), texto: l[3] || '', origem: l[4] || ''
      });
    }
    const contatos = Object.values(grupos);
    for (const c of contatos) {
      c.mensagens.sort((a, b) => a.ts - b.ts);
      c.ultima = c.mensagens.length ? c.mensagens[c.mensagens.length - 1].ts : 0;
      c.lead = leads[c.chave] || null;
      c.recebidas = c.mensagens.filter(m => m.direcao === 'recebida').length;
    }
    contatos.sort((a, b) => b.ultima - a.ultima);
    const LIMITE_CONTATOS = parseInt(req.query.limite) || 40;
    const mostrados = contatos.slice(0, LIMITE_CONTATOS);
    const totalRespondeu = contatos.filter(c => c.recebidas > 0).length;
    // Sem isto, travar uma conversa e esquecer dela nao tem sintoma nenhum: a
    // inbox mostraria uma conversa parada igual a qualquer outra.
    const travadasLista = await redis('SMEMBERS', SET_HUMANO);
    const travadas = new Set(Array.isArray(travadasLista) ? travadasLista : []);
    const badge = (txt, cor) => `<span class="tag" style="background:${cor}">${escaparHtml(txt)}</span>`;
    const corQual = q => {
      const u = String(q || '').toUpperCase();
      if (u === 'BOM') return '#1B7F4B';
      if (u === 'POTENCIAL_FUTURO') return '#B8860B';
      if (u === 'NAO_LEAD') return '#7A7A7A';
      if (u === 'POS_VENDA') return '#2C7A9E';
      if (u === 'DUVIDA_TECNICA') return '#6B3FA0';
      if (u === 'RUIM') return '#C0392B';
      return '#47166B';
    };
    const blocos = mostrados.map(c => {
      const L = c.lead;
      const canal = canalDaChave(c.chave);
      const semNome = c.chave.startsWith('site-') ? 'Visitante do site'
        : c.chave.startsWith(IG_PREFIXO) ? 'Contato do Instagram' : c.chave;
      const titulo = L && L.nome ? `${L.nome}${L.empresa ? ' · ' + L.empresa : ''}` : semNome;
      // Data de entrada do lead. Vem da coluna A da planilha. Se o contato nao
      // tem linha na planilha (chamou o WhatsApp sem nunca preencher formulario),
      // cai para a data da primeira mensagem registrada.
      const dataEntrada = (L && L.data) ? String(L.data).split(' ')[0]
        : (c.mensagens.length ? String(c.mensagens[0].quando).split(' ')[0] : '');
      const tags = [];
      const corCanal = { Instagram: '#C13584', Facebook: '#1877F2', 'Chat do site': '#8A8792', WhatsApp: '#128C7E' };
      tags.push(badge(canal, corCanal[canal] || '#6E6E6E'));
      if (travadas.has(c.chave)) tags.push(badge('bot pausado, atendimento humano', '#C0392B'));
      if (L && L.qualificacao) tags.push(badge(L.qualificacao, corQual(L.qualificacao)));
      if (L && L.status) tags.push(badge(L.status, '#6B4E8C'));
      if (L && L.projeto) tags.push(badge('projeto ' + L.projeto, '#1B7F4B'));
      if (c.recebidas === 0) tags.push(badge('sem resposta', '#B0B0B0'));
      const msgs = c.mensagens.map(m => {
        const eu = m.direcao === 'enviada';
        return `<div class="msg ${eu ? 'saiu' : 'entrou'}">
          <div class="bolha">${escaparHtml(m.texto).replace(/\n/g, '<br>')}</div>
          <div class="hora">${escaparHtml(m.quando)}${m.origem ? ' · ' + escaparHtml(m.origem) : ''}</div>
        </div>`;
      }).join('');
      return `<details class="contato"${filtroNumero ? ' open' : ''}>
        <summary>
          ${dataEntrada ? `<span class="data">${escaparHtml(dataEntrada)}</span>` : ''}
          <span class="nome">${escaparHtml(titulo)}</span>
          <span class="tags">${tags.join(' ')}</span>
          <span class="meta">${c.mensagens.length} msg${L && L.cnpj ? ' · CNPJ ' + escaparHtml(L.cnpj) : ''} · ${escaparHtml(c.numeroBruto)}</span>
        </summary>
        ${L && L.motivo ? `<div class="motivo">Motivo registrado: ${escaparHtml(L.motivo)}</div>` : ''}
        <div class="thread">${msgs}</div>
      </details>`;
    }).join('');
    const html = `<!DOCTYPE html>
<html lang="pt-BR"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>Inbox Ginger</title>
<style>
  :root { --roxo:#47166B; --lilas:#F2EAF7; --creme:#F8F8F8; }
  * { box-sizing:border-box; }
  body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;
         background:var(--creme); color:#222; font-size:15px; }
  header { background:var(--roxo); color:#fff; padding:14px 18px; position:sticky; top:0; z-index:10; }
  header h1 { margin:0; font-size:17px; font-weight:600; }
  header .resumo { font-size:13px; opacity:.85; margin-top:3px; }
  main { max-width:900px; margin:0 auto; padding:14px; }
  .contato { background:#fff; border:1px solid #E3D9EC; border-radius:8px; margin-bottom:10px; }
  summary { cursor:pointer; padding:12px 14px; list-style:none; }
  summary::-webkit-details-marker { display:none; }
  summary:hover { background:var(--lilas); }
  .data { display:inline-block; font-variant-numeric:tabular-nums; color:#52514e;
          background:#EFEAF4; border-radius:4px; padding:1px 6px; font-size:12px; margin-right:8px; }
  .nome { font-weight:600; color:var(--roxo); margin-right:8px; }
  .tags { display:inline; }
  .tag { display:inline-block; color:#fff; font-size:11px; padding:2px 7px;
         border-radius:10px; margin-right:4px; vertical-align:middle; }
  .meta { display:block; color:#777; font-size:12px; margin-top:4px; }
  .motivo { padding:8px 14px; background:var(--lilas); font-size:13px; color:#4a4a4a; }
  .thread { padding:12px 14px 16px; border-top:1px solid #EEE8F3; }
  .msg { margin-bottom:10px; display:flex; flex-direction:column; }
  .msg.entrou { align-items:flex-start; }
  .msg.saiu { align-items:flex-end; }
  .bolha { max-width:78%; padding:9px 12px; border-radius:12px; white-space:pre-wrap;
           word-break:break-word; line-height:1.4; }
  .entrou .bolha { background:#EFEFEF; border-bottom-left-radius:3px; }
  .saiu .bolha { background:var(--lilas); border-bottom-right-radius:3px; }
  .hora { font-size:11px; color:#999; margin-top:3px; }
  .vazio { padding:30px; text-align:center; color:#888; }
  footer { text-align:center; color:#999; font-size:12px; padding:18px; }
</style>
</head><body>
<header>
  <h1>Inbox Ginger</h1>
  <div class="resumo">${contatos.length} contatos · ${totalRespondeu} responderam · mostrando ${mostrados.length} · atualiza sozinha a cada 30s · ${escaparHtml(agoraBrasil())}</div>
</header>
<main>
  ${blocos || '<div class="vazio">Nenhuma conversa registrada ainda.</div>'}
  ${contatos.length > mostrados.length ? `<div class="vazio">Mais ${contatos.length - mostrados.length} contatos mais antigos. Acrescente &limite=200 no endereço para ver todos.</div>` : ''}
</main>
<footer>Clique num contato para abrir a conversa. Uso interno, contém dados pessoais de leads.</footer>
<script>
  // Guarda quais conversas estão abertas e a posição da rolagem, para o
  // refresh automático não fechar o que você está lendo.
  var ABERTOS = 'inbox_abertos';
  document.querySelectorAll('details.contato').forEach(function(d, i) {
    var k = d.querySelector('.meta') ? d.querySelector('.meta').textContent : String(i);
    try { if ((sessionStorage.getItem(ABERTOS) || '').split('|||').indexOf(k) > -1) d.open = true; } catch(e) {}
    d.addEventListener('toggle', function() {
      try {
        var lista = (sessionStorage.getItem(ABERTOS) || '').split('|||').filter(Boolean);
        var pos = lista.indexOf(k);
        if (d.open && pos === -1) lista.push(k);
        if (!d.open && pos > -1) lista.splice(pos, 1);
        sessionStorage.setItem(ABERTOS, lista.join('|||'));
      } catch(e) {}
    });
  });
  try {
    var y = sessionStorage.getItem('inbox_scroll');
    if (y) window.scrollTo(0, parseInt(y));
  } catch(e) {}
  setTimeout(function() {
    try { sessionStorage.setItem('inbox_scroll', String(window.scrollY)); } catch(e) {}
    location.reload();
  }, 30000);
</script>
</body></html>`;
    res.type('text/html; charset=utf-8').send(html);
  } catch(e) {
    console.error('Erro no /inbox:', e.message);
    res.status(500).type('text/plain; charset=utf-8').send('Erro ao montar a inbox: ' + e.message);
  }
});
// ══════════════════════════════════════════════════════════════
// ── PAINEL ANALITICO DOS LEADS DA INTERNET
// ══════════════════════════════════════════════════════════════
// Pagina de apresentacao. Mesma protecao da inbox (INBOX_KEY).
// Exemplo: /painel?chave=XXX&mes=8&ano=2026
//
// Estados de engajamento, mutuamente exclusivos e nesta ordem de precedencia:
//   nao abordado   -> coluna STATUS vazia, o bot ainda nao tocou
//   sem resposta   -> abordado, zero mensagens recebidas
//   abandonou      -> respondeu, sem qualificacao, calado ha mais de 24h
//   em conversa    -> respondeu, sem qualificacao, ativo nas ultimas 24h
//   qualificado    -> tem valor na coluna QUALIFICACAO
//
// "Sem resposta" e "abandonou" sao coisas diferentes e o painel separa as duas.
// A primeira mede se o template de abordagem funciona. A segunda mede se o
// agente perde a pessoa no meio da qualificacao. Somar as duas esconde qual
// dos dois problemas voce tem.
const PALETA = {
  // Validadas com scripts/validate_palette.js nos dois modos.
  // Rampa ordinal do funil (uma cor, monotona em luminosidade).
  funilClaro: ['#B98FD1', '#9C6BBB', '#7E48A2', '#632C87', '#47166B'],
  funilEscuro: ['#653F88', '#8054A8', '#9C6FC4', '#B98FD1', '#D4B4E5']
};
function fmtPct(a, b) {
  if (!b) return '—';
  return (Math.round((a / b) * 1000) / 10).toString().replace('.', ',') + '%';
}
app.get('/painel', async (req, res) => {
  if (!exigeChave(req, res)) return;
  try {
    const sheets = await getSheetsClient();
    if (!sheets) return res.status(500).type('text/plain').send('Sheets indisponivel');
    const [rl, rc] = await Promise.all([
      sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A:O` }),
      sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${SHEET_CONVERSAS}!A:E` })
    ]);
    const conv = {};
    for (const l of (rc.data.values || []).slice(1)) {
      const bruto = l[1] || '';
      if (!bruto || bruto === 'teste-escrita') continue;
      const chave = chaveConversa(bruto);
      if (!chave || chave === '55') continue;
      if (!conv[chave]) conv[chave] = { recebidas: 0, enviadas: 0, ultima: 0, total: 0 };
      const ts = parseDataBrasil(l[0]);
      const dir = (l[2] || '').toLowerCase();
      conv[chave].total++;
      if (dir === 'recebida') conv[chave].recebidas++; else conv[chave].enviadas++;
      if (ts >= conv[chave].ultima) conv[chave].ultima = ts;
    }
    const agoraMs = Date.now();
    const H24 = 24 * 3600 * 1000;
    const usadas = new Set();
    const leads = [];
    let projetosNoArquivoTodo = 0;
    // Manda TODOS os leads para o navegador, com mes e ano em cada um. Assim a
    // troca de mes e a comparacao com o mes anterior acontecem na hora, sem
    // recarregar a pagina e sem reler a planilha, que e a parte lenta.
    for (const row of (rl.data.values || []).slice(1)) {
      if ((row[12] || '').trim()) projetosNoArquivoTodo++;
      if (!(row[1] || '').trim() && !(row[3] || '').trim() && !(row[COL_ID_CANAL] || '').trim()) continue;
      const ma = mesAnoDaData(row[0] || '');
      const kTel = chaveNumero(row[3] || '');
      const kCanal = (row[COL_ID_CANAL] || '').trim();
      if (kTel) usadas.add(kTel);
      if (kCanal) usadas.add(kCanal);
      const c = (kCanal && conv[kCanal]) || (kTel && conv[kTel])
        || { recebidas: 0, enviadas: 0, ultima: 0, total: 0 };
      const status = (row[8] || '').trim();
      const qual = (row[10] || '').trim().toUpperCase();
      let estado;
      if (qual) estado = 'qualificado';
      else if (!status) estado = 'nao_abordado';
      else if (c.recebidas === 0) estado = 'sem_resposta';
      else if (c.ultima && (agoraMs - c.ultima) <= H24) estado = 'em_conversa';
      else estado = 'abandonou';
      leads.push({
        data: (row[0] || '').split(' ')[0],
        mes: ma ? ma.mes : 0, ano: ma ? ma.ano : 0,
        nome: row[1] || '', empresa: row[4] || '',
        origem: (row[9] || '').trim() || 'sem origem', qual, motivo: row[11] || '',
        projeto: (row[12] || '').trim(), msgs: c.total, recebidas: c.recebidas,
        ultima: c.ultima, estado,
        // Chave para abrir a conversa ao clicar na linha da tabela. Vai so a
        // chave, nunca o teor: o texto das conversas e buscado na hora do
        // clique, para nao entrar no arquivo que o Pedro baixa e compartilha.
        chave: kCanal || kTel || ''
      });
    }
    const orfas = Object.keys(conv).filter(k => !k.startsWith('site-') && !usadas.has(k)).length;
    const sessoesSite = Object.keys(conv).filter(k => k.startsWith('site-')).length;
    const brasil = new Date(Date.now() + (new Date().getTimezoneOffset() * 60000) + (-3 * 3600000));
    const DADOS = {
      leads, orfas, sessoesSite, projetosNoArquivoTodo,
      mesInicial: req.query.mes ? parseInt(req.query.mes) : brasil.getMonth() + 1,
      anoInicial: req.query.ano ? parseInt(req.query.ano) : brasil.getFullYear(),
      geradoEm: agoraBrasil()
    };
    const html = `<!DOCTYPE html>
<html lang="pt-BR"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>Painel de Leads da Internet — Ginger</title>
<style>
  .viz-root {
    color-scheme: light;
    --page:#F4F1F6; --surface:#FFFFFF;
    --ink:#191320; --ink2:#52514E; --muted:#8A8792;
    --grid:#E4DEEA; --trilho:#EFEAF4; --borda:rgba(25,19,32,0.10);
    --roxo:#47166B; --on-ink:#FFFFFF; --serie:#7E48A2; --serie-laranja:#F15A29;
    --f1:#B98FD1; --f2:#9C6BBB; --f3:#7E48A2; --f4:#632C87; --f5:#47166B;
    --st-bom:#0CA30C; --st-fut:#FAB219; --st-ruim:#D03B3B; --st-nao:#6E6E6E;
    --sobe:#0CA30C; --desce:#C0392B;
  }
  @media (prefers-color-scheme: dark) {
    :root:where(:not([data-theme="light"])) .viz-root {
      color-scheme: dark;
      --page:#141019; --surface:#1A1620;
      --ink:#FFFFFF; --ink2:#C9C3D1; --muted:#9A93A5;
      --grid:#332B3D; --trilho:#26202F; --borda:rgba(255,255,255,0.10);
      --roxo:#D4B4E5; --on-ink:#1A1620; --serie:#A87FC4; --serie-laranja:#DD5F2C;
      --f1:#653F88; --f2:#8054A8; --f3:#9C6FC4; --f4:#B98FD1; --f5:#D4B4E5;
      --sobe:#2EA96B; --desce:#E0655C;
    }
  }
  /* Os MESMOS valores escuros sob o escopo do botao. A regra da media query
     cobre a preferencia do sistema operacional; esta cobre a escolha manual,
     e ela precisa vencer nos dois sentidos. O :not() acima deixa o modo claro
     forcado ganhar do sistema escuro, e o :where() mantem a media query com
     peso baixo o bastante para nao atropelar o botao. */
  :root[data-theme="dark"] .viz-root {
    color-scheme: dark;
    --page:#141019; --surface:#1A1620;
    --ink:#FFFFFF; --ink2:#C9C3D1; --muted:#9A93A5;
    --grid:#332B3D; --trilho:#26202F; --borda:rgba(255,255,255,0.10);
    --roxo:#D4B4E5; --on-ink:#1A1620; --serie:#A87FC4; --serie-laranja:#DD5F2C;
    --f1:#653F88; --f2:#8054A8; --f3:#9C6FC4; --f4:#B98FD1; --f5:#D4B4E5;
    --sobe:#2EA96B; --desce:#E0655C;
  }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--page); color:var(--ink);
    font-family:system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif; font-size:15px; }
  .wrap { max-width:1060px; margin:0 auto; padding:20px 16px 40px; }
  h1 { font-size:20px; margin:0; font-weight:600; color:var(--roxo); }
  .sub { color:var(--ink2); font-size:13px; margin:2px 0 16px; }
  .filtros { background:var(--surface); border:1px solid var(--borda); border-radius:10px;
    padding:10px 12px; margin-bottom:18px; }
  .fl { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
  .fl + .fl { margin-top:9px; padding-top:9px; border-top:1px solid var(--grid); }
  .fl .rotf { font-size:12px; color:var(--muted); min-width:74px; }
  .chip { color:var(--ink2); border:1px solid var(--borda); background:none;
    border-radius:7px; padding:5px 11px; font-size:13px; cursor:pointer; font-family:inherit; }
  .chip:hover { background:var(--trilho); }
  .chip.on { background:var(--roxo); color:var(--on-ink); border-color:var(--roxo); font-weight:600; }
  .periodo { font-weight:600; color:var(--ink); margin:0 4px; min-width:150px; text-align:center; }
  .dir { margin-left:auto; display:flex; gap:8px; }
  .card { background:var(--surface); border:1px solid var(--borda); border-radius:12px;
    padding:18px 20px; margin-bottom:14px; }
  .card h2 { font-size:14px; margin:0 0 2px; font-weight:600; color:var(--ink); }
  .card p.leg { font-size:12.5px; color:var(--muted); margin:0 0 14px; }
  .heroi { display:flex; align-items:center; gap:16px; }
  .heroi .n { font-size:56px; font-weight:600; line-height:1; color:var(--roxo); }
  .heroi .t1 { font-size:16px; font-weight:600; color:var(--ink); line-height:1.25; }
  .heroi .t2 { font-size:14px; color:var(--ink2); line-height:1.3; }
  .heroi-sub { font-size:13.5px; color:var(--ink2); margin:12px 0 0;
    padding-top:12px; border-top:1px solid var(--grid); }
  .kpis { display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:12px; margin-bottom:14px; }
  .kpi { background:var(--surface); border:1px solid var(--borda); border-radius:12px; padding:14px 16px; }
  .kpi .lab { font-size:12.5px; color:var(--muted); margin-bottom:6px; }
  .kpi .n { font-size:28px; font-weight:600; line-height:1.1; }
  .kpi .pe { font-size:12px; color:var(--ink2); margin-top:3px; }
  .delta { font-size:12px; margin-top:3px; font-weight:600; }
  .delta.up { color:var(--sobe); } .delta.down { color:var(--desce); } .delta.flat { color:var(--muted); font-weight:400; }
  .duas { display:grid; grid-template-columns:1fr 1fr; gap:14px; }
  @media (max-width:760px) { .duas { grid-template-columns:1fr; } }
  .linha { display:grid; grid-template-columns:minmax(160px,1.2fr) 3fr 42px;
    align-items:center; gap:10px; margin-bottom:8px; }
  .clic { cursor:pointer; }
  .clic:hover .trilho { outline:2px solid var(--grid); outline-offset:2px; border-radius:5px; }
  .linha.ativa .rot { color:var(--ink); font-weight:600; }
  .rot { font-size:13px; color:var(--ink2); }
  .rot .nota { display:block; font-size:11.5px; color:var(--muted); font-weight:400; }
  .sw { display:inline-block; width:10px; height:10px; border-radius:3px;
    margin-right:6px; vertical-align:baseline; }
  .trilho { background:var(--trilho); border-radius:4px; height:14px; }
  .marca { height:14px; border-radius:0 4px 4px 0; transition:width .25s; }
  .val { text-align:right; font-variant-numeric:tabular-nums; font-size:14px;
    font-weight:600; color:var(--ink); }
  .alerta { border-left:3px solid var(--st-fut); background:var(--trilho);
    border-radius:0 8px 8px 0; padding:12px 14px; font-size:13.5px; color:var(--ink2); margin-bottom:14px; }
  .alerta b { color:var(--ink); }
  table { width:100%; border-collapse:collapse; font-size:12.5px; }
  th { text-align:left; font-weight:600; color:var(--ink2); border-bottom:1px solid var(--grid);
    padding:7px 8px; white-space:nowrap; }
  td { padding:7px 8px; border-bottom:1px solid var(--grid); color:var(--ink2); vertical-align:top; }
  td.num { font-variant-numeric:tabular-nums; white-space:nowrap; }
  td.obs { color:var(--muted); max-width:230px; }
  .rodape { color:var(--muted); font-size:12px; text-align:center; padding:16px 0 0; }
  .rolar { overflow-x:auto; }
  /* ── Leitor de conversa ──────────────────────────────────────────────────
     A linha da tabela vira um alvo de clique. O cursor e o realce no hover
     avisam que da para clicar, senao a funcao existe e ninguem descobre. */
  tr.temConversa { cursor:pointer; }
  tr.temConversa:hover td { background:var(--trilho); }
  .fundoModal { position:fixed; inset:0; background:rgba(0,0,0,0.45);
    display:flex; align-items:center; justify-content:center; padding:20px; z-index:50; }
  .modal { background:var(--surface); border:1px solid var(--borda); border-radius:12px;
    width:100%; max-width:680px; max-height:86vh; display:flex; flex-direction:column; }
  .modalTopo { display:flex; align-items:flex-start; gap:12px;
    padding:14px 18px; border-bottom:1px solid var(--grid); }
  .modalTopo h3 { margin:0; font-size:15px; font-weight:600; color:var(--ink); }
  .modalTopo .sub2 { font-size:12.5px; color:var(--muted); margin-top:2px; }
  .modalTopo button { margin-left:auto; }
  .modalCorpo { overflow-y:auto; padding:16px 18px; }
  /* Balao. O do lead encosta na esquerda, o do agente na direita, como em
     qualquer aplicativo de conversa: a posicao ja diz quem falou, sem rotulo. */
  .msg { max-width:78%; margin-bottom:10px; padding:9px 12px; border-radius:12px;
    font-size:13px; line-height:1.45; white-space:pre-wrap; overflow-wrap:anywhere; }
  .msg .hora { display:block; font-size:11px; color:var(--muted); margin-bottom:3px;
    font-variant-numeric:tabular-nums; }
  .msg.lead { background:var(--trilho); color:var(--ink); border:1px solid var(--borda);
    margin-right:auto; border-bottom-left-radius:4px; }
  .msg.agente { background:var(--roxo); color:var(--on-ink); margin-left:auto;
    border-bottom-right-radius:4px; }
  .msg.agente .hora { color:var(--on-ink); opacity:0.75; }
  .vazio { color:var(--muted); font-size:13px; text-align:center; padding:20px 0; }
  @media print { body{background:#fff;} .filtros,.rodape{display:none;} .fundoModal{display:none;} .card,.kpi{border:1px solid #ccc;break-inside:avoid;} }
</style>
</head><body class="viz-root" data-palette="#B98FD1,#9C6BBB,#7E48A2,#632C87,#47166B" data-mode="light">
<div class="wrap">
  <h1>Painel de Leads da Internet</h1>
  <div class="sub">Ginger Fragrance Design · gerado em ${escaparHtml(DADOS.geradoEm)}</div>
  <div class="filtros">
    <div class="fl navmes">
      <button class="chip" id="ant">←</button>
      <span class="periodo" id="rotuloPeriodo"></span>
      <button class="chip" id="prox">→</button>
      <button class="chip" id="btMes">Mês</button>
      <button class="chip" id="btTudo">Tudo</button>
      <span class="dir">
        <button class="chip" id="btTema" title="Alternar entre fundo claro e escuro"></button>
        <button class="chip" id="btCsv">Baixar CSV</button>
        <button class="chip" id="btHtml">Baixar painel</button>
        <button class="chip" id="limpar" hidden>Limpar filtros</button>
      </span>
    </div>
    <div class="fl"><span class="rotf">Canal</span><span id="f-origem"></span></div>
    <div class="fl"><span class="rotf">Qualificação</span><span id="f-qual"></span></div>
    <div class="fl"><span class="rotf">Estado</span><span id="f-estado"></span></div>
  </div>
  <div id="app"></div>
  <div class="rodape">Uso interno. Contém dados pessoais de leads. Clique nas barras para afunilar. Ctrl+P imprime ou salva em PDF.</div>
</div>
<script>
const D = ${JSON.stringify(DADOS)};
const F = { origem:null, qual:null, estado:null };
// ── Alternador claro / escuro ──────────────────────────────────────────────
// Tres estados de propósito: "sistema" respeita a preferência do computador,
// e os outros dois forçam. Sem o estado "sistema", quem nunca clicar no botão
// fica preso no que eu escolhi como padrão, em vez de no que ele já configurou.
// Valores possiveis: 'sistema', 'dark', 'light'. Os dois ultimos sao os
// mesmos nomes que o CSS espera em data-theme.
function temaSalvo(){ try { return localStorage.getItem('painel_tema') || 'sistema'; } catch(e){ return 'sistema'; } }
function estaEscuro(){
  const t = document.documentElement.dataset.theme;
  if (t === 'dark') return true;
  if (t === 'light') return false;
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}
function aplicaTema(t){
  const raiz = document.documentElement;
  if (t === 'sistema') raiz.removeAttribute('data-theme'); else raiz.dataset.theme = t;
  try { localStorage.setItem('painel_tema', t); } catch(e) {}
  const bt = document.getElementById('btTema');
  if (bt) {
    const escuro = estaEscuro();
    bt.textContent = escuro ? 'Fundo claro' : 'Fundo escuro';
    bt.title = 'Agora em modo ' + (escuro ? 'escuro' : 'claro') + '. Clique para trocar.';
  }
}
let MES = D.mesInicial, ANO = D.anoInicial, TODOS = false;
const MESES=['','Janeiro','Fevereiro','Março','Abril','Maio','Junho','Julho','Agosto','Setembro','Outubro','Novembro','Dezembro'];
const ROT_EST={qualificado:'Qualificado',sem_resposta:'Sem resposta',abandonou:'Parou de responder',em_conversa:'Em conversa',nao_abordado:'Não abordado'};
const NOTA_EST={sem_resposta:'abordado, nunca respondeu',abandonou:'respondeu e sumiu, sem devolutiva',em_conversa:'ativo nas últimas 24h',qualificado:'conversa concluída',nao_abordado:'ainda na fila'};
const NOTA_QUAL={BOM:'passou nos quatro critérios',POTENCIAL_FUTURO:'sem CNPJ, volume baixo ou não informado',POS_VENDA:'cliente que já comprou, pedindo documento ou tratando de pedido',DUVIDA_TECNICA:'pergunta de uso, dosagem ou armazenamento',RUIM:'sem projeto ou interesse real',NAO_LEAD:'fornecedor, cobrança, assunto interno'};
const TOK={BOM:'bom',POTENCIAL_FUTURO:'fut',POS_VENDA:'pos',DUVIDA_TECNICA:'tec',RUIM:'ruim',NAO_LEAD:'nao'};
// Rotulos legiveis. "bot-planilha" nao significa nada para quem assiste a
// apresentacao; o nome do canal significa.
const ROT_ORIGEM={'bot-planilha':'WhatsApp, abordagem ativa','bot-site':'Site e WhatsApp receptivo',
 'bot-instagram':'Instagram Direct','bot-facebook':'Messenger','sem origem':'Sem origem registrada'};
const rotOrigem=o=>ROT_ORIGEM[o]||o;
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
function pct(a,b){return b?(Math.round((a/b)*1000)/10).toString().replace('.',',')+'%':'—';}
function doMes(m,a){return D.leads.filter(l=>l.mes===m&&l.ano===a);}
function base(){return TODOS?D.leads:doMes(MES,ANO);}
function aplicaFiltros(arr){return arr.filter(l=>(!F.origem||l.origem===F.origem)&&(!F.qual||l.qual===F.qual)&&(!F.estado||l.estado===F.estado));}
// Canal e categoria nominal, nao tem ordem. Pintar cada barra de um tom
// diferente do mesmo roxo faria o leitor procurar sentido numa diferenca que
// nao existe, e a barra ja carrega o tamanho. Uma cor so; quem identifica e o
// rotulo. Cinza fica reservado para ausencia de dado, que nao e um canal.
function corOrigem(o){return o==='sem origem'?'var(--muted)':'var(--serie)';}
function barra(o){const p=o.max>0?Math.max(o.valor>0?1.5:0,(o.valor/o.max)*100):0;
 return '<div class="linha '+(o.clic?'clic ':'')+(o.ativa?'ativa':'')+'"'+(o.clic?' data-f="'+o.dim+'" data-v="'+esc(o.chave)+'"':'')+'>'+
 '<div class="rot">'+(o.sw?'<span class="sw" style="background:var(--st-'+o.sw+')"></span>':'')+esc(o.rot)+
 (o.nota?'<span class="nota">'+esc(o.nota)+'</span>':'')+'</div>'+
 '<div class="trilho"><div class="marca" style="width:'+p+'%;background:'+o.cor+'"></div></div>'+
 '<div class="val">'+o.valor+'</div></div>';}
function chips(id,dim,vals,rot){document.getElementById(id).innerHTML=vals.map(v=>
 '<button class="chip '+(F[dim]===v?'on':'')+'" data-f="'+dim+'" data-v="'+esc(v)+'">'+esc(rot?rot(v):v)+'</button>').join(' ');}
// Comparacao com o mes anterior. Sem ela um numero sozinho nao diz se o
// canal melhorou ou piorou, que e a primeira pergunta em qualquer reunião.
function delta(atual,anterior){
 if(TODOS) return '';
 if(!anterior&&!atual) return '';
 if(!anterior) return '<div class="delta up">novo, sem base no mês anterior</div>';
 const d=atual-anterior;
 if(d===0) return '<div class="delta flat">igual ao mês anterior</div>';
 const cls=d>0?'up':'down';
 return '<div class="delta '+cls+'">'+(d>0?'+':'')+d+' vs '+MESES[MES===1?12:MES-1]+'</div>';}
function contas(arr){const n=e=>arr.filter(l=>l.estado===e).length,q=v=>arr.filter(l=>l.qual===v).length;
 return {captados:arr.length,abordados:arr.filter(l=>l.estado!=='nao_abordado').length,
 responderam:arr.filter(l=>l.recebidas>0).length,qualificados:arr.filter(l=>l.qual).length,
 bom:q('BOM'),futuro:q('POTENCIAL_FUTURO'),posVenda:q('POS_VENDA'),duvidaTec:q('DUVIDA_TECNICA'),ruim:q('RUIM'),naoLead:q('NAO_LEAD'),
 projetos:arr.filter(l=>l.projeto).length,n};}
function csv(arr){
 const cab=['Entrada','Nome','Empresa','Canal','Estado','Qualificacao','Mensagens','Recebidas','Projeto','Motivo'];
 const esc2=s=>'"'+String(s==null?'':s).replace(/"/g,'""')+'"';
 const linhas=arr.map(l=>[l.data,l.nome,l.empresa,rotOrigem(l.origem),ROT_EST[l.estado]||l.estado,l.qual||'',l.msgs,l.recebidas,l.projeto||'',l.motivo].map(esc2).join(';'));
 const BOM=String.fromCharCode(65279), CRLF=String.fromCharCode(13,10);
 return BOM+[cab.map(esc2).join(';')].concat(linhas).join(CRLF);}
function render(){
 const L=aplicaFiltros(base());
 const C=contas(L);
 // Mes anterior sob os MESMOS filtros, para a comparacao ser honesta.
 const mAnt=MES===1?12:MES-1, aAnt=MES===1?ANO-1:ANO;
 const Cant=contas(aplicaFiltros(doMes(mAnt,aAnt)));
 const periodo=TODOS?'Todo o histórico':MESES[MES]+' de '+ANO;
 document.getElementById('rotuloPeriodo').textContent=periodo;
 document.getElementById('btMes').className='chip '+(TODOS?'':'on');
 document.getElementById('btTudo').className='chip '+(TODOS?'on':'');
 const porOrigem={}; L.forEach(l=>{porOrigem[l.origem]=(porOrigem[l.origem]||0)+1;});
 const origens=Object.entries(porOrigem).sort((a,b)=>b[1]-a[1]);
 const maxOrig=Math.max(...origens.map(o=>o[1]),1);
 const maxQual=Math.max(C.bom,C.futuro,C.ruim,C.naoLead,1);
 const maxEst=Math.max(C.n('sem_resposta'),C.n('abandonou'),C.n('em_conversa'),C.n('qualificado'),C.n('nao_abordado'),1);
 const etapas=[['Leads captados',C.captados],['Abordados pelo agente',C.abordados],['Responderam',C.responderam],['Qualificados como BOM',C.bom],['Projeto aberto',C.projetos]];
 const funil=etapas.map((e,i)=>{const p=C.captados>0?Math.max(e[1]>0?1.5:0,(e[1]/C.captados)*100):0;
  let nota=i===0?'':(etapas[i-1][1]>0?pct(e[1],etapas[i-1][1])+' da etapa anterior':'');
  if(i===4) nota=(nota?nota+' · ':'')+'anotado à mão pelo comercial';
  return '<div class="linha"><div class="rot">'+esc(e[0])+(nota?'<span class="nota">'+esc(nota)+'</span>':'')+'</div>'+
  '<div class="trilho"><div class="marca" style="width:'+p+'%;background:var(--f'+(i+1)+')"></div></div><div class="val">'+e[1]+'</div></div>';}).join('');
 const avisoProj = D.projetosNoArquivoTodo===0
  ? '<div class="alerta"><b>A etapa "Projeto aberto" ainda não tem dado.</b> Esse número não vem do Otimizah, vem da coluna PROJETO da planilha, preenchida à mão por quem abre o projeto. Nenhuma linha do arquivo inteiro está preenchida, então este zero significa "ninguém anotou ainda", e não "nenhum projeto foi aberto". Enquanto for assim, não leve essa linha para apresentação.</div>'
  : (C.projetos===0&&C.bom>0?'<div class="alerta"><b>Nenhum projeto anotado neste recorte</b>, embora existam leads BOM. Como o campo é preenchido à mão, pode ser ausência de projeto ou ausência de anotação. Confirme com o comercial antes de apresentar.</div>':'');
 const tab=L.slice().sort((a,b)=>(b.ultima||0)-(a.ultima||0)).map(l=>
  '<tr'+(l.chave&&l.msgs>0?' class="temConversa" data-conversa="'+esc(l.chave)+'" data-quem="'+esc((l.nome||'Contato')+(l.empresa?' · '+l.empresa:''))+'" title="Clique para ler a conversa"':'')+'>'+
  '<td class="num">'+esc(l.data)+'</td><td>'+esc(l.nome)+'</td><td>'+esc(l.empresa)+'</td>'+
  '<td>'+esc(rotOrigem(l.origem))+'</td><td>'+esc(ROT_EST[l.estado]||l.estado)+'</td>'+
  '<td>'+(l.qual?'<span class="sw" style="background:var(--st-'+(TOK[l.qual]||'nao')+')"></span>'+esc(l.qual):'—')+'</td>'+
  '<td class="num">'+l.msgs+'</td><td class="num">'+l.recebidas+'</td>'+
  '<td>'+(esc(l.projeto)||'—')+'</td><td class="obs">'+esc(l.motivo)+'</td></tr>').join('');
 const ativo=F.origem||F.qual||F.estado;
 document.getElementById('app').innerHTML=
 '<div class="card"><div class="heroi"><div class="n">'+C.bom+'</div><div>'+
  '<div class="t1">leads qualificados como BOM</div><div class="t2">'+esc(periodo)+(ativo?' · recorte filtrado':'')+'</div></div></div>'+
  '<p class="heroi-sub">De '+C.captados+' leads captados, '+C.responderam+' responderam ao agente e '+C.projetos+' viraram projeto aberto.</p></div>'+
 '<div class="kpis">'+
  '<div class="kpi"><div class="lab">Leads captados</div><div class="n">'+C.captados+'</div>'+delta(C.captados,Cant.captados)+'</div>'+
  '<div class="kpi"><div class="lab">Abordados</div><div class="n">'+C.abordados+'</div><div class="pe">'+pct(C.abordados,C.captados)+' dos captados</div></div>'+
  '<div class="kpi"><div class="lab">Responderam</div><div class="n">'+C.responderam+'</div><div class="pe">'+pct(C.responderam,C.abordados)+' dos abordados</div>'+delta(C.responderam,Cant.responderam)+'</div>'+
  '<div class="kpi"><div class="lab">Qualificados BOM</div><div class="n">'+C.bom+'</div><div class="pe">'+pct(C.bom,C.qualificados)+' dos qualificados</div>'+delta(C.bom,Cant.bom)+'</div>'+
  '<div class="kpi"><div class="lab">Projetos anotados</div><div class="n">'+C.projetos+'</div><div class="pe">'+pct(C.projetos,C.bom)+' dos BOM</div>'+delta(C.projetos,Cant.projetos)+'</div>'+
 '</div>'+
 '<div class="card"><h2>Funil, do lead captado ao projeto aberto</h2><p class="leg">Números absolutos. A nota abaixo do rótulo é a conversão em relação à etapa imediatamente anterior.</p>'+funil+'</div>'+
 avisoProj+
 '<div class="duas">'+
  '<div class="card"><h2>Como o agente classificou</h2><p class="leg">Clique numa barra para filtrar a página inteira por ela.</p>'+
  barra({rot:'BOM',valor:C.bom,max:maxQual,cor:'var(--serie)',sw:'bom',nota:NOTA_QUAL.BOM,clic:1,dim:'qual',chave:'BOM',ativa:F.qual==='BOM'})+
  barra({rot:'POTENCIAL_FUTURO',valor:C.futuro,max:maxQual,cor:'var(--serie)',sw:'fut',nota:NOTA_QUAL.POTENCIAL_FUTURO,clic:1,dim:'qual',chave:'POTENCIAL_FUTURO',ativa:F.qual==='POTENCIAL_FUTURO'})+
  barra({rot:'RUIM',valor:C.ruim,max:maxQual,cor:'var(--serie)',sw:'ruim',nota:NOTA_QUAL.RUIM,clic:1,dim:'qual',chave:'RUIM',ativa:F.qual==='RUIM'})+
  barra({rot:'PÓS-VENDA',valor:C.posVenda,max:maxQual,cor:'var(--serie)',sw:'pos',nota:NOTA_QUAL.POS_VENDA,clic:1,dim:'qual',chave:'POS_VENDA',ativa:F.qual==='POS_VENDA'})+
  barra({rot:'DÚVIDA TÉCNICA',valor:C.duvidaTec,max:maxQual,cor:'var(--serie)',sw:'tec',nota:NOTA_QUAL.DUVIDA_TECNICA,clic:1,dim:'qual',chave:'DUVIDA_TECNICA',ativa:F.qual==='DUVIDA_TECNICA'})+
  barra({rot:'NAO_LEAD',valor:C.naoLead,max:maxQual,cor:'var(--serie)',sw:'nao',nota:NOTA_QUAL.NAO_LEAD,clic:1,dim:'qual',chave:'NAO_LEAD',ativa:F.qual==='NAO_LEAD'})+
  '</div>'+
  '<div class="card"><h2>Onde o lead parou</h2><p class="leg">Estados exclusivos. "Sem resposta" mede o template de abordagem. "Parou de responder" mede o agente perdendo a pessoa no meio da conversa.</p>'+
  ['sem_resposta','abandonou','em_conversa','qualificado','nao_abordado'].map(e=>
   barra({rot:ROT_EST[e],valor:C.n(e),max:maxEst,cor:'var(--serie)',nota:NOTA_EST[e],clic:1,dim:'estado',chave:e,ativa:F.estado===e})).join('')+
  '</div></div>'+
 '<div class="card"><h2>Canais</h2><p class="leg">De onde o lead entrou. Clique para ver o funil de um canal só.</p>'+
  (origens.map(o=>barra({rot:rotOrigem(o[0]),valor:o[1],max:maxOrig,cor:corOrigem(o[0]),clic:1,dim:'origem',chave:o[0],ativa:F.origem===o[0]})).join('')
   ||'<p class="leg">Sem leads neste recorte.</p>')+'</div>'+
 (D.orfas?'<div class="alerta"><b>'+D.orfas+' conversa'+(D.orfas>1?'s':'')+' de WhatsApp sem linha na planilha.</b> São contatos anteriores à correção que criou linha automaticamente. Conversaram com o agente mas não têm linha, então não aparecem em nenhum número desta página. Daqui para frente todo contato novo já nasce com linha.'+
  (D.sessoesSite?' Além delas, '+D.sessoesSite+' sessão'+(D.sessoesSite>1?'ões':'')+' do chat do site, que por natureza não têm telefone.':'')+'</div>':'')+
 '<div class="card"><h2>Tabela completa</h2><p class="leg">'+L.length+' lead'+(L.length===1?'':'s')+' neste recorte. Nenhum número desta página depende de passar o mouse em nada, tudo está aqui.</p>'+
  '<div class="rolar"><table><thead><tr><th>Entrada</th><th>Nome</th><th>Empresa</th><th>Canal</th><th>Estado</th><th>Qualificação</th><th>Msgs</th><th>Recebidas</th><th>Projeto</th><th>Motivo</th></tr></thead>'+
  '<tbody>'+(tab||'<tr><td colspan="10">Nenhum lead neste recorte.</td></tr>')+'</tbody></table></div></div>';
 const origensTodas=[...new Set(D.leads.map(l=>l.origem))].sort();
 chips('f-origem','origem',origensTodas,rotOrigem);
 chips('f-qual','qual',['BOM','POTENCIAL_FUTURO','POS_VENDA','DUVIDA_TECNICA','RUIM','NAO_LEAD']);
 chips('f-estado','estado',['sem_resposta','abandonou','em_conversa','qualificado','nao_abordado'],v=>ROT_EST[v]);
 document.getElementById('limpar').hidden=!ativo;
}
document.addEventListener('click',ev=>{
 const alvo=ev.target.closest('[data-f]');
 if(alvo){const d=alvo.dataset.f,v=alvo.dataset.v;F[d]=(F[d]===v?null:v);render();return;}
 const id=ev.target.id;
 if(id==='limpar'){F.origem=F.qual=F.estado=null;render();}
 // Troca de mes sem recarregar: os dados de todos os meses ja estao aqui.
 else if(id==='ant'){TODOS=false;if(MES===1){MES=12;ANO--;}else MES--;render();}
 else if(id==='prox'){TODOS=false;if(MES===12){MES=1;ANO++;}else MES++;render();}
 else if(id==='btMes'){TODOS=false;render();}
 else if(id==='btTudo'){TODOS=true;render();}
 else if(id==='btTema'){ aplicaTema(estaEscuro()?'light':'dark'); }
 else if(id==='btCsv'){
  const arr=aplicaFiltros(base());
  const b=new Blob([csv(arr)],{type:'text/csv;charset=utf-8;'});
  const a=document.createElement('a');
  a.href=URL.createObjectURL(b);
  a.download='leads-ginger-'+(TODOS?'historico':ANO+'-'+String(MES).padStart(2,'0'))+'.csv';
  a.click(); URL.revokeObjectURL(a.href);
 }
 // Baixa o painel inteiro como um arquivo unico, para o Pedro compartilhar sem
 // dar a chave de acesso a ninguem. A pagina ja e autossuficiente: CSS, script
 // e dados vao todos dentro do HTML, entao o arquivo salvo continua com filtros
 // e troca de mes funcionando, mesmo sem internet. O botao sai da copia para
 // quem receber nao clicar em "baixar" dentro de um arquivo baixado.
 else if(id==='btHtml'){
  const copia=document.documentElement.cloneNode(true);
  const bt=copia.querySelector('#btHtml'); if(bt) bt.remove();
  const lr=copia.querySelector('#leitor'); if(lr) lr.remove();
  const doc='<!DOCTYPE html>'+copia.outerHTML;
  const b=new Blob([doc],{type:'text/html;charset=utf-8;'});
  const a=document.createElement('a');
  a.href=URL.createObjectURL(b);
  a.download='painel-ginger-'+(TODOS?'historico':ANO+'-'+String(MES).padStart(2,'0'))+'.html';
  a.click(); URL.revokeObjectURL(a.href);
 }
});
// ── Leitor de conversa ─────────────────────────────────────────────────────
// A chave de acesso e lida da barra de enderecos NA HORA do clique, nunca
// gravada no HTML. Assim o arquivo que o Pedro baixa e compartilha nao carrega
// a chave junto: quem receber ve as metricas e nao consegue abrir conversa.
function chaveDaUrl(){
  try { return new URLSearchParams(location.search).get('chave')||''; } catch(e){ return ''; }
}
function fechaConversa(){
  const f=document.getElementById('leitor'); if(f) f.remove();
  document.removeEventListener('keydown',escFecha);
  // Solta a pagina de tras. Sem isso, quem rola a conversa longa acaba
  // rolando o painel por baixo e se perde ao fechar.
  document.body.style.overflow='';
}
function escFecha(e){ if(e.key==='Escape') fechaConversa(); }
function abreConversa(contato,quem){
  fechaConversa();
  const f=document.createElement('div');
  f.className='fundoModal'; f.id='leitor';
  f.innerHTML='<div class="modal" role="dialog" aria-modal="true" aria-label="Conversa">'+
    '<div class="modalTopo"><div><h3>'+esc(quem)+'</h3>'+
    '<div class="sub2" id="lrSub">carregando…</div></div>'+
    '<button class="chip" id="lrFechar">Fechar</button></div>'+
    '<div class="modalCorpo" id="lrCorpo"><div class="vazio">Buscando a conversa…</div></div></div>';
  document.body.appendChild(f);
  document.body.style.overflow='hidden';
  // Clique no fundo escuro fecha. Clique dentro do painel branco, nao.
  f.addEventListener('click',ev=>{ if(ev.target===f) fechaConversa(); });
  document.getElementById('lrFechar').addEventListener('click',fechaConversa);
  document.addEventListener('keydown',escFecha);
  const ch=chaveDaUrl();
  if(!ch){
    document.getElementById('lrSub').textContent='indisponível neste arquivo';
    document.getElementById('lrCorpo').innerHTML='<div class="vazio">Este é um arquivo baixado do painel. '+
      'Ele guarda os números, mas não o texto das conversas, de propósito. '+
      'Para ler a conversa, abra o painel no endereço original.</div>';
    return;
  }
  fetch('/conversa?chave='+encodeURIComponent(ch)+'&contato='+encodeURIComponent(contato))
   .then(r=>r.ok?r.json():Promise.reject(new Error('resposta '+r.status)))
   .then(d=>{
     const sub=document.getElementById('lrSub'), corpo=document.getElementById('lrCorpo');
     if(!sub||!corpo) return;
     sub.textContent=d.canal+' · '+d.total+' mensagens, '+d.recebidas+' do lead';
     corpo.innerHTML=d.mensagens.length
      ? d.mensagens.map(m=>'<div class="msg '+(m.quem==='lead'?'lead':'agente')+'">'+
          '<span class="hora">'+esc(m.data)+'</span>'+esc(m.texto)+'</div>').join('')
      : '<div class="vazio">Nenhuma mensagem registrada para este contato.</div>';
   })
   .catch(e=>{
     const sub=document.getElementById('lrSub'), corpo=document.getElementById('lrCorpo');
     if(sub) sub.textContent='falhou';
     if(corpo) corpo.innerHTML='<div class="vazio">Não consegui carregar a conversa. '+esc(e.message)+'</div>';
   });
}
document.addEventListener('click',e=>{
  const tr=e.target.closest&&e.target.closest('tr.temConversa');
  if(tr) abreConversa(tr.dataset.conversa,tr.dataset.quem||'Contato');
});
// Se o usuario nunca escolheu, segue o sistema. Se escolheu, a escolha manda.
aplicaTema(temaSalvo());
// Quando esta em "sistema" e o computador troca de tema, o rotulo acompanha.
try {
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (temaSalvo() === 'sistema') aplicaTema('sistema');
  });
} catch(e) {}
render();
</script>
</body></html>`;
    res.type('text/html; charset=utf-8').send(html);
  } catch(e) {
    console.error('Erro no /painel:', e.message);
    res.status(500).type('text/plain; charset=utf-8').send('Erro ao montar o painel: ' + e.message);
  }
});
// ══════════════════════════════════════════════════════════════
// ── ROTA: MIGRAR QUALIFICAÇÕES PRESAS NA COLUNA I
// ══════════════════════════════════════════════════════════════
// Ate a sessao 22, o bot gravava a classificacao na coluna I, a mesma que
// guardava o estado operacional. A reestruturacao separou os dois eixos e a
// classificacao passou para a coluna K, mas os dados ANTIGOS ficaram onde
// estavam. Resultado: todo lead qualificado antes do deploy tem o "BOM" preso
// na coluna errada, e o painel, que conta pela K, nao o enxerga.
//
// Esta rota e de mao unica e roda uma vez. Por padrao ela apenas MOSTRA o que
// faria. Só muda a planilha com &aplicar=1.
const CLASSIFICACOES_VALIDAS = ['BOM', 'POTENCIAL_FUTURO', 'POS_VENDA', 'DUVIDA_TECNICA', 'RUIM', 'NAO_LEAD'];
// ══════════════════════════════════════════════════════════════
// ── ROTA: CONVERSA DE UM CONTATO (JSON, para o painel)
// ══════════════════════════════════════════════════════════════
// Serve o historico de UM contato, para o painel abrir ao clicar na linha da
// tabela. Deliberadamente separada do painel: se o teor das conversas fosse
// junto com os dados do painel, ele entraria no arquivo HTML que o Pedro baixa
// para compartilhar, e ai um arquivo de metricas passaria a carregar a conversa
// inteira de 65 pessoas. Aqui o texto so sai quando alguem pede, uma pessoa
// por vez, com a chave na mao.
app.get('/conversa', async (req, res) => {
  if (!exigeChave(req, res)) return;
  const pedido = (req.query.contato || '').trim();
  if (!pedido) return res.status(400).json({ erro: 'informe contato' });
  const alvo = chaveConversa(pedido);
  try {
    const sheets = await getSheetsClient();
    if (!sheets) return res.status(500).json({ erro: 'sheets indisponivel' });
    const r = await sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID, range: `${SHEET_CONVERSAS}!A:E`
    });
    const mensagens = [];
    for (const l of (r.data.values || []).slice(1)) {
      if (chaveConversa(l[1] || '') !== alvo) continue;
      mensagens.push({
        data: l[0] || '',
        quem: (l[2] || '').toLowerCase() === 'recebida' ? 'lead' : 'agente',
        texto: l[3] || ''
      });
    }
    mensagens.sort((a, b) => parseDataBrasil(a.data) - parseDataBrasil(b.data));
    res.json({
      contato: alvo, canal: canalDaChave(alvo),
      total: mensagens.length,
      recebidas: mensagens.filter(m => m.quem === 'lead').length,
      mensagens
    });
  } catch(e) {
    console.error('Erro ao buscar conversa:', e.message);
    res.status(500).json({ erro: e.message });
  }
});
// ══════════════════════════════════════════════════════════════
// ── ROTA: DIAGNÓSTICO DAS LINHAS
// ══════════════════════════════════════════════════════════════
// Chegaram e-mails de lead BOM que o painel nao conta. Ou a classificacao foi
// gravada em outra coluna, ou nao foi gravada em lugar nenhum. Estas duas
// hipoteses pedem tratamentos opostos, e nao da para escolher no escuro.
// Esta rota mostra o conteudo cru das colunas que importam, sem interpretar.
app.get('/diagnostico-linhas', async (req, res) => {
  if (!exigeChave(req, res)) return;
  const busca = (req.query.busca || '').trim().toLowerCase();
  try {
    const sheets = await getSheetsClient();
    if (!sheets) return res.status(500).json({ erro: 'sheets indisponivel' });
    const r = await sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A:O`
    });
    const rows = r.data.values || [];
    const corta = v => { const s = String(v == null ? '' : v); return s.length > 90 ? s.substring(0, 90) + '…' : s; };
    const linhas = [];
    for (let i = 1; i < rows.length; i++) {
      const l = rows[i] || [];
      const alvo = `${l[1] || ''} ${l[3] || ''} ${l[4] || ''}`.toLowerCase();
      if (busca && !alvo.includes(busca)) continue;
      linhas.push({
        linha: i + 1,
        A_data: corta(l[0]), B_nome: corta(l[1]), D_telefone: corta(l[3]), E_empresa: corta(l[4]),
        H_cnpj: corta(l[7]), I_status: corta(l[8]), J_origem: corta(l[9]),
        K_qualificacao: corta(l[10]), L_motivo: corta(l[11]),
        M_projeto: corta(l[12]), O_id_canal: corta(l[14])
      });
    }
    const semNada = linhas.filter(x => !x.I_status && !x.K_qualificacao).length;
    res.json({
      totalDeLinhas: rows.length - 1,
      mostrando: linhas.length,
      semStatusEsemQualificacao: semNada,
      dica: 'use ?busca=maycon para filtrar por nome, telefone ou empresa',
      linhas: linhas.slice(-80)
    });
  } catch(e) {
    console.error('Erro no diagnóstico de linhas:', e.message);
    res.status(500).json({ erro: e.message });
  }
});
// ══════════════════════════════════════════════════════════════
// ── ROTA: RECUPERAR CONVERSAS ÓRFÃS
// ══════════════════════════════════════════════════════════════
// Ate hoje, so ganhava linha na planilha quem ja estava na lista de abordagem
// ativa ou preencheu o formulario do site. Quem chamou no WhatsApp por conta
// propria conversou, foi qualificado e gerou e-mail para o comercial SEM
// nunca existir na planilha. O painel le a planilha, entao esses leads sao
// invisiveis nas metricas. Esta rota devolve uma linha para cada um deles.
// Ela nao inventa classificacao: cria a linha com o historico que existe e
// deixa a qualificacao em branco, para o comercial ou o proprio agente
// preencherem. Inventar um BOM aqui seria pior do que a falta que ele faz.
app.get('/recuperar-orfaos', async (req, res) => {
  if (!exigeChave(req, res)) return;
  const aplicar = req.query.aplicar === '1';
  try {
    const sheets = await getSheetsClient();
    if (!sheets) return res.status(500).json({ erro: 'sheets indisponivel' });
    const [rl, rc] = await Promise.all([
      sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A:O` }),
      sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${SHEET_CONVERSAS}!A:E` })
    ]);
    // Todas as chaves que JA tem linha, pelo telefone ou pelo ID do canal.
    const comLinha = new Set();
    for (const row of (rl.data.values || []).slice(1)) {
      const kTel = chaveNumero(row[3] || '');
      const kCanal = (row[COL_ID_CANAL] || '').trim();
      if (kTel) comLinha.add(kTel);
      if (kCanal) comLinha.add(kCanal);
    }
    // Agrupa o historico por contato.
    const porChave = {};
    for (const l of (rc.data.values || []).slice(1)) {
      const bruto = l[1] || '';
      if (!bruto || bruto === 'teste-escrita') continue;
      const chave = chaveConversa(bruto);
      // Sessao anonima do site nao vira lead: nao tem telefone nem nome, e
      // cada visita gera uma sessao nova. Viraria lixo na planilha.
      if (!chave || chave === '55' || chave.startsWith('site-')) continue;
      if (comLinha.has(chave)) continue;
      if (!porChave[chave]) porChave[chave] = { chave, primeira: '', recebidas: 0, enviadas: 0, origem: '', amostra: '' };
      const g = porChave[chave];
      const ts = parseDataBrasil(l[0]);
      if (!g.primeira || ts < parseDataBrasil(g.primeira)) g.primeira = l[0] || '';
      if ((l[2] || '').toLowerCase() === 'recebida') {
        g.recebidas++;
        if (!g.amostra) g.amostra = String(l[3] || '').substring(0, 80);
      } else g.enviadas++;
      if (!g.origem && (l[4] || '').trim()) g.origem = (l[4] || '').trim();
    }
    const orfaos = Object.values(porChave).sort(
      (a, b) => parseDataBrasil(a.primeira) - parseDataBrasil(b.primeira));
    const monta = o => {
      const ehIg = o.chave.startsWith(IG_PREFIXO), ehFb = o.chave.startsWith(FB_PREFIXO);
      return {
        data: o.primeira || agoraBrasil(),
        telefone: (ehIg || ehFb) ? '' : o.chave,
        idCanal: o.chave,
        origem: o.origem || (ehIg ? 'bot-instagram' : ehFb ? 'bot-facebook' : 'bot-site'),
        status: 'recuperado do histórico',
        canal: canalDaChave(o.chave),
        mensagens: o.recebidas + o.enviadas, recebidas: o.recebidas,
        primeiraFala: o.amostra
      };
    };
    const previa = orfaos.map(monta);
    if (!aplicar) {
      return res.json({
        modo: 'PRÉVIA, nada foi alterado',
        vaiCriar: previa.length,
        contatos: previa,
        comoAplicar: 'acrescente &aplicar=1 no endereço',
        oQueAcontece: 'Cada contato ganha UMA linha nova na planilha, com a data da ' +
          'primeira mensagem, o telefone e o canal. A qualificação fica em branco de ' +
          'propósito: o agente preenche na próxima mensagem, ou o comercial preenche à mão ' +
          'pelo e-mail que já recebeu. Nenhuma linha existente é tocada.'
      });
    }
    const criadas = [];
    for (const o of previa) {
      const rowIndex = await criarLinhaLead(o);
      if (rowIndex) {
        await setLinhaCache(o.idCanal, rowIndex);
        criadas.push({ linha: rowIndex, ...o });
      }
    }
    console.log(`Recuperação de órfãos: ${criadas.length} linha(s) criadas`);
    res.json({
      modo: 'APLICADO', criadas: criadas.length, contatos: criadas,
      proximoPasso: 'Abra o painel. Esses contatos passam a aparecer em "Leads captados". ' +
        'Para contá-los como BOM, preencha a coluna K com a classificação do e-mail que você recebeu.'
    });
  } catch(e) {
    console.error('Erro ao recuperar órfãos:', e.message);
    res.status(500).json({ erro: e.message });
  }
});
// ══════════════════════════════════════════════════════════════
// ── ROTA: MARCAR LINHAS REPETIDAS DO MESMO CONTATO
// ══════════════════════════════════════════════════════════════
// Tres mensagens seguidas geravam tres linhas para o mesmo ID de canal. A
// trava em garantirLinhaDoContato impede novos casos; esta rota trata os que
// ja estao na planilha. Ela NAO apaga nada: marca as repetidas na coluna I,
// para que parem de inflar a contagem de leads captados sem perder o registro.
// ══════════════════════════════════════════════════════════════
// ── ROTA: RECUPERAR UMA SESSAO DO CHAT DO SITE
// ══════════════════════════════════════════════════════════════
// A /recuperar-orfaos ignora sessoes do site de proposito: visitante anonimo
// viraria lixo na planilha. Mas quando a sessao virou lead de verdade, com
// nome, empresa e telefone, a linha precisa existir. Esta rota trata UMA
// sessao por vez, com os dados informados a mao, entao nao inventa nada.
// Prévia por padrao. So grava com &aplicar=1.
app.get('/recuperar-site', async (req, res) => {
  if (!exigeChave(req, res)) return;
  const aplicar = req.query.aplicar === '1';
  let sessao = (req.query.sessao || '').trim();
  if (!sessao) return res.status(400).json({ erro: 'informe &sessao=site-xxxxxxxx' });
  if (!sessao.startsWith('site-')) sessao = `site-${sessao}`;
  const dados = {
    nome: (req.query.nome || '').trim(),
    empresa: (req.query.empresa || '').trim(),
    telefone: (req.query.telefone || '').trim(),
    email: (req.query.email || '').trim(),
    cnpj: (req.query.cnpj || '').trim(),
    classificacao: (req.query.classificacao || '').trim().toUpperCase(),
    motivo: (req.query.motivo || '').trim()
  };
  try {
    const sheets = await getSheetsClient();
    if (!sheets) return res.status(500).json({ erro: 'sheets indisponivel' });
    // A conversa precisa existir, senao nao ha o que recuperar.
    const rc = await sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID, range: `${SHEET_CONVERSAS}!A:E`
    });
    const msgs = (rc.data.values || []).slice(1).filter(l => chaveConversa(l[1] || '') === sessao);
    if (!msgs.length) return res.status(404).json({ erro: 'sessao sem conversa registrada', sessao });
    // Ja existe linha para esta sessao ou para este telefone?
    const rl = await sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A:O`
    });
    const kTelAlvo = chaveNumero(dados.telefone || '');
    let jaExiste = null;
    const linhas = rl.data.values || [];
    for (let i = 1; i < linhas.length; i++) {
      const row = linhas[i] || [];
      if ((row[COL_ID_CANAL] || '').trim() === sessao) { jaExiste = i + 1; break; }
      if (kTelAlvo && chaveNumero(row[3] || '') === kTelAlvo) { jaExiste = i + 1; break; }
    }
    const primeira = msgs.map(l => l[0]).sort((a, b) => parseDataBrasil(a) - parseDataBrasil(b))[0];
    const previa = {
      sessao, mensagens: msgs.length,
      recebidas: msgs.filter(l => (l[2] || '').toLowerCase() === 'recebida').length,
      data: primeira || agoraBrasil(),
      ...dados, origem: 'bot-site',
      status: dados.classificacao ? 'qualificado pelo agente' : 'recuperado do histórico'
    };
    if (jaExiste) {
      return res.json({ modo: 'NADA A FAZER', linhaExistente: jaExiste,
        observacao: 'Já existe linha para esta sessão ou para este telefone.', previa });
    }
    if (!aplicar) {
      return res.json({ modo: 'PRÉVIA, nada foi alterado', vaiCriar: 1, previa,
        comoAplicar: 'acrescente &aplicar=1 no endereço',
        oQueAcontece: 'Cria UMA linha com a coluna O preenchida com a sessão. É a coluna O que faz o painel achar a conversa.' });
    }
    const rowIndex = await criarLinhaLead({
      data: previa.data, nome: dados.nome, email: dados.email, telefone: dados.telefone,
      empresa: dados.empresa, cnpj: dados.cnpj, origem: 'bot-site',
      status: previa.status, idCanal: sessao
    });
    if (!rowIndex) return res.status(500).json({ erro: 'nao foi possivel criar a linha' });
    await setLinhaCache(sessao, rowIndex);
    if (dados.classificacao) await atualizarQualificacao(rowIndex, dados.classificacao, dados.motivo);
    console.log(`Sessao do site recuperada: ${sessao} na linha ${rowIndex}`);
    res.json({ modo: 'APLICADO', linha: rowIndex, ...previa,
      proximoPasso: 'Abra o painel. O lead aparece com a conversa ligada.' });
  } catch(e) {
    console.error('Erro ao recuperar sessao do site:', e.message);
    res.status(500).json({ erro: e.message });
  }
});
app.get('/marcar-duplicados-canal', async (req, res) => {
  if (!exigeChave(req, res)) return;
  const aplicar = req.query.aplicar === '1';
  try {
    const sheets = await getSheetsClient();
    if (!sheets) return res.status(500).json({ erro: 'sheets indisponivel' });
    const r = await sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A:O`
    });
    const rows = r.data.values || [];
    const vistos = {}, repetidas = [];
    for (let i = 1; i < rows.length; i++) {
      const id = (rows[i][COL_ID_CANAL] || '').trim();
      if (!id) continue;
      if (!vistos[id]) { vistos[id] = i + 1; continue; }
      // Nunca marcar uma linha que ja tem classificacao: e a linha util.
      if ((rows[i][10] || '').trim()) continue;
      repetidas.push({
        linha: i + 1, nome: rows[i][1] || '', idCanal: id,
        primeiraLinhaDesseContato: vistos[id], statusAtual: rows[i][8] || ''
      });
    }
    if (!aplicar) {
      return res.json({
        modo: 'PRÉVIA, nada foi alterado', vaiMarcar: repetidas.length, linhas: repetidas,
        comoAplicar: 'acrescente &aplicar=1 no endereço',
        oQueAcontece: 'A coluna I dessas linhas passa a dizer "linha repetida do mesmo contato". ' +
          'Nada é apagado e a primeira linha de cada contato fica intacta.'
      });
    }
    if (repetidas.length) {
      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: SPREADSHEET_ID,
        requestBody: {
          valueInputOption: 'RAW',
          data: repetidas.map(x => ({
            range: `${SHEET_NAME}!I${x.linha}`,
            values: [['linha repetida do mesmo contato']]
          }))
        }
      });
    }
    console.log(`Duplicados por ID de canal: ${repetidas.length} linha(s) marcadas`);
    res.json({ modo: 'APLICADO', marcadas: repetidas.length, linhas: repetidas });
  } catch(e) {
    console.error('Erro ao marcar duplicados:', e.message);
    res.status(500).json({ erro: e.message });
  }
});
app.get('/migrar-qualificacao', async (req, res) => {
  if (!exigeChave(req, res)) return;
  const aplicar = req.query.aplicar === '1';
  try {
    const sheets = await getSheetsClient();
    if (!sheets) return res.status(500).json({ erro: 'sheets indisponivel' });
    const r = await sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A:O`
    });
    const rows = r.data.values || [];
    const mover = [], conflitos = [];
    for (let i = 1; i < rows.length; i++) {
      const statusI = (rows[i][8] || '').trim().toUpperCase();
      const qualK = (rows[i][10] || '').trim();
      if (!CLASSIFICACOES_VALIDAS.includes(statusI)) continue;
      const info = { linha: i + 1, nome: rows[i][1] || '', empresa: rows[i][4] || '', classificacao: statusI };
      // Se a K ja tem valor, nao sobrescreve: a K e mais nova e mais confiavel.
      if (qualK) { conflitos.push({ ...info, jaNaColunaK: qualK }); continue; }
      mover.push(info);
    }
    if (!aplicar) {
      return res.json({
        modo: 'PRÉVIA, nada foi alterado',
        vaiMover: mover.length,
        linhas: mover,
        ignoradasPorJaTerValorEmK: conflitos,
        comoAplicar: 'acrescente &aplicar=1 no endereço',
        oQueAcontece: 'A classificação sai da coluna I e vai para a K. A coluna I ' +
          'recebe "qualificado pelo agente", que é o estado operacional correspondente. ' +
          'A coluna L, MOTIVO, fica como está.'
      });
    }
    const data = [];
    for (const m of mover) {
      data.push({ range: `${SHEET_NAME}!I${m.linha}`, values: [['qualificado pelo agente']] });
      data.push({ range: `${SHEET_NAME}!K${m.linha}`, values: [[m.classificacao]] });
    }
    if (data.length) {
      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: SPREADSHEET_ID,
        requestBody: { valueInputOption: 'RAW', data }
      });
    }
    console.log(`Migração de qualificação: ${mover.length} linha(s) movidas da coluna I para a K`);
    res.json({
      modo: 'APLICADO',
      movidas: mover.length,
      linhas: mover,
      ignoradasPorJaTerValorEmK: conflitos,
      proximoPasso: 'Abra o painel: os números de agosto devem subir.'
    });
  } catch(e) {
    console.error('Erro na migração de qualificação:', e.message);
    res.status(500).json({ erro: e.message });
  }
});
// ══════════════════════════════════════════════════════════════
// ── ROTA: RECLASSIFICAR OS CONTATOS RECUPERADOS
// ══════════════════════════════════════════════════════════════
// A /recuperar-orfaos criou linha para quem conversou e nunca entrou na
// planilha, mas deixou a qualificacao em branco DE PROPOSITO: o julgamento
// daquele dia nao era confiavel (um fornecedor de frete saiu como BOM), e
// preencher com o e-mail antigo seria carimbar o erro.
// Esta rota grava a releitura dessas conversas feita com a regua atual.
// A tabela abaixo e resultado de leitura manual, uma conversa por vez, e por
// isso e fixa: nao ha releitura automatica aqui, so a gravacao do veredito.
// Regras que ela respeita, iguais as das outras rotas de manutencao:
//   - prévia por padrao, so grava com &aplicar=1
//   - nunca sobrescreve celula que ja tem conteudo
//   - idempotente: rodar de novo nao muda nada
//   - encontra a linha pelo ID de canal ou pelo telefone, nunca pelo numero
//     da linha, que muda se alguem inserir uma linha na planilha
const RECLASSIFICACAO_RECUPERADOS = [
  { chave: '557791222289', nome: 'Dayane Medrado Faria', empresa: 'DMF Empreendimentos Ltda',
    cnpj: '57.370.425/0001-00', qualificacao: 'BOM',
    motivo: 'Releitura 12/08 (4/4): CNPJ 57.370.425/0001-00 no cartao. Quer fechar pedido ' +
      '("quero fechar um pedido"). Volume 20 kg/mes concentrados em 6 fragrancias, acima do ' +
      'minimo de 3 kg por fragrancia. Segmento perfumaria e cosmeticos, desenvolve linha propria.' },
  { chave: '551998444041', nome: 'Paulo Sergio', empresa: 'AcreditasBR',
    cnpj: '51.774.697/0001-99', qualificacao: 'BOM',
    motivo: 'Releitura 12/08 (4/4): CNPJ 51.774.697/0001-99 com IE e endereco completos. ' +
      'Quer desenvolver contratipo de Sauvage. Volume 5 litros/mes, acima do minimo. ' +
      'Segmento fabricacao de perfumes, ja em producao.' },
  { chave: '551134006725', nome: 'Bruno Araujo', empresa: 'Orion Ind e Com de Cosmeticos Ltda',
    cnpj: '41.994.699/0001-30', qualificacao: 'POTENCIAL_FUTURO',
    motivo: 'Releitura 12/08 (2/4): CNPJ ok e segmento ok. Reprovado em proposito, pediu ' +
      'catalogo de materias-primas, preco e MOQ, nao abertura de projeto; e em volume, ' +
      'desviou da pergunta duas vezes. ATENCAO: ouviu que um representante de materia-prima ' +
      'chamaria no WhatsApp. Promessa em aberto.' },
  { chave: '556796772209', nome: 'Daniela', empresa: 'Viz',
    cnpj: '', qualificacao: 'POTENCIAL_FUTURO',
    motivo: 'Releitura 12/08 (2/4): proposito ok, quer parceiro para linha premium com ativos ' +
      'amazonicos, e segmento ok. Reprovado em CNPJ, respondeu apenas "sim" sem os digitos, e ' +
      'em volume, nao informado. ATENCAO: ouviu "vou acionar nossa especialista agora, ela vai ' +
      'entrar em contato em breve". Promessa em aberto.' },
  { chave: '553499953654', nome: 'Renata', empresa: '',
    cnpj: '', qualificacao: 'RUIM',
    motivo: 'Releitura 12/08 (2/4): quer desenvolver linha de gloss labial, segmento atendido. ' +
      'Reprovado em CNPJ, nao informou os digitos, e em volume: 50 unidades de 3 mL por ' +
      'fragrancia, muito abaixo do minimo. Direcionada as revendas pelo agente, corretamente.' },
  { chave: '553499052571', nome: '', empresa: '',
    cnpj: '', qualificacao: 'RUIM',
    motivo: 'Releitura 12/08 (1/4): velas e aromatizadores, segmento atendido. Declarou nao ter ' +
      'CNPJ ("ainda nao, estou iniciando meu negocio"). Sem volume e sem projeto. ' +
      'Direcionado as revendas pelo agente, corretamente.' },
  { chave: '551392114767', nome: 'Maycon', empresa: 'AMS Log',
    cnpj: '08.757.673/0001-00', qualificacao: 'NAO_LEAD',
    motivo: 'Releitura 12/08, Regra Zero: nao quer comprar, quer vender. Pediu para falar com ' +
      '"o Anderson de importacao" porque a recepcao passou o nome dele, e deixou ' +
      'vendas3@amslog.com.br. Dois sinais de NAO_LEAD ao mesmo tempo: pedir por funcionario ' +
      'pelo nome e ser encaminhado pela recepcao. Este e o caso que saiu como BOM no e-mail ' +
      'de 10/08 e motivou a revisao da regua.' },
  { chave: '551982920025', nome: '', empresa: '',
    cnpj: '', qualificacao: 'POTENCIAL_FUTURO',
    motivo: 'Releitura 12/08: so disse "gostaria de saber mais" e parou de responder antes de ' +
      'qualquer pergunta de qualificacao. Nada informado e nada que desqualifique.' },
  { chave: '551183419860', nome: '', empresa: '',
    cnpj: '', qualificacao: 'POTENCIAL_FUTURO',
    motivo: 'Releitura 12/08: so disse "gostaria de saber mais" e parou de responder antes de ' +
      'qualquer pergunta de qualificacao. Nada informado e nada que desqualifique.' }
];
app.get('/reclassificar-recuperados', async (req, res) => {
  if (!exigeChave(req, res)) return;
  const aplicar = req.query.aplicar === '1';
  try {
    const sheets = await getSheetsClient();
    if (!sheets) return res.status(500).json({ erro: 'sheets indisponivel' });
    const r = await sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A:O`
    });
    const rows = r.data.values || [];
    // Indice das linhas por chave canonica, pelo ID de canal e pelo telefone.
    const porChave = {};
    for (let i = 1; i < rows.length; i++) {
      const kCanal = chaveConversa(rows[i][COL_ID_CANAL] || '');
      const kTel = chaveNumero(rows[i][3] || '');
      if (kCanal && !porChave[kCanal]) porChave[kCanal] = i + 1;
      if (kTel && !porChave[kTel]) porChave[kTel] = i + 1;
    }
    const vaiGravar = [], jaClassificadas = [], naoEncontradas = [];
    for (const item of RECLASSIFICACAO_RECUPERADOS) {
      const chave = chaveNumero(item.chave) || item.chave;
      const linha = porChave[chave];
      if (!linha) { naoEncontradas.push({ chave, nome: item.nome }); continue; }
      const row = rows[linha - 1] || [];
      const qualAtual = (row[10] || '').trim();
      // A K preenchida manda. Se alguem ja classificou, esta rota nao encosta.
      if (qualAtual) {
        jaClassificadas.push({ linha, chave, nome: item.nome, jaEsta: qualAtual,
          seriaGravado: item.qualificacao });
        continue;
      }
      // Nome, empresa e CNPJ so entram se a celula estiver vazia. O que a
      // pessoa escreveu no formulario vale mais do que o que eu deduzi lendo.
      const campos = [];
      if (item.nome && !(row[1] || '').trim()) campos.push({ col: 'B', valor: item.nome });
      if (item.empresa && !(row[4] || '').trim()) campos.push({ col: 'E', valor: item.empresa });
      if (item.cnpj && !(row[7] || '').trim()) campos.push({ col: 'H', valor: item.cnpj });
      vaiGravar.push({ linha, chave, nome: item.nome || '(sem nome)',
        empresa: item.empresa || '', qualificacao: item.qualificacao,
        motivo: item.motivo, camposVazios: campos });
    }
    if (!aplicar) {
      return res.json({
        modo: 'PRÉVIA, nada foi alterado',
        vaiGravar: vaiGravar.length,
        linhas: vaiGravar,
        ignoradasPorJaTerClassificacao: jaClassificadas,
        naoEncontradasNaPlanilha: naoEncontradas,
        comoAplicar: 'acrescente &aplicar=1 no endereço',
        oQueAcontece: 'Grava a classificação na coluna K e o motivo na L. Preenche nome, ' +
          'empresa e CNPJ apenas onde a célula está vazia. Nenhuma célula com conteúdo é ' +
          'sobrescrita, e rodar duas vezes não muda nada.'
      });
    }
    const data = [];
    for (const g of vaiGravar) {
      data.push({ range: `${SHEET_NAME}!K${g.linha}:L${g.linha}`,
        values: [[g.qualificacao, g.motivo.substring(0, 500)]] });
      for (const c of g.camposVazios) {
        data.push({ range: `${SHEET_NAME}!${c.col}${g.linha}`, values: [[c.valor]] });
      }
    }
    if (data.length) {
      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: SPREADSHEET_ID,
        requestBody: { valueInputOption: 'RAW', data }
      });
    }
    const bons = vaiGravar.filter(g => g.qualificacao === 'BOM').length;
    console.log(`Reclassificação dos recuperados: ${vaiGravar.length} linha(s), ${bons} BOM`);
    res.json({
      modo: 'APLICADO',
      gravadas: vaiGravar.length,
      bons,
      linhas: vaiGravar,
      ignoradasPorJaTerClassificacao: jaClassificadas,
      naoEncontradasNaPlanilha: naoEncontradas,
      proximoPasso: 'Abra o painel em agosto. Os BOM devem subir e o NAO_LEAD sai da conta.'
    });
  } catch(e) {
    console.error('Erro ao reclassificar recuperados:', e.message);
    res.status(500).json({ erro: e.message });
  }
});
// ══════════════════════════════════════════════════════════════
// ══════════════════════════════
// ── ROTA: /resgate — A LISTA PARA O COMERCIAL LIGAR
// 27/11/2026. Mesma fonte do /promessas-pendentes, que e a aba Conversas da
// planilha, porque no Redis a conversa expira em 24h e sobra quase nada.
// A diferenca e a saida: CSV que abre no Excel, ordenado por quem espera ha
// mais tempo, porque e essa pessoa que merece o primeiro telefonema.
// Somente leitura: nao altera planilha e nao dispara e-mail.
//
// Uso: /resgate?chave=SUA_CHAVE          CSV de quem ouviu promessa e nao e BOM
//      /resgate?chave=SUA_CHAVE&dias=30  so quem espera ha mais de 30 dias
//      /resgate?chave=SUA_CHAVE&todos=1  inclui tambem quem ja esta como BOM
app.get('/resgate', async (req, res) => {
  if (!exigeChave(req, res)) return;
  try {
    const sheets = await getSheetsClient();
    if (!sheets) return res.status(500).send('sheets indisponivel');
    const [rl, rc] = await Promise.all([
      sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A:O` }),
      sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${SHEET_CONVERSAS}!A:E` })
    ]);
    const estado = {};
    for (const row of (rl.data.values || []).slice(1)) {
      const info = {
        nome: row[1] || '', empresa: row[4] || '',
        contato: row[2] || '', telefone: row[3] || '',
        qualificacao: (row[10] || '').trim()
      };
      const kCanal = chaveConversa(row[COL_ID_CANAL] || '');
      const kTel = chaveNumero(row[3] || '');
      if (kCanal) estado[kCanal] = info;
      if (kTel && !estado[kTel]) estado[kTel] = info;
    }
    const porChave = {};
    for (const l of (rc.data.values || []).slice(1)) {
      const bruto = l[1] || '';
      if (!bruto || bruto === 'teste-escrita') continue;
      if ((l[2] || '').toLowerCase() !== 'enviada') continue;
      const texto = String(l[3] || '');
      if (!PADROES_PROMESSA.some(p => p.test(texto))) continue;
      const chave = chaveConversa(bruto);
      if (!chave) continue;
      if (!porChave[chave]) porChave[chave] = { chave, primeira: l[0] || '', ultima: l[0] || '', trecho: '' };
      const g = porChave[chave];
      const t = parseDataBrasil(l[0]);
      // A primeira promessa e a que conta o relogio. A ultima e a que a pessoa lembra.
      if (!g.primeira || t < parseDataBrasil(g.primeira)) g.primeira = l[0];
      if (!g.ultima || t >= parseDataBrasil(g.ultima)) { g.ultima = l[0]; g.trecho = texto.substring(0, 200); }
    }
    const hoje = Date.now();
    const minDias = parseInt(req.query.dias, 10) || 0;
    const todos = req.query.todos === '1';
    let linhas = Object.values(porChave).map(p => {
      const e = estado[p.chave] || {};
      const ms = parseDataBrasil(p.primeira);
      const dias = ms ? Math.floor((hoje - ms) / 86400000) : '';
      return {
        dias,
        nome: e.nome || '',
        empresa: e.empresa || '',
        telefone: e.telefone || (p.chave.startsWith('55') ? p.chave : ''),
        contato: e.contato || '',
        canal: canalDaChave(p.chave) || '',
        chave: p.chave,
        qualificacao: e.qualificacao || '(em branco)',
        prometidoEm: p.primeira,
        oQueFoiDito: p.trecho.replace(/\s+/g, ' ')
      };
    });
    if (!todos) linhas = linhas.filter(l => l.qualificacao !== 'BOM');
    if (minDias) linhas = linhas.filter(l => typeof l.dias === 'number' && l.dias >= minDias);
    linhas.sort((a, b) => (Number(b.dias) || 0) - (Number(a.dias) || 0));
    if (req.query.formato === 'json') return res.json({ total: linhas.length, linhas });
    const esc = v => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
    const cab = 'Dias esperando,Nome,Empresa,Telefone,Contato,Canal,Chave da conversa,Qualificacao,Prometido em,O que foi dito';
    const csv = [cab].concat(linhas.map(l => [l.dias, l.nome, l.empresa, l.telefone,
      l.contato, l.canal, l.chave, l.qualificacao, l.prometidoEm, l.oQueFoiDito].map(esc).join(','))).join('\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="resgate-promessas.csv"');
    res.send('\uFEFF' + csv);
  } catch (e) {
    console.error('Erro no resgate:', e.message);
    res.status(500).json({ erro: e.message });
  }
});
// ── ROTA: PROMESSAS DE CONTATO EM ABERTO
// ══════════════════════════════════════════════════════════════
// O rebaixamento automatico conserta o numero na planilha DEPOIS que a
// mensagem ja saiu. Quando isso acontece, o agente ja prometeu ao lead que uma
// especialista entraria em contato, e a promessa nao da para desfazer: aquela
// pessoa esta esperando um telefonema que ninguem sabe que precisa dar.
// A tarja vermelha no e-mail resolve os casos NOVOS. Esta rota varre o
// historico atras dos casos ANTIGOS, anteriores a tarja.
// Rota de leitura: nao escreve nada, nao envia nada.
const PADROES_PROMESSA = [
  /especialista/i,
  /vai entrar em contato/i,
  /entrar[áa]? em contato/i,
  /entra em contato/i,
  /vou acionar/i,
  /vai chamar (voc[êe]|no whats)/i
];
// ══════════════════════════════════════════════════════════════
// ── RETORNO PENDENTE: O RELÓGIO QUE A JULIANA PRECISA VER
// ══════════════════════════════════════════════════════════════
// Achado de 28/08. A Erica, da Laburê Ritual, voltou cobrando o retorno que a
// Ginger prometeu, e o aviso chegou com o assunto "Lead BOM (0/4)". Os quatro
// critérios em branco não são defeito: quem volta cobrando mantém a
// classificação que já tinha, e a régua não é reaplicada. Mas o placar no
// assunto faz o aviso parecer contraditório e esconde o que importa.
//
// Em cobrança de retorno o que importa não é o placar, é o RELÓGIO. São dois
// assuntos diferentes usando o mesmo formato de e-mail:
//   qualificação      -> quatro critérios, placar, destino conforme a régua
//   retorno pendente  -> há quantos dias essa pessoa está esperando
// Daqui em diante, cada um tem cara própria.
// ── DECISÃO DO PEDRO, 10/09: SEM LEMBRETE AUTOMÁTICO
// O lembrete de dois em dois dias só parava quando a coluna PROJETO era
// preenchida, ou seja, só quando o caso dava certo. Quem foi atendido e não
// virou projeto continuava sendo cobrado. Caso do Marcelo Messias, da First
// Class: a Juliana falou com ele em 05/09, ele parou de responder, e o e-mail
// seguiu chegando todo dia como se ninguém tivesse feito nada.
// O contato acontece no WhatsApp pessoal da vendedora, fora do agente, então o
// sistema não tem como descobrir que houve atendimento. Em vez de inventar um
// jeito de adivinhar isso, a regra virou outra e mais simples: o aviso sai UMA
// vez, no momento em que a pessoa escreve de novo para o número do agente.
// Se ela foi atendida, ela não escreve mais, e nada chega. Se escreveu de
// novo, a cobrança é real e o aviso é legítimo.
// Cobrança de retorno chega por dois caminhos, e os dois precisam contar.
// 1. O backend recusou um NAO_LEAD porque a linha já era BOM (flag cobrandoRetorno).
// 2. O agente seguiu o prompt, manteve a classificação anterior e escreveu no
//    motivo que a pessoa voltou cobrando. Este é o caminho da Erica, e era o
//    que passava despercebido.
const MOTIVO_COBRANCA =
  /(volt\w+|retorn\w+).{0,40}cobran|cobran\w+.{0,20}retorno|sem o retorno|retorno prometido|prometid\w+ pela ginger/i;
function ehRetornoPendente(lead) {
  if (lead && lead.cobrandoRetorno) return true;
  return MOTIVO_COBRANCA.test(String(lead && lead.motivo_classificacao || ''));
}
// Há quantos dias essa pessoa está esperando.
// Conta a partir da PRIMEIRA promessa que o agente fez, não da última.
// A diferença não é detalhe: quando ela volta cobrando, o agente promete de
// novo, e ancorar na promessa mais recente zera o relógio toda vez. O atraso
// real, que é o que a Juliana precisa ver, desaparece justamente no caso em
// que ele é maior. Decisão do Pedro, 29/08.
// Sem promessa localizável, conta do primeiro contato dela, que sempre existe.
// Devolve null quando não dá para saber, e aí o e-mail diz isso em vez de
// inventar um número.
async function esperaDoContato(chaveAlvo) {
  try {
    const sheets = await getSheetsClient();
    if (!sheets || !chaveAlvo) return null;
    const r = await sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID, range: `${SHEET_CONVERSAS}!A:E`
    });
    let promessa = null, primeira = null, trecho = '';
    for (const l of (r.data.values || []).slice(1)) {
      if (chaveConversa(l[1] || '') !== chaveAlvo) continue;
      const ts = parseDataBrasil(l[0]);
      if (!ts) continue;
      if (!primeira || ts < primeira) primeira = ts;
      if ((l[2] || '').toLowerCase() !== 'enviada') continue;
      const texto = String(l[3] || '');
      if (!PADROES_PROMESSA.some(p => p.test(texto))) continue;
      if (!promessa || ts < promessa) { promessa = ts; trecho = texto.substring(0, 200); }
    }
    // O contador é sempre do PRIMEIRO contato dela, não da promessa.
    // Como o e-mail só sai quando ela escreve de novo, o número precisa dizer
    // há quanto tempo essa relação está em aberto. Decisão do Pedro, 10/09.
    const base = primeira;
    if (!base) return null;
    return {
      dias: Math.max(0, Math.floor((Date.now() - base) / 86400000)),
      desde: new Date(base).toLocaleDateString('pt-BR'),
      ancora: 'primeiro contato',
      trecho
    };
  } catch(e) {
    console.error('Erro ao medir a espera do contato:', e.message);
    return null;
  }
}
function fraseDaEspera(espera) {
  if (!espera) return 'HÁ DIAS';
  if (espera.dias === 0) return 'DESDE HOJE';
  if (espera.dias === 1) return 'HÁ 1 DIA';
  return `HÁ ${espera.dias} DIAS`;
}
async function encerrarRetorno(chave, motivo) {
  await redis('SREM', 'retornos_pendentes', chave);
  await redis('DEL', `retorno:${chave}`);
  console.log(`Retorno pendente encerrado (${chave}): ${motivo}`);
}
app.get('/promessas-pendentes', async (req, res) => {
  if (!exigeChave(req, res)) return;
  try {
    const sheets = await getSheetsClient();
    if (!sheets) return res.status(500).json({ erro: 'sheets indisponivel' });
    const [rl, rc] = await Promise.all([
      sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A:O` }),
      sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${SHEET_CONVERSAS}!A:E` })
    ]);
    // Estado de cada contato na planilha de leads.
    const estado = {};
    for (const row of (rl.data.values || []).slice(1)) {
      const info = {
        nome: row[1] || '', empresa: row[4] || '',
        qualificacao: (row[10] || '').trim(), telefone: row[3] || ''
      };
      const kCanal = chaveConversa(row[COL_ID_CANAL] || '');
      const kTel = chaveNumero(row[3] || '');
      if (kCanal) estado[kCanal] = info;
      if (kTel && !estado[kTel]) estado[kTel] = info;
    }
    // Varre o historico atras da promessa, so no que o AGENTE enviou.
    const porChave = {};
    for (const l of (rc.data.values || []).slice(1)) {
      const bruto = l[1] || '';
      if (!bruto || bruto === 'teste-escrita') continue;
      if ((l[2] || '').toLowerCase() !== 'enviada') continue;
      const texto = String(l[3] || '');
      if (!PADROES_PROMESSA.some(p => p.test(texto))) continue;
      const chave = chaveConversa(bruto);
      if (!chave) continue;
      if (!porChave[chave]) porChave[chave] = { chave, quando: l[0] || '', trecho: '' };
      const g = porChave[chave];
      // Guarda a promessa mais RECENTE, que e a que vale.
      if (!g.quando || parseDataBrasil(l[0]) >= parseDataBrasil(g.quando)) {
        g.quando = l[0] || '';
        g.trecho = texto.substring(0, 220);
      }
    }
    const todas = Object.values(porChave).map(p => {
      const e = estado[p.chave] || {};
      return {
        chave: p.chave, canal: canalDaChave(p.chave),
        nome: e.nome || '', empresa: e.empresa || '',
        telefone: e.telefone || (p.chave.startsWith('55') ? p.chave : ''),
        qualificacao: e.qualificacao || '(em branco)',
        prometidoEm: p.quando, oQueFoiDito: p.trecho,
        naPlanilha: Object.keys(e).length > 0
      };
    }).sort((a, b) => parseDataBrasil(a.prometidoEm) - parseDataBrasil(b.prometidoEm));
    // Quem ouviu a promessa e NAO e BOM nao gera acionamento do comercial hoje.
    // Esses sao os que estao esperando sem ninguem saber.
    const emAberto = todas.filter(t => t.qualificacao !== 'BOM');
    res.json({
      modo: 'somente leitura, nada foi alterado',
      totalComPromessa: todas.length,
      pendentes: emAberto.length,
      leiaAssim: 'Cada item de "pendentes" é alguém que ouviu do agente que entrariam em ' +
        'contato e que HOJE não está como BOM na planilha. Como só o BOM aciona o comercial, ' +
        'essas pessoas estão esperando um retorno que ninguém sabe que deve. Confira uma a uma ' +
        'antes de avisar: o padrão de texto pode pegar frase parecida que não é promessa.',
      pendentesDetalhe: emAberto,
      todasAsPromessas: todas
    });
  } catch(e) {
    console.error('Erro ao levantar promessas pendentes:', e.message);
    res.status(500).json({ erro: e.message });
  }
});
// ── ROTA: RETORNOS PENDENTES QUE SOBRARAM NO REDIS
// A fila de lembrete acabou em 10/09. Esta rota existe só para enxergar e
// limpar o que ficou gravado antes disso. Com &encerrar=<chave> tira um caso.
app.get('/retornos-pendentes', async (req, res) => {
  if (!exigeChave(req, res)) return;
  const encerrar = (req.query.encerrar || '').trim();
  if (encerrar) {
    await encerrarRetorno(chaveConversa(encerrar), 'encerrado à mão');
    return res.json({ modo: 'ENCERRADO', contato: chaveConversa(encerrar) });
  }
  const chaves = await redis('SMEMBERS', 'retornos_pendentes');
  const saida = [];
  for (const chave of (Array.isArray(chaves) ? chaves : [])) {
    const bruto = await redis('GET', `retorno:${chave}`);
    if (!bruto) continue;
    let e = null;
    try { e = JSON.parse(bruto); } catch(err) { continue; }
    const espera = await esperaDoContato(chave);
    saida.push({
      contato: chave, canal: canalDaChave(chave),
      nome: (e.lead && e.lead.nome) || '', empresa: (e.lead && e.lead.empresa) || '',
      esperandoHaDias: espera ? espera.dias : null,
      contadoDesde: espera ? espera.desde : null,
      encerrar: `/retornos-pendentes?chave=SUA_CHAVE&encerrar=${encodeURIComponent(chave)}`
    });
  }
  saida.sort((a, b) => (b.esperandoHaDias || 0) - (a.esperandoHaDias || 0));
  res.json({
    modo: 'somente leitura',
    total: saida.length,
    regra: 'O lembrete automático foi desligado em 10/09. O aviso de retorno pendente ' +
      'sai uma vez, no momento em que a pessoa escreve de novo para o número do agente. ' +
      'Estes registros são resíduo da fila antiga e expiram sozinhos em 30 dias.',
    casos: saida
  });
});
// ══════════════════════════════════════════════════════════════
// ── ROTA: REPROCESSAR UMA CONVERSA JÁ ENCERRADA
// ══════════════════════════════════════════════════════════════
// Ate 18/08 um lead com campo faltando era descartado em silencio. O bloco de
// dados que o agente gerou foi jogado fora e nao existe mais em lugar nenhum.
// A correcao no tratarBlocoLead impede novos casos, mas nao ressuscita os que
// ja aconteceram: a Alessandra concluiu a conversa em 14/08, ouviu que uma
// especialista ligaria, e ficou dias invisivel.
// Esta rota reconstroi a conversa a partir da aba Conversas, entrega ao mesmo
// modelo com o mesmo prompt, e pede SO o bloco de dados. Dali em diante segue
// pelo caminho normal: tratarBlocoLead grava na planilha e enviarEmailLead
// avisa quem tem que ser avisado.
// Previa por padrao. So grava e so envia e-mail com &aplicar=1.
// &classificacao=BOM sobrescreve o veredito do modelo quando a decisao ja foi
// tomada por um humano, e isso fica registrado no motivo.
async function montarHistoricoDaPlanilha(chaveAlvo) {
  const sheets = await getSheetsClient();
  if (!sheets) return null;
  const r = await sheets.spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID, range: `${SHEET_CONVERSAS}!A:E`
  });
  const linhas = [];
  for (const l of (r.data.values || []).slice(1)) {
    if (chaveConversa(l[1] || '') !== chaveAlvo) continue;
    linhas.push({
      data: l[0] || '',
      role: (l[2] || '').toLowerCase() === 'recebida' ? 'user' : 'assistant',
      content: String(l[3] || '')
    });
  }
  linhas.sort((a, b) => parseDataBrasil(a.data) - parseDataBrasil(b.data));
  // O modelo recusa historico que comeca pelo assistant.
  while (linhas.length && linhas[0].role !== 'user') linhas.shift();
  return linhas.filter(m => m.content.trim());
}
const PEDIDO_DE_BLOCO =
  '[INSTRUÇÃO INTERNA DE AUDITORIA, NÃO É MENSAGEM DO LEAD]\n' +
  'A conversa acima já terminou e não vai continuar. Não escreva resposta para o lead, ' +
  'não cumprimente, não faça perguntas.\n' +
  'Releia a conversa inteira e devolve APENAS o bloco %%%LEAD_DATA%%% preenchido com o que ' +
  'a pessoa efetivamente informou, seguindo a régua e a REGRA DO CAMPO VAZIO. ' +
  'Campo que não foi informado fica em branco e o critério correspondente é FALHOU. '
  + 'Exceção do volume: se a pessoa não chegou a nenhuma estimativa, criterio_volume é '
  + '"NAO_ESTIMOU", e volume_insistido diz se o agente subiu os três degraus ("sim") ou '
  + 'aceitou o primeiro "não sei" e seguiu adiante ("nao"). Se ela estimou e o número é '
  + 'pequeno, criterio_volume é "ABAIXO". ' +
  'Não invente nada. Sua resposta deve começar em %%%LEAD_DATA%%% e terminar em %%%END_LEAD_DATA%%%.';
app.get('/reprocessar', async (req, res) => {
  if (!exigeChave(req, res)) return;
  const alvo = chaveConversa((req.query.contato || '').trim());
  const aplicar = req.query.aplicar === '1';
  const forcar = (req.query.classificacao || '').trim().toUpperCase();
  if (!alvo) return res.status(400).json({ erro: 'informe &contato=<telefone ou id do canal>' });
  if (forcar && !CLASSIFICACOES_VALIDAS.includes(forcar)) {
    return res.status(400).json({ erro: 'classificacao inválida', validas: CLASSIFICACOES_VALIDAS });
  }
  try {
    const historico = await montarHistoricoDaPlanilha(alvo);
    if (!historico) return res.status(500).json({ erro: 'sheets indisponivel' });
    if (!historico.length) return res.status(404).json({ erro: 'nenhuma conversa encontrada', contato: alvo });
    const mensagens = historico.map(m => ({ role: m.role, content: m.content }));
    mensagens.push({ role: 'user', content: PEDIDO_DE_BLOCO });
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6', max_tokens: 1000,
        system: SYSTEM_BLOCOS, messages: mensagens
      })
    });
    const data = await r.json();
    logCache('reprocessar', data);
    const bruto = data.content?.[0]?.text || '';
    const match = bruto.match(/%%%LEAD_DATA%%%([\s\S]*?)%%%END_LEAD_DATA%%%/);
    if (!match) {
      return res.status(422).json({
        erro: 'o modelo não devolveu o bloco de dados',
        contato: alvo, respostaCrua: bruto.substring(0, 600)
      });
    }
    let parsed;
    try { parsed = JSON.parse(match[1].trim()); }
    catch(e) { return res.status(422).json({ erro: 'bloco veio malformado', detalhe: e.message,
      contato: alvo, bloco: match[1].substring(0, 600) }); }
    if (!parsed.telefone && !alvo.startsWith(IG_PREFIXO) && !alvo.startsWith(FB_PREFIXO)
        && !alvo.startsWith('site-')) {
      parsed.telefone = alvo;
    }
    // ── O QUE A PLANILHA JA SABE E O MODELO NAO VIU
    // No reprocessamento o modelo le so a conversa, e conversa nem sempre tem
    // tudo: a Livia informou o CNPJ pelo formulario do site, nao pelo WhatsApp,
    // entao o bloco vinha sem CNPJ e o cartao chegava na Juliana sem a consulta
    // da Receita, que e justamente o que ela usa para decidir. Se a celula da
    // planilha tem o dado e o bloco nao, o dado da planilha entra. Nunca o
    // contrario: o que o modelo extraiu da conversa tem precedencia.
    // Uma leitura da planilha, nao tres. A primeira versao disto usava
    // buscarLinhaPorIdCanal, buscarLinhaPorTelefone e depois lia a linha, e cada
    // uma dessas funcoes varre a aba inteira. Somado a leitura da aba Conversas
    // e a chamada do modelo, a rota passou a estourar o tempo de espera do
    // navegador. Aqui a aba e lida uma vez e a linha e achada em memoria.
    try {
      const sheets = await getSheetsClient();
      if (sheets) {
        const rl = await sheets.spreadsheets.values.get({
          spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A:O`
        });
        const linhas = rl.data.values || [];
        let achada = null;
        for (let i = 1; i < linhas.length; i++) {
          const l = linhas[i] || [];
          if (chaveConversa(l[14] || '') === alvo || chaveConversa(l[3] || '') === alvo) { achada = l; break; }
        }
        if (achada) {
          const daPlanilha = { nome: achada[1], email: achada[2], empresa: achada[4], cnpj: achada[7] };
          const vazio = v => !(v && String(v).trim() && String(v).trim() !== '-');
          let cnpjVeioDaPlanilha = false;
          for (const campo of ['nome', 'email', 'empresa', 'cnpj']) {
            if (vazio(parsed[campo]) && !vazio(daPlanilha[campo])) {
              parsed[campo] = String(daPlanilha[campo]).trim();
              if (campo === 'cnpj') cnpjVeioDaPlanilha = true;
              console.log(`Reprocessamento de ${alvo}: ${campo} veio da planilha, o bloco não tinha`);
            }
          }
          // O modelo apura os criterios lendo so a conversa. A Livia informou o
          // CNPJ pelo formulario do site, entao ele marcou criterio_cnpj como
          // FALHOU com razao, do ponto de vista dele. Depois de preencher o
          // campo com um CNPJ que existe e fecha no digito verificador, deixar o
          // criterio em vermelho ao lado dele e so confundir quem le o cartao.
          // O criterio e literalmente "tem CNPJ, empresa formal", e tem.
          if (cnpjVeioDaPlanilha && validarCnpj(parsed.cnpj)
              && String(parsed.criterio_cnpj || '').trim().toUpperCase() !== 'OK') {
            parsed.criterio_cnpj = 'OK';
            console.log(`Reprocessamento de ${alvo}: criterio_cnpj corrigido para OK, o CNPJ da planilha é válido`);
          }
        }
      }
    } catch(e) {
      console.log('Não foi possível ler a linha para completar o bloco:', e.message);
    }
    if (forcar) {
      const antes = classificacaoNormalizada(parsed) || 'sem classificação';
      parsed.classificacao = forcar;
      parsed.motivo_classificacao =
        `Classificado como ${forcar} por decisão humana na revisão de ${agoraBrasil().split(' ')[0]}. ` +
        `O agente havia concluído ${antes}. Motivo original: ${parsed.motivo_classificacao || '-'}`;
      // Decisao humana manda. Sem isso o rebaixamento automatico desfaria a
      // correcao no passo seguinte, e o lead voltaria para o mesmo buraco.
      parsed.decisaoHumana = true;
    }
    const faltando = camposFaltantes(parsed);
    if (!aplicar) {
      // A previa mostrava o bloco CRU, do jeito que o modelo devolveu, antes do
      // saneamento do telefone e antes da trava de classificacao. Quem lia via
      // uma coisa e recebia outra depois do &aplicar=1. Agora a previa roda as
      // mesmas correcoes, numa copia, e mostra o resultado de verdade.
      const copia = JSON.parse(JSON.stringify(parsed));
      copia.telefone = telefoneDoLead(copia.telefone, /^\d+$/.test(alvo) ? alvo : '');
      const ajuste = corrigirClassificacaoSeInconsistente(copia);
      const placarFinal = placarCriterios(copia);
      return res.json({
        modo: 'PRÉVIA, nada foi gravado e nenhum e-mail foi enviado',
        contato: alvo, canal: canalDaChave(alvo),
        mensagensLidas: historico.length,
        classificacaoForcada: forcar || null,
        classificacaoDoAgente: classificacaoNormalizada(parsed),
        classificacaoFinal: ajuste.classificacao,
        corrigidaPeloBackend: ajuste.corrigido,
        volumeAConfirmar: !!copia.volumeAConfirmar,
        blocoQueSeriaGravado: copia,
        placar: `${placarFinal.ok}/4`, criterios: placarFinal.detalhe,
        camposFaltantes: faltando,
        comoAplicar: 'acrescente &aplicar=1 no endereço',
        oQueAcontece: 'Grava classificação, motivo e dados cadastrais na linha do contato, ' +
          'e dispara o e-mail para quem a classificação determinar. O e-mail SAI DE VERDADE.'
      });
    }
    const lead = await tratarBlocoLead(parsed, {
      idCanal: alvo, telefone: parsed.telefone || '',
      origem: canalDaChave(alvo) === 'WhatsApp' ? 'bot-site' :
              canalDaChave(alvo) === 'Instagram' ? 'bot-instagram' :
              canalDaChave(alvo) === 'Facebook' ? 'bot-facebook' : 'bot-site',
      canal: canalDaChave(alvo), nomeFallback: parsed.nome || ''
    });
    let emailEnviado = false, erroEmail = null;
    if (lead) {
      // A previa e o resultado precisam dizer a verdade sobre o e-mail. Antes
      // esta linha marcava "enviado" so por nao ter dado erro, e com a regra
      // nova a funcao pode simplesmente nao enviar.
      try { emailEnviado = (await enviarEmailLead(lead, alvo)) === true; }
      catch(e) { erroEmail = e.message; }
    }
    console.log(`Reprocessamento de ${alvo}: ${classificacaoNormalizada(parsed)}, e-mail ${emailEnviado ? 'enviado' : 'NÃO enviado'}`);
    const placarAplicado = placarCriterios(parsed);
    res.json({
      modo: 'APLICADO', contato: alvo,
      classificacao: classificacaoNormalizada(parsed),
      classificacaoForcada: forcar || null,
      volumeAConfirmar: !!parsed.volumeAConfirmar,
      placar: `${placarAplicado.ok}/4`, camposFaltantes: faltando,
      gravadoNaPlanilha: !!lead, emailEnviado, erroEmail,
      destinatarios: lead ? destinoDoEmail(lead, placarAplicado).para : [],
      bloco: parsed
    });
  } catch(e) {
    console.error('Erro ao reprocessar conversa:', e.message);
    res.status(500).json({ erro: e.message });
  }
});
// ══════════════════════════════════════════════════════════════
// ── ROTA: VARREDURA DOS LEADS MUDOS
// ══════════════════════════════════════════════════════════════
// Um lead "mudo" e alguem que conversou de verdade, teve a conversa
// encerrada pelo agente, e nao tem classificacao nenhuma na planilha. Ou o
// bloco foi descartado em silencio, ou o agente nunca o gerou. Nos dois casos
// o resultado e o mesmo: ninguem foi avisado e a pessoa ficou esperando.
// Rota de leitura. Devolve, para cada caso, o endereco do /reprocessar.
// ══════════════════════════════════════════════════════════════
// ── ROTA: RETOMAR CONVERSA COM QUEM FICOU SEM RETORNO
// ══════════════════════════════════════════════════════════════
// Pedido do Pedro em 19/08, depois do pente fino. Seis pessoas conversaram de
// verdade, alguma delas ouviu que uma especialista ligaria, e nenhuma teve
// retorno. A janela de 24 horas da Meta fechou dias atras, entao a unica forma
// de reabrir e por template aprovado.
//
// O que esta rota faz de diferente de uma abordagem comum: ela SEMEIA a conversa
// anterior inteira no historico do modelo, lida da aba Conversas, mais uma nota
// interna dizendo o que ja se sabe e o que falta. Quando a pessoa responder, o
// agente continua de onde parou, sem pedir nada que ela ja disse. Fazer alguem
// repetir briefing depois de esperar uma semana seria a segunda ofensa.
//
// Previa por padrao. So dispara com &aplicar=1.
app.get('/retomar', async (req, res) => {
  if (!exigeChave(req, res)) return;
  const alvo = chaveConversa((req.query.contato || '').trim());
  const aplicar = req.query.aplicar === '1';
  const assunto = (req.query.assunto || '').trim();
  const nomeManual = (req.query.nome || '').trim();
  const faltando = (req.query.falta || '').trim();
  if (!alvo) return res.status(400).json({ erro: 'informe &contato=<telefone>' });
  if (alvo.startsWith(IG_PREFIXO) || alvo.startsWith(FB_PREFIXO) || alvo.startsWith('site-')) {
    return res.status(400).json({
      erro: 'só funciona no WhatsApp',
      porque: 'template da Meta não existe para Instagram, Facebook nem chat do site'
    });
  }
  if (!assunto) {
    return res.status(400).json({
      erro: 'informe &assunto=<o projeto da pessoa, em poucas palavras>',
      porque: 'entra no texto do template, no lugar de "nossa conversa sobre ___"',
      exemplo: '&assunto=a identidade olfativa do escritório'
    });
  }
  try {
    const historico = await montarHistoricoDaPlanilha(alvo);
    if (!historico) return res.status(500).json({ erro: 'sheets indisponivel' });
    if (!historico.length) {
      return res.status(404).json({ erro: 'nenhuma conversa encontrada, não há o que retomar', contato: alvo });
    }
    const rowIndex = await buscarLinhaPorIdCanal(alvo) || await buscarLinhaPorTelefone(alvo);
    let nome = nomeManual;
    if (!nome && rowIndex) {
      const sheets = await getSheetsClient();
      if (sheets) {
        const r = await sheets.spreadsheets.values.get({
          spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!B${rowIndex}`
        });
        nome = String(((r.data.values || [])[0] || [])[0] || '').trim();
      }
    }
    // Nome vindo da planilha e nome completo, e no texto queremos so o primeiro.
    // Nome passado na mao vale VERBATIM: existe gente sem nome registrado, e para
    // essas o &nome=tudo bem produz "Olá, tudo bem!", que e saudacao legitima.
    // Cortando na primeira palavra, virava "Olá, tudo!".
    const primeiroNome = nomeManual
      ? nomeManual
      : ((nome || '').split(' ')[0] || 'tudo bem');
    const texto = textoDaRetomada(primeiroNome, assunto);
    const nota =
      `[CONTEXTO INTERNO — não mencionar esta nota ao contato]\n` +
      `RETOMADA DE CONVERSA. Toda a conversa acima é real e aconteceu dias atrás, entre você e esta pessoa. ` +
      `Ela ficou sem o retorno que a Ginger devia ter dado, e acabamos de enviar a mensagem de retomada abaixo.\n` +
      `Regras desta retomada, todas obrigatórias:\n` +
      `1. Ela JÁ CONTOU o que está na conversa acima. Não pergunte nada que já esteja lá, nem para confirmar. ` +
      `Fazer alguém repetir briefing depois de esperar uma semana é a segunda ofensa seguida.\n` +
      `2. Peça desculpa UMA vez, em uma frase, sem se alongar e sem culpar ninguém. Já pedimos na mensagem de retomada; não repita.\n` +
      `3. O que falta obter: ${faltando || 'confira a conversa acima contra a régua e peça só o que estiver de fato em branco'}.\n` +
      `4. Uma pergunta por mensagem, sempre. Se faltar volume, suba os três degraus: pergunta aberta, ajuda a estimar com números do mundo dela, e por último ofereça faixas para ela só escolher.\n` +
      `5. Não prometa prazo. Quando tiver o que falta, encerre acionando a especialista.\n` +
      `6. Se ela reclamar da demora, dê razão a ela em uma frase e siga. Nada de "entendo sua ansiedade".`;
    const semear = [
      ...historico.map(m => ({ role: m.role, content: m.content })),
      { role: 'user', content: nota },
      { role: 'assistant', content: texto }
    ];
    if (!aplicar) {
      return res.json({
        modo: 'PRÉVIA, nada foi enviado',
        contato: alvo, linha: rowIndex || null,
        nome: nome || '(sem nome na planilha)', primeiroNome, assunto,
        mensagensDaConversaAnterior: historico.length,
        templateQueSeriaUsado: TEMPLATE_RETOMADA,
        textoQueAPessoaRecebe: texto,
        oQueOAgenteVaiSaber: nota,
        comoAplicar: 'acrescente &aplicar=1 no endereço',
        oQueAcontece: 'Envia o template de verdade, semeia a conversa anterior no histórico do agente e marca a linha como retomada. A pessoa recebe a mensagem NA HORA.'
      });
    }
    const envio = await enviarTemplateRetomada(alvo, primeiroNome, assunto);
    if (!envio.ok) {
      return res.status(502).json({
        erro: 'a Meta recusou o envio', contato: alvo,
        detalhe: envio.data || envio.erro,
        dicaProvavel: `confira se o template "${TEMPLATE_RETOMADA}" existe e está APROVADO no WhatsApp Manager, no idioma ${TEMPLATE_IDIOMA}`
      });
    }
    await saveConversa(alvo, semear.slice(-20));
    await registrarConversa(alvo, 'enviada', texto, 'bot-retomada');
    if (rowIndex) await atualizarStatus(rowIndex, `retomado pelo agente em ${agoraBrasil().split(' ')[0]}`);
    console.log(`Retomada enviada para ${alvo} (${primeiroNome}), assunto: ${assunto}`);
    res.json({
      modo: 'ENVIADO', contato: alvo, linha: rowIndex || null,
      primeiroNome, assunto, idDaMensagem: envio.id || null,
      historicoSemeado: semear.length,
      textoEnviado: texto,
      proximoPasso: 'quando a pessoa responder, o agente continua de onde a conversa parou'
    });
  } catch(e) {
    console.error('Erro na retomada:', e.message);
    res.status(500).json({ erro: e.message });
  }
});
app.get('/leads-mudos', async (req, res) => {
  if (!exigeChave(req, res)) return;
  const minimo = Math.max(2, parseInt(req.query.min || '4', 10));
  try {
    const sheets = await getSheetsClient();
    if (!sheets) return res.status(500).json({ erro: 'sheets indisponivel' });
    const [rl, rc] = await Promise.all([
      sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A:O` }),
      sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${SHEET_CONVERSAS}!A:E` })
    ]);
    const naPlanilha = {};
    (rl.data.values || []).slice(1).forEach((row, i) => {
      const info = { linha: i + 2, nome: row[1] || '', empresa: row[4] || '',
        telefone: row[3] || '', qualificacao: (row[10] || '').trim(), status: (row[8] || '').trim() };
      const kCanal = chaveConversa(row[COL_ID_CANAL] || '');
      const kTel = chaveNumero(row[3] || '');
      if (kCanal) naPlanilha[kCanal] = info;
      if (kTel && !naPlanilha[kTel]) naPlanilha[kTel] = info;
    });
    const porChave = {};
    for (const l of (rc.data.values || []).slice(1)) {
      const bruto = l[1] || '';
      if (!bruto || bruto === 'teste-escrita') continue;
      const chave = chaveConversa(bruto);
      if (!chave) continue;
      if (!porChave[chave]) porChave[chave] = { chave, recebidas: 0, enviadas: 0,
        primeira: l[0] || '', ultima: l[0] || '', prometeu: false, amostra: '' };
      const g = porChave[chave];
      const enviada = (l[2] || '').toLowerCase() === 'enviada';
      if (enviada) g.enviadas++; else {
        g.recebidas++;
        if (!g.amostra) g.amostra = String(l[3] || '').substring(0, 120);
      }
      if (enviada && PADROES_PROMESSA.some(p => p.test(String(l[3] || '')))) g.prometeu = true;
      if (parseDataBrasil(l[0]) < parseDataBrasil(g.primeira)) g.primeira = l[0] || '';
      if (parseDataBrasil(l[0]) >= parseDataBrasil(g.ultima)) g.ultima = l[0] || '';
    }
    const mudos = [];
    for (const g of Object.values(porChave)) {
      const info = naPlanilha[g.chave] || {};
      if ((info.qualificacao || '').trim()) continue;         // ja classificado
      if (g.recebidas < minimo && !g.prometeu) continue;      // conversa curta demais
      mudos.push({
        chave: g.chave, canal: canalDaChave(g.chave),
        linha: info.linha || null, naPlanilha: !!info.linha,
        nome: info.nome || '', empresa: info.empresa || '',
        mensagensDoLead: g.recebidas, mensagensDoAgente: g.enviadas,
        primeira: g.primeira, ultima: g.ultima,
        prometeuContato: g.prometeu,
        status: info.status || '(sem status)',
        primeiraFala: g.amostra,
        reprocessar: `/reprocessar?chave=SUA_CHAVE&contato=${encodeURIComponent(g.chave)}`
      });
    }
    mudos.sort((a, b) => (b.prometeuContato - a.prometeuContato)
      || (parseDataBrasil(b.ultima) - parseDataBrasil(a.ultima)));
    res.json({
      modo: 'somente leitura, nada foi alterado',
      criterio: `conversas sem classificação na coluna K, com pelo menos ${minimo} mensagens do lead OU com promessa de contato`,
      total: mudos.length,
      comPromessaDeContato: mudos.filter(m => m.prometeuContato).length,
      leiaAssim: 'Cada item aqui é alguém que conversou e não gerou classificação nem e-mail. ' +
        'Abra a conversa no painel, confira, e use a rota /reprocessar em modo prévia antes de aplicar.',
      leads: mudos
    });
  } catch(e) {
    console.error('Erro na varredura de leads mudos:', e.message);
    res.status(500).json({ erro: e.message });
  }
});
// ══════════════════════════════════════════════════════════════
// ── ROTA: AUDITORIA DE COERÊNCIA DO FUNIL
// ══════════════════════════════════════════════════════════════
// O /saude responde "os canais estao de pe". Isso nao diz nada sobre a
// qualidade do que passou por eles. A Alessandra concluiu a conversa, ficou
// dias invisivel, e durante todo esse tempo o /saude respondia "tudo ok",
// porque nada estava quebrado: o dado e que estava errado.
// Esta rota confere o CONTEUDO. Ela cruza a planilha de leads com o historico
// de conversas e procura contradicoes que so um humano notaria lendo tudo.
// Rota de leitura. Nao escreve, nao envia e-mail, nao altera nada.
// Responde HTTP 500 quando ha achado CRITICO, para monitor externo detectar.
app.get('/auditoria', async (req, res) => {
  if (!exigeChave(req, res)) return;
  const limite = Math.max(1, parseInt(req.query.amostra || '8', 10));
  try {
    const sheets = await getSheetsClient();
    if (!sheets) return res.status(500).json({ erro: 'sheets indisponivel' });
    const [rl, rc] = await Promise.all([
      sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A:O` }),
      sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${SHEET_CONVERSAS}!A:E` })
    ]);
    const rows = (rl.data.values || []);
    // ── historico agrupado por contato
    const conv = {};
    for (const l of (rc.data.values || []).slice(1)) {
      const bruto = l[1] || '';
      if (!bruto || bruto === 'teste-escrita') continue;
      const chave = chaveConversa(bruto);
      if (!chave) continue;
      if (!conv[chave]) conv[chave] = { recebidas: 0, enviadas: 0, prometeu: false, ultima: '' };
      const g = conv[chave];
      const enviada = (l[2] || '').toLowerCase() === 'enviada';
      if (enviada) {
        g.enviadas++;
        if (PADROES_PROMESSA.some(p => p.test(String(l[3] || '')))) g.prometeu = true;
      } else g.recebidas++;
      if (!g.ultima || parseDataBrasil(l[0]) > parseDataBrasil(g.ultima)) g.ultima = l[0] || '';
    }
    // ── leads indexados
    const leads = [];
    const porTelefone = {};
    const chavesComLinha = new Set();
    for (let i = 1; i < rows.length; i++) {
      const r = rows[i] || [];
      const kCanal = chaveConversa(r[COL_ID_CANAL] || '');
      const kTel = chaveNumero(r[3] || '');
      const chave = kCanal || kTel || '';
      if (kCanal) chavesComLinha.add(kCanal);
      if (kTel) chavesComLinha.add(kTel);
      const lead = {
        linha: i + 1, nome: r[1] || '', email: r[2] || '', telefone: r[3] || '',
        empresa: r[4] || '', cnpj: r[7] || '', status: (r[8] || '').trim(),
        origem: (r[9] || '').trim(), qual: (r[10] || '').trim().toUpperCase(),
        motivo: (r[11] || '').trim(), chave,
        c: conv[chave] || { recebidas: 0, enviadas: 0, prometeu: false, ultima: '' }
      };
      leads.push(lead);
      if (kTel && !(lead.status || '').toLowerCase().includes('duplicad')) {
        (porTelefone[kTel] = porTelefone[kTel] || []).push(lead.linha);
      }
    }
    const achados = [];
    const registra = (chave, gravidade, titulo, oQueFazer, itens) => {
      if (!itens.length) return;
      achados.push({
        chave, gravidade, titulo, quantidade: itens.length, oQueFazer,
        amostra: itens.slice(0, limite),
        truncado: itens.length > limite ? itens.length - limite : 0
      });
    };
    const id = l => ({ linha: l.linha, nome: l.nome || '(sem nome)',
      empresa: l.empresa || '', contato: l.telefone || l.chave, qual: l.qual || '(vazia)' });
    // 1. CRITICO — conversou, ouviu promessa, e nao tem classificacao.
    // Foi exatamente aqui que a Alessandra e a Natiara sumiram.
    registra('mudo_com_promessa', 'critico',
      'Ouviu promessa de contato e não tem classificação',
      'Rode /reprocessar em modo prévia para cada um e aplique.',
      leads.filter(l => !l.qual && l.c.prometeu).map(id));
    // 2. CRITICO — conversa longa concluida sem classificacao nenhuma.
    registra('mudo', 'critico',
      'Conversou de verdade e não gerou classificação',
      'Confira no painel e rode /reprocessar. Se for lixo do chat do site, ignore.',
      leads.filter(l => !l.qual && l.c.recebidas >= 4 && !l.c.prometeu).map(id));
    // 3. CRITICO — BOM sem contato nenhum. O comercial nao consegue ligar.
    registra('bom_sem_contato', 'critico',
      'Classificado BOM e sem e-mail nem telefone',
      'Sem canal de contato o comercial não consegue dar seguimento nenhum.',
      leads.filter(l => l.qual === 'BOM' && !l.email.trim() && !l.telefone.trim()).map(id));
    // 4. ATENCAO — NAO_LEAD que ouviu promessa de retorno.
    // O prompt proibe, mas prompt e instrucao. Aqui a gente confere.
    registra('naolead_com_promessa', 'atencao',
      'NAO_LEAD que ouviu promessa de retorno',
      'O agente prometeu contato a quem não é comprador. Se repetir, a regra do prompt não está pegando.',
      leads.filter(l => l.qual === 'NAO_LEAD' && l.c.prometeu).map(id));
    // 5. ATENCAO — classificacao sem motivo. Perde a rastreabilidade.
    registra('sem_motivo', 'atencao',
      'Tem classificação e não tem motivo',
      'Sem o motivo ninguém consegue auditar por que aquele lead foi aprovado ou reprovado.',
      leads.filter(l => l.qual && !l.motivo).map(id));
    // 6. ATENCAO — conversou e nunca ganhou linha na planilha.
    const orfaos = Object.keys(conv)
      .filter(k => !k.startsWith('site-') && !chavesComLinha.has(k) && conv[k].recebidas > 0)
      .map(k => ({ contato: k, canal: canalDaChave(k), mensagensDoLead: conv[k].recebidas,
        ultima: conv[k].ultima }));
    registra('orfao', 'atencao',
      'Conversou e não existe na planilha',
      'Rode /recuperar-orfaos em modo prévia.', orfaos);
    // 7. ATENCAO — mesmo telefone em mais de uma linha viva.
    const dups = Object.entries(porTelefone).filter(([, ls]) => ls.length > 1)
      .map(([tel, ls]) => ({ telefone: tel, linhas: ls }));
    registra('duplicado_telefone', 'atencao',
      'Mesmo telefone em mais de uma linha',
      'Infla a contagem de leads captados. Precisa de rota de dedupe por telefone.', dups);
    // 8. INFO — BOM gravado sem os quatro criterios OK.
    // Legitimo quando foi decisao humana, e o motivo diz isso. Fora disso,
    // significa que o rebaixamento automatico nao rodou.
    registra('bom_incoerente', 'info',
      'BOM com placar abaixo de 4/4',
      'Esperado quando houve decisão humana, e o motivo registra isso. Fora disso, investigue.',
      leads.filter(l => l.qual === 'BOM' && !/decisão humana/i.test(l.motivo)
        && /rebaixad/i.test(l.motivo)).map(id));
    const criticos = achados.filter(a => a.gravidade === 'critico');
    const atencao = achados.filter(a => a.gravidade === 'atencao');
    const resumo = criticos.length ? 'TEM PROBLEMA CRÍTICO'
      : atencao.length ? 'sem crítico, com pontos de atenção'
      : 'tudo coerente';
    const corpo = {
      resumo,
      verificadoEm: agoraBrasil(),
      linhasNaPlanilha: rows.length - 1,
      contatosComConversa: Object.keys(conv).length,
      criticos: criticos.length, pontosDeAtencao: atencao.length,
      leiaAssim: 'Crítico é gente que conversou e ficou sem retorno, ou lead que o comercial ' +
        'não consegue alcançar. Atenção é sujeira de dado, que atrapalha a métrica e não ' +
        'deixa ninguém esperando.',
      achados
    };
    // Mesmo desenho do /saude: erro no HTTP para monitor externo perceber.
    res.status(criticos.length ? 500 : 200).json(corpo);
  } catch(e) {
    console.error('Erro na auditoria:', e.message);
    res.status(500).json({ erro: e.message });
  }
});
// ══════════════════════════════════════════════════════════════
// ── ROTA: SAÚDE DO SISTEMA
// ══════════════════════════════════════════════════════════════
// O modo de falha mais perigoso deste bot nao e um erro na tela, e o silencio.
// Se o saldo da Anthropic acabar, o Redis cair, a permissao da planilha mudar
// ou o token do Instagram vencer, nada quebra visivelmente: o bot simplesmente
// para de responder e ninguem percebe ate alguem reclamar dias depois.
// Esta rota checa tudo de uma vez e diz, em uma palavra, se esta tudo de pe.
app.get('/saude', async (req, res) => {
  if (!exigeChave(req, res)) return;
  const checagens = [];
  const add = (nome, ok, detalhe, critico = true) =>
    checagens.push({ nome, situacao: ok ? 'ok' : (critico ? 'FALHOU' : 'atenção'), detalhe });
  // Redis
  try {
    const p = await redis('PING');
    add('Redis (memória das conversas)', p === 'PONG', p === 'PONG' ? 'respondendo' : 'sem resposta');
  } catch(e) { add('Redis (memória das conversas)', false, e.message); }
  // Planilha, leitura e escrita
  try {
    const sheets = await getSheetsClient();
    const r = await sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A1:O1`
    });
    const cab = (r.data.values && r.data.values[0]) || [];
    add('Planilha, leitura', cab.length > 0, `${cab.length} colunas no cabeçalho`);
    add('Planilha, coluna ID_CANAL', cab[COL_ID_CANAL] === 'ID_CANAL',
      cab[COL_ID_CANAL] === 'ID_CANAL' ? 'presente' : 'FALTA rodar /corrigir-cabecalhos');
  } catch(e) { add('Planilha', false, e.message); }
  // Claude
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 5, messages: [{ role: 'user', content: 'ok' }] })
    });
    const d = await r.json();
    add('Claude (cérebro do agente)', !!d.content, d.content ? 'respondendo' :
      (d.error && d.error.message || 'sem resposta').substring(0, 120));
  } catch(e) { add('Claude (cérebro do agente)', false, e.message); }
  // WhatsApp
  try {
    const r = await fetch(
      `https://graph.facebook.com/${GRAPH_VERSION}/${WA_PHONE_ID}?fields=quality_rating,status`,
      { headers: { 'Authorization': `Bearer ${WA_TOKEN}` } }
    );
    const d = await r.json();
    const conectado = d.status === 'CONNECTED';
    add('WhatsApp, número', conectado, `status ${d.status || '?'}, qualidade ${d.quality_rating || '?'}`);
    add('WhatsApp, qualidade', d.quality_rating === 'GREEN',
      `${d.quality_rating || 'desconhecida'}`, false);
  } catch(e) { add('WhatsApp, número', false, e.message); }
  // Instagram
  if (IG_TOKEN || igTokenCache) {
    const r = await chamarInstagram('/me?fields=id,username');
    add('Instagram, token', r.ok, r.ok ? `conta @${r.data.username}` :
      ((r.data.error && r.data.error.message) || 'rejeitado').substring(0, 140));
    const dias = idadeTokenEmDias();
    add('Instagram, idade do token', dias === null || dias < 55,
      dias === null ? 'ainda não registrada' : `${dias} dia(s), renova sozinho aos 7`, false);
  } else {
    add('Instagram', false, 'não configurado', false);
  }
  // Facebook Messenger
  if (FB_TOKEN) {
    // Testa a caixa de conversas, que depende de pages_messaging, a mesma
    // permissao que o bot usa para responder. Ler o cadastro da Pagina exige
    // outra permissao, sem relacao com o atendimento, e checar aquilo aqui
    // transformava enfeite em alarme de incendio.
    const r = await chamarFacebook('/me/conversations?limit=1');
    add('Messenger, capacidade de conversar', r.ok,
      r.ok ? 'pages_messaging respondendo'
           : ((r.data.error && r.data.error.message) || 'rejeitado').substring(0, 160));
  } else {
    add('Messenger', false, 'não configurado', false);
  }
  const falhas = checagens.filter(c => c.situacao === 'FALHOU');
  const atencoes = checagens.filter(c => c.situacao === 'atenção');
  res.status(falhas.length ? 500 : 200).json({
    resumo: falhas.length ? `${falhas.length} FALHA(S)` : (atencoes.length ? 'ok, com pontos de atenção' : 'tudo ok'),
    verificadoEm: agoraBrasil(),
    falhas: falhas.map(f => f.nome),
    checagens
  });
});
// ══════════════════════════════════════════════════════════════
// ── ROTA: CORRIGIR OS CABEÇALHOS DA PLANILHA (rodar uma vez)
// ══════════════════════════════════════════════════════════════
// Escreve a linha 1 inteira com os nomes corretos. Corrige o typo TELEFONTE,
// limpa o "CIDADE São Paulo" que tinha valor grudado no titulo, nomeia a
// coluna J que o bot ja preenchia sem cabecalho, e cria K a N.
// Mexe SO na linha 1. Nenhum dado de lead e tocado.
app.get('/corrigir-cabecalhos', async (req, res) => {
  try {
    const sheets = await getSheetsClient();
    if (!sheets) return res.status(500).json({ erro: 'sheets indisponivel' });
    const antes = await sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID,
      range: `${SHEET_NAME}!A1:O1`
    });
    await sheets.spreadsheets.values.update({
      spreadsheetId: SPREADSHEET_ID,
      range: `${SHEET_NAME}!A1:O1`,
      valueInputOption: 'RAW',
      requestBody: { values: [CABECALHO_PADRAO] }
    });
    const depois = await sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID,
      range: `${SHEET_NAME}!A1:O1`
    });
    console.log('Cabecalhos corrigidos na planilha de leads');
    res.json({
      status: 'cabecalhos atualizados',
      antes: antes.data.values ? antes.data.values[0] : [],
      depois: depois.data.values ? depois.data.values[0] : []
    });
  } catch(e) {
    res.status(500).json({ erro: e.message, dica: 'Confirme que a conta de servico esta como Editor na planilha.' });
  }
});
// ── ROTA: ENVIO MANUAL DE LEAD
// Descobre a sessao do chat do site em que este telefone foi digitado.
// Janela curta e correspondencia unica: na duvida devolve '' e o chamador cai
// na chave do telefone. Ligar a conversa errada seria pior que nao ligar.
const JANELA_SESSAO_MS = 6 * 60 * 60 * 1000;
async function sessaoDoSitePeloTelefone(telefone) {
  const alvo = String(telefone || '').replace(/\D/g, '');
  if (alvo.length < 10) return '';
  const curto = alvo.slice(-8);
  try {
    const sheets = await getSheetsClient();
    if (!sheets) return '';
    const r = await sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID, range: `${SHEET_CONVERSAS}!A:E`
    });
    const agora = Date.now();
    const achadas = new Set();
    for (const l of (r.data.values || []).slice(1)) {
      const chave = chaveConversa(l[1] || '');
      if (!chave.startsWith('site-')) continue;
      if ((l[2] || '').toLowerCase() !== 'recebida') continue;
      const ts = parseDataBrasil(l[0]);
      if (!ts || (agora - ts) > JANELA_SESSAO_MS) continue;
      if (String(l[3] || '').replace(/\D/g, '').includes(curto)) achadas.add(chave);
    }
    if (achadas.size === 1) {
      const unica = [...achadas][0];
      console.log(`Sessão do site deduzida pelo telefone ${alvo}: ${unica}`);
      return unica;
    }
    if (achadas.size > 1) console.log(`Telefone ${alvo} aparece em ${achadas.size} sessões do site, nenhuma assumida`);
    return '';
  } catch(e) {
    console.error('Erro ao deduzir sessão do site:', e.message);
    return '';
  }
}
// ══════════════════════════════════════════════════════════════
// ── LINHA NA PLANILHA PARA O LEAD DO CHAT DO SITE
// ══════════════════════════════════════════════════════════════
// Ate aqui, o widget do site mandava o lead para POST /lead, que so disparava
// o e-mail. Nenhuma linha era criada na planilha. Resultado: todo lead vindo
// do chat do site existia no e-mail e na aba de conversas, e nao existia no
// painel. A conversa fica gravada sob a chave "site-<sessao>", entao sem essa
// chave na coluna O o painel nunca consegue ligar as mensagens ao lead.
// Caso que revelou: Natalia, Florenar, 13/11/2026, sessao site-mwf5u22pdc35b5.
// Esta funcao fecha o buraco. Devolve '' quando deu certo, ou o texto do aviso
// quando nao deu, para o e-mail avisar em vez de falhar em silencio.
async function garantirLinhaDoLeadDoSite(lead) {
  try {
    // A chave da conversa e a sessao do widget. Sem ela, cai no telefone.
    const sessao = (lead.sessionId || lead.idCanal || '').trim();
    let idCanal = sessao
      ? (sessao.startsWith('site-') ? sessao : `site-${sessao}`)
      : '';
    // O widget do site pode nao mandar a sessao. Sem ela, a linha nasceria com
    // a chave do telefone e o painel nunca acharia a conversa, que esta gravada
    // sob "site-<sessao>". Entao, quando a sessao nao vem, ela e deduzida: a
    // sessao recente do site em que o proprio telefone do lead foi digitado.
    // So aceita quando a correspondencia e UNICA, para nao ligar o lead errado.
    if (!idCanal) idCanal = await sessaoDoSitePeloTelefone(lead.telefone || '');
    if (!idCanal) idCanal = chaveNumero(lead.telefone || '');
    if (!idCanal) return 'Lead sem sessão e sem telefone: não foi possível criar a linha na planilha.';
    const rowIndex = await garantirLinhaDoContato({
      idCanal,
      telefone: lead.telefone || '',
      nome: lead.nome || '',
      origem: 'bot-site'
    });
    if (!rowIndex) {
      console.error(`FALHA AO CRIAR LINHA do lead do site ${idCanal} (${lead.nome || 'sem nome'}, ${lead.empresa || 'sem empresa'})`);
      return 'Não foi possível criar a linha deste lead na planilha. Ele está neste e-mail e na aba de conversas, mas não aparece no painel. Avise o marketing.';
    }
    // Preenche nome, e-mail, empresa e CNPJ sem sobrescrever o que ja existe.
    await completarDadosLead(rowIndex, lead);
    // Telefone: a coluna D e o que o painel usa para casar com o WhatsApp.
    if ((lead.telefone || '').trim()) {
      try {
        const sheets = await getSheetsClient();
        if (sheets) {
          const r = await sheets.spreadsheets.values.get({
            spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!D${rowIndex}`
          });
          const atual = ((r.data.values && r.data.values[0] && r.data.values[0][0]) || '').trim();
          if (!atual) {
            await sheets.spreadsheets.values.update({
              spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!D${rowIndex}`,
              valueInputOption: 'RAW', requestBody: { values: [[lead.telefone]] }
            });
          }
        }
      } catch(e) { console.error('Erro ao gravar telefone do lead do site:', e.message); }
    }
    if (lead.classificacao) {
      await atualizarQualificacao(rowIndex, lead.classificacao, lead.motivo || '');
      await atualizarStatus(rowIndex, 'qualificado pelo agente');
    }
    console.log(`Lead do site registrado na linha ${rowIndex} (${idCanal})`);
    return '';
  } catch(e) {
    console.error('Erro ao garantir linha do lead do site:', e.message);
    return 'Erro ao gravar este lead na planilha. Ele está neste e-mail, mas não aparece no painel. Avise o marketing.';
  }
}
app.post('/lead', async (req, res) => {
  const lead = req.body;
  // NAO_LEAD nunca aciona o comercial, nem por esta rota.
  if (isNaoLead(lead)) {
    console.log('POST /lead com NAO_LEAD, e-mail bloqueado:', lead.nome, lead.empresa);
    return res.json({ success: true, emailEnviado: false, motivo: 'NAO_LEAD, nao aciona o comercial' });
  }
  if (!validarLead(lead)) {
    return res.status(400).json({ error: 'Lead sem dados de contato suficientes' });
  }
  try {
    corrigirClassificacaoSeInconsistente(lead);
    // A linha vem antes do e-mail de proposito: se a planilha falhar, o e-mail
    // sai mesmo assim, mas sai avisando. Lead perdido e pior que linha faltando.
    lead.avisoPlanilha = await garantirLinhaDoLeadDoSite(lead);
    const enviado = (await enviarEmailLead(lead)) === true;
    res.json({ success: true, emailEnviado: enviado, classificacao: lead.classificacao,
      motivo: enviado ? undefined : 'classificação não aciona ninguém pela regra de 28/09' });
  } catch(error) {
    res.status(500).json({ error: 'Erro ao enviar email' });
  }
});
// ── ROTA: TESTAR REDIS (debug)
// ══════════════════════════════════════════════════════════════
// ── ROTA: CONFERIR A CONSULTA DE CNPJ
// ══════════════════════════════════════════════════════════════
// Mostra o que a consulta entendeu e, ao lado, a resposta crua da fonte. Serve
// para conferir os nomes de campo contra a realidade: se amanha a API renomear
// algo, o campo aparece vazio no "normalizado" e presente no "cru", e o ajuste
// fica obvio. Ignora o cache de proposito, para testar a fonte de verdade.
app.get('/cnpj-test', async (req, res) => {
  if (!exigeChave(req, res)) return;
  const cnpj = (req.query.cnpj || '').trim();
  if (!cnpj) return res.status(400).json({ erro: 'informe &cnpj=00000000000000' });
  const r = await consultarCnpj(cnpj, { comCru: true });
  const { cru, ...normalizado } = r;
  res.json({
    digitoVerificador: r.digitoOk ? 'fecha' : 'NÃO FECHA, número inconsistente',
    normalizado,
    camposVaziosNoNormalizado: Object.entries(normalizado)
      .filter(([k, v]) => v === '' || (v && typeof v === 'object' && !Array.isArray(v) && !v.codigo && !v.descricao))
      .map(([k]) => k),
    respostaCrua: cru || null
  });
});
// ── DIAGNOSTICO DO CRM
// GET /crm-fila        mostra o que esta pendente e o que o CRM recusou de vez
// GET /crm-fila?drenar=1  forca uma rodada de reenvio agora, sem esperar 30min
app.get('/crm-fila', async (req, res) => {
  try {
    if (req.query.drenar === '1') await drenarFilaCRM();
    const pendentes = (await redis('LRANGE', CRM_FILA, 0, 49)) || [];
    const mortos = (await redis('LRANGE', CRM_MORTOS, 0, 49)) || [];
    const resumo = v => v.map(x => { try { const o = JSON.parse(x); return { nome: o.corpo && o.corpo.name, contato: (o.corpo && (o.corpo.phone || o.corpo.email)) || '-', tentativas: o.tentativas || 0, motivo: o.erroFinal || o.motivo, em: o.em }; } catch (e) { return { ilegivel: true }; } });
    res.json({
      ativo: MINDSTRACT_ATIVO,
      chaveConfigurada: !!MINDSTRACT_API_KEY,
      url: MINDSTRACT_API_URL,
      pendentes: { total: await redis('LLEN', CRM_FILA), amostra: resumo(pendentes) },
      recusados: { total: await redis('LLEN', CRM_MORTOS), amostra: resumo(mortos) }
    });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});
// Confere se a chave e os escopos funcionam, sem criar nada.
app.get('/crm-test', async (req, res) => {
  if (!MINDSTRACT_API_KEY) return res.status(400).json({ erro: 'MINDSTRACT_API_KEY não configurada' });
  try {
    const r = await fetch(`${MINDSTRACT_API_URL}/clients?limit=1`, { headers: { 'X-API-Key': MINDSTRACT_API_KEY } });
    const texto = await r.text();
    res.status(r.ok ? 200 : 502).json({ status: r.status, ok: r.ok, resposta: texto.substring(0, 500) });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});
app.get('/redis-test', async (req, res) => {
  try {
    const testKey = 'ginger_test_' + Date.now();
    await redis('SET', testKey, 'ok', 'EX', 10);
    const result = await redis('GET', testKey);
    await redis('DEL', testKey);
    res.json({ status: 'Redis funcionando', resultado: result });
  } catch(e) {
    res.status(500).json({ status: 'Redis com erro', erro: e.message });
  }
});
// ── ROTA: TESTAR CLAUDE (debug)
app.get('/claude-test', async (req, res) => {
  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'Diga apenas: ok' }]
      })
    });
    const data = await response.json();
    console.log('CLAUDE TEST resposta:', JSON.stringify(data).substring(0, 800));
    res.json({ status: response.status, data });
  } catch(e) {
    console.error('CLAUDE TEST erro:', e.message);
    res.status(500).json({ erro: e.message });
  }
});
// ── ROTA: TESTAR ACESSO À PLANILHA (debug)
app.get('/sheet-test', async (req, res) => {
  try {
    const sheets = await getSheetsClient();
    if (!sheets) return res.status(500).json({ status: 'sem cliente sheets' });
    const r = await sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID,
      range: `${SHEET_NAME}!A1:O1`
    });
    res.json({ status: 'planilha acessível', cabecalho: r.data.values ? r.data.values[0] : [] });
  } catch(e) {
    res.status(500).json({ status: 'ERRO ao acessar planilha', erro: e.message, dica: 'Confirme que a conta de serviço (client_email) está compartilhada como Editor nesta planilha.' });
  }
});
// ── ROTA: TESTAR ESCRITA NA PLANILHA (debug)
// Le, cria a aba de conversas e grava uma linha de teste. Devolve o erro exato
// se falhar. E o unico teste que prova que a conta de servico tem permissao
// de EDITOR, e nao so de leitor.
app.get('/sheet-write-test', async (req, res) => {
  const resultado = { leitura: null, contaDeServico: null, abas: null, criarAba: null, escrita: null };
  try {
    try {
      const creds = JSON.parse(process.env.GOOGLE_CREDENTIALS);
      resultado.contaDeServico = creds.client_email;
    } catch(e) {
      resultado.contaDeServico = 'ERRO ao ler GOOGLE_CREDENTIALS: ' + e.message;
    }
    const sheets = await getSheetsClient();
    if (!sheets) {
      resultado.leitura = 'ERRO: cliente do Sheets nao inicializou';
      return res.status(500).json(resultado);
    }
    try {
      const r = await sheets.spreadsheets.values.get({
        spreadsheetId: SPREADSHEET_ID,
        range: `${SHEET_NAME}!A1:O1`
      });
      resultado.leitura = 'ok';
      resultado.cabecalho = r.data.values ? r.data.values[0] : [];
    } catch(e) {
      resultado.leitura = 'ERRO: ' + e.message;
    }
    try {
      const meta = await sheets.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID });
      resultado.abas = (meta.data.sheets || []).map(sh => sh.properties.title);
    } catch(e) {
      resultado.abas = 'ERRO: ' + e.message;
    }
    abaConversasOk = false;
    try {
      const ok = await garantirAbaConversas(sheets);
      resultado.criarAba = ok ? 'ok' : 'falhou, ver log';
    } catch(e) {
      resultado.criarAba = 'ERRO: ' + e.message;
    }
    try {
      await sheets.spreadsheets.values.append({
        spreadsheetId: SPREADSHEET_ID,
        range: `${SHEET_CONVERSAS}!A:E`,
        valueInputOption: 'RAW',
        insertDataOption: 'INSERT_ROWS',
        requestBody: {
          values: [[agoraBrasil(), 'teste-escrita', 'sistema', 'Linha de teste. Pode apagar.', 'debug']]
        }
      });
      resultado.escrita = 'ok';
    } catch(e) {
      resultado.escrita = 'ERRO: ' + e.message;
    }
    res.json(resultado);
  } catch(e) {
    res.status(500).json({ ...resultado, erroGeral: e.message });
  }
});
// ── ROTA: TESTAR CREDENCIAIS DA CLOUD API (debug)
// Confirma que token e Phone Number ID estão corretos, sem enviar mensagem.
app.get('/cloud-test', async (req, res) => {
  try {
    const r = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${WA_PHONE_ID}?fields=display_phone_number,verified_name,quality_rating`, {
      headers: { 'Authorization': `Bearer ${WA_TOKEN}` }
    });
    const data = await r.json();
    res.json({ status: r.status, data });
  } catch(e) {
    res.status(500).json({ erro: e.message });
  }
});
// ── ROTA: TESTE DE ABORDAGEM MANUAL (debug)
// Exemplo: /cloud-template-test?numero=5519982920025&nome=Pedro&empresa=Ginger
app.get('/cloud-template-test', async (req, res) => {
  const { numero, nome, empresa } = req.query;
  if (!numero || !nome) {
    return res.status(400).json({ erro: 'informe numero e nome na query' });
  }
  const r = await enviarTemplateAbordagem(numero, nome, empresa || 'sua empresa');
  res.json(r);
});
// ── ROTA: STATUS DO NÚMERO NA CLOUD API (debug)
// O campo "status" precisa estar CONNECTED. Se vier PENDING, MIGRATED ou
// qualquer outra coisa, o numero nao esta ativado e a Meta nao roteia as
// mensagens recebidas para o webhook.
app.get('/phone-status', async (req, res) => {
  try {
    const campos = 'display_phone_number,verified_name,quality_rating,status,code_verification_status,platform_type,throughput';
    const r = await fetch(
      `https://graph.facebook.com/${GRAPH_VERSION}/${WA_PHONE_ID}?fields=${campos}`,
      { headers: { 'Authorization': `Bearer ${WA_TOKEN}` } }
    );
    const data = await r.json();
    res.json({ status: r.status, data });
  } catch(e) {
    res.status(500).json({ erro: e.message });
  }
});
// ── ROTA: ATIVAR O NÚMERO NA CLOUD API (rodar uma vez)
// Define o PIN de verificacao em duas etapas e ativa o numero na infraestrutura
// da Cloud API. Sem isso o numero fica verificado mas nao conectado.
// Retorno esperado: {"success":true}
app.get('/phone-register', async (req, res) => {
  try {
    const pin = req.query.pin || '193056';
    const r = await fetch(
      `https://graph.facebook.com/${GRAPH_VERSION}/${WA_PHONE_ID}/register`,
      {
        method: 'POST',
        headers: headersWa(),
        body: JSON.stringify({ messaging_product: 'whatsapp', pin })
      }
    );
    const data = await r.json();
    console.log('Resultado do phone-register:', JSON.stringify(data));
    res.json({ status: r.status, pinUsado: pin, data });
  } catch(e) {
    res.status(500).json({ erro: e.message });
  }
});
// ── ROTA: VER O VÍNCULO ENTRE A CONTA WHATSAPP E O APP (debug)
// Se "data" voltar vazio, a conta não está inscrita em nenhum app e a Meta
// não tem para onde entregar as mensagens recebidas.
app.get('/webhook-status', async (req, res) => {
  try {
    const r = await fetch(
      `https://graph.facebook.com/${GRAPH_VERSION}/${WABA_ID}/subscribed_apps`,
      { headers: { 'Authorization': `Bearer ${WA_TOKEN}` } }
    );
    const data = await r.json();
    res.json({ status: r.status, wabaId: WABA_ID, data });
  } catch(e) {
    res.status(500).json({ erro: e.message });
  }
});
// ── ROTA: CRIAR O VÍNCULO (rodar uma vez)
// Inscreve o app nesta WhatsApp Business Account. Retorno esperado:
// {"success":true}. Depois disso as mensagens começam a chegar no webhook.
app.get('/webhook-subscribe', async (req, res) => {
  try {
    const r = await fetch(
      `https://graph.facebook.com/${GRAPH_VERSION}/${WABA_ID}/subscribed_apps`,
      { method: 'POST', headers: { 'Authorization': `Bearer ${WA_TOKEN}` } }
    );
    const data = await r.json();
    console.log('Resultado do webhook-subscribe:', JSON.stringify(data));
    res.json({ status: r.status, wabaId: WABA_ID, data });
  } catch(e) {
    res.status(500).json({ erro: e.message });
  }
});
// ── PARA QUEM VAI O E-MAIL DE CADA LEAD
// Ate 12/08 saia o mesmo e-mail para todo mundo em qualquer classificacao que
// nao fosse NAO_LEAD. Juliana e Jennifer recebiam POTENCIAL_FUTURO e RUIM junto
// com BOM, o que gasta a atencao delas no que nao vira projeto e, do lado do
// Pedro, dava a impressao de que o mes tinha mais BOM do que tinha.
// Agora BOM aciona o comercial e o resto vai para triagem, so para o Pedro.
// EXCECAO QUE NAO PODE SER PERDIDA: quando o rebaixamento automatico pega um
// lead que JA ouviu do agente que uma especialista ligaria, o e-mail volta a ir
// para todos, porque e justamente o caso em que alguem precisa dar retorno.
// Sem esta excecao, a separacao esconderia exatamente quem esta esperando.
const EMAIL_TRIAGEM = process.env.EMAIL_TRIAGEM || 'pedro.bolanho@ginger.ind.br';
// ── QUEM RECEBE O BRIEFING DE MATERIA-PRIMA
// Quimico aromatico e oleo essencial tem dono proprio dentro da Ginger, que nao
// e quem cuida de projeto de fragrancia. Mandar para o comercial de fragrancia
// faria o pedido atravessar mais uma mesa antes de chegar em quem resolve.
const EMAIL_MATERIA_PRIMA = process.env.EMAIL_MATERIA_PRIMA || 'dario.borsato@ginger.ind.br';
// ══════════════════════════════════════════════════════════════
// ── QUEM MERECE UM E-MAIL
// ══════════════════════════════════════════════════════════════
// Mudanca pedida pelo Pedro em 28/09. Antes TODA conversa concluida virava
// e-mail: BOM ia para o comercial e POTENCIAL_FUTURO, RUIM e incompleto iam
// para a triagem. O volume de POTENCIAL_FUTURO passou a ser ruido, e ruido na
// caixa de entrada faz o e-mail que importa ser lido com menos atencao.
//
// Agora so quatro situacoes acionam alguem por e-mail:
//   BOM              lead qualificado, vai para o comercial
//   POS_VENDA        cliente pagante precisando de algo, tem dono na empresa
//   RETORNO PENDENTE pessoa cobrando um retorno que a Ginger prometeu
//   DUVIDA_TECNICA   somente quando o agente NAO resolveu a duvida
//
// O resto (POTENCIAL_FUTURO, RUIM, dados incompletos) continua sendo GRAVADO
// na planilha e continua aparecendo no painel. O que deixa de existir e o
// e-mail. Nada some da metrica, so para de tocar a campainha.
//
// ⚠️ UM CASO FICOU DE FORA E VOCE PRECISA SABER DISSO ⚠️
// Existe o lead que o agente concluiu como BOM, a quem ele JA DISSE que uma
// especialista entraria em contato, e que so depois o backend rebaixou para
// POTENCIAL_FUTURO. A promessa foi feita a pessoa e nao da para desfazer. Com
// a regra nova, ninguem fica sabendo dessa promessa. Se voce quiser que esse
// caso especifico volte a avisar, troque false por true na linha abaixo.
// Mantida so como registro historico. Desde 27/11/2026 a promessa sempre avisa.
const EMAIL_PROMESSA_PENDENTE = true;
function deveEnviarEmail(lead) {
  if (isNaoLead(lead)) return false;
  if (ehRetornoPendente(lead)) return true;
  if (lead.cobrandoRetorno) return true;
  const classe = classificacaoNormalizada(lead) || 'BOM';
  if (classe === 'POS_VENDA') return true;
  if (classe === 'DUVIDA_TECNICA') {
    // Duvida que o agente respondeu com o FAQ nao precisa de humano. So sobe
    // o que ele nao conseguiu resolver.
    return String(lead.duvida_resolvida || '').trim().toLowerCase() !== 'sim';
  }
  if (classe === 'BOM') return true;
  // 27/11/2026: a promessa volta a avisar. A flag ficou desligada e produziu
  // 145 pessoas esperando um telefonema que ninguem sabia que devia dar.
  // Promessa feita ao lead e divida da Ginger, e divida precisa aparecer na
  // caixa de alguem.
  if (lead.promessaDeEspecialistaPendente) return true;
  return false;
}
function destinoDoEmail(lead, placar, espera) {
  const comercial = (process.env.EMAIL_COMERCIAL || '').split(',').map(e => e.trim()).filter(Boolean);
  const triagem = EMAIL_TRIAGEM.split(',').map(e => e.trim()).filter(Boolean);
  const classe = classificacaoNormalizada(lead) || 'BOM';
  const empresa = lead.empresa || 'Sem empresa';
  const corpo = `${classe} (${placar.ok}/4): ${empresa} — Agente Ginger`;
  // Retorno pendente não leva placar no assunto. O placar é a régua da
  // qualificação, e aqui a régua não foi reaplicada de propósito. O que a
  // Juliana precisa ver de relance é o relógio.
  if (ehRetornoPendente(lead)) {
    const quem = [lead.nome, lead.empresa].filter(Boolean).join(' / ') || 'contato sem nome';
    return { para: comercial.length ? comercial : triagem, rotulo: 'comercial (retorno pendente)',
      assunto: `⚠️ RETORNO PENDENTE ${fraseDaEspera(espera)} — ${quem}` };
  }
  // Pos-venda vai para os mesmos e-mails do lead, decisao do Pedro em 19/08.
  // O caso que criou esta classificacao: o Renan, da Valenzza, cliente que ja
  // compra, pediu dois certificados de analise, foi despachado para o
  // contato@ em vinte segundos e ouviu "boa sorte". Cliente pagante nao e
  // NAO_LEAD e nao pode virar silencio.
  if (classe === 'POS_VENDA') {
    return { para: comercial.length ? comercial : triagem, rotulo: 'comercial (pós-venda)',
      assunto: `[PÓS-VENDA] ${empresa} — Agente Ginger` };
  }
  // Duvida tecnica que o agente nao resolveu. Vai para o mesmo destino do
  // pos-venda porque o caminho dentro da Ginger e o mesmo: quem atende o
  // cliente e quem aciona o time tecnico.
  if (classe === 'DUVIDA_TECNICA') {
    const tema = lead.duvida_tecnica_tema ? ` (${lead.duvida_tecnica_tema})` : '';
    return { para: comercial.length ? comercial : triagem, rotulo: 'comercial (dúvida técnica)',
      assunto: `[DÚVIDA TÉCNICA] ${empresa}${tema} — Agente Ginger` };
  }
  // 03/12/2026: o assunto trazia a classificacao e o placar, e o comercial lia
  // "POTENCIAL_FUTURO (2/4)" e concluia que estava recebendo lead ruim. Nao e
  // sobre a classificacao: e uma promessa que a Ginger fez e precisa cumprir.
  // O assunto agora diz isso e so isso. O corpo do e-mail ja explica o resto.
  if (lead.promessaDeEspecialistaPendente) {
    const quemPromessa = [lead.nome, lead.empresa].filter(Boolean).join(' / ') || 'contato sem nome';
    return { para: comercial.length ? comercial : triagem, rotulo: 'comercial (promessa em aberto)',
      assunto: `⚠️ PROMESSA EM ABERTO: ${quemPromessa}` };
  }
  // Materia-prima vai para o dono da linha, nao para o comercial de fragrancia.
  if (classe === 'BOM' && ehMateriaPrima(lead)) {
    // Dono da linha mais a triagem em copia, pedido do Pedro em 30/09. O Set
    // evita mandar duas vezes para a mesma pessoa se um dia os dois enderecos
    // coincidirem, o que o Resend rejeitaria.
    const dono = EMAIL_MATERIA_PRIMA.split(',').map(e => e.trim()).filter(Boolean);
    const destino = [...new Set([...dono, ...triagem])];
    return { para: destino.length ? destino : triagem, rotulo: 'matéria-prima (com cópia para a triagem)',
      assunto: `[MATÉRIA-PRIMA] Lead ${empresa} — Agente Ginger` };
  }
  if (classe === 'BOM') {
    return { para: comercial.length ? comercial : triagem, rotulo: 'comercial',
      assunto: lead.volumeAConfirmar ? `[VOLUME A CONFIRMAR] Lead ${corpo}` : `Lead ${corpo}` };
  }
  // Dado faltando nao pode virar silencio nem virar ruido na caixa do
  // comercial. Vai para a triagem com rotulo proprio, para o Pedro decidir
  // se encaminha. O importante e que existe um e-mail e existe um humano.
  if (Array.isArray(lead.dadosIncompletos) && lead.dadosIncompletos.length) {
    return { para: triagem, rotulo: 'triagem (dados incompletos)',
      assunto: `[INCOMPLETO] Lead ${corpo}` };
  }
  const prefixo = classe === 'POTENCIAL_FUTURO' ? '[POTENCIAL]' : '[RUIM]';
  return { para: triagem, rotulo: 'triagem', assunto: `${prefixo} Lead ${corpo}` };
}
// ── FUNÇÃO: ENVIAR EMAIL DE LEAD via Resend
async function enviarEmailLead(lead, numero = null) {
  // Segunda trava para NAO_LEAD. A primeira esta no webhook, esta aqui garante
  // que nenhum caminho novo de codigo acione o comercial por engano.
  if (isNaoLead(lead)) {
    console.log('EMAIL BLOQUEADO: NAO_LEAD nao aciona o comercial:', lead.nome, lead.empresa);
    return;
  }
  // Filtro unico de quem aciona alguem. Fica no topo de proposito: abaixo desta
  // linha o codigo consulta a Receita e monta um HTML grande, e nao faz sentido
  // pagar esse trabalho por um e-mail que nao vai sair.
  if (!deveEnviarEmail(lead)) {
    console.log(`EMAIL NAO ENVIADO (regra de 28/09): classificacao ${classificacaoNormalizada(lead) || '(vazia)'} nao aciona ninguem.`,
      lead.nome || '(sem nome)', lead.empresa || '(sem empresa)', '— registrado na planilha normalmente.');
    return;
  }
  // Antes, lead com campo faltando era bloqueado aqui e ninguem ficava sabendo.
  // Foi assim que a Alessandra ficou quatro dias esperando um telefonema que
  // nenhum humano sabia que devia dar. O e-mail passa a sair sempre, e o que
  // falta aparece em destaque no topo do cartao.
  const retornoPendente = ehRetornoPendente(lead);
  const espera = retornoPendente
    ? await esperaDoContato(lead.chaveCanal || (numero ? chaveConversa(numero) : ''))
    : null;
  const placar = placarCriterios(lead);
  // Vermelho e "reprovou". Ambar e "ninguem apurou". Pintar as duas de vermelho
  // fazia a Juliana ler descarte onde havia so pergunta em aberto.
  const cor = v => v === 'OK' ? '#1B7F4B'
    : (v === 'FALHOU' || v === 'ABAIXO' ? '#C0392B'
    : (v === 'NAO_ESTIMOU' ? '#B7791F' : '#888888'));
  const rotuloEstado = v => v === 'ABAIXO' ? 'ABAIXO DO MÍNIMO'
    : (v === 'NAO_ESTIMOU' ? 'NÃO ESTIMADO' : v);
  const linhaCriterio = (rotulo, chave, extra) => `
      <tr>
        <td><b>${rotulo}</b></td>
        <td style="color:${cor(placar.detalhe[chave])}"><b>${rotuloEstado(placar.detalhe[chave])}</b>${extra ? ` <span style="color:#555">(${extra})</span>` : ''}</td>
      </tr>`;
  const avisoVolume = lead.volumeAConfirmar ? `
    <div style="border-left:4px solid #B7791F;background:#FEF6E7;padding:12px 14px;margin:0 0 14px">
      <b style="color:#B7791F">VOLUME AINDA NÃO APURADO. CONFIRME NA LIGAÇÃO.</b><br>
      Este lead passou em CNPJ, projeto e segmento. O volume ficou em aberto porque
      o agente não conseguiu uma estimativa, e ele NÃO foi rebaixado por isso.
      Pode ser um cliente grande que só não sabe traduzir a necessidade em quilos.
      A conversa sobre quantidade é com você.
      <br><br>Se o agente chegou a mencionar as revendas parceiras na conversa, foi
      por causa desse mesmo critério. Vale confirmar o volume antes de tratar como
      caso de revenda.
    </div>` : '';
  const avisoPromessa = lead.promessaDeEspecialistaPendente ? `
    <div style="border-left:4px solid #C0392B;background:#FDECEA;padding:12px 14px;margin:0 0 14px">
      <b style="color:#C0392B">ATENÇÃO, ESTA PESSOA ESTÁ ESPERANDO UM CONTATO.</b><br>
      O agente concluiu a conversa como BOM e já disse a ela que uma especialista
      Ginger entraria em contato em breve. Só depois disso a apuração dos critérios
      rebaixou a classificação para POTENCIAL_FUTURO. A promessa foi feita e não dá
      para desfazer, então alguém precisa dar um retorno, mesmo que seja para
      direcionar às revendas.
    </div>` : '';
  const avisoCobranca = retornoPendente ? `
    <div style="border-left:5px solid #C0392B;background:#FDECEA;padding:16px 18px;margin:0 0 16px">
      <b style="color:#C0392B;font-size:17px">ESTA PESSOA ESTÁ ESPERANDO ${fraseDaEspera(espera)}.</b>
      <br><br>
      Ela já conversou com a Ginger, ouviu que alguém entraria em contato, e voltou
      porque isso não aconteceu. Não é um lead novo para qualificar, é uma promessa
      em aberto.
      ${espera ? `<br><br><b>Primeiro contato dela em ${espera.desde}.</b>` : ''}
      ${espera && espera.trecho ? `<br><br><span style="color:#555">O que foi dito a ela:</span><br>
        <i>"${escaparHtml(espera.trecho)}"</i>` : ''}
      <br><br>Responda pelo canal em que ela escreveu, não por e-mail. E não peça o
      briefing de novo: está tudo na conversa.
    </div>` : '';
  const falta = Array.isArray(lead.dadosIncompletos) ? lead.dadosIncompletos : [];
  const rotuloFalta = { nome: 'o nome da pessoa', empresa: 'o nome da empresa', contato: 'e-mail e telefone' };
  const avisoIncompleto = falta.length ? `
    <div style="border-left:4px solid #C0392B;background:#FDECEA;padding:12px 14px;margin:0 0 14px">
      <b style="color:#C0392B">CONVERSA CONCLUÍDA COM DADO FALTANDO.</b><br>
      O agente chegou ao fim da conversa sem obter ${falta.map(f => rotuloFalta[f] || f).join(' e ')}.
      Essa pessoa conversou até o fim e pode estar esperando um retorno.
      ${falta.includes('contato')
        ? 'ATENÇÃO: não há e-mail nem telefone, então só dá para alcançá-la pelo próprio canal da conversa.'
        : 'Vale um contato mesmo com o cadastro incompleto.'}
    </div>` : '';
  // O cartao mostrava a chave canonica do canal, que e o numero SEM o nono
  // digito. Ninguem completa chamada com aquilo. Agora sai discavel e com link.
  const doCanal = numeroDiscavel(numero);
  const linhaCanal = numero
    ? `<p><b>Número WhatsApp:</b> ${doCanal
        ? `${doCanal.formatado} — <a href="${doCanal.wa}">abrir conversa</a>`
        : numero}</p>`
    : '';
  // ── CADASTRO NA RECEITA
  // A consulta acontece AQUI, e nao na hora de tratar o bloco, para nao somar
  // tempo de rede ao tempo de resposta ao lead. A essa altura a mensagem dele
  // ja foi respondida e o unico que espera e o e-mail.
  const receita = lead.cnpj ? await consultarCnpj(lead.cnpj) : null;
  const linhaReceita = (rotulo, valor) => valor
    ? `<tr><td><b>${rotulo}</b></td><td>${valor}</td></tr>` : '';
  const blocoReceita = !receita ? '' : (receita.ok ? `
      <tr style="background:#F2EAF7"><td colspan="2"><b>CADASTRO NA RECEITA</b>
        <span style="font-weight:normal;color:#555">— consulta automática, ${receita.fonte}${receita.cache ? ', em cache' : ''}</span></td></tr>
      ${linhaReceita('Razão social', receita.razaoSocial)}
      ${linhaReceita('Nome fantasia', receita.nomeFantasia)}
      <tr><td><b>CNAE principal</b></td><td style="background:#FEF6E7"><b>${receita.cnaePrincipal.codigo || '-'}</b> ${receita.cnaePrincipal.descricao || ''}</td></tr>
      ${receita.cnaesSecundarios.length ? `<tr><td><b>CNAEs secundários</b></td><td>${
        receita.cnaesSecundarios.map(c => `${c.codigo} ${c.descricao}`).join('<br>')}</td></tr>` : ''}
      ${linhaReceita('Situação cadastral', `${receita.situacao}${/ativa/i.test(receita.situacao) ? '' : ' ⚠️'}`)}
      ${linhaReceita('Porte', receita.porte)}
      ${linhaReceita('Natureza jurídica', receita.naturezaJuridica)}
      ${linhaReceita('Início de atividade', receita.abertura)}
      ${linhaReceita('Município', [receita.municipio, receita.uf].filter(Boolean).join(' / '))}` : `
      <tr style="background:#F2EAF7"><td colspan="2"><b>CADASTRO NA RECEITA</b></td></tr>
      <tr><td><b>Consulta</b></td><td style="color:${receita.digitoOk ? '#B7791F' : '#C0392B'}">
        ${receita.digitoOk
          ? `não foi possível consultar agora (${receita.erro}). Vale conferir na mão.`
          : `<b>CNPJ inconsistente:</b> ${receita.erro}. Confirme o número com o contato antes de ligar.`}
      </td></tr>`);
  const doLead = numeroDiscavel(limparTelefone(lead.telefone));
  const celulaTelefone = lead.telefone
    ? (doLead ? `${lead.telefone} — <a href="${doLead.wa}">WhatsApp</a>` : lead.telefone)
    : '-';
  const html = `
    <h2 style="color:#47166B">${retornoPendente
      ? 'Retorno pendente — Ginger Agente'
      : `Novo Lead ${lead.classificacao || 'sem classificação'} — Ginger Agente`}</h2>
    ${avisoCobranca}
    ${avisoIncompleto}
    ${avisoPromessa}
    ${avisoVolume}
    ${retornoPendente ? '' : `<p style="font-size:16px"><b>Apuração dos critérios: ${placar.ok} de 4</b></p>`}
    ${linhaCanal}
    <table border="1" cellpadding="8" cellspacing="0" style="border-collapse:collapse;width:100%">
      ${retornoPendente ? '' : `
      <tr style="background:#F2EAF7"><td colspan="2"><b>APURAÇÃO</b></td></tr>
      ${linhaCriterio('CNPJ confirmado', 'criterio_cnpj', lead.cnpj)}
      ${linhaCriterio('Interesse em abrir projeto', 'criterio_projeto', '')}
      ${linhaCriterio('Volume mínimo', 'criterio_volume', lead.volume_mensal)}
      ${linhaCriterio('Segmento atendido', 'criterio_segmento', lead.segmento)}`}
      <tr><td><b>Classificação</b></td><td><b>${lead.classificacao || '-'}</b></td></tr>
      <tr><td><b>Motivo</b></td><td>${lead.motivo_classificacao || '-'}</td></tr>
      <tr style="background:#F2EAF7"><td colspan="2"><b>DADOS DO CONTATO</b></td></tr>
      <tr><td><b>Nome</b></td><td>${lead.nome || '-'}</td></tr>
      <tr><td><b>Cargo</b></td><td>${lead.cargo || '-'}</td></tr>
      <tr><td><b>Empresa</b></td><td>${lead.empresa || '-'}</td></tr>
      <tr><td><b>CNPJ</b></td><td>${lead.cnpj ? formatarCnpj(lead.cnpj) : '-'}</td></tr>
      <tr><td><b>Email</b></td><td>${lead.email || '-'}</td></tr>
      <tr><td><b>Telefone</b></td><td>${celulaTelefone}</td></tr>
      <tr><td><b>Funcionários</b></td><td>${lead.funcionarios || '-'}</td></tr>
      <tr><td><b>Segmento</b></td><td>${lead.segmento || '-'}</td></tr>
      <tr><td><b>Fornecedor Atual</b></td><td>${lead.fornecedor_atual || '-'}</td></tr>
      <tr><td><b>Volume Mensal</b></td><td>${lead.volume_mensal || '-'}</td></tr>
      <tr><td><b>Projeto</b></td><td>${lead.projeto || '-'}</td></tr>
      ${blocoReceita}
    </table>
    ${receita && receita.ok ? `<p style="color:#555;font-size:12px">O CNAE acima é informação de apoio para a especialista. O agente não usa ramo de atividade para classificar o lead e não comenta isso com o contato.</p>` : ''}
    ${lead.avisoPlanilha ? `<p style="background:#FDE8E4;border-left:4px solid #F15A29;padding:10px 14px;color:#7A2E12;font-size:13px"><b>Atenção:</b> ${lead.avisoPlanilha}</p>` : ''}
    <p style="color:#47166B;font-size:13px"><b>Ao abrir o projeto no Otimizah, anote o número do projeto na coluna PROJETO da planilha LEADS GINGER.</b> É o que permite medir o retorno dos leads da internet.</p>
    <p style="color:#888;font-size:12px">Gerado automaticamente pelo Agente Ginger</p>
  `;
  const destino = destinoDoEmail(lead, placar, espera);
  console.log(`E-mail de lead: ${lead.classificacao} → ${destino.rotulo} (${destino.para.join(', ')})`);
  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: 'Ginger Agente <lead@ginger.ind.br>',
        to: destino.para,
        subject: destino.assunto,
        html
      })
    });
    const data = await response.json();
    if (!response.ok) {
      console.error('Erro Resend:', data);
      throw new Error(data.message || 'Erro ao enviar');
    }
    console.log('Email enviado com sucesso via Resend:', data.id);
    return true;
  } catch(error) {
    console.error('Erro detalhado ao enviar email:', error.message);
    throw error;
  }
}
// ── AUTO-PING: mantém servidor acordado (a cada 14 minutos)
setInterval(() => {
  fetch('https://ginger-backend-8ftm.onrender.com/')
    .then(() => console.log('Auto-ping: servidor mantido acordado'))
    .catch(() => console.log('Auto-ping: falhou'));
}, 14 * 60 * 1000);
// ── VERIFICAÇÃO AUTOMÁTICA DA PLANILHA
setInterval(() => {
  verificarNovosLeads();
}, INTERVALO_VERIFICACAO_MS);
// ── REENVIO DOS LEADS QUE O CRM NÃO ACEITOU NA PRIMEIRA
setInterval(() => {
  drenarFilaCRM().catch(e => console.error('Fila do CRM falhou:', e.message));
}, CRM_INTERVALO_FILA_MS);
// ── RENOVAÇÃO AUTOMÁTICA DO TOKEN DO INSTAGRAM (uma vez por dia)
setInterval(() => {
  rotinaTokenInstagram().catch(e => console.error('Rotina do token do Instagram falhou:', e.message));
}, 24 * 60 * 60 * 1000);
// ── INICIAR SERVIDOR
const PORT = process.env.PORT || 3000;
app.listen(PORT, async () => {
  console.log(`Servidor Ginger rodando na porta ${PORT}`);
  console.log('Canal: WhatsApp Cloud API (Meta)');
  console.log('Versao: sessao 27, aviso de retorno so quando o lead volta a escrever');
  console.log('Phone Number ID:', WA_PHONE_ID || 'NÃO CONFIGURADO');
  console.log('Template de abordagem:', TEMPLATE_ABORDAGEM, TEMPLATE_IDIOMA);
  console.log('Planilha:', SPREADSHEET_ID);
  console.log('Redis Upstash: ' + (REDIS_URL ? 'CONFIGURADO' : 'NÃO CONFIGURADO'));
  console.log(`Delay de resposta: ${RESPOSTA_DELAY_MIN_MS / 1000}s a ${RESPOSTA_DELAY_MAX_MS / 1000}s`);
  console.log('Teste credenciais Meta: GET /cloud-test');
  console.log('Teste planilha (leitura): GET /sheet-test');
  console.log('Teste planilha (escrita): GET /sheet-write-test');
  console.log('Teste Redis: GET /redis-test');
  console.log('Teste Claude: GET /claude-test');
  console.log('Status do numero: GET /phone-status');
  console.log('Previa do backlog: GET /backlog-previa?dias=45');
  console.log('Corrigir cabecalhos da planilha: GET /corrigir-cabecalhos');
  console.log('Retornos pendentes: GET /retornos-pendentes?chave=...');
  console.log('Inbox de auditoria: GET /inbox?chave=... ' + (process.env.INBOX_KEY ? '(INBOX_KEY configurada)' : '(FALTA criar INBOX_KEY no Render)'));
  console.log('Painel analitico: GET /painel?chave=...&mes=8&ano=2026');
  console.log('Instagram: webhook em /instagram · teste em GET /instagram-test?chave=... ' +
    (IG_TOKEN && IG_USER_ID ? '(configurado, host ' + IG_BASE + ')' : '(FALTAM INSTAGRAM_TOKEN e INSTAGRAM_USER_ID)'));
  console.log('Messenger: webhook em /facebook · teste em GET /facebook-test?chave=... ' +
    (FB_TOKEN && FB_PAGE_ID ? '(configurado, host ' + FB_BASE + ')' : '(FALTAM FACEBOOK_PAGE_TOKEN e FACEBOOK_PAGE_ID)'));
  console.log('Situacao do token do Instagram: GET /instagram-status?chave=...');
  console.log('Saude geral do sistema: GET /saude?chave=...');
  console.log('Ativar o numero: GET /phone-register');
  console.log('Ver vinculo do webhook: GET /webhook-status');
  console.log('Criar vinculo do webhook: GET /webhook-subscribe');
  if (!WA_TOKEN || !WA_PHONE_ID || !WA_VERIFY_TOKEN) {
    console.warn('⚠️ Faltam variáveis da Cloud API. Configure WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID e WHATSAPP_VERIFY_TOKEN no Render.');
  }
  if (REDIS_URL) {
    const teste = await redis('PING');
    console.log('Redis PING:', teste === 'PONG' ? 'CONECTADO' : 'FALHOU');
    // Registra desde quando conhecemos o token, sem renovar: a Meta exige que
    // o token tenha mais de 24h de vida para aceitar uma renovacao.
    await semearTokenInstagram();
  }
});
