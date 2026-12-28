import { createHash } from 'node:crypto';
import { budgetTransaction, query } from '../db/pool.js';
import { listScheduledGamesInRange, getScheduledGameByExternalId, upsertScheduledGame,
  adoptCalendarScheduledGame, recomputeScheduleConflicts } from '../db/repos/scheduledGames.repo.js';
import { listScheduleSources } from '../db/repos/scheduleSources.repo.js';
import { fetchSchedulePage } from '../schedule/parser.js';
import { importCalendarSchedule } from './calendarScheduleImport.service.js';
import { scheduledMatchupKey, matchesScheduledTeam } from '../domain/schedule.js';
import { listPlayers } from '../db/repos/players.repo.js';
import { getTariffs } from '../db/repos/tariffs.repo.js';
import { BudgetValidationError } from '../domain/budget.js';
import { gameStatsRef } from '../gamefee/parser.js';
import { validateGame, type GamePlan } from './gameFee.service.js';
import type { CalendarEvent } from '../google/calendar.js';
import type { Game, ScheduledGame } from '../db/types.js';

const dateOf = (value: string | Date) => value instanceof Date ? value.toISOString().slice(0, 10) : value.slice(0, 10);
export function sourcePeriod(month: number, year: number) {
  const from = new Date(Date.UTC(year, month - 2, 1)).toISOString().slice(0, 10);
  const to = new Date(Date.UTC(year, month - 1, 1)).toISOString().slice(0, 10);
  return { from, to };
}
export function planFingerprint(plan: GamePlan): string {
  return createHash('sha256').update(JSON.stringify({
    ...plan, participants: [...plan.participants].sort((a, b) => a.matched_player_id! - b.matched_player_id!),
  })).digest('hex');
}
function sameIdentity(url: string | null, game: ScheduledGame): boolean {
  if (!url || game.source === 'CALENDAR') return false;
  try {
    const ref = gameStatsRef(url);
    return ref.source === game.source && ref.externalId === game.external_id;
  } catch { return false; }
}
export interface StatsCheck { game: ScheduledGame; plan?: GamePlan; ready: boolean; error: string | null }

interface SourceFailure { team: 'RED' | 'BLACK'; message: string }

/** Обновляет локальное расписание и наблюдения, без внешних записей и начислений. */
async function inspectAutomaticGameStats(
  month: number, year: number, now = new Date(), reader = validateGame,
): Promise<{ checks: StatsCheck[]; sourceErrors: SourceFailure[] }> {
  const sourceErrors: SourceFailure[] = [];
  const { from, to } = sourcePeriod(month, year);
  // История запрашивается заново: матч мог впервые появиться уже завершённым.
  // Здесь нет записей в Google Calendar, Telegram и начислений.
  const sources = await listScheduleSources(true);
  for (const source of sources) {
    try {
    const candidates = await fetchSchedulePage(source.url, source.team, { from, to });
    for (const candidate of candidates) {
      const existing = await getScheduledGameByExternalId(source.source, candidate.external_id);
      if (!existing) {
        const manual = (await listScheduledGamesInRange(source.team, from, to)).filter((g) =>
          g.source === 'CALENDAR' && dateOf(g.game_date) === candidate.game_date &&
          scheduledMatchupKey(g.team_a, g.team_b) === scheduledMatchupKey(candidate.team_a, candidate.team_b));
        if (manual.length > 1) throw new Error('Несколько календарных записей матча; сначала устрани дубли');
        if (manual.length === 1) await adoptCalendarScheduledGame(manual[0]!.id, source.source, candidate.external_id);
      }
      await upsertScheduledGame(candidate);
    }
    } catch (err) { sourceErrors.push({ team: source.team, message: `${source.source}: ${(err as Error).message}` }); }
  }
  if (sources.length) await recomputeScheduleConflicts();
  const rows = (await Promise.all(['RED', 'BLACK'].map((team) =>
    listScheduledGamesInRange(team as 'RED' | 'BLACK', from, to)))).flat();
  const roster = await listPlayers();
  const tariffs = await getTariffs();
  const results: StatsCheck[] = [];
  for (const game of rows) {
    let plan: GamePlan | undefined;
    let error: string | null = null;
    try {
      if (!game.present_in_source) throw new Error('Матч исчез из источника; проверь отмену или перенос');
      if (dateOf(game.game_date) >= now.toLocaleDateString('en-CA', { timeZone: 'Europe/Moscow' })) {
        throw new Error('Матч ещё не завершился или сыгран сегодня');
      }
      if (game.source === 'CALENDAR' || !game.details_url) throw new Error('Нет ссылки лиги на протокол; внеси игру вручную');
      const ref = gameStatsRef(game.details_url);
      if (ref.source !== game.source || ref.externalId !== game.external_id) throw new Error('ID протокола не совпадает с расписанием');
      if (game.coach_conflict && game.coach_present === null) throw new Error('Не решён конфликт тренера');
      const result = await reader(game.details_url, game.team, dateOf(game.game_date), roster, tariffs, true);
      if (!result.ok) throw new Error(result.errors.join('; '));
      const verified = result.plan;
      plan = verified;
      if (plan.date !== dateOf(game.game_date) ||
          ![game.team_a, game.team_b].some((name) => matchesScheduledTeam(name, verified.teamName)) ||
          ![game.team_a, game.team_b].some((name) => matchesScheduledTeam(name, verified.opponent ?? ''))) {
        throw new Error('Дата или команды протокола отличаются от расписания');
      }
      if (!Number.isSafeInteger(plan.fee) || plan.fee < 0) throw new Error('Некорректная сумма взноса');
    } catch (err) { error = (err as Error).message; plan = undefined; }
    const fingerprint = plan ? planFingerprint(plan) : null;
    await query(
      `insert into game_stats_checks (scheduled_game_id, fingerprint, stable_since, checked_at, plan, error)
       values ($1,$2,$3,$3,$4,$5)
       on conflict (scheduled_game_id) do update set
         stable_since = case when game_stats_checks.fingerprint = excluded.fingerprint
           then game_stats_checks.stable_since else excluded.stable_since end,
         fingerprint = excluded.fingerprint, checked_at = excluded.checked_at,
         plan = excluded.plan, error = excluded.error`,
      [game.id, fingerprint, now.toISOString(), plan ? JSON.stringify(plan) : null, error],
    );
    results.push({ game, plan, ready: !!plan && error === null, error });
  }
  return { checks: results, sourceErrors };
}

export async function checkAutomaticGameStats(
  month: number, year: number, now = new Date(), reader = validateGame,
): Promise<StatsCheck[]> {
  const result = await inspectAutomaticGameStats(month, year, now, reader);
  if (result.sourceErrors.length) throw new Error(result.sourceErrors.map((e) => e.message).join('; '));
  return result.checks;
}

export class GameStatsNotReadyError extends Error {
  constructor(public readonly warnings: string[]) {
    super(`Статистика игр не готова. ${warnings.join('; ')}`);
    this.name = 'GameStatsNotReadyError';
  }
}

/** Сохраняет готовые матчи; пробелы остаются предупреждениями и блокируют публикацию. */
export async function importAutomaticGameStats(month: number, year: number, events: CalendarEvent[], verifyOnly = false): Promise<void> {
  const { from, to } = sourcePeriod(month, year);
  const calendarWarnings: string[] = [];
  for (const team of ['RED', 'BLACK'] as const) {
    const calendar = await importCalendarSchedule(team, new Date(from), new Date(to),
      async () => events.filter((e) => e.team === team));
    calendarWarnings.push(...calendar.errors.map((e) => `Нет проверенного протокола: ${e}`));
  }
  const { checks, sourceErrors } = await inspectAutomaticGameStats(month, year);
  const warnings = await budgetTransaction(async (client) => {
    const published = await client.query('select id from budgets where month=$1 and year=$2 and message_id is not null', [month, year]);
    if (!verifyOnly && published.rows.length) throw new Error('Опубликованный бюджет нельзя менять');
    const existing = (await client.query<Game>('select * from games')).rows;
    const errors: string[] = [];
    const pending: string[] = [...calendarWarnings];
    const additions: GamePlan[] = [];
    const updates: { id: number; plan: GamePlan }[] = [];
    for (const failure of sourceErrors) {
      const calendarGames = events.filter((e) => e.team === failure.team &&
        (e.tags.TYPE === 'GAME' || e.tags.TYPE === 'FRIENDLY'));
      const known = checks.filter((c) => c.game.team === failure.team);
      const manualCoverage = calendarGames.length > 0 && calendarGames.every((e) =>
        existing.filter((g) => g.event_uid === e.uid && g.month === month && g.year === year &&
          !(g as Game & { automatic_stats_fingerprint?: string }).automatic_stats_fingerprint).length === 1) &&
        known.every((c) => existing.filter((g) => (sameIdentity(g.stat_url,c.game) ||
          (c.game.calendar_event_id && g.event_uid === c.game.calendar_event_id)) &&
          g.month === month && g.year === year &&
          !(g as Game & { automatic_stats_fingerprint?: string }).automatic_stats_fingerprint).length === 1);
      if (!manualCoverage) pending.push(`${failure.message}. Для ручного расчёта свяжи каждую известную игру с проверенным составом`);
    }
    for (const g of existing.filter((g) => g.month === month && g.year === year &&
      (g as Game & { automatic_stats_fingerprint?: string }).automatic_stats_fingerprint)) {
      if (!checks.some((c) => sameIdentity(g.stat_url, c.game))) {
        pending.push(`Игра #${g.id}: исчезла из расписания прошлого месяца; проверь перенос или отмену`);
      }
    }
    const matchups = new Set<string>();
    for (const c of checks) {
      const key = `${c.game.team}:${dateOf(c.game.game_date)}:` +
        [c.game.team_a.trim().toLowerCase(), c.game.team_b.trim().toLowerCase()].sort().join(':');
      if (matchups.has(key)) errors.push(`${c.game.team} ${dateOf(c.game.game_date)}: дубли матча в расписании`);
      matchups.add(key);
    }
    for (const check of checks) {
      const matches = existing.filter((g) => sameIdentity(g.stat_url, check.game) ||
        (check.game.calendar_event_id && g.event_uid === check.game.calendar_event_id));
      if (matches.length > 1) { errors.push(`Матч #${check.game.external_id}: несколько начислений`); continue; }
      if (matches.length === 1) {
        const g = matches[0]!;
        if (g.month !== month || g.year !== year) errors.push(`Матч #${check.game.external_id} уже отнесён к другому бюджету`);
        const fingerprint = (g as Game & { automatic_stats_fingerprint?: string }).automatic_stats_fingerprint;
        if (fingerprint) {
          if (!check.ready || !check.plan) pending.push(`Матч #${check.game.external_id}: ${check.error ?? 'не удалось проверить протокол'}`);
          else if (fingerprint !== planFingerprint(check.plan)) {
            if (verifyOnly) errors.push(`Матч #${check.game.external_id}: протокол или тариф изменился; пересобери и проверь бюджет`);
            else updates.push({ id: g.id, plan: check.plan });
          }
        }
        // Ручной ввод остаётся явным решением администратора; автоматизация его не заменяет.
        continue;
      }
      if (!check.ready || !check.plan) pending.push(`${dateOf(check.game.game_date)} ${check.game.team_a} vs ${check.game.team_b}: ${check.error}`);
      else additions.push(check.plan);
    }
    for (const event of events.filter((e) => e.tags.TYPE === 'GAME' || e.tags.TYPE === 'FRIENDLY')) {
      if (!checks.some((c) => c.game.calendar_event_id === event.uid) &&
          !existing.some((g) => g.event_uid === event.uid && g.month === month && g.year === year)) {
        pending.push(`${event.summary}: нет проверенного протокола или связанной ручной игры`);
      }
    }
    if (errors.length) throw new Error(`Ошибка учёта игр. ${errors.join('; ')}`);
    if (verifyOnly && additions.length) throw new BudgetValidationError('Появились новые игры. Пересобери и проверь бюджет');
    if (!verifyOnly) {
      for (const { id, plan } of updates) {
        await client.query(
          `update games set event_uid=$2,team=$3,opponent=$4,played_on=$5,stat_url=$6,fee_per_player=$7,
           participants=$8,coach_present=$9,automatic_stats_fingerprint=$10 where id=$1`,
          [id,plan.calendarEventId,plan.team,plan.opponent,plan.date,plan.url,plan.fee,
            JSON.stringify(plan.participants),plan.coachPresent,planFingerprint(plan)],
        );
      }
      for (const plan of additions) {
        await client.query(
          `insert into games (event_uid,team,opponent,played_on,stat_url,fee_per_player,participants,coach_present,judge,month,year,automatic_stats_fingerprint)
           values ($1,$2,$3,$4,$5,$6,$7,$8,false,$9,$10,$11)`,
          [plan.calendarEventId, plan.team, plan.opponent, plan.date, plan.url, plan.fee,
            JSON.stringify(plan.participants), plan.coachPresent, month, year, planFingerprint(plan)],
        );
      }
    }
    return pending;
  });
  if (warnings.length) throw new GameStatsNotReadyError(warnings);
}

/** Сохранённые результаты для админки: открытие страницы не обращается к сайтам. */
export async function listAutomaticStatsStatus(month: number, year: number) {
  const { from, to } = sourcePeriod(month, year);
  return (await query<{ source: ScheduledGame['source']; team: string; team_a: string; team_b: string; external_id: string;
    details_url: string | null; calendar_event_id: string | null; game_date: string | Date; game_time: string | null;
    error: string | null; checked_at: string | Date | null; stable_since: string | Date | null; plan: GamePlan | null }>(
    `select s.source,s.team,s.team_a,s.team_b,s.external_id,s.details_url,s.calendar_event_id,s.game_date,s.game_time,
       c.error,c.checked_at,c.stable_since,c.plan
     from scheduled_games s left join game_stats_checks c on c.scheduled_game_id=s.id
     where s.game_date >= $1 and s.game_date < $2 order by s.game_date,s.id`, [from,to])).rows;
}
