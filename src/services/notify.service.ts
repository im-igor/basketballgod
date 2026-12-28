import { createHash } from 'node:crypto';
import { withBudgetOperation } from '../db/pool.js';
import { GameStatsNotReadyError, importAutomaticGameStats, sourcePeriod } from './automaticGameStats.service.js';
import { gameFeeForPlayer } from '../domain/gamefee.js';
import type { Api } from 'grammy';
import { env, TEAMS } from '../config/env.js';
import {
  getBudget,
  getBudgetById,
  getCharges,
  getDebtors,
  setBudgetMessage,
} from '../db/repos/budgets.repo.js';
import { getTariffs } from '../db/repos/tariffs.repo.js';
import { listAllGamesForMonth } from '../db/repos/games.repo.js';
import { buildBudgetMessage, buildDebtorsMessage, formatFullName, type ChargeView } from '../domain/messages.js';
import { BudgetValidationError, sharedCoachBudgetsReady, usesCommonBudget, usesSharedCoach } from '../domain/budget.js';
import { gamesForPlayers } from '../domain/gamefee.js';
import { chatStatusesByLogin, checkCollectionChatMembership } from './chatCheck.service.js';
import { monthLabel } from '../domain/dates.js';
import { monthRange } from '../domain/dates.js';
import { calendarFingerprint, correctionNote, isLegacyAutoCorrectionNote, snapshotEvents } from '../domain/budgetCorrections.js';
import { listEvents } from '../google/calendar.js';
import { log } from '../util/logger.js';
import type { BudgetDetails, BudgetTeam, MonthlyPayout, Team } from '../db/types.js';
import { monthBudgetsOf, updateBudgetCorrection } from './budget.service.js';
import { buildMonthlyPayoutMessage } from '../domain/payouts.js';

const payment = { sberUrl: env.PAYMENT_SBER_URL, tbankUrl: env.PAYMENT_TBANK_URL };

/**
 * Собрать текст сообщения сбора из сохранённого бюджета (с пометками оплат).
 * В черновике для админа показываем сохранённую при сборке проверку чата.
 * `api` оставлен для явной проверки актуального состояния без сохранения.
 * Для публикации в чат команды `api` не передаём — сообщение остаётся чистым.
 */
export async function renderBudgetFromDb(
  budgetId: number,
  opts: { api?: Api; savedChatStatus?: boolean } = {},
): Promise<{
  team: BudgetTeam;
  chatId: number | null;
  messageId: number | null;
  text: string;
} | null> {
  const budget = await getBudgetById(budgetId);
  if (!budget || !budget.details) return null;
  const [charges, tariffs, games] = await Promise.all([
    getCharges(budgetId),
    getTariffs(),
    listAllGamesForMonth(budget.month, budget.year),
  ]);
  const chatStatuses = opts.savedChatStatus
    ? new Map(Object.entries(budget.details.chat_check?.statuses ?? {}))
    : opts.api
      ? budget.team === 'COMMON'
        ? new Map((await checkCollectionChatMembership(opts.api, charges.map((c) => c.tg_login)))
          .map((check) => [check.tg_login.toLowerCase(), check.status]))
        : await chatStatusesByLogin(opts.api, budget.team, charges.map((c) => c.tg_login))
      : new Map();
  const views: ChargeView[] = charges.map((c) => ({
    name: c.name,
    tg_login: c.tg_login,
    game_amount: c.game_amount,
    extra_items: c.extra_items,
    amount: c.amount,
    paid: c.paid,
    chatStatus: chatStatuses.get(c.tg_login.toLowerCase()),
  }));
  const details = budget.details as BudgetDetails;
  const correction = details.correction;
  const showCurrentAutoNote = correction && (!correction.note_edited || isLegacyAutoCorrectionNote(correction));
  const previewDetails = budget.message_id == null && correction && showCurrentAutoNote
    ? { ...details, correction: { ...correction, note: correctionNote(correction) } }
    : details;
  const text = buildBudgetMessage({
    team: budget.team,
    month: budget.month,
    year: budget.year,
    details: previewDetails,
    tariffs,
    charges: views,
    games: gamesForPlayers(games, charges.map((c) => c.player_id)),
    payment,
  });
  return { team: budget.team, chatId: budget.chat_id, messageId: budget.message_id, text };
}

// При пересборке id сохраняется. Кнопка должна публиковать только показанный текст.
function draftVersion(text: string): string {
  return createHash('sha256').update(text).digest('base64url').slice(0, 22);
}

export async function sendBudgetToChat(api: Api, budgetId: number, version?: string): Promise<void> {
  return withBudgetOperation(() => publishBudgetToChat(api, budgetId, version));
}

/** Команда бота и админка публикуют только сохранённые черновики за указанный месяц. */
export async function publishBudgetsByMonth(api: Api, month: number, year: number) {
  return withBudgetOperation(async () => {
    const budgets = await monthBudgetsOf(month, year);
    const drafts = budgets.filter((b) => b.details && b.message_id == null);
    for (const draft of drafts) await publishBudgetToChat(api, draft.id);
    return { sent: drafts.length, alreadyPublished: budgets.some((b) => b.message_id != null) };
  });
}

async function publishBudgetToChat(api: Api, budgetId: number, version?: string): Promise<void> {
  let budget = await getBudgetById(budgetId);
  if (!budget) throw new BudgetValidationError(`Бюджет #${budgetId} не найден`);
  if (budget.message_id != null) throw new BudgetValidationError('Сбор уже опубликован в чате команды');
  if (budget.details?.correction && !budget.details.correction.reviewed) {
    throw new BudgetValidationError('Подтверди корректировки перед публикацией');
  }
  if (budget.details?.game_stats_warnings?.length) {
    throw new GameStatsNotReadyError(budget.details.game_stats_warnings);
  }
  // Старый подтверждённый черновик мог хранить прежний автотекст с названием команды.
  // Перед отправкой сохраняем тот же текст, который показан в предварительном просмотре.
  const correctionToNormalize = budget.details?.correction;
  if (correctionToNormalize && (!correctionToNormalize.note_edited || isLegacyAutoCorrectionNote(correctionToNormalize)) &&
    correctionToNormalize.note !== correctionNote(correctionToNormalize)) {
    await updateBudgetCorrection(budget.month, budget.year, { ...correctionToNormalize, note_edited: false });
    budget = await getBudgetById(budgetId);
    if (!budget) throw new BudgetValidationError(`Бюджет #${budgetId} не найден`);
  }
  const snapshot = budget.details?.event_snapshot;
  const correction = budget.details?.correction;
  if (snapshot || correction?.source_fingerprint) {
    const { from, to } = monthRange(budget.month, budget.year);
    const [redEvents, blackEvents, tariffs] = await Promise.all([
      listEvents('RED', from, to), listEvents('BLACK', from, to), getTariffs(),
    ]);
    if (snapshot) {
      const current = snapshotEvents([...redEvents, ...blackEvents], tariffs);
      const key = (events: typeof current.events) => events
        .map((e) => `${e.team}:${e.uid}:${e.start}:${e.paid_coach}:${e.paid_gym}`)
        .sort().join('\n');
      if (key(current.events) !== key(snapshot.events) ||
        current.coach_rate !== snapshot.coach_rate || current.gym_rate !== snapshot.gym_rate ||
        current.locker_rate !== snapshot.locker_rate) {
        throw new BudgetValidationError('Календарь или тарифы изменились после сборки. Пересобери и проверь черновик');
      }
    }
    if (correction?.source_fingerprint) {
      const { from: sourceFrom, to: sourceTo } = monthRange(correction.source_month, correction.source_year);
      const [sourceRed, sourceBlack] = await Promise.all([
        listEvents('RED', sourceFrom, sourceTo), listEvents('BLACK', sourceFrom, sourceTo),
      ]);
      if (calendarFingerprint([...sourceRed, ...sourceBlack]) !== correction.source_fingerprint) {
        throw new BudgetValidationError('Календарь прошлого месяца изменился. Пересобери и проверь корректировки');
      }
    }
  }
  if (budget.team !== 'COMMON' && usesSharedCoach(budget.month, budget.year)) {
    const other = await getBudget(budget.team === 'RED' ? 'BLACK' : 'RED', budget.month, budget.year);
    const red = budget.team === 'RED' ? budget : other;
    const black = budget.team === 'BLACK' ? budget : other;
    if (!sharedCoachBudgetsReady(red, black)) {
      throw new BudgetValidationError('Общий черновик устарел. Пересобери бюджеты обеих команд и проверь суммы перед публикацией');
    }
  }
  if (budget.details?.automatic_stats_verified) {
    const { from, to } = sourcePeriod(budget.month, budget.year);
    const events = (await Promise.all(['RED', 'BLACK'].map((team) =>
      listEvents(team as Team, new Date(from), new Date(to))))).flat();
    await importAutomaticGameStats(budget.month, budget.year, events, true);
    const games = await listAllGamesForMonth(budget.month, budget.year);
    const charges = await getCharges(budget.id);
    for (const c of charges) {
      if (!c.player_id || Number(c.game_amount) !== gameFeeForPlayer(c.player_id, games)) {
        throw new BudgetValidationError('Начисления за игры изменились. Пересобери бюджет');
      }
    }
    const allCharges = budget.team === 'COMMON'
      ? charges
      : (await Promise.all((['RED', 'BLACK'] as Team[]).map(async (team) => {
        const b = await getBudget(team, budget!.month, budget!.year);
        return b ? getCharges(b.id) : [];
      }))).flat();
    for (const game of games) {
      if (game.participants.some((p) => allCharges.filter((c) => c.player_id === p.matched_player_id).length !== 1)) {
        throw new BudgetValidationError('Не все участники игр включены в бюджет ровно один раз. Пересобери бюджет');
      }
    }
  }
  const rendered = await renderBudgetFromDb(budgetId);
  if (!rendered) throw new BudgetValidationError(`Бюджет #${budgetId} не найден`);
  if (rendered.messageId != null) throw new BudgetValidationError('Сбор уже опубликован в чате команды');
  if (version !== undefined && version !== draftVersion(rendered.text)) {
    throw new BudgetValidationError('Черновик изменился. Проверь актуальный черновик перед публикацией.');
  }
  const chat = rendered.team === 'COMMON' ? env.collectionChat : env.chats[rendered.team];
  const msg = await api.sendMessage(chat.chatId, rendered.text, {
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
    ...(chat.threadId ? { message_thread_id: chat.threadId } : {}),
  });
  await setBudgetMessage(budgetId, chat.chatId, msg.message_id);
}

/** Отправить зафиксированные в конце месяца суммы администраторам в личку. */
export async function sendMonthlyPayoutToAdmins(
  api: Api,
  payout: MonthlyPayout,
): Promise<number> {
  const text = buildMonthlyPayoutMessage(payout);
  let sent = 0;
  for (const adminId of env.ADMIN_TG_IDS) {
    try {
      await api.sendMessage(adminId, text, { parse_mode: 'HTML' });
      sent++;
    } catch (err) {
      log.warn(
        `[notify] не удалось отправить месячный расчёт админу ${adminId} (нажал ли он Start у бота?)`,
        (err as Error).message,
      );
    }
  }
  if (sent === 0) throw new Error('Месячный расчёт не удалось отправить ни одному администратору');
  return sent;
}

/** Админка и планировщик отправляют черновик всем админам, команда — её автору. */
export async function sendBudgetDraftsByMonth(
  api: Api,
  month: number,
  year: number,
  recipientId?: number,
): Promise<{ sent: number; deliveries: number; failures: number }> {
  let sent = 0;
  let deliveries = 0;
  let failures = 0;
  const recipients = env.ADMIN_TG_IDS.filter((id) => recipientId === undefined || id === recipientId);
  for (const budget of await monthBudgetsOf(month, year)) {
    if (!budget.details || budget.message_id != null) continue;
    const rendered = await renderBudgetFromDb(budget.id);
    if (!rendered || rendered.messageId != null) continue;
    const callback = `publish_budget:${budget.id}:${draftVersion(rendered.text)}`;
    for (const adminId of recipients) {
      try {
        await api.sendMessage(adminId, rendered.text, {
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true },
          reply_markup: { inline_keyboard: [[{ text: 'Опубликовать бюджет', callback_data: callback }]] },
        });
        deliveries++;
      } catch (err) {
        failures++;
        log.warn(
          `[notify] не удалось отправить черновик админу ${adminId} (нажал ли он Start у бота?)`,
          (err as Error).message,
        );
      }
    }
    sent++;
  }
  return { sent, deliveries, failures };
}

/** Перерисовать ранее отправленное сообщение сбора (после отметок оплат). */
export async function refreshBudgetMessage(api: Api, budgetId: number): Promise<boolean> {
  const rendered = await renderBudgetFromDb(budgetId);
  if (!rendered || !rendered.chatId || !rendered.messageId) return false;
  try {
    await api.editMessageText(rendered.chatId, rendered.messageId, rendered.text, {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    });
    return true;
  } catch (err) {
    log.warn('[notify] не удалось обновить сообщение сбора', (err as Error).message);
    return false;
  }
}

/** Собрать текст напоминания должникам и их число по бюджету (черновику или опубликованному). */
async function buildDebtorsDraft(
  budgetId: number,
): Promise<{ team: BudgetTeam; text: string; count: number } | null> {
  const budget = await getBudgetById(budgetId);
  if (!budget) return null;
  const debtors = await getDebtors(budgetId);
  const text = buildDebtorsMessage(
    monthLabel(budget.month, budget.year),
    debtors.map((d) => ({ name: d.name, tg_login: d.tg_login, amount: d.amount })),
    payment,
  );
  return { team: budget.team, text, count: debtors.length };
}

/** Отправить напоминание должникам в чат команды. Долги — по любому собранному бюджету. */
export async function sendDebtors(api: Api, budgetId: number): Promise<{ count: number }> {
  const d = await buildDebtorsDraft(budgetId);
  if (!d) throw new Error(`Бюджет #${budgetId} не найден`);
  if (d.count === 0) return { count: 0 };
  const chat = d.team === 'COMMON' ? env.collectionChat : env.chats[d.team];
  await api.sendMessage(chat.chatId, d.text, {
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
    ...(chat.threadId ? { message_thread_id: chat.threadId } : {}),
  });
  return { count: d.count };
}

/**
 * С ноября-2026 собрать должников всех бюджетов месяца в один список и отправить
 * его в общий топик. В ноябре источниками остаются исторические RED/BLACK,
 * начиная с декабря — единственный COMMON-бюджет.
 */
export async function sendMonthlyDebtors(
  api: Api,
  month: number,
  year: number,
): Promise<{ count: number; published: number }> {
  const teams: BudgetTeam[] = usesCommonBudget(month, year) ? ['COMMON'] : TEAMS;
  const budgets = (await Promise.all(teams.map((team) => getBudget(team, month, year))))
    .filter((budget): budget is NonNullable<typeof budget> => budget?.message_id != null);
  if (budgets.length === 0) return { count: 0, published: 0 };

  const combined = new Map<string, { name: string | null; tg_login: string; amount: number }>();
  for (const budget of budgets) {
    for (const debtor of await getDebtors(budget.id)) {
      const key = debtor.tg_login.toLowerCase();
      const previous = combined.get(key);
      combined.set(key, {
        name: previous?.name ?? debtor.name,
        tg_login: previous?.tg_login ?? debtor.tg_login,
        amount: (previous?.amount ?? 0) + Number(debtor.amount),
      });
    }
  }
  const debtors = [...combined.values()].sort((a, b) =>
    formatFullName(a.name).localeCompare(formatFullName(b.name), 'ru'));
  if (debtors.length === 0) return { count: 0, published: budgets.length };

  const chat = env.collectionChat;
  await api.sendMessage(
    chat.chatId,
    buildDebtorsMessage(monthLabel(month, year), debtors, payment),
    {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      ...(chat.threadId ? { message_thread_id: chat.threadId } : {}),
    },
  );
  return { count: debtors.length, published: budgets.length };
}
