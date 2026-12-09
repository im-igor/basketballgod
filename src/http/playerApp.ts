import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import type { Bot } from 'grammy';
import { env } from '../config/env.js';
import { getByLogin, getByTelegramUserId, getPlayerApplicationByTelegramId, savePlayerApplication, updatePlayerProfile, bindPlayerTelegramId } from '../db/repos/players.repo.js';
import { getCharges, listBudgets } from '../db/repos/budgets.repo.js';
import { listScheduledGamesInRange } from '../db/repos/scheduledGames.repo.js';
import { listPollsAndPlayerVotes } from '../db/repos/polls.repo.js';
import { listEvents } from '../google/calendar.js';
import type { Player, PlayerApplication, Team } from '../db/types.js';
import { composeRosterName } from '../domain/playerName.js';

type TelegramUser = { id: number; username?: string; first_name?: string; last_name?: string };
type AppRequest = { headers: { 'x-telegram-init-data'?: string } };

function verifiedTelegramUser(initData: string | undefined): TelegramUser | null {
  if (!initData) return null;
  const params = new URLSearchParams(initData);
  const supplied = params.get('hash');
  const authDate = Number(params.get('auth_date'));
  if (!supplied || !/^[a-f0-9]{64}$/i.test(supplied) || !Number.isFinite(authDate)) return null;
  const now = Math.floor(Date.now() / 1000);
  if (authDate > now + 60 || now - authDate > 6 * 60 * 60) return null;
  const checkString = [...params.entries()]
    .filter(([key]) => key !== 'hash')
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(env.TELEGRAM_BOT_TOKEN).digest();
  const expected = createHmac('sha256', secret).update(checkString).digest();
  const actual = Buffer.from(supplied, 'hex');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  try {
    const user = JSON.parse(params.get('user') ?? '') as TelegramUser;
    return Number.isSafeInteger(user.id) && user.id > 0 ? user : null;
  } catch {
    return null;
  }
}

function dateInMoscow(date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date);
}

function shiftDate(iso: string, days: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function dateOnly(value: string | Date | null): string {
  if (!value) return '';
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
}

function isValidBirthDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value && value <= dateInMoscow();
}

function messageLink(chatId: number, messageId: number): string | null {
  const id = String(chatId);
  if (!id.startsWith('-100')) return null;
  return `https://t.me/c/${id.slice(4)}/${messageId}`;
}

function asSafeProfile(player: Player | null, application: PlayerApplication | null, telegramUsername?: string) {
  const source = player ?? application;
  if (!source) return null;
  return {
    name: source.name,
    surname: source.surname ?? '',
    first_name: source.first_name ?? '',
    patronymic: source.patronymic ?? '',
    tg_login: telegramUsername ? `@${telegramUsername}` : player?.tg_login ?? application?.tg_login ?? '',
    height_cm: source.height_cm,
    weight_kg: source.weight_kg,
    birth_date: dateOnly(source.birth_date),
    shirt_size: source.shirt_size,
    shorts_size: source.shorts_size,
    personal_email: source.personal_email,
    jersey_number: player?.jersey_number ?? null,
    uniform_issued: player?.uniform_issued ?? false,
    team: player?.team ?? application?.requested_team ?? null,
    application_status: application?.status ?? null,
  };
}

const PAGE = readFileSync(new URL('./player-app.html', import.meta.url), 'utf8');

export function registerPlayerAppRoutes(app: FastifyInstance, _bot: Bot): void {
  app.get('/player-app', async (_req, reply) => reply.type('text/html; charset=utf-8').header('Cache-Control', 'no-store').send(PAGE));

  const resolvePlayer = async (user: TelegramUser): Promise<Player | null> => {
    const linked = await getByTelegramUserId(user.id);
    if (linked || !user.username) return linked;
    const candidate = await getByLogin(`@${user.username}`);
    if (!candidate || candidate.tg_user_id !== null) return null;
    await bindPlayerTelegramId(candidate.id, user.id);
    return getByTelegramUserId(user.id);
  };

  app.get('/api/player-app/data', async (req, reply) => {
    const user = verifiedTelegramUser((req as AppRequest).headers['x-telegram-init-data']);
    if (!user) return reply.code(401).send({ error: 'Не удалось проверить Telegram. Открой Mini App из Telegram.' });
    reply.header('Cache-Control', 'no-store');
    const player = await resolvePlayer(user);
    const application = await getPlayerApplicationByTelegramId(user.id);
    const teamValues: Team[] = player?.team === 'RED' ? ['RED'] : player?.team === 'BLACK' ? ['BLACK']
      : player?.team === 'BOTH' ? ['RED', 'BLACK'] : [];
    const today = dateInMoscow();
    const dow = new Date(`${today}T12:00:00Z`).getUTCDay();
    const monday = shiftDate(today, dow === 0 ? -6 : 1 - dow);
    const nextMonday = shiftDate(monday, 7);
    const timeMin = new Date(`${monday}T00:00:00+03:00`);
    const timeMax = new Date(`${nextMonday}T00:00:00+03:00`);
    // Тренировки дублируются ботом в чаты обеих команд, поэтому показываем события обоих календарей;
    // игры оставляем только для команды игрока.
    const calendarTeams: Team[] = ['RED', 'BLACK'];
    const calendarEvents = (await Promise.all(calendarTeams.map(async (team) => {
      try {
        return (await listEvents(team, timeMin, timeMax))
          .filter((event) => event.tags.TYPE === 'TRAINING'
            || (teamValues.includes(team) && ['GAME', 'FRIENDLY'].includes(event.tags.TYPE ?? '')))
          .map((event) => ({ ...event, key: `${team}:${event.uid}` }));
      } catch {
        return [];
      }
    }))).flat();
    const games = (await Promise.all(teamValues.map((team) => listScheduledGamesInRange(team, today, nextMonday)))).flat();
    const calendarKeys = new Set(calendarEvents.map((event) => event.key));
    const fallbackGames = games.filter((game) => game.calendar_event_id
      && !calendarKeys.has(`${game.team}:${game.calendar_event_id}`));
    const pollKeys = [...calendarEvents.map((event) => ({ team: event.team, uid: event.uid })),
      ...fallbackGames.flatMap((game) => game.calendar_event_id ? [{ team: game.team, uid: game.calendar_event_id }] : [])];
    const pollUids = [...new Set(pollKeys.map((event) => event.uid))];
    const polls = player ? await listPollsAndPlayerVotes({ teams: calendarTeams, eventUids: pollUids, telegramUserId: user.id }) : [];
    const byEvent = new Map<string, typeof polls[number]>();
    for (const poll of polls) if (!byEvent.has(`${poll.team}:${poll.event_uid}`)) byEvent.set(`${poll.team}:${poll.event_uid}`, poll);
    const calendarSchedule = calendarEvents.map((event) => {
      const poll = byEvent.get(event.key);
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: env.TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
      }).formatToParts(new Date(event.start));
      const value = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
      return {
        key: event.key, date: event.startDateTime ? `${value('year')}-${value('month')}-${value('day')}` : event.start.slice(0, 10),
        time: event.startDateTime ? `${value('hour')}:${value('minute')}` : null,
        location: event.location, title: event.summary, start: event.start,
        vote: poll?.option_ids?.map((id) => poll.options[id]).filter(Boolean) ?? null,
        pollLink: poll?.message_id ? messageLink(poll.chat_id, poll.message_id) : null,
      };
    });
    const fallbackSchedule = fallbackGames.map((game) => {
      const poll = game.calendar_event_id ? byEvent.get(`${game.team}:${game.calendar_event_id}`) : undefined;
      return {
        key: `${game.team}:${game.calendar_event_id}`, date: dateOnly(game.game_date), time: game.game_time,
        location: game.location, title: `${game.team_a} — ${game.team_b}`, start: `${dateOnly(game.game_date)}T${game.game_time ?? '23:59'}`,
        vote: poll?.option_ids?.map((id) => poll.options[id]).filter(Boolean) ?? null,
        pollLink: poll?.message_id ? messageLink(poll.chat_id, poll.message_id) : null,
      };
    });
    const schedule = [...calendarSchedule, ...fallbackSchedule]
      .filter((event) => event.date >= today)
      .sort((a, b) => `${a.date} ${a.time ?? ''}`.localeCompare(`${b.date} ${b.time ?? ''}`));
    const month = Number(today.slice(5, 7));
    const year = Number(today.slice(0, 4));
    let contribution: Record<string, unknown> | null = null;
    if (player) {
      const budgets = await listBudgets();
      const candidates = budgets.filter((b) => b.month === month && b.year === year && b.message_id != null
        && (b.team === 'COMMON' || teamValues.includes(b.team)));
      candidates.sort((a, b) => Number(b.team === 'COMMON') - Number(a.team === 'COMMON'));
      for (const budget of candidates) {
        const charge = (await getCharges(budget.id)).find((c) => c.player_id === player.id || c.tg_login.toLowerCase() === player.tg_login.toLowerCase());
        if (!charge) continue;
        contribution = {
          amount: Number(charge.amount), paid: charge.paid,
          period: `${String(month).padStart(2, '0')}.${year}`,
          link: budget.chat_id && budget.message_id ? messageLink(budget.chat_id, budget.message_id) : null,
        };
        break;
      }
    }
    return { profile: asSafeProfile(player, application, user.username), hasPlayer: Boolean(player), application: application ? { status: application.status } : null, events: schedule, contribution };
  });

  app.post('/api/player-app/profile', async (req, reply) => {
    const user = verifiedTelegramUser((req as AppRequest).headers['x-telegram-init-data']);
    if (!user) return reply.code(401).send({ error: 'Не удалось проверить Telegram. Открой Mini App из Telegram.' });
    const body = req.body as Record<string, unknown>;
    const surname = typeof body.surname === 'string' ? body.surname.trim() : '';
    const firstName = typeof body.first_name === 'string' ? body.first_name.trim() : '';
    const patronymicValue = typeof body.patronymic === 'string' ? body.patronymic.trim() : '';
    const patronymic = patronymicValue || null;
    const name = composeRosterName({ surname, first_name: firstName, patronymic: patronymic ?? '' });
    const heightCm = Number(body.height_cm);
    const weightKg = Number(body.weight_kg);
    const birthDate = typeof body.birth_date === 'string' ? body.birth_date : '';
    const shirtSize = typeof body.shirt_size === 'string' ? body.shirt_size.trim() : '';
    const shortsSize = typeof body.shorts_size === 'string' ? body.shorts_size.trim() : '';
    const email = typeof body.personal_email === 'string' ? body.personal_email.trim() : '';
    const team = body.team === 'BLACK' ? 'BLACK' : body.team === 'RED' ? 'RED' : null;
    const player = await resolvePlayer(user);
    if (!surname || surname.length > 80 || !firstName || firstName.length > 80
      || (patronymic?.length ?? 0) > 80 || !Number.isInteger(heightCm) || heightCm < 120 || heightCm > 230
      || !Number.isFinite(weightKg) || weightKg < 35 || weightKg > 250 || !isValidBirthDate(birthDate)
      || !shirtSize || shirtSize.length > 30 || !shortsSize || shortsSize.length > 30
      || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 || (!player && !team)) {
      return reply.code(400).send({ error: 'Проверь поля анкеты и выбранную команду.' });
    }
    const requestedLogin = user.username ? `@${user.username}` : player?.tg_login ?? `tgid_${user.id}`;
    const loginOwner = user.username ? await getByLogin(requestedLogin) : null;
    const tgLogin = loginOwner && loginOwner.id !== player?.id ? `tgid_${user.id}` : requestedLogin;
    const input = { name, surname, first_name: firstName, patronymic, height_cm: heightCm, weight_kg: weightKg, birth_date: birthDate,
      shirt_size: shirtSize, shorts_size: shortsSize, personal_email: email };
    if (player) {
      const updated = await updatePlayerProfile({ id: player.id, tgLogin, ...input });
      return { status: 'saved', profile: asSafeProfile(updated, null, user.username) };
    }
    const application = await savePlayerApplication({ tgUserId: user.id, tgLogin, name, surname, firstName, patronymic, team: team!,
      heightCm, weightKg, birthDate, shirtSize, shortsSize, email });
    return { status: application.status.toLowerCase() };
  });
}
