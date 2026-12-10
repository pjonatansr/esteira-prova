#!/usr/bin/env node
/**
 * Cobranca do PR verde parado em draft (esteira camada 3).
 *
 * Spec: `Shared/fleet/specs/esteira-auto-merge.md` item 4.
 *
 * O problema que isto resolve: PR com todos os checks verdes fica em draft e
 * ninguem fica sabendo. Aqui o PR verde e parado recebe um comentario (uma vez),
 * o rotulo `draft-parado` e o pedido de marcar ready ou fechar. Nada e
 * mergeado aqui.
 *
 * Partes:
 *   1. `decideDraftNudge({ pr, checks, comments, now, minIdleHours })` — pura,
 *      sem I/O, devolve `{ nudge, reason }`.
 *   2. CLI — lista os PRs abertos pelo `gh`, decide e aplica:
 *
 *        node scripts/draft-nudge.mjs                # aplica
 *        node scripts/draft-nudge.mjs --dry-run      # so imprime
 *        MIN_IDLE_HOURS=0 node scripts/draft-nudge.mjs --dry-run
 *
 * `MIN_IDLE_HOURS` (env, default 6) existe para a prova: com 0, um PR recem
 * aberto entra na cobranca sem esperar a janela real de 6 horas.
 */

import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { checksFromRollup, checksVerdict } from './auto-merge.mjs';

/** Marcador que impede comentario repetido. */
export const MARCADOR = '<!-- draft-nudge -->';
export const ROTULO = 'draft-parado';
export const HORAS_PADRAO = 6;
const LABELS_MUDOS = ['hold', 'nao-merge'];

function texto(valor) {
  return typeof valor === 'string' ? valor : '';
}

function comoData(valor) {
  if (valor instanceof Date && !Number.isNaN(valor.getTime())) return valor;
  if (valor == null || valor === '') return null;
  const data = new Date(valor);
  return Number.isNaN(data.getTime()) ? null : data;
}

/**
 * Decide se o PR merece a cobranca. Pura: `now`, `minIdleHours` e a lista de
 * comentarios entram por parametro.
 *
 * Cobra quando: PR aberto, em draft, todos os checks verdes, sem nenhum
 * comentario com o marcador, sem rotulo `hold`/`nao-merge` e sem atividade ha
 * mais de `minIdleHours`.
 */
export function decideDraftNudge({
  pr,
  checks,
  comments,
  now,
  minIdleHours = HORAS_PADRAO,
} = {}) {
  const agora = comoData(now) ?? new Date();
  const horas = Number.isFinite(Number(minIdleHours)) ? Number(minIdleHours) : HORAS_PADRAO;

  if (!pr || typeof pr !== 'object') return { nudge: false, reason: 'sem dados do PR' };

  const state = texto(pr.state).toUpperCase();
  if (state && state !== 'OPEN') return { nudge: false, reason: `PR nao esta aberto (state=${state})` };

  if (pr.isDraft !== true) return { nudge: false, reason: 'PR fora de draft: nada a cobrar' };

  const rotulos = (Array.isArray(pr.labels) ? pr.labels : [])
    .map((rotulo) => (typeof rotulo === 'string' ? rotulo : rotulo?.name))
    .filter(Boolean)
    .map((rotulo) => String(rotulo).toLowerCase());
  const mudo = rotulos.filter((rotulo) => LABELS_MUDOS.includes(rotulo));
  if (mudo.length > 0) return { nudge: false, reason: `rotulo ${mudo[0]} pede silencio` };

  const verde = checksVerdict(checks);
  if (!verde.ok) return { nudge: false, reason: `checks nao estao verdes: ${verde.reason}` };

  const jaCobrado = (Array.isArray(comments) ? comments : []).some(
    (comentario) => typeof comentario?.body === 'string' && comentario.body.includes(MARCADOR),
  );
  if (jaCobrado) return { nudge: false, reason: 'já tem comentario de cobranca (marcador presente)' };

  const atividade = comoData(pr.updatedAt) ?? comoData(pr.createdAt);
  if (!atividade) return { nudge: false, reason: 'PR sem data de atividade' };

  const paradoHoras = (agora.getTime() - atividade.getTime()) / 3_600_000;
  if (paradoHoras < horas) {
    return {
      nudge: false,
      reason: `parado ha ${paradoHoras.toFixed(1)}h, abaixo da janela de ${horas}h`,
    };
  }

  return {
    nudge: true,
    reason: `draft com ${verde.reason} e ${paradoHoras.toFixed(1)}h sem atividade`,
  };
}

/** Corpo do comentario da cobranca. */
export function corpoDoNudge({ pr, minIdleHours = HORAS_PADRAO } = {}) {
  const autor = texto(pr?.author?.login) || 'autor';
  const sha = texto(pr?.headRefOid).slice(0, 7);
  return [
    MARCADOR,
    `**PR verde parado em draft há mais de ${minIdleHours}h.**`,
    '',
    `@${autor}, os checks deste PR estão verdes${sha ? ` no sha \`${sha}\`` : ''} e ele continua em draft.`,
    '',
    '- **Marque ready for review** se o pacote está pronto: a esteira segue sozinha e o merge automático entra em ação.',
    '- **Feche o PR** se o trabalho foi desfeito ou não vai entrar.',
    '- Se está parado de propósito, aplique o rótulo `hold` e esta cobrança para.',
    '',
    'Este comentário é automático e aparece uma vez só por PR.',
  ].join('\n');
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
    // enfeite: nao pode falhar a cobranca
  }
}

const CAMPOS_DA_LISTA = 'number,title,isDraft,state,updatedAt,headRefOid,labels,author';
const CAMPOS_DO_PR = 'number,title,state,isDraft,updatedAt,headRefOid,labels,author,comments,statusCheckRollup';

/** Lista os PRs abertos em draft, com checks e comentarios. */
export function leDrafts() {
  const lista = JSON.parse(gh(['pr', 'list', '--state', 'open', '--limit', '100', '--json', CAMPOS_DA_LISTA]));
  return lista
    .filter((pr) => pr.isDraft === true)
    .map((pr) => JSON.parse(gh(['pr', 'view', String(pr.number), '--json', CAMPOS_DO_PR])));
}

function garanteRotulo() {
  gh(['label', 'create', ROTULO, '--color', 'fbca04', '--description', 'PR verde parado em draft', '--force']);
}

function leArgs(argv) {
  const opcoes = { dryRun: false, help: false };
  for (const arg of argv) {
    if (arg === '--dry-run') opcoes.dryRun = true;
    else if (arg === '--help' || arg === '-h') opcoes.help = true;
    else throw new Error(`argumento desconhecido: ${arg}`);
  }
  return opcoes;
}

const USO = `uso: node scripts/draft-nudge.mjs [--dry-run]

  --dry-run   imprime a decisao de cada PR em draft e nao comenta nem rotula

env:
  MIN_IDLE_HOURS   horas de inatividade exigidas (default ${HORAS_PADRAO}; 0 forca na prova)`;

function main(argv = process.argv.slice(2)) {
  const opcoes = leArgs(argv);
  if (opcoes.help) {
    console.log(USO);
    return 0;
  }

  const minIdleHours = Number(process.env.MIN_IDLE_HOURS ?? HORAS_PADRAO);
  const agora = new Date();
  const drafts = leDrafts();
  console.log(`drafts abertos: ${drafts.length}; janela: ${minIdleHours}h`);
  resumoNoGitHub(`drafts abertos: ${drafts.length}; janela: ${minIdleHours}h`);

  let cobrados = 0;
  for (const pr of drafts) {
    const checks = checksFromRollup(pr.statusCheckRollup);
    const decisao = decideDraftNudge({
      pr,
      checks,
      comments: pr.comments,
      now: agora,
      minIdleHours,
    });
    const linha = `PR #${pr.number} "${pr.title}": ${decisao.nudge ? 'COBRA' : 'silencio'} — ${decisao.reason}`;
    console.log(linha);
    resumoNoGitHub(linha);
    if (!decisao.nudge) continue;

    if (opcoes.dryRun) {
      console.log(`  --dry-run: comentario e rotulo ${ROTULO} nao aplicados`);
      continue;
    }

    garanteRotulo();
    const corpo = corpoDoNudge({ pr, minIdleHours });
    gh(['pr', 'comment', String(pr.number), '--body', corpo]);
    gh(['pr', 'edit', String(pr.number), '--add-label', ROTULO]);
    console.log(`  comentario e rotulo ${ROTULO} aplicados`);
    cobrados += 1;
  }

  console.log(`cobrados: ${cobrados}`);
  resumoNoGitHub(`cobrados: ${cobrados}`);
  return 0;
}

const invocadoDireto =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invocadoDireto) {
  try {
    process.exitCode = main();
  } catch (erro) {
    console.error(`draft-nudge: ${erro instanceof Error ? erro.message : String(erro)}`);
    process.exitCode = 1;
  }
}
