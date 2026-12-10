#!/usr/bin/env node
/**
 * Merge automatico da esteira (camada 3).
 *
 * Regras: `Shared/fleet/release/esteira-de-ship.md` secao 6 (tier A/B/C, bloco
 * `painel:`) e `Shared/fleet/specs/esteira-auto-merge.md`.
 *
 * O arquivo tem duas partes:
 *
 *   1. `decideAutoMerge({ pr, checks, tier, painel, now })` — decisao pura, sem
 *      I/O. Devolve `{ merge, reason }`. Toda duvida recusa: quem mergeia nao
 *      adivinha.
 *
 *   2. CLI — le PR, comentarios e checks pelo `gh`, decide e, com `--apply`,
 *      roda `gh pr merge --squash --match-head-commit <sha>`:
 *
 *        node scripts/auto-merge.mjs --pr 123            # so imprime a decisao
 *        node scripts/auto-merge.mjs --pr 123 --apply    # mergeia se decidir sim
 *        node scripts/auto-merge.mjs --pr 123 --tier A   # forca o tier (manual)
 *
 * Regras da decisao (todas obrigatorias):
 *   - PR aberto, base `main`, fora de draft, `mergeable=MERGEABLE` e
 *     `mergeStateStatus=CLEAN`;
 *   - todos os check runs e status do head sha em `success` (skipped e neutral
 *     contam como nao-verde), nenhum pendente e nenhum falho;
 *   - tier A ou B. Tier C nunca mergeia sozinho, com qualquer bloco;
 *   - bloco `painel:` num comentario do PR, com `painel: <sha do head>`;
 *   - tier A exige `gates: ok at <hora>`; tier B exige tambem
 *     `codigo-seguranca: ok by <nome> at <hora>`; linha `nao` ou `pendente`
 *     recusa;
 *   - sha do bloco diferente do head recusa (painel nao vale para outro pacote);
 *   - rotulo `hold` ou `nao-merge` recusa.
 */

import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const TIERS = ['A', 'B', 'C'];
const LABELS_DE_BLOQUEIO = ['hold', 'nao-merge'];
const MARCA_PAINEL = /^\s*painel\s*:/im;
const SHA40 = /^[0-9a-f]{40}$/i;
const LOGIN_DE_BOT = /(\[bot\]|\bbot)$/i;
/** Tolerancia de relogio entre o runner que escreveu o bloco e o que le. */
const FOLGA_DE_RELOGIO_MS = 5 * 60 * 1000;

function semMotivo(reason) {
  return { merge: false, reason };
}

function texto(valor) {
  return typeof valor === 'string' ? valor : '';
}

function semAcento(valor) {
  return texto(valor)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function comoData(valor) {
  if (valor instanceof Date && !Number.isNaN(valor.getTime())) return valor;
  if (valor == null || valor === '') return null;
  const data = new Date(valor);
  return Number.isNaN(data.getTime()) ? null : data;
}

/**
 * Le uma hora ISO do bloco. Devolve `{ ok, ms, reason }`.
 * Hora ilegivel recusa (nao da para provar quando o ok foi dado) e hora no
 * futuro tambem: bloco escrito depois da leitura nao e prova de nada.
 */
function leHora(at, agora) {
  if (!at) return { ok: false, reason: 'sem hora' };
  const data = comoData(at);
  if (!data) return { ok: false, reason: `hora ilegivel (${at})` };
  if (data.getTime() > agora.getTime() + FOLGA_DE_RELOGIO_MS) {
    return { ok: false, reason: `hora no futuro (${at})` };
  }
  return { ok: true, ms: data.getTime(), reason: 'ok' };
}

/**
 * Classifica um check em `success`, `pending`, `failure` ou `skipped`.
 * Aceita as duas formas da API: check run (`status`/`conclusion`) e status
 * context antigo (`state`).
 */
export function classificaCheck(check = {}) {
  const nome = texto(check.name) || texto(check.context) || 'check';
  const status = texto(check.status).toLowerCase();
  const conclusion = texto(check.conclusion).toLowerCase();
  const state = texto(check.state).toLowerCase();

  if (state) {
    if (state === 'success') return { nome, estado: 'success' };
    if (state === 'pending') return { nome, estado: 'pending', detalhe: 'pending' };
    return { nome, estado: 'failure', detalhe: state };
  }
  if (status && status !== 'completed') {
    return { nome, estado: 'pending', detalhe: status };
  }
  if (conclusion === 'success') return { nome, estado: 'success' };
  if (conclusion === 'skipped' || conclusion === 'neutral') {
    return { nome, estado: 'skipped', detalhe: conclusion };
  }
  return { nome, estado: 'failure', detalhe: conclusion || 'sem conclusao' };
}

/**
 * Verde de verdade: lista nao vazia, tudo `success`.
 * Lista vazia ou ausente recusa — sem check nao existe prova de verde.
 */
export function checksVerdict(checks) {
  if (!Array.isArray(checks)) return { ok: false, reason: 'sem lista de checks do head sha' };
  if (checks.length === 0) {
    return { ok: false, reason: 'nenhum check no head sha: verde nao provado' };
  }
  const linhas = checks.map(classificaCheck);
  const pendentes = linhas.filter((l) => l.estado === 'pending');
  if (pendentes.length > 0) {
    return {
      ok: false,
      reason: `check pendente: ${pendentes.map((l) => l.nome).join(', ')}`,
    };
  }
  const falhos = linhas.filter((l) => l.estado === 'failure');
  if (falhos.length > 0) {
    return {
      ok: false,
      reason: `check nao verde: ${falhos.map((l) => `${l.nome} (${l.detalhe})`).join(', ')}`,
    };
  }
  const pulados = linhas.filter((l) => l.estado === 'skipped');
  if (pulados.length > 0) {
    return {
      ok: false,
      reason:
        'check nao verde (skipped/neutral conta como nao-verde): ' +
        pulados.map((l) => `${l.nome} (${l.detalhe})`).join(', '),
    };
  }
  return { ok: true, reason: `${linhas.length} checks verdes` };
}

/**
 * Le o bloco `painel:` no formato do `esteira-de-ship.md` secao 6.3:
 *
 *   painel: <sha40>
 *   gates: ok at <AAAA-MM-DDTHH:MM:SSZ>
 *   codigo-seguranca: ok by <nome> at <hora>
 *   produto-marca: ok by <nome> at <hora>
 *
 * Devolve `{ sha, linhas: [{ chave, valor }], entradas: { chave: {...} } }`.
 * Nao julga: quem julga e o `decideAutoMerge`.
 */
export function parsePainel(bloco) {
  const vazio = { sha: null, linhas: [], entradas: {} };
  if (typeof bloco !== 'string') return vazio;

  const linhas = bloco
    .replace(/\r/g, '')
    .split('\n')
    .map((linha) => linha.trim())
    .filter((linha) => linha !== '' && !linha.startsWith('```'));

  const saida = { sha: null, linhas: [], entradas: {} };
  for (const linha of linhas) {
    const campo = /^([A-Za-z0-9_-]+)\s*:\s*(.+)$/.exec(linha);
    if (!campo) continue;
    const chave = campo[1].toLowerCase();
    const valor = campo[2].trim();
    saida.linhas.push({ chave, valor });

    if (chave === 'painel') {
      saida.sha = texto(valor.split(/\s+/)[0]).toLowerCase();
      continue;
    }
    const partes = /^(\S+)(?:\s+by\s+(\S+))?(?:\s+at\s+(\S+))?/.exec(valor);
    saida.entradas[chave] = {
      valor,
      status: partes ? semAcento(partes[1]) : '',
      por: partes?.[2] ?? null,
      at: partes?.[3] ?? null,
    };
  }
  return saida;
}

/**
 * Decisao pura do merge automatico. Sem I/O, sem relogio escondido: `now` entra
 * por parametro. Devolve `{ merge: boolean, reason: string }`.
 */
export function decideAutoMerge({ pr, checks, tier, painel, now } = {}) {
  const agora = comoData(now) ?? new Date();

  if (!pr || typeof pr !== 'object') return semMotivo('sem dados do PR');

  const rotulos = (Array.isArray(pr.labels) ? pr.labels : [])
    .map((rotulo) => (typeof rotulo === 'string' ? rotulo : rotulo?.name))
    .filter(Boolean)
    .map((rotulo) => String(rotulo).toLowerCase());
  const bloqueio = rotulos.filter((rotulo) => LABELS_DE_BLOQUEIO.includes(rotulo));
  if (bloqueio.length > 0) {
    return semMotivo(`rotulo ${bloqueio[0]} no PR recusa o merge`);
  }

  const state = texto(pr.state).toUpperCase();
  if (state !== 'OPEN') return semMotivo(`PR nao esta aberto (state=${state || 'vazio'})`);

  const base = texto(pr.baseRefName);
  if (base !== 'main') return semMotivo(`base do PR e ${base || '?'}, nao main`);

  if (pr.isDraft === true) return semMotivo('PR em draft: marque ready antes');

  const mergeable = texto(pr.mergeable).toUpperCase();
  if (mergeable !== 'MERGEABLE') {
    return semMotivo(`mergeable=${mergeable || '?'}: o GitHub nao consegue mergear este PR`);
  }

  const mergeStateStatus = texto(pr.mergeStateStatus).toUpperCase();
  if (mergeStateStatus !== 'CLEAN') {
    return semMotivo(`mergeStateStatus=${mergeStateStatus || '?'}, nao CLEAN`);
  }

  const tierNormalizado = texto(tier).toUpperCase().replace(/^TIER:/, '').trim();
  if (!TIERS.includes(tierNormalizado)) {
    return semMotivo('sem rotulo tier:A, tier:B ou tier:C no PR');
  }
  if (tierNormalizado === 'C') {
    return semMotivo('tier C nunca mergeia sozinho, com qualquer bloco');
  }

  const checksOk = checksVerdict(checks);
  if (!checksOk.ok) return semMotivo(checksOk.reason);

  if (typeof painel !== 'string' || painel.trim() === '') {
    return semMotivo('bloco painel: ausente no PR');
  }

  const head = texto(pr.headRefOid).toLowerCase();
  const bloco = parsePainel(painel);
  if (!bloco.sha) return semMotivo('bloco painel: sem linha `painel: <sha>`');
  if (!SHA40.test(bloco.sha)) return semMotivo(`bloco painel: sha invalido (${bloco.sha})`);
  if (!head) return semMotivo('PR sem head sha: nao da para casar o painel');
  if (bloco.sha !== head) {
    return semMotivo(`painel de outro pacote: bloco em ${bloco.sha} != head ${head}`);
  }

  for (const [chave, entrada] of Object.entries(bloco.entradas)) {
    if (entrada.status === 'nao') return semMotivo(`bloco painel: ${chave} diz nao`);
    if (entrada.status === 'pendente') return semMotivo(`bloco painel: ${chave} pendente`);
  }

  const gates = bloco.entradas.gates;
  if (!gates) return semMotivo('bloco painel: sem linha `gates:`');
  if (gates.status !== 'ok') return semMotivo(`bloco painel: gates=${gates.status || '?'}, nao ok`);
  const gatesHora = leHora(gates.at, agora);
  if (!gatesHora.ok) return semMotivo(`bloco painel: gates ${gatesHora.reason}`);

  if (tierNormalizado === 'B') {
    const pista = bloco.entradas['codigo-seguranca'];
    if (!pista) {
      return semMotivo('tier B exige linha `codigo-seguranca:` no painel');
    }
    if (pista.status !== 'ok') {
      return semMotivo(
        `bloco painel: codigo-seguranca=${pista.status || '?'}, nao ok`,
      );
    }
    if (!pista.por) {
      return semMotivo('bloco painel: codigo-seguranca sem quem deu o ok');
    }
    const pistaHora = leHora(pista.at, agora);
    if (!pistaHora.ok) {
      return semMotivo(`bloco painel: codigo-seguranca ${pistaHora.reason}`);
    }
  }

  return {
    merge: true,
    reason:
      `tier ${tierNormalizado}, ${checksOk.reason}, ` +
      `painel no sha ${head.slice(0, 7)} com gates ok`,
  };
}

/** Nome do tier no rotulo do PR (`tier:A`), ou `null`. */
export function tierDoRotulo(rotulos) {
  for (const rotulo of Array.isArray(rotulos) ? rotulos : []) {
    const nome = typeof rotulo === 'string' ? rotulo : rotulo?.name;
    const achado = /^tier:([abc])$/i.exec(texto(nome).trim());
    if (achado) return achado[1].toUpperCase();
  }
  return null;
}

/**
 * Converte o `statusCheckRollup` do `gh` (check runs + status contexts) na
 * lista que o `decideAutoMerge` entende.
 */
export function checksFromRollup(rollup) {
  return (Array.isArray(rollup) ? rollup : []).map((item) => {
    if (item && item.__typename === 'StatusContext') {
      return { name: item.context, state: item.state };
    }
    return { name: item?.name, status: item?.status, conclusion: item?.conclusion };
  });
}

/**
 * Escolhe o bloco `painel:` do PR.
 *
 * Ordem: entre os comentarios com bloco, vence o mais recente cujo
 * `painel: <sha>` e o head (esse e o pacote que esta no PR agora). Se nenhum
 * casa o head, devolve o mais recente (preferindo comentario de bot) para que a
 * recusa diga "painel de outro pacote" com o sha errado no motivo.
 *
 * Comentario de bot e o caminho normal (o bloco e escrito pelo agente/bot da
 * esteira); comentario humano entra como evidencia aceita porque os revisores
 * da frota postam pelo `gh` com a conta do Pablo.
 */
export function pickPainel(comments, headSha) {
  const blocos = (Array.isArray(comments) ? comments : [])
    .filter((comentario) => typeof comentario?.body === 'string' && MARCA_PAINEL.test(comentario.body))
    .map((comentario) => ({
      autor: comentario.author?.login ?? null,
      createdAt: texto(comentario.createdAt),
      body: comentario.body,
    }))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  if (blocos.length === 0) return null;

  const head = texto(headSha).toLowerCase();
  const doHead = blocos.filter((bloco) => parsePainel(bloco.body).sha === head);
  if (doHead.length > 0) return doHead[doHead.length - 1];

  const deBot = blocos.filter((bloco) => LOGIN_DE_BOT.test(texto(bloco.autor)));
  const universo = deBot.length > 0 ? deBot : blocos;
  return universo[universo.length - 1];
}

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8' }).trim();
}

function resumoNoGitHub(linha) {
  const arquivo = process.env.GITHUB_STEP_SUMMARY;
  if (!arquivo) return;
  try {
    appendFileSync(arquivo, `${linha}\n`);
  } catch {
    // o resumo e enfeite: falhar nele nao pode falhar a decisao
  }
}

function leArgs(argv) {
  const opcoes = { pr: null, tier: null, apply: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--pr') opcoes.pr = argv[++i] ?? null;
    else if (arg.startsWith('--pr=')) opcoes.pr = arg.slice('--pr='.length);
    else if (arg === '--tier') opcoes.tier = argv[++i] ?? null;
    else if (arg.startsWith('--tier=')) opcoes.tier = arg.slice('--tier='.length);
    else if (arg === '--apply') opcoes.apply = true;
    else if (arg === '--json') opcoes.json = true;
    else if (arg === '--help' || arg === '-h') opcoes.help = true;
    else throw new Error(`argumento desconhecido: ${arg}`);
  }
  return opcoes;
}

const USO = `uso: node scripts/auto-merge.mjs --pr <numero> [--tier A|B|C] [--apply] [--json]

  --pr <n>      numero do PR (obrigatorio)
  --tier <T>    forca o tier quando o rotulo nao existe (manual)
  --apply       faz o merge de verdade (gh pr merge --squash --match-head-commit)
  --json        imprime a decisao em JSON e nada mais

Sem --apply o script so imprime a decisao e o motivo.`;

function main(argv = process.argv.slice(2)) {
  const opcoes = leArgs(argv);
  if (opcoes.help) {
    console.log(USO);
    return 0;
  }
  if (!opcoes.pr) {
    console.error('auto-merge: sem --pr; nada a decidir');
    return 2;
  }

  const bruto = gh([
    'pr',
    'view',
    String(opcoes.pr),
    '--json',
    'number,url,state,isDraft,baseRefName,mergeable,mergeStateStatus,headRefOid,labels,comments,statusCheckRollup,author',
  ]);
  const pr = JSON.parse(bruto);
  const tier = opcoes.tier ?? tierDoRotulo(pr.labels);
  const escolhido = pickPainel(pr.comments, pr.headRefOid);
  const decisao = decideAutoMerge({
    pr,
    checks: checksFromRollup(pr.statusCheckRollup),
    tier,
    painel: escolhido?.body ?? null,
    now: new Date(),
  });

  if (opcoes.json) {
    console.log(JSON.stringify({ pr: pr.number, head: pr.headRefOid, tier, ...decisao }));
    return 0;
  }

  const curto = texto(pr.headRefOid).slice(0, 7);
  console.log(`PR #${pr.number} (${curto}) tier=${tier ?? 'sem rotulo'}`);
  console.log(`checks: ${checksFromRollup(pr.statusCheckRollup).length} no head sha`);
  console.log(
    escolhido
      ? `painel: comentario de ${escolhido.autor ?? '?'} em ${escolhido.createdAt}`
      : 'painel: nenhum comentario com bloco `painel:`',
  );
  console.log(`decisao: ${decisao.merge ? 'MERGE' : 'recusa'} — ${decisao.reason}`);
  resumoNoGitHub(
    `**PR #${pr.number}** (${pr.url}) — ${decisao.merge ? 'MERGE' : 'recusa'}: ${decisao.reason}`,
  );

  if (!decisao.merge) return 0;
  if (!opcoes.apply) {
    console.log('sem --apply: so a decisao, nada aplicado');
    return 0;
  }

  const head = texto(pr.headRefOid);
  console.log(`executando: gh pr merge ${pr.number} --squash --match-head-commit ${head}`);
  const saida = gh([
    'pr',
    'merge',
    String(pr.number),
    '--squash',
    '--match-head-commit',
    head,
  ]);
  if (saida) console.log(saida);

  const depois = JSON.parse(gh(['pr', 'view', String(pr.number), '--json', 'state,mergedAt,mergeCommit']));
  console.log(
    `resultado: state=${depois.state} mergedAt=${depois.mergedAt ?? '?'} ` +
      `mergeCommit=${depois.mergeCommit?.oid ?? '?'}`,
  );
  return 0;
}

const invocadoDireto =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invocadoDireto) {
  try {
    process.exitCode = main();
  } catch (erro) {
    console.error(`auto-merge: ${erro instanceof Error ? erro.message : String(erro)}`);
    process.exitCode = 1;
  }
}
