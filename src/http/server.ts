import { PAYOUT_LOADER_SCRIPT } from './payoutLoader.js';
import { createTelegramHealthCheck } from '../services/telegramHealth.service.js';
import { publicationBlockReasons, publicationErrorMessage } from './publicationError.js';
import { gameStatsRef } from '../gamefee/parser.js';
import { pollScheduleContext, scheduledPollStatus } from '../domain/pollSchedule.js';
import { getCronJobWindow } from '../db/repos/cronJobWindows.repo.js';
import { checkAutomaticGameStats, listAutomaticStatsStatus, sourcePeriod } from '../services/automaticGameStats.service.js';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import formbody from '@fastify/formbody';
import { webhookCallback, type Bot } from 'grammy';
import { env } from '../config/env.js';
import { log } from '../util/logger.js';
import { layout, esc, teamBadge, activeBadge, sortHeader, progressBar } from './views.js';
import { manualPlayerField } from './manualPlayerField.js';
import { MANUAL_PLAYER_TOKEN } from '../domain/manualRoster.js';
import { registerExtraFeeRoutes } from './extraFees.js';
import { registerBackupRoutes } from './backups.js';
import { normalizeLogin, parseBudgetArgs } from '../util/args.js';
import { computeActivityDates, reconcileActivityDates } from '../domain/activity.js';
import { isPlayerStatus, playerStatus, playerStatusLabel } from '../domain/playerStatus.js';
import {
  listPlayers,
  getByLogin,
  getPlayerById,
  upsertPlayer,
  listPlayerApplications,
  reviewPlayerApplication,
  updatePlayerUniform,
  setActive,
  setPlayerEmployee,
  setPlayerNotes,
  setPlayerStatus,
  deletePlayer,
} from '../db/repos/players.repo.js';
import { getTariffs, updateTariffs } from '../db/repos/tariffs.repo.js';
import { getCronConfig, updateCronConfig } from '../db/repos/cronConfig.repo.js';
import { listTags, upsertTag, deleteTag } from '../db/repos/tags.repo.js';
import {
  listBudgets,
  getBudget,
  getBudgetById,
  getCharges,
  getChargesForBudgets,
  getChargeById,
  setChargePaid,
  deleteBudget,
  deleteDraftMonth,
} from '../db/repos/budgets.repo.js';
import { listAllGamesForMonth, listGamesByPlayedMonth, deleteGameById } from '../db/repos/games.repo.js';
import { listExtraFees } from '../db/repos/extraFees.repo.js';
import { getMonthlyPayout, listMonthlyPayouts } from '../db/repos/monthlyPayouts.repo.js';
import { listPayoutTransfers, setPayoutTransfer } from '../db/repos/payoutTransfers.repo.js';
import { calculateMonthlyPayoutPreview } from '../services/monthlyPayout.service.js';
import { listScheduledGames, listScheduleDuplicateGroups, listScheduledGamesInRange } from '../db/repos/scheduledGames.repo.js';
import { listScheduleSources, upsertScheduleSource } from '../db/repos/scheduleSources.repo.js';
import { buildAndSaveBudgets, recalcBudget, updateBudgetCorrection } from '../services/budget.service.js';
import { correctionNote, isLegacyAutoCorrectionNote } from '../domain/budgetCorrections.js';
import {
  registerManualGame,
  recomputeGameFee,
  registerValidatedGames,
  validateGame,
  type GamePlan,
} from '../services/gameFee.service.js';
import { importSchedule, setScheduleCoachDecision, syncKnownLeagueGames } from '../services/scheduleImport.service.js';
import {
  refreshScheduleSource, refreshScheduleSourceWithPolls, refreshCalendarSchedules,
} from '../services/scheduleRefresh.service.js';
import {
  deleteScheduledGameWithArtifacts,
  notifyScheduleDuplicatesToAdmins,
} from '../services/scheduleDuplicate.service.js';
import { scheduleSourceForUrl } from '../schedule/parser.js';
import { reloadScheduler } from '../scheduler/cron.js';
import {
  sendBudgetToChat,
  refreshBudgetMessage,
  sendDebtors,
  sendMonthlyDebtors,
  sendBudgetDraftsByMonth,
  renderBudgetFromDb,
} from '../services/notify.service.js';
import { sendWeeklyPolls } from '../services/poll.service.js';
import { clearMemberTag, syncMemberTags } from '../services/memberTags.service.js';
import type { ChatStatus } from '../services/chatCheck.service.js';
import { monthLabel, isoToRu } from '../domain/dates.js';
import { formatFullName } from '../domain/messages.js';
import { composeRosterName, splitRosterName } from '../domain/playerName.js';
import { sharedCoachBudgetsReady, usesCommonBudget, usesSharedCoach, usesUnifiedDebtorReminder } from '../domain/budget.js';
import type { Team, Player, PlayerTeam, BudgetTeam, Charge, Budget, BudgetCorrection, MonthlyPayout, MonthlyPayoutItem, PayoutTransfer, PayoutRecipient, ScheduleSource } from '../db/types.js';
import { registerPlayerAppRoutes } from './playerApp.js';

const COOKIE = 'bbg_auth';
const PUBLIC = new Set(['/login', '/healthz']);
const SCHEDULE_IMPORT_INTERVALS = [15, 30, 60, 120, 240, 360, 720, 1440] as const;
const SCHEDULE_SOURCE_TEAMS: Record<ScheduleSource, Team> = { LCHB: 'RED', MLBL: 'BLACK' };
const MONTHS_IN_PREPOSITIONAL = [
  'январе', 'феврале', 'марте', 'апреле', 'мае', 'июне',
  'июле', 'августе', 'сентябре', 'октябре', 'ноябре', 'декабре',
] as const;
const scheduleIntervalLabel = (minutes: number): string => minutes < 60
  ? `${minutes} мин.`
  : minutes === 1440 ? '1 сутки' : `${minutes / 60} ч.`;

function isAuthed(req: FastifyRequest): boolean {
  const raw = req.cookies[COOKIE];
  if (!raw) return false;
  const r = req.unsignCookie(raw);
  return r.valid && r.value === '1';
}

function redirect(reply: FastifyReply, to: string, msg?: string): FastifyReply {
  const [rawPath, anchor] = to.split('#', 2);
  const path = rawPath ?? to;
  const url = msg ? `${path}${path.includes('?') ? '&' : '?'}msg=${encodeURIComponent(msg)}${anchor ? `#${anchor}` : ''}` : to;
  return reply.redirect(url);
}

function html(reply: FastifyReply, body: string): FastifyReply {
  return reply.type('text/html; charset=utf-8').send(body);
}

export async function buildServer(bot: Bot) {
  const app = Fastify({ logger: false, bodyLimit: 1_000_000 });
  await app.register(cookie, { secret: env.SESSION_SECRET });
  await app.register(formbody);

  const api = bot.api;

  // Telegram webhook (если включён режим webhook)
  if (env.TELEGRAM_USE_WEBHOOK && env.WEBHOOK_SECRET) {
    app.post(`/webhook/${env.WEBHOOK_SECRET}`, webhookCallback(bot, 'fastify'));
  }

  app.get('/healthz', async () => ({ ok: true }));

  // Авторизация на все остальные маршруты
  app.addHook('preHandler', async (req, reply) => {
    const path = req.url.split('?')[0] ?? '/';
    if (PUBLIC.has(path) || path.startsWith('/webhook/') || path === '/player-app' || path.startsWith('/api/player-app/')) return;
    if (!isAuthed(req)) {
      redirect(reply, '/login');
    }
  });

  registerPlayerAppRoutes(app, bot);

  // ── Login ────────────────────────────────────────────────
  const checkTelegramHealth = createTelegramHealthCheck(api);
  app.get('/api/telegram-status', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const force = (req.query as { refresh?: string }).refresh === '1';
    return checkTelegramHealth(force);
  });

  registerExtraFeeRoutes(app);
  registerBackupRoutes(app);

  app.get('/login', async (req, reply) => {
    const err = (req.query as Record<string, string>).err ? '<p class="badge no">Неверный логин или пароль</p>' : '';
    const body = `<div class="login-wrap card">
      <h1>Вход</h1>${err}
      <form method="post" action="/login">
        <label>Логин</label><input name="username" autocomplete="username">
        <label style="margin-top:8px">Пароль</label><input type="password" name="password" autocomplete="current-password">
        <button style="margin-top:12px;width:100%">Войти</button>
      </form></div>`;
    return html(reply, layout('Вход', body, { nav: false }));
  });

  app.post('/login', async (req, reply) => {
    const b = req.body as { username?: string; password?: string };
    if (b.username === env.ADMIN_USERNAME && b.password === env.ADMIN_PASSWORD) {
      reply.setCookie(COOKIE, '1', {
        signed: true,
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        maxAge: 60 * 60 * 24 * 7,
      });
      return redirect(reply, '/');
    }
    return redirect(reply, '/login?err=1');
  });

  app.post('/logout', async (_req, reply) => {
    reply.clearCookie(COOKIE, { path: '/' });
    return redirect(reply, '/login');
  });

  // ── Dashboard ────────────────────────────────────────────
  app.get('/', async (req, reply) => {
    const msg = (req.query as Record<string, string>).msg;
    const body = `<h1>Панель управления</h1>
      <div class="card"><h2>Быстрые действия</h2>
        <div class="row">
          <form method="post" action="/polls/run/training"><button>Разослать опросы на тренировки</button></form>
          <form method="post" action="/polls/run/game"><button>Разослать опросы на игры</button></form>
          <a class="button ghost" href="/budgets/new">Собрать бюджет</a>
        </div>
      </div>
      <div class="card muted">«Расчеты» — создание и редактирование черновиков, публикация сборов, оплаты игроков и начисления тренеру и за зал.</div>`;
    return html(reply, layout('Главная', body, { flash: msg }));
  });

  // ── Players (источник правды — БД) ───────────────────────
  // date-значение из БД (Date или ISO-строка) → YYYY-MM-DD для input[type=date].
  const isoDate = (v: string | Date | null | undefined): string => {
    if (!v) return '';
    if (v instanceof Date) {
      const mm = String(v.getMonth() + 1).padStart(2, '0');
      const dd = String(v.getDate()).padStart(2, '0');
      return `${v.getFullYear()}-${mm}-${dd}`;
    }
    return String(v).slice(0, 10);
  };

  // Полная форма игрока (добавление/редактирование). Пишет в БД.
  const playerForm = (p?: Player): string => {
    const sel = (t: PlayerTeam) => (p?.team === t ? 'selected' : '');
    const chk = (b: boolean) => (b ? 'checked' : '');
    const nameParts = splitRosterName(p?.name);
    return `<form method="post" action="/players">
      <input type="hidden" name="orig_login" value="${esc(p?.tg_login ?? '')}">
      <div class="row">
        <div><label>Фамилия</label><input name="surname" value="${esc(p?.surname ?? nameParts.surname)}" required></div>
        <div><label>Имя</label><input name="first_name" value="${esc(p?.first_name ?? nameParts.first_name)}" required></div>
        <div><label>Отчество</label><input name="patronymic" value="${esc(p?.patronymic ?? nameParts.patronymic)}"></div>
      </div>
      <div class="row" style="margin-top:8px">
        <div><label>tg_login</label><input name="tg_login" value="${esc(p?.tg_login ?? '')}" placeholder="@login" required></div>
        <div><label>Команда</label><select name="team"><option value="RED" ${sel('RED')}>Red</option><option value="BLACK" ${sel('BLACK')}>Black</option><option value="BOTH" ${sel('BOTH')}>Black/Red</option><option value="NONE" ${sel('NONE')}>Active (без заявки)</option></select></div>
        <div style="flex:0"><label>Сотрудник</label><input type="checkbox" name="is_employee" value="yes" ${chk(p?.is_employee ?? false)} style="width:auto"></div>
        <div style="flex:0"><label>Активен</label><input type="checkbox" name="active" value="yes" ${chk(p?.active ?? true)} style="width:auto"></div>
        <div><label>Активен с</label><input name="active_from" type="date" value="${esc(isoDate(p?.active_from))}"></div>
        <div><label>Активен по</label><input name="active_to" type="date" value="${esc(isoDate(p?.active_to))}"></div>
      </div>
      <div class="row" style="margin-top:8px">
        <div><label>Заметки</label><input name="notes" value="${esc(p?.notes ?? '')}"></div>
        <div style="flex:0"><label>&nbsp;</label><button>Сохранить</button></div>
      </div>
    </form>`;
  };

  // Компараторы для сортировки списка игроков по колонкам таблицы.
  const PLAYER_SORTS: Record<string, (a: Player, b: Player) => number> = {
    name: (a, b) => a.name.localeCompare(b.name, 'ru'),
    tg_login: (a, b) => a.tg_login.localeCompare(b.tg_login, 'ru'),
    team: (a, b) => a.team.localeCompare(b.team),
    active: (a, b) => Number(a.active) - Number(b.active),
    status: (a, b) => playerStatusLabel(a).localeCompare(playerStatusLabel(b)),
    is_employee: (a, b) => Number(a.is_employee) - Number(b.is_employee),
    active_from: (a, b) => isoDate(a.active_from).localeCompare(isoDate(b.active_from)),
    active_to: (a, b) => isoDate(a.active_to).localeCompare(isoDate(b.active_to)),
  };

  const CHAT_STATUS_ORDER: Record<ChatStatus, number> = {
    member: 0,
    left: 1,
    missing_id: 2,
    check_error: 3,
  };
  const playerChatBadge = (status: ChatStatus): string => {
    if (status === 'member') return '<span class="badge yes" data-chat-status="member">В чате</span>';
    if (status === 'left') return '<span class="badge no" data-chat-status="left">Не в чате</span>';
    if (status === 'missing_id') {
      return '<span class="badge black" data-chat-status="missing_id" title="Игроку нужно нажать Start у бота, чтобы привязать Telegram ID">Нет Telegram ID</span>';
    }
    return '<span class="badge black" data-chat-status="check_error" title="Telegram не дал проверить участника">Не проверено</span>';
  };

  // Telegram calls are best-effort metadata syncs. Never hold an admin form
  // response open while waiting for Bot API network calls or rate limits.
  const syncTagsInBackground = (players: Player[], operation: string): void => {
    setImmediate(() => {
      void syncMemberTags(api, players).catch((err) => {
        log.warn(`[players] фоновая синхронизация тегов после ${operation} не удалась`, (err as Error).message);
      });
    });
  };

  // Клиентский фильтр списка игроков: контекстный поиск по ФИО + скрытие неактивных.
  // Работает поверх серверной сортировки, состояние чекбокса помним в localStorage.
  const playersFilterScript = `(function(){
    var search = document.getElementById('player-search');
    var hide = document.getElementById('hide-inactive');
    var empty = document.getElementById('player-empty');
    document.querySelectorAll('[data-player-note-dialog]').forEach(function(button){
      button.addEventListener('click', function(){
        var dialog = document.getElementById(button.dataset.playerNoteDialog || '');
        if (dialog && typeof dialog.showModal === 'function') dialog.showModal();
      });
    });
    document.querySelectorAll('[data-close-player-note]').forEach(function(button){
      button.addEventListener('click', function(){
        var dialog = button.closest('dialog');
        if (dialog) dialog.close();
      });
    });
    if (!search || !hide) return;
    var rows = Array.prototype.slice.call(document.querySelectorAll('.players-table tbody tr'));
    var KEY = 'bbg_hide_inactive';
    hide.checked = localStorage.getItem(KEY) === '1';
    function apply(){
      var q = (search.value || '').trim().toLowerCase();
      var hideInactive = hide.checked;
      var shown = 0;
      rows.forEach(function(tr){
        var name = tr.getAttribute('data-name') || '';
        var active = tr.getAttribute('data-active') === '1';
        var ok = (!q || name.indexOf(q) !== -1) && (!hideInactive || active);
        tr.style.display = ok ? '' : 'none';
        if (ok) shown++;
      });
      if (empty) empty.style.display = shown === 0 ? '' : 'none';
    }
    search.addEventListener('input', apply);
    hide.addEventListener('change', function(){ localStorage.setItem(KEY, hide.checked ? '1' : '0'); apply(); });
    apply();
    document.querySelectorAll('[data-player-status]').forEach(function(select){
      select.addEventListener('change', function(){
        var previous = select.dataset.status || 'NONE';
        select.disabled = true;
        fetch('/players/status', { method:'POST', headers:{'content-type':'application/x-www-form-urlencoded'}, body:new URLSearchParams({login:select.dataset.login || '', status:select.value}) })
          .then(function(res){ if (!res.ok) throw new Error('save'); return res.json(); })
          .then(function(result){ window.location.assign('/players?msg=' + encodeURIComponent(result.message)); })
          .catch(function(){ select.value = previous; select.disabled = false; window.alert('Не удалось подтвердить сохранение статуса. Проверь значение в таблице.'); });
      });
    });
    document.querySelectorAll('[data-player-employee]').forEach(function(checkbox){
      checkbox.addEventListener('change', function(){
        var previous = !checkbox.checked;
        checkbox.disabled = true;
        fetch('/players/employee', { method:'POST', headers:{'content-type':'application/x-www-form-urlencoded'}, body:new URLSearchParams({login:checkbox.dataset.login || '', value:checkbox.checked ? 'yes' : 'no'}) })
          .then(function(res){ if (!res.ok) throw new Error('save'); return res.json(); })
          .then(function(){ checkbox.disabled = false; })
          .catch(function(){ checkbox.checked = previous; checkbox.disabled = false; window.alert('Не удалось сохранить признак «Сотрудник».'); });
      });
    });
  })();`;

  app.get('/players', async (req, reply) => {
    const q = req.query as Record<string, string>;
    const msg = q.msg;
    const sort = q.sort === 'chat_status' || (q.sort && PLAYER_SORTS[q.sort]) ? q.sort : 'name';
    const dir: 'asc' | 'desc' = q.dir === 'desc' ? 'desc' : 'asc';
    const players = await listPlayers();
    const applications = await listPlayerApplications('PENDING');
    const chatStatuses = new Map<string, ChatStatus>();
    for (const player of players) {
      chatStatuses.set(player.tg_login.toLowerCase(), player.tg_user_id ? 'check_error' : 'missing_id');
    }
    const cmp = sort === 'chat_status'
      ? (a: Player, b: Player) => CHAT_STATUS_ORDER[chatStatuses.get(a.tg_login.toLowerCase()) ?? 'check_error']
        - CHAT_STATUS_ORDER[chatStatuses.get(b.tg_login.toLowerCase()) ?? 'check_error']
      : PLAYER_SORTS[sort]!;
    players.sort((a, b) => (dir === 'desc' ? -cmp(a, b) : cmp(a, b)));
    const rows = players
      .map(
        (p) => {
          const note = (p.notes ?? '').trim();
          const noteDialogId = `player-note-${p.id}`;
          const noteButton = note
            ? `<button type="button" class="player-note-button" data-player-note-dialog="${noteDialogId}" aria-label="Открыть примечание игрока ${esc(p.name)}" title="Открыть примечание">!</button>
              <dialog id="${noteDialogId}" class="player-note-dialog">
                <form method="dialog" style="float:right"><button class="ghost" aria-label="Закрыть">×</button></form>
                <h2>Примечание: ${esc(p.name)}</h2>
                <form method="post" action="/players/notes">
                  <input type="hidden" name="login" value="${esc(p.tg_login)}">
                  <label>Примечание</label>
                  <textarea name="notes" rows="5" style="width:100%;box-sizing:border-box">${esc(note)}</textarea>
                  <div class="row" style="justify-content:flex-end;margin-top:12px">
                    <button type="button" class="ghost" data-close-player-note>Отмена</button>
                    <button>Сохранить</button>
                  </div>
                </form>
              </dialog>`
            : '';
          return `<tr data-name="${esc(p.name.toLowerCase())}" data-login="${esc(p.tg_login.toLowerCase())}" data-active="${p.active ? '1' : '0'}">
        <td>${esc(p.name)} ${noteButton}</td>
        <td class="muted">${esc(p.tg_login)}</td>
        <td><select class="player-status-select" data-player-status data-login="${esc(p.tg_login)}" data-status="${playerStatus(p)}" aria-label="Статус игрока ${esc(p.name)}">
          <option value="RED" ${playerStatus(p) === 'RED' ? 'selected' : ''}>Red</option>
          <option value="BLACK" ${playerStatus(p) === 'BLACK' ? 'selected' : ''}>Black</option>
          <option value="BOTH" ${playerStatus(p) === 'BOTH' ? 'selected' : ''}>Black/Red</option>
          <option value="NONE" ${playerStatus(p) === 'NONE' ? 'selected' : ''}>Active</option>
          <option value="INACTIVE" ${playerStatus(p) === 'INACTIVE' ? 'selected' : ''}>Non-active</option>
        </select></td>
        <td>${playerChatBadge(chatStatuses.get(p.tg_login.toLowerCase()) ?? 'check_error')}</td>
        <td><label class="player-employee-toggle" title="Сотрудник"><input type="checkbox" data-player-employee data-login="${esc(p.tg_login)}" ${p.is_employee ? 'checked' : ''} aria-label="Сотрудник: ${esc(p.name)}"><span>Сотрудник</span></label></td>
        <td>${esc(isoToRu(p.active_from))}</td>
        <td>${esc(isoToRu(p.active_to))}</td>
        <td class="right">
          <a href="/players/edit?login=${encodeURIComponent(p.tg_login)}" style="margin-right:8px">Изменить</a>
          <form class="inline" method="post" action="/players/delete" onsubmit="return confirm('Удалить игрока из БД?')">
            <input type="hidden" name="login" value="${esc(p.tg_login)}">
            <button class="ghost">✕</button>
          </form>
        </td></tr>`;
        },
      )
      .join('');

    const applicationRows = applications.map((a) => `<div class="card">
      <h3 style="margin:0 0 8px">${esc(a.name)} · ${a.requested_team}</h3>
      <div class="muted">${esc(a.tg_login)} · ${a.height_cm} см · ${a.weight_kg} кг · ДР ${esc(isoDate(a.birth_date))}<br>
        Футболка ${esc(a.shirt_size)} · шорты ${esc(a.shorts_size)} · ${esc(a.personal_email)}</div>
      <div class="row" style="margin-top:10px">
        <form method="post" action="/players/applications/${a.id}"><input type="hidden" name="decision" value="APPROVED"><button>Одобрить и добавить</button></form>
        <form method="post" action="/players/applications/${a.id}"><input type="hidden" name="decision" value="REJECTED"><button class="ghost">Отклонить</button></form>
      </div></div>`).join('');
    const body = `<h1>Игроки <span class="muted">(${players.length})</span></h1>
      ${applications.length ? `<h2>Заявки игроков <span class="muted">(${applications.length})</span></h2>${applicationRows}` : ''}
      <div class="card muted">Правки в этом разделе сразу пишутся в БД. Бейджи Telegram обновляются отдельно и не задерживают сохранение.</div>
      <details class="card"><summary style="cursor:pointer;font-weight:600;font-size:1.05rem">Добавить / обновить игрока</summary>
        <div style="margin-top:12px">${playerForm()}</div></details>
      <div class="card"><div class="row" style="align-items:end">
        <div style="flex:1"><label>Поиск по ФИО</label>
          <input id="player-search" placeholder="начни вводить фамилию или имя…" autocomplete="off"></div>
        <div style="flex:0"><label>&nbsp;</label>
          <label style="display:flex;gap:6px;align-items:center;white-space:nowrap;color:var(--fg)">
            <input type="checkbox" id="hide-inactive" style="width:auto"> скрыть неактивных</label></div>
      </div></div>
      <div class="card"><table class="players-table">
        <thead><tr>
          ${sortHeader('ФИО', 'name', '/players', { sort, dir })}
          ${sortHeader('tg', 'tg_login', '/players', { sort, dir })}
          ${sortHeader('Статус', 'status', '/players', { sort, dir })}
          ${sortHeader('Чат', 'chat_status', '/players', { sort, dir })}
          ${sortHeader('Сотрудник', 'is_employee', '/players', { sort, dir })}
          ${sortHeader('С', 'active_from', '/players', { sort, dir })}
          ${sortHeader('По', 'active_to', '/players', { sort, dir })}
          <th></th>
        </tr></thead>
        <tbody>${rows}</tbody></table>
        <div id="player-empty" class="muted" style="display:none;padding:8px 10px">Никого не нашлось</div></div>
      <script>${playersFilterScript}</script><script>
        (function(){fetch('/players/chat-statuses',{method:'POST'}).then(function(r){return r.ok?r.json():null;}).then(function(statuses){
          if(!statuses)return; Object.keys(statuses).forEach(function(login){
            var row=Array.from(document.querySelectorAll('.players-table tbody tr')).find(function(tr){return tr.dataset.login===login;});
            var cell=row&&row.querySelector('td:nth-child(4)'); if(!cell)return;
            var status=statuses[login], labels={member:['yes','В чате'],left:['no','Не в чате'],missing_id:['black','Нет Telegram ID'],check_error:['black','Не проверено']};
            var item=labels[status]||labels.check_error; cell.innerHTML='<span class="badge '+item[0]+'" data-chat-status="'+status+'">'+item[1]+'</span>';
          });
        }).catch(function(){});})();
      </script>`;
    return html(reply, layout('Игроки', body, { flash: msg }));
  });

  app.post('/players/chat-statuses', async (_req, reply) => {
    const players = await listPlayers();
    const statuses: Record<string, ChatStatus> = {};
    await syncMemberTags(api, players, {
      onStatus: (player, status) => { statuses[player.tg_login.toLowerCase()] = status; },
    });
    return reply.send(statuses);
  });

  app.get('/players/edit', async (req, reply) => {
    const login = (req.query as Record<string, string>).login;
    const player = login ? await getByLogin(login) : null;
    if (!player) return redirect(reply, '/players', 'Игрок не найден');
    const body = `<h1>Изменить игрока</h1>
      <div class="card">${playerForm(player)}</div>
      <div class="card"><h2>Личные данные игрока</h2>
        <div class="muted">Рост ${player.height_cm ?? '—'} см · вес ${player.weight_kg ?? '—'} кг · дата рождения ${esc(isoDate(player.birth_date))}<br>
          Футболка ${esc(player.shirt_size ?? '—')} · шорты ${esc(player.shorts_size ?? '—')} · email ${esc(player.personal_email ?? '—')}</div></div>
      <div class="card"><h2>Форма</h2><form method="post" action="/players/uniform">
        <input type="hidden" name="login" value="${esc(player.tg_login)}">
        <label>Номер формы</label><input name="jersey_number" value="${esc(player.jersey_number ?? '')}">
        <label><input type="checkbox" name="uniform_issued" value="yes" ${player.uniform_issued ? 'checked' : ''} style="width:auto"> Форма выдана</label>
        <button>Сохранить</button></form></div>
      <div class="card"><a href="/players">← к списку игроков</a></div>`;
    return html(reply, layout('Изменить игрока', body));
  });

  app.post('/players', async (req, reply) => {
    const b = req.body as Record<string, string>;
    const nameParts = b.surname !== undefined || b.first_name !== undefined
      ? { surname: (b.surname ?? '').trim(), first_name: (b.first_name ?? '').trim(), patronymic: (b.patronymic ?? '').trim() }
      : splitRosterName(b.name);
    const name = composeRosterName(nameParts);
    const tgLoginRaw = (b.tg_login ?? '').trim();
    if (!nameParts.surname || !nameParts.first_name || !tgLoginRaw || !['RED', 'BLACK', 'BOTH', 'NONE'].includes(b.team ?? '')) {
      return redirect(reply, '/players', 'Заполни фамилию, имя, tg_login и команду');
    }
    const tgLogin = normalizeLogin(tgLoginRaw);
    // Согласуем даты: устаревший active_to (раньше active_from) обнуляем.
    const dates = reconcileActivityDates(
      b.active_from ? b.active_from : null,
      b.active_to ? b.active_to : null,
    );
    const player = await upsertPlayer({
      name,
      tg_login: tgLogin,
      team: b.team as PlayerTeam,
      is_employee: b.is_employee === 'yes',
      active: b.active === 'yes',
      active_from: dates.active_from,
      active_to: dates.active_to,
      notes: (b.notes ?? '').trim() || null,
    });
    // Переименование tg_login: удаляем старую строку, если логин сменился.
    const origLogin = (b.orig_login ?? '').trim();
    if (origLogin && normalizeLogin(origLogin).toLowerCase() !== tgLogin.toLowerCase()) {
      const old = await getByLogin(origLogin);
      if (old) await deletePlayer(old.id);
    }
    syncTagsInBackground([player], 'сохранения игрока');
    return redirect(reply, '/players', 'Игрок сохранён. Бейдж Telegram обновляется отдельно');
  });

  app.post('/players/uniform', async (req, reply) => {
    const body = req.body as Record<string, string>;
    const login = (body.login ?? '').trim();
    const player = login ? await getByLogin(login) : null;
    if (!player) return redirect(reply, '/players', 'Игрок не найден');
    await updatePlayerUniform({ tgLogin: player.tg_login, jerseyNumber: (body.jersey_number ?? '').trim() || null,
      uniformIssued: body.uniform_issued === 'yes' });
    return redirect(reply, `/players/edit?login=${encodeURIComponent(player.tg_login)}`, 'Данные формы сохранены');
  });

  app.post('/players/applications/:id', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const decision = (req.body as Record<string, string>).decision;
    if (!Number.isSafeInteger(id) || id < 1 || (decision !== 'APPROVED' && decision !== 'REJECTED')) {
      return redirect(reply, '/players', 'Некорректное решение по заявке');
    }
    const player = await reviewPlayerApplication(id, decision);
    return redirect(reply, '/players', player || decision === 'REJECTED' ? 'Решение по заявке сохранено' : 'Заявка не найдена или уже рассмотрена');
  });

  // Быстрое редактирование ячейки «Команда» в списке игроков.
  app.post('/players/team', async (req, reply) => {
    const b = req.body as Record<string, string>;
    if (!['RED', 'BLACK', 'BOTH', 'NONE'].includes(b.team ?? '')) return reply.code(400).send('Неверная команда');
    const player = b.login ? await getByLogin(b.login) : null;
    if (!player) return reply.code(404).send('Игрок не найден');
    await upsertPlayer({ ...player, team: b.team as PlayerTeam });
    return reply.code(204).send();
  });

  app.post('/players/status', async (req, reply) => {
    const b = req.body as Record<string, string>;
    if (!isPlayerStatus(b.status)) return reply.code(400).send('Неверный статус');
    const player = b.login ? await setPlayerStatus(b.login, b.status) : null;
    if (!player) return reply.code(404).send('Игрок не найден');
    syncTagsInBackground([player], 'изменения статуса игрока');
    return { saved: true, tagUpdated: false, message: 'Статус сохранён. Тег Telegram обновляется отдельно' };
  });

  app.post('/players/employee', async (req, reply) => {
    const b = req.body as Record<string, string>;
    if (!['yes', 'no'].includes(b.value ?? '')) return reply.code(400).send('Неверное значение');
    const player = b.login ? await setPlayerEmployee(b.login, b.value === 'yes') : null;
    if (!player) return reply.code(404).send('Игрок не найден');
    return { saved: true, isEmployee: player.is_employee };
  });

  app.post('/players/notes', async (req, reply) => {
    const b = req.body as Record<string, string>;
    const login = (b.login ?? '').trim();
    const player = login ? await setPlayerNotes(login, (b.notes ?? '').trim() || null) : null;
    if (!player) return redirect(reply, '/players', 'Игрок не найден');
    return redirect(reply, '/players', 'Примечание сохранено');
  });

  app.post('/players/active', async (req, reply) => {
    const b = req.body as Record<string, string>;
    const login = (b.login ?? '').trim();
    const value = b.value === 'yes';
    if (login) {
      const { active_from, active_to } = computeActivityDates(value);
      await setActive(login, value, active_from ?? null, active_to ?? null);
    }
    return redirect(reply, '/players', 'Статус обновлён');
  });

  app.post('/players/delete', async (req, reply) => {
    const login = ((req.body as Record<string, string>).login ?? '').trim();
    if (login) {
      const p = await getByLogin(login);
      if (p) {
        await deletePlayer(p.id);
        setImmediate(() => {
          void clearMemberTag(api, p).catch((err) => log.warn('[players] не удалось снять Telegram-бейдж при удалении игрока', (err as Error).message));
        });
      }
    }
    return redirect(reply, '/players', 'Игрок удалён из БД. Бейдж Telegram будет снят отдельно');
  });

  // ── Tariffs ──────────────────────────────────────────────
  app.get('/tariffs', async (req, reply) => {
    const msg = (req.query as Record<string, string>).msg;
    const t = await getTariffs();
    const field = (name: string, label: string, val: number) =>
      `<div><label>${label}</label><input name="${name}" type="number" step="1" value="${val}"></div>`;
    const body = `<h1>Тарифы</h1>
      <div class="card muted">Правки пишутся в БД.</div>
      <div class="card"><form method="post" action="/tariffs"><div class="row">
        ${field('coach_per_session', 'Тренер / тренировка', t.coach_per_session)}
        ${field('coach_per_game', 'Тренер / игра', t.coach_per_game)}
        ${field('gym_paid_price', 'Зал (платный)', t.gym_paid_price)}
        ${field('locker_rent_price', 'Шкафчик', t.locker_rent_price)}
      </div><button style="margin-top:12px">Сохранить</button></form></div>`;
    return html(reply, layout('Тарифы', body, { flash: msg }));
  });

  app.post('/tariffs', async (req, reply) => {
    const b = req.body as Record<string, string>;
    const num = (v: string | undefined) => (v !== undefined && v !== '' ? Number(v) : undefined);
    await updateTariffs({
      coach_per_session: num(b.coach_per_session),
      coach_per_game: num(b.coach_per_game),
      gym_paid_price: num(b.gym_paid_price),
      locker_rent_price: num(b.locker_rent_price),
    });
    return redirect(reply, '/tariffs', 'Тарифы сохранены');
  });

  // ── Cron (расписание планировщика в cron_config) ─────────
  app.get('/cron', async (req, reply) => {
    const msg = (req.query as Record<string, string>).msg;
    const c = await getCronConfig();
    const val = (v: string | number | null): string => (v === null || v === undefined ? '' : String(v));
    const text = (name: string, label: string, v: string | null, ph = '') =>
      `<div><label>${label}</label><input name="${name}" value="${esc(val(v))}" placeholder="${ph}"></div>`;
    const numf = (name: string, label: string, v: number | null, ph = '') =>
      `<div><label>${label}</label><input name="${name}" type="number" value="${esc(val(v))}" placeholder="${ph}"></div>`;
    const intervalOptions = SCHEDULE_IMPORT_INTERVALS
      .map((minutes) => `<option value="${minutes}"${c.schedule_import_interval_minutes === minutes ? ' selected' : ''}>${scheduleIntervalLabel(minutes)}</option>`)
      .join('');
    const body = `<h1>Крон</h1>
      <div class="card muted">Расписание планировщика хранится в БД. Пустое поле → берётся значение из env/дефолтов.</div>
      <div class="card"><form method="post" action="/cron">
        <div class="row">
          ${text('timezone', 'Таймзона', c.timezone, 'Europe/Moscow')}
        </div>
        <h2 style="margin-top:12px">Опросы на тренировки</h2>
        <div class="row">
          ${numf('poll_training_weekday', 'День недели (1=Пн…7=Вс)', c.poll_training_weekday, '5')}
          ${text('poll_training_time', 'Время (ЧЧ:ММ)', c.poll_training_time, '12:00')}
          ${numf('poll_training_horizon_days', 'Горизонт (дней вперёд)', c.poll_training_horizon_days, '7')}
        </div>
        <h2 style="margin-top:12px">Опросы на игры</h2>
        <div class="row">
          ${numf('poll_game_weekday', 'День недели (1=Пн…7=Вс)', c.poll_game_weekday, '5')}
          ${text('poll_game_time', 'Время (ЧЧ:ММ)', c.poll_game_time, '12:00')}
          ${numf('poll_game_horizon_days', 'Горизонт (дней вперёд)', c.poll_game_horizon_days, '7')}
        </div>
        <h2 style="margin-top:18px">Обновление расписаний турниров</h2>
        <div class="row" style="align-items:center">
          <label class="inline" style="display:flex;gap:7px;align-items:center;margin:0">
            <input type="checkbox" name="schedule_import_enabled" value="yes" ${c.schedule_import_enabled ? 'checked' : ''} style="width:auto">
            автоматически проверять сохранённые страницы ЛЧБ и МЛБЛ
          </label>
          <div style="max-width:240px"><label>Интервал проверки</label>
            <select name="schedule_import_interval_minutes">${intervalOptions}</select></div>
        </div>
        <label class="inline" style="display:flex;gap:7px;align-items:center;margin-top:12px">
          <input type="checkbox" name="schedule_import_send_polls" value="yes" ${c.schedule_import_send_polls ? 'checked' : ''} style="width:auto">
          отправлять вне очереди голосовалку для новой игры в активном интервале
        </label>
        <div class="muted" style="margin-top:6px">Интервал фиксируется при последнем плановом запуске опросов на игры и включает целиком последний календарный день заданного горизонта. Новые игры вне него дождутся следующего планового запуска. Опрос отправляется только один раз.</div>
        <h2 style="margin-top:18px">Игроки в Telegram-чате</h2>
        <label class="inline" style="display:flex;gap:7px;align-items:center;margin-top:12px">
          <input type="checkbox" name="chat_member_check_enabled" value="yes" ${c.chat_member_check_enabled ? 'checked' : ''} style="width:auto">
          уведомлять администраторов, когда игрок выходит из общего чата
        </label>
        <div class="muted" style="margin-top:6px">Настройка применяется сразу. Текущий признак «В чате / Не в чате» в разделе «Игроки» проверяется при открытии списка.</div>
        <button style="margin-top:12px">Сохранить</button>
      </form></div>`;
    return html(reply, layout('Крон', body, { flash: msg }));
  });

  app.post('/cron', async (req, reply) => {
    const b = req.body as Record<string, string>;
    const str = (v: string | undefined) => (v !== undefined && v.trim() !== '' ? v.trim() : undefined);
    const int = (v: string | undefined) => {
      const s = str(v);
      if (s === undefined) return undefined;
      const n = Number(s);
      return Number.isInteger(n) ? n : undefined;
    };
    const scheduleImportInterval = int(b.schedule_import_interval_minutes);
    if (scheduleImportInterval === undefined || !SCHEDULE_IMPORT_INTERVALS.includes(scheduleImportInterval as typeof SCHEDULE_IMPORT_INTERVALS[number])) {
      return redirect(reply, '/cron', 'Выбери допустимый интервал проверки расписаний');
    }
    await updateCronConfig({
      timezone: str(b.timezone),
      poll_training_weekday: int(b.poll_training_weekday),
      poll_training_time: str(b.poll_training_time),
      poll_training_horizon_days: int(b.poll_training_horizon_days),
      poll_game_weekday: int(b.poll_game_weekday),
      poll_game_time: str(b.poll_game_time),
      poll_game_horizon_days: int(b.poll_game_horizon_days),
      schedule_import_enabled: b.schedule_import_enabled === 'yes',
      schedule_import_interval_minutes: scheduleImportInterval,
      schedule_import_send_polls: b.schedule_import_send_polls === 'yes',
      chat_member_check_enabled: b.chat_member_check_enabled === 'yes',
    });
    const applied = await reloadScheduler();
    return redirect(reply, '/cron', applied ? 'Расписание сохранено и применено' : 'Расписание сохранено');
  });

  // ── Tags (справочник тегов календарных событий) ──────────
  app.get('/tags', async (req, reply) => {
    const msg = (req.query as Record<string, string>).msg;
    const tags = await listTags();
    const rows = tags
      .map(
        (t) => `<tr>
        <td><b>${esc(t.tag_key)}</b></td>
        <td>${esc(t.tag_value)}</td>
        <td class="muted">${esc(t.description ?? '')}</td>
        <td class="right"><form class="inline" method="post" action="/tags/delete" onsubmit="return confirm('Удалить тег?')">
          <input type="hidden" name="id" value="${t.id}">
          <button class="ghost">✕</button>
        </form></td></tr>`,
      )
      .join('');
    const body = `<h1>Теги <span class="muted">(${tags.length})</span></h1>
      <div class="card muted">Справочник тегов календарных событий (легенда KEY=VALUE) хранится в БД. На валидацию парсинга не влияет.</div>
      <div class="card"><h2>Добавить / обновить</h2>
        <form method="post" action="/tags"><div class="row">
          <div><label>Ключ (KEY)</label><input name="tag_key" placeholder="TYPE" required></div>
          <div><label>Значение (VALUE)</label><input name="tag_value" placeholder="TRAINING"></div>
          <div style="flex:2"><label>Описание</label><input name="description" placeholder="Тренировка"></div>
          <div style="flex:0"><label>&nbsp;</label><button>Сохранить</button></div>
        </div></form>
        <div class="muted" style="margin-top:6px">Обновление — по совпадению ключ+значение.</div>
      </div>
      <div class="card"><table>
        <thead><tr><th>Ключ</th><th>Значение</th><th>Описание</th><th></th></tr></thead>
        <tbody>${rows || '<tr><td colspan="4" class="muted">Пока нет тегов</td></tr>'}</tbody>
      </table></div>`;
    return html(reply, layout('Теги', body, { flash: msg }));
  });

  app.post('/tags', async (req, reply) => {
    const b = req.body as Record<string, string>;
    const key = (b.tag_key ?? '').trim().toUpperCase();
    if (!key) return redirect(reply, '/tags', 'Укажи ключ тега');
    if (key === 'REFEREE_PRICE') return redirect(reply, '/tags', 'Стоимость судейства указывается при добавлении игры');
    await upsertTag({
      tag_key: key,
      tag_value: (b.tag_value ?? '').trim(),
      description: (b.description ?? '').trim() || null,
    });
    return redirect(reply, '/tags', 'Тег сохранён');
  });

  app.post('/tags/delete', async (req, reply) => {
    const id = Number((req.body as Record<string, string>).id);
    if (Number.isInteger(id)) await deleteTag(id);
    return redirect(reply, '/tags', 'Тег удалён');
  });

  // ── Budgets ──────────────────────────────────────────────
  // Месяц/год по умолчанию: следующий месяц (номер) и текущий год.
  const defaultBudgetPeriod = (): { month: number; year: number } => {
    const now = new Date();
    const cur = now.getMonth() + 1;
    return {
      month: cur === 12 ? 1 : cur + 1,
      year: cur === 12 ? now.getFullYear() + 1 : now.getFullYear(),
    };
  };

  // Понятный сегмент URL бюджета: «MM-YYYY» (напр. 08-2026).
  const periodOf = (month: number, year: number): string =>
    `${String(month).padStart(2, '0')}-${year}`;
  const parsePeriod = (s: string | undefined): { month: number; year: number } | null => {
    const m = /^(\d{1,2})-(\d{4})$/.exec(s ?? '');
    if (!m) return null;
    const month = Number(m[1]);
    const year = Number(m[2]);
    if (!Number.isInteger(month) || !Number.isInteger(year) || !(month >= 1 && month <= 12) || !(year >= 2024 && year <= 2100)) return null;
    return { month, year };
  };

  // Дата-время (Date или ISO из БД) → «дд.мм.гггг ЧЧ:ММ» в таймзоне приложения.
  const fmtDateTime = (v: string | Date | null): string => {
    if (!v) return '';
    const d = v instanceof Date ? v : new Date(v);
    if (Number.isNaN(d.getTime())) return '';
    try {
      return d.toLocaleString('ru-RU', {
        timeZone: env.TZ,
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      const p = (n: number) => String(n).padStart(2, '0');
      return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
    }
  };

  const renderPayoutCard = (payout: MonthlyPayout | null, saved: boolean, payoutError: string, previewUrl: string, anchor = 'payouts'): string => {
    const payoutRows = (items: MonthlyPayoutItem[]) => items.map((item) => `<tr>
      <td>${item.date ? esc(isoToRu(item.date)) : '—'}</td>
      <td>${item.team ? `${teamBadge(item.team)} ` : ''}${esc(item.label)}</td>
      <td class="right"><b>${esc(item.amount)}₽</b></td>
    </tr>`).join('');
    return payout ? `<div class="card" id="${esc(anchor)}">
      <div class="row" style="align-items:baseline;justify-content:space-between">
        <h2 style="margin:0">Расчёты с тренером и залом</h2>
        <span class="muted">${saved ? 'Итоговый расчёт' : 'Предварительно по текущему календарю'} · ${esc(fmtDateTime(payout.calculated_at))}</span>
      </div>
      <p class="muted">Тренировки, игры и зал — за ${esc(monthLabel(payout.month, payout.year))}. Игры учитываются по дате проведения после внесения состава.</p>
      <div class="row" style="align-items:flex-start;margin-top:12px">
        <div style="min-width:300px"><h2>Начислено тренеру — ${esc(payout.coach_amount)}₽</h2>
          <table><thead><tr><th>Дата</th><th>За что</th><th class="right">Сумма</th></tr></thead>
          <tbody>${payoutRows(payout.coach_items)}</tbody></table>
        </div>
        <div style="min-width:300px"><h2>Начислено за зал — ${esc(payout.gym_amount)}₽</h2>
          <table><thead><tr><th>Дата</th><th>За что</th><th class="right">Сумма</th></tr></thead>
          <tbody>${payoutRows(payout.gym_items)}</tbody></table>
        </div>
      </div>
      ${payout.corrections?.length ? `<p class="muted">Изменения относительно опубликованного бюджета: ${payout.corrections.map((c) => `${esc(c.note)} (${c.amount > 0 ? '+' : ''}${esc(c.amount)} ₽)`).join('; ')}. Эти изменения уже учтены в начисленных суммах выше.</p>` : ''}
    </div>` : `<div class="card" id="${esc(anchor)}"><h2>Расчёты с тренером и залом</h2>
      <p class="muted">Начисления по фактическому календарю можно посмотреть до закрытия месяца. Итог фиксируется в конце месяца.</p>
      ${payoutError ? `<p class="muted">Не удалось рассчитать: ${esc(payoutError)}</p>` : ''}
      <a href="${esc(previewUrl)}">Посчитать по текущему календарю →</a>
    </div>`;
  };

  app.get('/budgets/new', async (req, reply) => {
    const q = req.query as Record<string, string>;
    const year = Number.isInteger(Number(q.year)) && Number(q.year) >= 2024 && Number(q.year) <= 2100
      ? Number(q.year) : defaultBudgetPeriod().year;
    const budgets = await listBudgets();
    const months = Array.from({ length: 12 }, (_, i) => {
      const month = i + 1;
      const existing = budgets.filter(b => b.month === month && b.year === year);
      const label = monthLabel(month, year);
      return existing.length
        ? `<button disabled aria-label="${esc(label)}: уже есть бюджет">${esc(label)} · ${existing.some(b => b.message_id != null) ? 'опубликован' : 'черновик'}</button>`
        : `<a class="button ghost" href="/budgets?mode=create&month=${month}&year=${year}">${esc(label)}</a>`;
    }).join('');
    return html(reply, layout('Расчеты — новый бюджет', `<p><a href="/collections">← Все расчеты</a></p><h1>Собрать бюджет</h1>
      <form method="get" action="/budgets/new" class="row"><div><label for="budget-year">Год</label><input id="budget-year" name="year" type="number" min="2024" max="2100" value="${year}" required></div><button>Показать</button></form>
      <p class="muted">Месяцы с черновиком или опубликованным бюджетом недоступны. Для изменения черновика открой его карточку в расчётах.</p>
      <div class="card budget-months">${months}</div>`, { flash: q.msg }));
  });

  app.get('/budgets', async (req, reply) => {
    const q = req.query as Record<string, string>;
    const msg = q.msg;
    if (!q.month || !q.year) return redirect(reply, '/budgets/new', msg);
    if (!Number.isInteger(Number(q.month)) || !Number.isInteger(Number(q.year)) || Number(q.month) < 1 || Number(q.month) > 12 || Number(q.year) < 2024 || Number(q.year) > 2100) return redirect(reply, '/budgets/new', 'Неверный месяц/год');
    const month = Number(q.month);
    const year = Number(q.year);

    const extraFees = await listExtraFees();
    const selectedPeriod = year * 100 + month;
    const relevantExtraFees = extraFees.filter((fee) =>
      fee.active && selectedPeriod >= fee.start_period &&
      (fee.mode === 'BUDGET'
        ? selectedPeriod === fee.start_period
        : fee.end_period === null || selectedPeriod <= fee.end_period),
    );
    const commonBudget = usesCommonBudget(month, year);
    const sourceMonth = month === 1 ? 12 : month - 1;
    const sourceYear = month === 1 ? year - 1 : year;
    // До декабря — пара командных черновиков, с декабря — один общий.
    const [redBudget, blackBudget, sharedBudget] = await Promise.all([
      commonBudget ? Promise.resolve(null) : getBudget('RED', month, year),
      commonBudget ? Promise.resolve(null) : getBudget('BLACK', month, year),
      commonBudget ? getBudget('COMMON', month, year) : Promise.resolve(null),
    ]);
    const built = (commonBudget ? [sharedBudget] : [redBudget, blackBudget])
      .filter((b): b is NonNullable<typeof b> => !!b);
    const mode = q.mode ?? (built.length ? 'edit' : 'create');
    if (built.some(b => b.message_id != null)) return redirect(reply, `/budgets/${periodOf(month, year)}`, msg ?? 'Опубликованный бюджет нельзя редактировать');
    if (mode === 'create' && built.length) return redirect(reply, '/budgets/new', 'За этот месяц уже есть бюджет. Открой его для редактирования.');
    if (mode === 'edit' && !built.length) return redirect(reply, '/budgets/new', 'Черновик не найден');
    if (mode !== 'create' && mode !== 'edit') return redirect(reply, '/budgets/new', 'Неверный режим');

    const correction = built.find((b) => b.details?.correction)?.details?.correction;
    const anySent = built.some((b) => b.message_id != null);
    const statsWarnings = [...new Set(built.flatMap((b) => b.details?.game_stats_warnings ?? []))];
    const sharedCoach = !commonBudget && usesSharedCoach(month, year);
    const publishReasons = commonBudget ? [] : publicationBlockReasons(built, usesSharedCoach(month,year));
    const commonDraftReady = (commonBudget || !usesSharedCoach(month, year) || sharedCoachBudgetsReady(redBudget, blackBudget)) &&
      built.every((b) => !b.details?.correction || b.details.correction.reviewed) && statsWarnings.length === 0;
    let draftsCard = '';
    if (built.length > 0) {
      const seg = periodOf(month, year);
      const adjustmentRow = (label: string, count: number, component: 'coach' | 'gym', team?: Team) => {
        const buttons = (change: -1 | 1) => `<form class="inline" method="post" action="/budgets/${seg}/correction">
          <input type="hidden" name="component" value="${component}">
          ${team ? `<input type="hidden" name="team" value="${team}">` : ''}
          <input type="hidden" name="change" value="${change}">
          <button class="ghost" aria-label="${label} ${change < 0 ? 'уменьшить' : 'увеличить'} на один" ${anySent ? 'disabled' : ''}>${change < 0 ? '−1' : '+1'}</button>
        </form>`;
        return `<div class="budget-correction-row"><span>${label}: <b>${count > 0 ? '+' : ''}${count}</b></span>
          <div class="budget-correction-actions">${buttons(-1)}${buttons(1)}</div></div>`;
      };
      const correctionPanel = correction ? `<aside class="budget-correction-panel" id="corrections">
        <h3>Корректировки за ${esc(monthLabel(correction.source_month, correction.source_year))}</h3>
        <p class="muted">${commonBudget ? 'Учтены в общем черновике.' : 'Учтены в обоих черновиках.'}</p>
        ${sharedCoach
          ? adjustmentRow('Тренер', correction.coach_delta.RED + correction.coach_delta.BLACK, 'coach')
          : adjustmentRow('Тренер RED', correction.coach_delta.RED, 'coach', 'RED') + adjustmentRow('Тренер BLACK', correction.coach_delta.BLACK, 'coach', 'BLACK')}
        ${adjustmentRow('Зал', correction.gym_delta, 'gym')}
        <form method="post" action="/budgets/${seg}/correction-review" data-reviewed="${correction.reviewed}" data-loading-label="Применяю корректировки…">
          <label for="correction-note">Комментарий в текстах бюджетов</label>
          <textarea id="correction-note" name="note" maxlength="500" rows="3" ${anySent ? 'disabled' : ''} oninput="var changed=this.value.trim()!==this.defaultValue.trim();var reviewed=this.form.dataset.reviewed==='true';this.form.querySelector('[data-correction-confirm]').disabled=reviewed&amp;&amp;!changed;this.form.querySelector('[data-correction-status]').textContent=changed?'Комментарий изменён — подтверди корректировки':reviewed?'Корректировки подтверждены':'Проверь и подтверди корректировки';document.querySelectorAll('[data-budget-publish]').forEach(function(button){button.disabled=changed||button.dataset.ready!=='true'})">${esc(correction.note_edited && !isLegacyAutoCorrectionNote(correction) ? correction.note : correctionNote(correction))}</textarea>
          <p class="muted" data-correction-status role="status">${correction.reviewed ? 'Подтверждено. Изменение комментария или сумм потребует повторного подтверждения.' : 'Кнопка сохранит комментарий, пересчитает оба черновика и подтвердит корректировки.'}</p>
          <button data-correction-confirm style="margin-top:8px" ${anySent || correction.reviewed ? 'disabled' : ''}>Подтвердить корректировки</button>
        </form>
      </aside>` : '';
      const previews = await Promise.all(built.map(async (b, index) => {
        const rendered = await renderBudgetFromDb(b.id, { savedChatStatus: true });
        if (!rendered) return '';
        return `<div style="margin-top:12px">
            <div class="muted" style="margin-bottom:6px">${teamBadge(b.team)} · ${b.details?.chat_check?.checked_at ? `чаты проверены ${esc(fmtDateTime(b.details.chat_check.checked_at))}` : 'чаты ещё не проверены'}</div>
            <div class="${index === 0 && correctionPanel ? 'budget-preview-grid' : ''}">
              <div class="budget-preview-message">${rendered.text}</div>
              ${index === 0 ? correctionPanel : ''}
            </div>
          </div>`;
      }));
      const draftCharges: (Charge & { team: PlayerTeam | BudgetTeam })[] = [];
      for (const budget of built) {
        for (const charge of await getCharges(budget.id)) {
          draftCharges.push({
            ...charge,
            team: budget.team === 'COMMON' ? charge.team_badge ?? 'COMMON' : budget.team,
          });
        }
      }
      draftCharges.sort((a, b) => formatFullName(a.name).localeCompare(formatFullName(b.name), 'ru'));
      const chargeRows = draftCharges.map((charge) => `<tr>
        <td>${esc(formatFullName(charge.name))}</td><td>${teamBadge(charge.team)}</td>
        <td class="muted">${esc(charge.tg_login)}</td><td>${esc(charge.base_amount)}₽</td>
        <td>${charge.game_amount ? `+${esc(charge.game_amount)}₽` : ''}</td>
        <td>${charge.extra_items.map((item) => `${esc(item.title)}: +${esc(item.amount)}₽`).join('<br>')}</td>
        <td><b>${esc(charge.amount)}₽</b></td><td>${charge.paid ? activeBadge(true) : activeBadge(false)}</td>
      </tr>`).join('');
      const sourceGamesUrl = `/games?month=${sourceMonth}&year=${sourceYear}`;
      const coachEditorControls = commonBudget ? '' : built.map((budget) => {
        const details = budget.details;
        if (!details) return '';
        const delta = details.coach_delta ?? 0;
        const effective = Math.max(0, details.coach_sessions + delta);
        const teamInput = `<input type="hidden" name="team" value="${budget.team}">`;
        return `<div class="card" style="margin-top:16px">
          <h2>${teamBadge(budget.team)} · тренер</h2>
          <p class="muted">Календарь: ${esc(details.coach_sessions)} трен. · поправка: ${delta > 0 ? '+' : ''}${esc(delta)} · к оплате: ${esc(effective)} трен.${sharedCoach ? ` · общий взнос тренера: ${esc(details.coach_per_person)}₽/чел.` : ''}</p>
          ${sharedCoach ? '<p class="muted">Стоимость тренировок обеих команд делится на всех игроков. Поправка в одной команде меняет оба бюджета.</p>' : ''}
          <div class="row">
            <form class="inline" method="post" action="/budgets/${seg}/coach">${teamInput}<input type="hidden" name="change" value="-1"><button class="ghost" ${effective === 0 ? 'disabled' : ''}>Тренер −</button></form>
            <form class="inline" method="post" action="/budgets/${seg}/coach">${teamInput}<input type="hidden" name="change" value="1"><button class="ghost">Тренер +</button></form>
          </div>
          <form method="post" action="/budgets/${seg}/coach-note" class="row" style="margin-top:10px">
            ${teamInput}<div><label>Комментарий к поправке</label><input name="note" value="${esc(details.coach_note ?? '')}" placeholder="Например: зачёт отменённой тренировки"></div>
            <div style="flex:0"><label>&nbsp;</label><button class="ghost">Сохранить комментарий</button></div>
          </form>
        </div>`;
      }).join('');
      const hidden = `<input type="hidden" name="month" value="${month}"><input type="hidden" name="year" value="${year}">`;
      draftsCard = `<div class="card" id="drafts">
        <div class="row" style="justify-content:space-between;align-items:center">
          <h2 style="margin:0">${commonBudget ? 'Общий черновик' : 'Черновики'} за ${esc(monthLabel(month, year))}</h2>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <form class="inline" method="post" action="/budgets/draft">${hidden}<button class="ghost">Отправить черновики в личку</button></form>
            ${built.some((b) => b.message_id == null) ? `<form class="inline" method="post" action="/budgets/publish" onsubmit="return confirm('Проверь суммы и опубликуй сбор${commonBudget ? '' : 'ы в чаты команд'}. Продолжить?')">${hidden}<button data-budget-publish data-ready="${commonDraftReady}" ${commonDraftReady ? '' : 'disabled'}>${commonBudget ? 'Опубликовать сбор' : 'Опубликовать готовые сборы'}</button></form>` : ''}
          </div>
        </div>
        ${statsWarnings.length ? `<div class="card"><h3 style="margin-top:0">Запланированные игры в ${MONTHS_IN_PREPOSITIONAL[sourceMonth - 1] ?? monthLabel(sourceMonth, sourceYear).toLowerCase()}</h3>
          <ul>${statsWarnings.map((warning) => `<li>${esc(warning)}</li>`).join('')}</ul></div>` : ''}
        ${publishReasons.length ? `<div class="flash flash-error" role="alert"><b>Отправка сбора заблокирована</b><ul>${publishReasons.map((r)=>`<li>${esc(r)}</li>`).join('')}</ul></div>` : ''}
        <p class="muted">Порядок работы: собери бюджет, проверь корректировки и тексты, затем опубликуй сбор. Опубликованные суммы не меняются.</p>
        ${commonDraftReady || statsWarnings.length ? '' : correction && !correction.reviewed ? '<p class="muted">Проверь и подтверди корректировки перед публикацией.</p>' : '<p class="muted">Черновик собран по прежней формуле или отсутствует одна команда. Пересобери бюджеты обеих команд и проверь общий взнос перед публикацией.</p>'}
        <p class="muted">🚫 — игрока нет в чате · 🟡 — бот ещё не знает Telegram ID игрока · ⚠️ — Telegram не дал проверить членство.</p>
        ${previews.join('')}
        ${coachEditorControls}
        ${sharedCoach ? '<div class="card muted" style="margin-top:16px">Базовый взнос общий для Red и Black: зал и тренер делятся на всех игроков.</div>' : ''}
        <div style="margin-top:20px" id="player-charges">
          <div class="row" style="justify-content:space-between;align-items:center">
            <h2 style="margin:0">Начисления игрокам</h2>
            <a href="${sourceGamesUrl}">Игры за ${esc(monthLabel(sourceMonth, sourceYear))} →</a>
          </div>
          <table class="pay-table" style="margin-top:12px"><thead><tr><th>ФИО</th><th>Команда</th><th>tg</th><th>База</th><th>Игры</th><th>Разовые</th><th>Итого</th><th>Оплата</th></tr></thead>
          <tbody>${chargeRows || '<tr><td colspan="8" class="muted">Нет начислений</td></tr>'}</tbody></table>
        </div>
      </div>`;
    }

    const extraFeesText = relevantExtraFees.length > 0
      ? relevantExtraFees.map((fee) => {
          const audience = fee.mode === 'PLAYED'
            ? 'сыгравшим'
            : fee.mode === 'ACTIVE' ? 'активным участникам бюджета' : 'всем участникам бюджета';
          const team = fee.team === 'BOTH' ? 'обе команды' : fee.team;
          return `${esc(fee.title)} — ${esc(fee.amount_per_player)} ₽/чел., ${audience}, ${team}`;
        }).join('<br>')
      : 'Для выбранного месяца активных разовых сборов нет.';
    const extraFeesStatus = relevantExtraFees.length > 0
      ? `<span class="badge yes">активно: ${relevantExtraFees.length}</span>`
      : '<span class="badge black">нет активных</span>';

    const body = `<p><a href="/collections">← Все расчеты</a></p><h1>${mode === 'edit' ? 'Редактировать бюджет' : 'Собрать бюджет'} · ${esc(monthLabel(month, year))}</h1>

      <div class="card"><h2>Собрать черновик</h2>
        <div class="workflow-check">
          <div class="workflow-check-main">${extraFeesStatus}<div class="workflow-check-text">
            <strong>Разовые сборы за ${esc(monthLabel(month, year))}</strong>
            <span class="muted">${extraFeesText}</span>
          </div></div>
          <a href="/extra-fees">Проверить</a>
        </div>
        <form method="post" action="/budgets/build" class="row budget-build-form" id="budget-build-form" data-loading-label="Собираю бюджет…">
          <input type="hidden" name="month" value="${month}"><input type="hidden" name="year" value="${year}"><input type="hidden" name="mode" value="${mode}">
          <div style="flex:0"><label>&nbsp;</label><button type="submit">${mode === 'edit' ? 'Пересчитать черновик' : 'Собрать'}</button></div>
        </form></div>
      ${draftsCard}`;
    return html(reply, layout('Расчеты — бюджет', body, { flash: msg }));
  });

  /** Прочитать и провалидировать месяц/год из тела формы. */
  const readPeriod = (body: unknown): { month: number; year: number } | null => {
    const b = body as { month?: string; year?: string };
    const month = Number(b.month);
    const year = Number(b.year);
    if (!Number.isInteger(month) || !Number.isInteger(year) || !(month >= 1 && month <= 12) || !(year >= 2024 && year <= 2100)) return null;
    return { month, year };
  };

  app.post('/budgets/build', async (req, reply) => {
    const p = readPeriod(req.body);
    if (!p) return redirect(reply, '/budgets', 'Неверный месяц/год');
    const mode = (req.body as { mode?: string }).mode ?? 'create';
    const returnTo = (req.body as { return_to?: string }).return_to;
    const back = returnTo === 'collections'
      ? `/collections#budget-${periodOf(p.month, p.year)}`
      : `/budgets?month=${p.month}&year=${p.year}`;
    if (mode !== 'create' && mode !== 'edit') return redirect(reply, '/collections', 'Неверный режим');
    try {
      await buildAndSaveBudgets(p.month, p.year, undefined, api, mode);
      return redirect(reply, back, usesCommonBudget(p.month, p.year)
        ? `Общий черновик за ${monthLabel(p.month, p.year)} собран`
        : `Черновики за ${monthLabel(p.month, p.year)} собраны для обеих команд`);
    } catch (err) {
      return redirect(reply, back, `Ошибка: ${(err as Error).message}`);
    }
  });

  // Отправить черновики бюджета обеих команд админам в личку для просмотра.
  app.post('/budgets/draft', async (req, reply) => {
    const p = readPeriod(req.body);
    if (!p) return redirect(reply, '/budgets', 'Неверный месяц/год');
    const back = `/budgets?month=${p.month}&year=${p.year}`;
    try {
      const { sent, deliveries } = await sendBudgetDraftsByMonth(api, p.month, p.year);
      return redirect(
        reply,
        back,
        deliveries ? `Черновики отправлены в личку (команд: ${sent})`
          : sent ? 'Не удалось доставить черновик ни одному администратору'
            : 'Нет собранных черновиков за период',
      );
    } catch (err) {
      return redirect(reply, back, `Ошибка: ${(err as Error).message}`);
    }
  });

  // Опубликовать сборы обеих команд в чаты команд.
  app.post('/budgets/publish', async (req, reply) => {
    const p = readPeriod(req.body);
    if (!p) return redirect(reply, '/budgets', 'Неверный месяц/год');
    const back = `/budgets?month=${p.month}&year=${p.year}`;
    try {
      let sent = 0;
      const teams: BudgetTeam[] = usesCommonBudget(p.month, p.year) ? ['COMMON'] : ['RED', 'BLACK'];
      for (const team of teams) {
        const budget = await getBudget(team, p.month, p.year);
        if (budget && budget.message_id == null) {
          await sendBudgetToChat(api, budget.id);
          sent++;
        }
      }
      return redirect(
        reply,
        back,
        sent ? `Сборы отправлены в чаты (команд: ${sent})` : 'Нет неопубликованных бюджетов за период',
      );
    } catch (err) {
      return redirect(reply, back, publicationErrorMessage(err));
    }
  });

  // Исторические бюджеты состоят из RED/BLACK, начиная с декабря — из одного COMMON.
  const monthBudgetsOf = async (month: number, year: number) => {
    if (usesCommonBudget(month, year)) {
      const common = await getBudget('COMMON', month, year);
      return common ? [common] : [];
    }
    const found = await Promise.all(
      (['RED', 'BLACK'] as Team[]).map((t) => getBudget(t, month, year)),
    );
    return found.filter((b): b is NonNullable<typeof b> => !!b);
  };

  const renderPayoutSummary = (payout: MonthlyPayout, saved: boolean, transfers: PayoutTransfer[], returnTo = 'collections'): string => {
    const money = (value: number) => esc(new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 }).format(value)) + ' ₽';
    const seg = periodOf(payout.month, payout.year);
    const metric = (recipient: PayoutRecipient, title: string, amount: number) => {
      const transfer = transfers.find((item) => item.recipient === recipient);
      const paid = !!transfer && Number(transfer.amount) === Number(amount);
      const changed = !!transfer && !paid;
      const fields = `<input type="hidden" name="recipient" value="${recipient}"><input type="hidden" name="amount" value="${esc(amount)}"><input type="hidden" name="return_to" value="${esc(returnTo)}">`;
      return `<div class="settlement-metric${paid ? ' settlement-metric--paid' : changed ? ' settlement-metric--changed' : ''}" data-recipient="${recipient}">
        <span>${title}</span><strong aria-label="${recipient === 'COACH' ? 'Начислено тренеру' : 'Начислено за зал'}: ${esc(amount)} ₽">${money(amount)}</strong>
        <span class="payout-transfer-status" role="status">${paid ? 'Переведено' : changed ? 'Сумма изменилась' : 'К переводу'}</span>
        ${transfer ? `<small class="muted">Отмечено ${money(Number(transfer.amount))} · ${esc(fmtDateTime(transfer.transferred_at))}</small>` : ''}
        <form method="post" action="/collections/${seg}/payout/transfer" class="payout-transfer-form">
          ${fields}<label class="payout-transfer-label"><input type="checkbox" name="paid" value="yes" aria-label="Перевёл: ${title}" ${paid ? 'checked' : ''} onchange="this.form.requestSubmit()"> Перевёл</label>
          <noscript><button class="ghost">Сохранить</button></noscript>
        </form>
        ${changed ? `<form method="post" action="/collections/${seg}/payout/transfer" class="payout-transfer-form">${fields}<input type="hidden" name="paid" value="no"><button class="ghost">Снять отметку</button></form>` : ''}
      </div>`;
    };
    return `<div><div class="settlement-payout-heading"><span>К оплате за ${esc(monthLabel(payout.month, payout.year))}</span><span class="settlement-estimate ${saved ? 'settlement-estimate--final' : 'settlement-estimate--preview'}">${saved ? 'Итог' : 'Предварительно'}</span></div>
      <div class="settlement-payout-values">
        ${metric('COACH', 'Тренер', payout.coach_amount)}
        ${metric('GYM', 'Зал и шкафчик', payout.gym_amount)}
      </div>
      <div class="settlement-updated">${saved ? 'Зафиксировано' : 'Обновлено'} ${esc(fmtDateTime(payout.calculated_at))}</div></div>`;
  };
  const renderPayoutPanel = (payout: MonthlyPayout, saved: boolean, seg: string, transfers: PayoutTransfer[]): string =>
    `${renderPayoutSummary(payout, saved, transfers)}<details class="settlement-details"><summary>Расшифровка начислений <span aria-hidden="true">⌄</span></summary><div data-payout-content>${renderPayoutCard(payout, saved, '', '', `payouts-${seg}`)}</div></details>`;

  const payoutLoaderScript = `<script>${PAYOUT_LOADER_SCRIPT}</script>`;
  const lazyPayout = (seg: string) => `<details class="card" id="payouts" data-payout-url="/collections/${seg}/payout"><summary>Расчёты с тренером и залом</summary><div data-payout-content></div></details>${payoutLoaderScript}`;

  app.post('/collections/:period/delete', async (req, reply) => {
    const period = parsePeriod((req.params as { period: string }).period);
    if (!period) return redirect(reply, '/collections', 'Неверный период бюджета');
    const expected = monthLabel(period.month, period.year);
    if ((req.body as { confirmation?: string })?.confirmation !== expected) return redirect(reply, '/collections', 'Подтверди удаление черновика на карточке месяца');
    try {
      const deleted = await deleteDraftMonth(period.month, period.year);
      return redirect(reply, '/collections', deleted ? `Черновик за ${expected} удалён со всеми начислениями и отметками оплат` : 'Черновик уже удалён');
    } catch (err) {
      return redirect(reply, '/collections', `Ошибка: ${(err as Error).message}`);
    }
  });

  app.get('/collections/:period/payout', async (req, reply) => {
    const period = parsePeriod((req.params as { period: string }).period);
    if (!period || !(await monthBudgetsOf(period.month, period.year)).length) return reply.code(404).send('Бюджет не найден');
    reply.header('Cache-Control', 'no-store');
    try {
      const saved = await getMonthlyPayout(period.month, period.year);
      const payout = saved ?? await calculateMonthlyPayoutPreview(period.month, period.year);
      const transfers = await listPayoutTransfers(period.month, period.year);
      return html(reply, (req.query as { card?: string }).card === '1'
        ? renderPayoutPanel(payout, !!saved, periodOf(period.month, period.year), transfers)
        : renderPayoutSummary(payout, !!saved, transfers, 'detail') + renderPayoutCard(payout, !!saved, '', '', 'payout-breakdown'));
    } catch (err) {
      return reply.code(503).type('text/plain').send('Не удалось рассчитать начисления: ' + (err as Error).message);
    }
  });

  app.post('/collections/:period/payout/transfer', async (req, reply) => {
    const period = parsePeriod((req.params as { period: string }).period);
    if (!period || !(await monthBudgetsOf(period.month, period.year)).length) return reply.code(404).send('Бюджет не найден');
    const fields = (req.body ?? {}) as Record<string, string>;
    const seg = periodOf(period.month, period.year);
    const back = fields.return_to === 'detail' ? `/collections/${seg}#payouts` : `/collections#budget-${seg}`;
    if (fields.recipient !== 'COACH' && fields.recipient !== 'GYM') return redirect(reply, back, 'Неверный получатель перевода');
    if (fields.paid !== undefined && fields.paid !== 'yes' && fields.paid !== 'no') return redirect(reply, back, 'Неверный статус перевода');
    try {
      let amount: number | null = null;
      if (fields.paid === 'yes') {
        const payout = await getMonthlyPayout(period.month, period.year) ?? await calculateMonthlyPayoutPreview(period.month, period.year);
        amount = Number(fields.recipient === 'COACH' ? payout.coach_amount : payout.gym_amount);
        if (!Number.isFinite(amount) || amount < 0 || !fields.amount || Number(fields.amount) !== amount) {
          return redirect(reply, back, 'Сумма начислений изменилась. Проверь актуальный расчёт и повтори отметку.');
        }
      }
      await setPayoutTransfer(period.month, period.year, fields.recipient, amount);
      return redirect(reply, back, amount === null ? 'Отметка перевода снята' : 'Перевод отмечен');
    } catch (err) {
      return redirect(reply, back, `Не удалось сохранить отметку: ${(err as Error).message}`);
    }
  });

  app.get('/collections', async (req, reply) => {
    const msg = (req.query as Record<string, string>).msg;
    const [budgets, savedPayouts, transfers] = await Promise.all([listBudgets(), listMonthlyPayouts(), listPayoutTransfers()]);
    const chargesByBudget = new Map<number, Charge[]>();
    for (const charge of await getChargesForBudgets(budgets.map(b => b.id))) {
      const charges = chargesByBudget.get(charge.budget_id) ?? [];
      charges.push(charge);
      chargesByBudget.set(charge.budget_id, charges);
    }
    const withCharges = budgets.map(budget => ({ budget, charges: chargesByBudget.get(budget.id) ?? [] }));
    const byMonth = new Map<string, typeof withCharges>();
    for (const item of withCharges) {
      const key = periodOf(item.budget.month, item.budget.year);
      (byMonth.get(key) ?? byMonth.set(key, []).get(key)!).push(item);
    }
    const cards: string[] = [];
    for (const [seg, items] of byMonth) {
      const charges = items.flatMap((item) => item.charges);
      const paid = charges.filter((charge) => charge.paid);
      const unpaidCount = charges.length - paid.length;
      const total = charges.reduce((sum, charge) => sum + Number(charge.amount), 0);
      const paidAmount = paid.reduce((sum, charge) => sum + Number(charge.amount), 0);
      const published = items.filter((item) => item.budget.message_id != null).length;
      const canRemind = items.some((item) => item.budget.message_id != null &&
        item.charges.some((charge) => !charge.paid));
      const first = items[0]!.budget;
      const expectedBudgets = usesCommonBudget(first.month, first.year) ? 1 : 2;
      const savedPayout = savedPayouts.find(p => p.month === first.month && p.year === first.year) ?? null;
      const payout = savedPayout;
      const money = (value: number) => esc(new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2}).format(value)) + ' ₽';
      const payoutPanel = payout ? renderPayoutPanel(payout, true, seg, transfers.filter(t => t.month === first.month && t.year === first.year))
        : `<div class="settlement-payout-load" data-payout-auto data-payout-url="/collections/${seg}/payout?card=1"><p class="muted" role="status">Загружаю начисления…</p></div>`;
      const status = published === expectedBudgets
        ? '<span class="badge yes">опубликован</span>'
        : published > 0 ? '<span class="badge red">частично опубликован</span>'
          : '<span class="badge no">черновик</span>';
      const outstanding = Math.max(0,total-paidAmount);
      const percent = total>0 ? Math.round(paidAmount/total*100) : 0;
      const state = published === expectedBudgets ? 'published' : published > 0 ? 'partial' : 'draft';
      cards.push(`<section class="settlement-card settlement-card--${state}" id="budget-${seg}" aria-label="Расчеты за ${esc(monthLabel(first.month,first.year))}">
        <div class="settlement-header">
          <div class="settlement-title"><h2><a href="/collections/${seg}">${esc(monthLabel(first.month,first.year))}</a></h2>${status}</div>${published === 0 ? `<div class="settlement-actions">
            <form class="inline" method="post" action="/budgets/build" data-loading-label="Пересчитываю…">
              <input type="hidden" name="month" value="${first.month}"><input type="hidden" name="year" value="${first.year}">
              <input type="hidden" name="mode" value="edit"><input type="hidden" name="return_to" value="collections">
              <button class="ghost">Пересчитать черновик</button>
            </form>
            <a class="button ghost" href="/budgets?mode=edit&month=${first.month}&year=${first.year}">Редактировать</a>
            <form class="inline" method="post" action="/collections/${seg}/delete" onsubmit="return confirm('Удалить черновик за ${esc(monthLabel(first.month,first.year))} для обеих команд со всеми начислениями и отметками оплат? Это действие нельзя отменить.')">
              <input type="hidden" name="confirmation" value="${esc(monthLabel(first.month,first.year))}"><button class="danger">Удалить</button>
            </form></div>` : ''}
        </div>
        <div class="settlement-body">
          <div class="settlement-collection">
            <div class="settlement-collection-content">
            <div class="settlement-section-label">Сбор с игроков</div>
            <div class="settlement-collected"><strong>${money(paidAmount)}</strong><span>из ${money(total)}</span><b class="settlement-percent">${percent}%</b></div>
            <div class="settlement-progress" role="progressbar" aria-label="Собрано с игроков" aria-valuenow="${Math.min(100,Math.max(0,percent))}" aria-valuemin="0" aria-valuemax="100"><span style="width:${Math.min(100,Math.max(0,percent))}%"></span></div>
            <div class="settlement-counts"><span><b>${paid.length}</b> сдали</span><span><b>${unpaidCount}</b> не сдали</span><span>${charges.length} участников</span></div>
            <div class="settlement-debt"><span>Осталось собрать <b>${money(outstanding)}</b></span>
              <form class="inline" method="post" action="/collections/${seg}/debtors" onsubmit="return confirm('Отправить напоминание должникам в чаты опубликованных сборов?')"><button class="ghost" ${canRemind ? '' : 'disabled'}>Напомнить должникам</button></form>
            </div>
            </div>
            <div class="settlement-collection-footer">${published > 0 ? `<a class="settlement-open" href="/collections/${seg}">Оплаты игроков →</a>` : '<span class="muted">Оплаты доступны после публикации</span>'}</div>
          </div>
          <div class="settlement-payouts">${payoutPanel}</div>
        </div>
      </section>`);
    }
    const body = `<div class="row" style="justify-content:space-between;align-items:center"><h1>Расчеты</h1><a class="button" href="/budgets/new">Собрать бюджет</a></div>
      <p class="muted settlement-intro">Сборы с игроков и начисления за каждый месяц. Начисления не означают, что перевод тренеру или за зал уже выполнен.</p>
      ${cards.join('') || '<div class="card muted">Бюджетов пока нет. Нажми «Собрать бюджет» и выбери свободный месяц.</div>'}${payoutLoaderScript}`;
    return html(reply, layout('Расчеты', body, { flash: msg }));
  });

  const recalcCoachBudgets = async (
    budget: Budget,
    opts: { coachDeltaChange?: number; coachNote?: string },
  ): Promise<BudgetTeam[]> => {
    const related = usesSharedCoach(budget.month, budget.year)
      ? await monthBudgetsOf(budget.month, budget.year) : [budget];
    if (related.some((item) => item.message_id != null)) throw new Error('Опубликованный бюджет нельзя изменить');
    await recalcBudget(budget.id, opts);
    const affected = related;
    for (const other of affected) {
      if (other.id !== budget.id) await recalcBudget(other.id);
    }
    const failed: BudgetTeam[] = [];
    for (const affectedBudget of affected) {
      if (affectedBudget.message_id != null && !(await refreshBudgetMessage(api, affectedBudget.id))) {
        failed.push(affectedBudget.team);
      }
    }
    return failed;
  };

  const renderBudgetDetail = async (
    req: FastifyRequest,
    reply: FastifyReply,
  ) => {
    const period = parsePeriod((req.params as { period: string }).period);
    const query = req.query as Record<string, string>;
    const msg = query.msg;
    const showAllCharges = query.all === '1';
    if (!period) return redirect(reply, '/collections', 'Неверный период бюджета');
    const seg = periodOf(period.month, period.year);

    // Общий список обеих команд: собираем начисления и помечаем командой.
    const monthBudgets = await monthBudgetsOf(period.month, period.year);
    if (monthBudgets.length === 0) return redirect(reply, '/collections', 'Бюджет не найден');
    const combined: (Charge & { team: PlayerTeam | BudgetTeam })[] = [];
    for (const b of monthBudgets) {
      for (const c of await getCharges(b.id)) combined.push({ ...c, team: b.team === 'COMMON' ? c.team_badge ?? 'COMMON' : b.team });
    }
    // Сортировка и отображение — в формате «Имя Отчество Фамилия» (как в сообщении в чат).
    combined.sort((a, b) => formatFullName(a.name).localeCompare(formatFullName(b.name), 'ru'));

    const total = combined.reduce((s, c) => s + Number(c.amount), 0);
    const paidSum = combined.filter((c) => c.paid).reduce((s, c) => s + Number(c.amount), 0);
    const paidCount = combined.filter((c) => c.paid).length;
    const anySent = monthBudgets.some((b) => b.message_id != null);
    const commonBudget = usesCommonBudget(period.month, period.year);
    // Последняя отметка «Перевёл» = максимальный paid_at среди оплативших.
    const lastPaidMs = combined
      .filter((c) => c.paid && c.paid_at)
      .reduce((m, c) => Math.max(m, new Date(c.paid_at as string | Date).getTime()), 0);
    const lastCheck = lastPaidMs ? fmtDateTime(new Date(lastPaidMs)) : '';

    const payoutCard = lazyPayout(seg);

    const displayedCharges = !showAllCharges
      ? combined.filter((c) => !c.paid)
      : combined;
    const rows = displayedCharges
      .map(
        (c) => `<tr id="charge-${c.id}">
        <td>${esc(formatFullName(c.name))}</td>
        <td>${teamBadge(c.team)}</td>
        <td class="muted">${esc(c.tg_login)}</td>
        <td>${esc(c.base_amount)}₽</td>
        <td>${c.game_amount ? '+' + esc(c.game_amount) + '₽' : ''}</td>
        <td>${c.extra_items.map((item) => `${esc(item.title)}: +${esc(item.amount)}₽`).join('<br>')}</td>
        <td><b>${esc(c.amount)}₽</b></td>
        <td>${c.paid ? activeBadge(true) : activeBadge(false)}</td>
        <td class="right"><form class="inline" method="post" action="/charges/${c.id}/pay">
          <input type="hidden" name="value" value="${c.paid ? 'no' : 'yes'}">
          <input type="hidden" name="all" value="${showAllCharges ? '1' : '0'}">
          <button class="${c.paid ? 'ghost' : 'ok'}">${c.paid ? 'Снять' : 'Перевёл'}</button>
        </form></td></tr>`,
      )
      .join('');

    const publishedTeams = new Set(monthBudgets.filter((b) => b.message_id != null).map((b) => b.team));
    const canRemind = commonBudget
      ? monthBudgets.some((b) => b.message_id != null) && combined.some((c) => !c.paid)
      : combined.some((c) => !c.paid && publishedTeams.has(c.team as BudgetTeam));
    const editLink = anySent ? '' : ` · <a href="/budgets?mode=edit&month=${period.month}&year=${period.year}">Редактировать бюджет →</a>`;
    const body = `<h1>Расчеты ${esc(monthLabel(period.month, period.year))}</h1>
      <p><a href="/collections">← Все расчеты</a>${editLink}</p>
      <div class="card row" style="align-items:center;justify-content:space-between">
        <span><b>${combined.length}</b> участников · <b>${paidCount}</b> сдали · <b>${combined.length - paidCount}</b> не сдали${lastCheck ? ` · последняя отметка: ${esc(lastCheck)}` : ''}</span>
        <form class="inline" method="post" action="/budgets/${seg}/debtors" onsubmit="return confirm('Отправить напоминание должникам в чаты опубликованных сборов?')"><button class="ghost" ${canRemind ? '' : 'disabled'}>Напомнить должникам</button></form>
      </div>
      <div class="card">${progressBar(paidSum, total)}</div>
      ${payoutCard}
      <div class="collection-filter">
        <span class="muted">${showAllCharges ? `Все участники (${combined.length})` : `Не сдали (${combined.length - paidCount})`}</span>
        <label class="paid-switch"><input type="checkbox" role="switch" ${showAllCharges ? '' : 'checked'} onchange="window.location.href=this.checked ? '/collections/${seg}' : '/collections/${seg}?all=1'"><span class="paid-switch-track" aria-hidden="true"></span>Скрыть сдавших</label>
      </div>
      <div class="card"><table class="pay-table">
        <thead><tr><th>ФИО</th><th>Команда</th><th>tg</th><th>База</th><th>Игры</th><th>Разовые</th><th>Итого</th><th>Оплата</th><th></th></tr></thead>
        <tbody>${rows || '<tr><td colspan="9" class="muted">Нет начислений</td></tr>'}</tbody></table></div>`;
    return html(reply, layout(`Расчеты ${monthLabel(period.month, period.year)}`, body, { flash: msg }));
  };

  // Старый отдельный экран расчёта объединён с редактором черновика.
  app.get('/budgets/:period', async (req, reply) => {
    const period = parsePeriod((req.params as { period: string }).period);
    if (!period) return redirect(reply, '/collections', 'Неверный период бюджета');
    const budgets = await monthBudgetsOf(period.month, period.year);
    if (!budgets.length) return redirect(reply, '/collections', 'Бюджет не найден');
    if (budgets.every((budget) => budget.message_id == null)) {
      return redirect(reply, `/budgets?mode=edit&month=${period.month}&year=${period.year}`);
    }
    return redirect(reply, `/collections/${periodOf(period.month, period.year)}`);
  });
  app.get('/collections/:period', (req, reply) => renderBudgetDetail(req, reply));

  const budgetForForm = async (period: { month: number; year: number }, body: unknown) => {
    const team = (body as { team?: string })?.team;
    if (team !== 'RED' && team !== 'BLACK') return null;
    return getBudget(team, period.month, period.year);
  };

  const correctionForPeriod = async (month: number, year: number): Promise<BudgetCorrection | null> => {
    const budgets = await monthBudgetsOf(month, year);
    if (budgets.some((b) => b.message_id != null)) throw new Error('Опубликованный бюджет нельзя изменить');
    return budgets.find((b) => b.details?.correction)?.details?.correction ?? null;
  };

  app.post('/budgets/:period/correction', async (req, reply) => {
    const period = parsePeriod((req.params as { period: string }).period);
    if (!period) return redirect(reply, '/budgets', 'Неверный период бюджета');
    const back = `/budgets?month=${period.month}&year=${period.year}#drafts`;
    const body = req.body as { component?: string; team?: string; change?: string };
    if (!['coach', 'gym'].includes(body.component ?? '') || !['-1', '1'].includes(body.change ?? '')) {
      return redirect(reply, back, 'Неверная корректировка');
    }
    try {
      const current = await correctionForPeriod(period.month, period.year);
      if (!current) return redirect(reply, back, 'Сначала собери черновик');
      const correction = structuredClone(current);
      const change = Number(body.change);
      if (body.component === 'gym') correction.gym_delta += change;
      else if (usesCommonBudget(period.month, period.year)) {
        if (body.team === 'RED' || body.team === 'BLACK') correction.coach_delta[body.team] += change;
        else return redirect(reply, back, 'Неверная команда');
      }
      else if (usesSharedCoach(period.month, period.year)) correction.coach_delta.RED += change;
      else if (body.team === 'RED' || body.team === 'BLACK') correction.coach_delta[body.team] += change;
      else return redirect(reply, back, 'Неверная команда');
      if (Math.abs(correction.gym_delta) > 100 ||
        Math.abs(correction.coach_delta.RED + correction.coach_delta.BLACK) > 100 ||
        Object.values(correction.coach_delta).some((n) => Math.abs(n) > 100)) {
        return redirect(reply, back, 'Слишком большая корректировка');
      }
      if (!correction.note_edited) correction.note = correctionNote(correction);
      correction.reviewed = false;
      correction.quantities_edited = true;
      await updateBudgetCorrection(period.month, period.year, correction);
      return redirect(reply, back, 'Корректировка сохранена; проверь тексты черновиков');
    } catch (err) {
      return redirect(reply, back, `Ошибка: ${(err as Error).message}`);
    }
  });

  app.post('/budgets/:period/correction-note', async (req, reply) => {
    const period = parsePeriod((req.params as { period: string }).period);
    if (!period) return redirect(reply, '/budgets', 'Неверный период бюджета');
    const back = `/budgets?month=${period.month}&year=${period.year}#drafts`;
    const note = (req.body as { note?: string })?.note?.trim() ?? '';
    if (note.length > 500) return redirect(reply, back, 'Комментарий слишком длинный');
    try {
      const current = await correctionForPeriod(period.month, period.year);
      if (!current) return redirect(reply, back, 'Сначала собери черновик');
      await updateBudgetCorrection(period.month, period.year, {
        ...current, note, note_edited: true, reviewed: false,
      });
      return redirect(reply, back, 'Комментарий сохранён; посмотри тексты черновиков');
    } catch (err) {
      return redirect(reply, back, `Ошибка: ${(err as Error).message}`);
    }
  });

  app.post('/budgets/:period/correction-rates', async (req, reply) => {
    const period = parsePeriod((req.params as { period: string }).period);
    if (!period) return redirect(reply, '/budgets', 'Неверный период бюджета');
    const back = `/budgets?month=${period.month}&year=${period.year}#drafts`;
    const body = req.body as { coach_rate?: string; gym_rate?: string };
    const coachRate = Number(body.coach_rate);
    const gymRate = Number(body.gym_rate);
    if (!body.coach_rate || !body.gym_rate || !Number.isFinite(coachRate) || !Number.isFinite(gymRate) ||
      coachRate < 0 || gymRate < 0 || coachRate > 1_000_000 || gymRate > 1_000_000) {
      return redirect(reply, back, 'Неверные тарифы');
    }
    try {
      const current = await correctionForPeriod(period.month, period.year);
      if (!current) return redirect(reply, back, 'Сначала собери черновик');
      await updateBudgetCorrection(period.month, period.year, {
        ...current, coach_rate: coachRate, gym_rate: gymRate,
        rate_estimated: false, reviewed: false,
      });
      return redirect(reply, back, 'Тарифы сохранены; проверь тексты черновиков');
    } catch (err) {
      return redirect(reply, back, `Ошибка: ${(err as Error).message}`);
    }
  });

  app.post('/budgets/:period/correction-review', async (req, reply) => {
    const period = parsePeriod((req.params as { period: string }).period);
    if (!period) return redirect(reply, '/budgets', 'Неверный период бюджета');
    const back = `/budgets?month=${period.month}&year=${period.year}#drafts`;
    try {
      const current = await correctionForPeriod(period.month, period.year);
      if (!current) return redirect(reply, back, 'Сначала собери черновик');
      const submittedNote = (req.body as { note?: unknown })?.note;
      if (submittedNote !== undefined && (typeof submittedNote !== 'string' || submittedNote.trim().length > 500)) {
        return redirect(reply, back, 'Комментарий должен быть текстом не длиннее 500 символов');
      }
      const autoNote = correctionNote(current);
      const wasEdited = current.note_edited && !isLegacyAutoCorrectionNote(current);
      const note = typeof submittedNote === 'string' ? submittedNote.trim() : wasEdited ? current.note : autoNote;
      await updateBudgetCorrection(period.month, period.year, {
        ...current, note, note_edited: !!wasEdited || note !== autoNote, reviewed: true,
      });
      return redirect(reply, back, 'Комментарий применён, оба черновика пересчитаны, корректировки подтверждены');
    } catch (err) {
      return redirect(reply, back, `Ошибка: ${(err as Error).message}`);
    }
  });

  app.post('/budgets/:period/coach', async (req, reply) => {
    const period = parsePeriod((req.params as { period: string }).period);
    if (!period) return redirect(reply, '/budgets', 'Неверный период бюджета');
    const back = `/budgets/${periodOf(period.month, period.year)}`;
    const change = (req.body as { change?: string })?.change;
    if (change !== '-1' && change !== '1') return redirect(reply, back, 'Неверная поправка тренера');
    const budget = await budgetForForm(period, req.body);
    if (!budget?.details) return redirect(reply, back, 'Бюджет команды не найден');
    const effective = Math.max(0, budget.details.coach_sessions + (budget.details.coach_delta ?? 0));
    if (change === '-1' && effective === 0) return redirect(reply, back, 'Оплат тренера уже ноль');
    try {
      const failed = await recalcCoachBudgets(budget, { coachDeltaChange: Number(change) });
      return redirect(reply, back, failed.length === 0
        ? `Поправка тренера ${budget.team} сохранена`
        : `Поправка сохранена, но сообщения не обновились: ${failed.join(', ')}`);
    } catch (err) {
      return redirect(reply, back, `Ошибка: ${(err as Error).message}`);
    }
  });

  app.post('/budgets/:period/coach-note', async (req, reply) => {
    const period = parsePeriod((req.params as { period: string }).period);
    if (!period) return redirect(reply, '/budgets', 'Неверный период бюджета');
    const back = `/budgets/${periodOf(period.month, period.year)}`;
    const budget = await budgetForForm(period, req.body);
    if (!budget?.details) return redirect(reply, back, 'Бюджет команды не найден');
    const note = (req.body as { note?: string })?.note?.trim() ?? '';
    if (note.length > 300) return redirect(reply, back, 'Комментарий слишком длинный');
    try {
      const failed = await recalcCoachBudgets(budget, { coachNote: note });
      return redirect(reply, back, failed.length === 0
        ? `Комментарий тренера ${budget.team} сохранён`
        : `Комментарий сохранён, но сообщения не обновились: ${failed.join(', ')}`);
    } catch (err) {
      return redirect(reply, back, `Ошибка: ${(err as Error).message}`);
    }
  });

  app.post('/budgets/:period/delete', async (req, reply) => {
    const period = parsePeriod((req.params as { period: string }).period);
    if (!period) return redirect(reply, '/budgets', 'Неверный период бюджета');
    const seg = periodOf(period.month, period.year);
    const b = req.body as Record<string, string>;
    const team = b.team === 'RED' ? 'RED' : b.team === 'BLACK' ? 'BLACK' : b.team === 'COMMON' ? 'COMMON' : null;
    if (!team) return redirect(reply, `/budgets/${seg}`, 'Выбери команду');

    const expected = monthLabel(period.month, period.year);
    const actual = (b.confirmation ?? '').trim().replace(/\s+/g, ' ');
    if (actual.toLocaleLowerCase('ru-RU') !== expected.toLocaleLowerCase('ru-RU')) {
      return redirect(reply, `/budgets/${seg}`, `Подтверждение не совпало. Введи: ${expected}`);
    }

    let deleted;
    try {
      deleted = await deleteBudget(team, period.month, period.year);
    } catch (err) {
      return redirect(reply, `/budgets/${seg}`, `Ошибка: ${(err as Error).message}`);
    }
    if (!deleted) return redirect(reply, `/budgets/${seg}`, `Бюджет ${team} уже отсутствует`);
    const left = await monthBudgetsOf(period.month, period.year);
    const message = `Бюджет ${team} за ${expected} удалён вместе с начислениями`;
    return redirect(reply, left.length > 0 ? `/budgets/${seg}` : '/budgets', message);
  });

  // Переотправить сбор в чаты обеих команд (за месяц бюджета).
  app.post('/budgets/:period/send', async (req, reply) => {
    const period = parsePeriod((req.params as { period: string }).period);
    if (!period) return redirect(reply, '/budgets', 'Неверный период бюджета');
    const seg = periodOf(period.month, period.year);
    try {
      let sent = 0;
      for (const b of await monthBudgetsOf(period.month, period.year)) {
        if (b.message_id != null) continue;
        await sendBudgetToChat(api, b.id);
        sent++;
      }
      return redirect(reply, `/budgets/${seg}`, `Сбор отправлен в чаты (команд: ${sent})`);
    } catch (err) {
      return redirect(reply, `/budgets/${seg}`, publicationErrorMessage(err));
    }
  });

  // Напомнить должникам по опубликованным сборам месяца.
  const remindDebtors = async (req: FastifyRequest, reply: FastifyReply, backToList: boolean) => {
    const period = parsePeriod((req.params as { period: string }).period);
    if (!period) return redirect(reply, '/collections', 'Неверный период бюджета');
    const seg = periodOf(period.month, period.year);
    const back = backToList ? '/collections' : `/collections/${seg}`;
    try {
      if (usesUnifiedDebtorReminder(period.month, period.year)) {
        const result = await sendMonthlyDebtors(api, period.month, period.year);
        return redirect(reply, back, !result.published ? 'Сбор ещё не опубликован'
          : result.count ? `Напоминание отправлено (должников: ${result.count})` : 'Должников нет');
      }
      let count = 0;
      let published = 0;
      for (const b of await monthBudgetsOf(period.month, period.year)) {
        if (b.message_id == null) continue;
        published++;
        count += (await sendDebtors(api, b.id)).count;
      }
      return redirect(reply, back, !published ? 'Сбор ещё не опубликован'
        : count ? `Напоминание отправлено (должников: ${count})` : 'Должников нет');
    } catch (err) {
      return redirect(reply, back, `Ошибка: ${(err as Error).message}`);
    }
  };
  app.post('/budgets/:period/debtors', (req, reply) => remindDebtors(req, reply, false));
  app.post('/collections/:period/debtors', (req, reply) => remindDebtors(req, reply, true));

  app.post('/charges/:id/pay', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const body = req.body as { value?: string; all?: string };
    const value = body.value === 'yes';
    const previous = await getChargeById(id);
    const charge = await setChargePaid(id, value);
    if (!charge) return redirect(reply, '/collections', 'Оплата не найдена');
    await refreshBudgetMessage(api, charge.budget_id).catch(() => undefined);
    const budget = await getBudgetById(charge.budget_id);
    if (value && !previous?.paid) {
      const player = charge.player_id ? await getPlayerById(charge.player_id) : await getByLogin(charge.tg_login);
      if (player?.tg_user_id) {
        await api.sendMessage(player.tg_user_id, 'Администратор отметил, что твой взнос сдан. Спасибо!')
          .catch((err) => log.warn(`[player-app] уведомление об оплате не доставлено игроку ${player.tg_login}:`, (err as Error).message));
      }
    }
    // Сохраняем явно выбранный пользователем режим. По умолчанию сдавшие скрыты,
    // поэтому после «Перевёл» строка исчезает, а список остаётся отфильтрованным.
    const showAll = body.all === '1';
    const back = budget ? `/collections/${periodOf(budget.month, budget.year)}${showAll ? '?all=1' : ''}` : '/collections';
    return redirect(reply, `${back}${budget && (showAll || !value) ? `#charge-${id}` : ''}`, 'Оплата обновлена');
  });

  // ── Игры (учёт взносов; кросс-командно по участникам) ─────
  // Пересобрать бюджеты обеих команд и обновить опубликованные сообщения, если они есть.
  const recalcMonthBudgets = async (month: number, year: number): Promise<Team[]> => {
    const failed: Team[] = [];
    for (const b of await monthBudgetsOf(month, year)) {
      if (b.message_id != null) continue;
      await recalcBudget(b.id);
    }
    return failed;
  };

  const gamesQuery = (month: number, year: number) => `/games?month=${month}&year=${year}`;

  // Формы записывают взносы в бюджет, но возвращают к выбранному месяцу игр.
  const gamesBack = (body: unknown, budget: { month: number; year: number }): string => {
    const fields = (body ?? {}) as Record<string, string>;
    const view = readPeriod({ month: fields.view_month, year: fields.view_year });
    const fallback = budget.month === 1
      ? { month: 12, year: budget.year - 1 } : { month: budget.month - 1, year: budget.year };
    return gamesQuery(view?.month ?? fallback.month, view?.year ?? fallback.year);
  };

  type GameLifecycle = 'planned' | 'completed' | 'accounted';
  const gameLifecycleBadge = (status: GameLifecycle): string => {
    const labels: Record<GameLifecycle, string> = {
      planned: 'Запланирована',
      completed: 'Завершена',
      accounted: 'Учтена',
    };
    return `<span class="badge game-status ${status}">${labels[status]}</span>`;
  };

  app.post('/games/check-stats', async (req, reply) => {
    const p = readPeriod(req.body);
    if (!p) return redirect(reply, '/games', 'Неверный месяц/год');
    try {
      const checks = await checkAutomaticGameStats(p.month, p.year);
      return redirect(reply, gamesBack(req.body, p),
        `Проверено матчей: ${checks.length}, успешно: ${checks.filter((c) => c.ready).length}. Начисления не менялись`);
    } catch (err) { return redirect(reply, gamesBack(req.body, p), `Ошибка: ${(err as Error).message}`); }
  });

  app.get('/games', async (req, reply) => {
    const q = req.query as Record<string, string>;
    const msg = q.msg;
    const now = new Date();
    const def = { month: now.getMonth() + 1, year: now.getFullYear() };
    const month = q.month === undefined ? def.month : Number(q.month);
    const year = q.year === undefined ? def.year : Number(q.year);
    if (!Number.isInteger(month) || month < 1 || month > 12 ||
        !Number.isInteger(year) || year < 2024 || year > 2100) {
      return redirect(reply, gamesQuery(def.month, def.year), 'Неверный месяц или год. Выбран текущий месяц игр.');
    }

    const budgetPeriod = { month: month === 12 ? 1 : month + 1, year: year + (month === 12 ? 1 : 0) };
    const viewFields = `<input type="hidden" name="view_month" value="${month}"><input type="hidden" name="view_year" value="${year}">`;
    const [games, budgets, roster] = await Promise.all([listGamesByPlayedMonth(month, year), listBudgets(), listPlayers()]);
    const isPublished = (m: number | null, y: number | null) => budgets.some(b => b.month === m && b.year === y && b.message_id != null);
    const published = isPublished(budgetPeriod.month, budgetPeriod.year);
    const flagBtn = (g: (typeof games)[number], flag: 'coach' | 'judge') => {
      if (flag === 'judge' && g.referee_fee == null) return '<span class="muted">без судьи</span>';
      const published = isPublished(g.month, g.year);
      const on = flag === 'coach' ? g.coach_present : g.judge;
      const nextCoach = flag === 'coach' ? !g.coach_present : g.coach_present;
      const nextJudge = flag === 'judge' ? !g.judge : g.judge;
      const refereeCost = g.referee_fee == null ? '' : esc(Number(g.referee_fee).toLocaleString('ru-RU')) + ' ₽';
      const label = flag === 'coach' ? (on ? 'тренер был' : 'без тренера') : on ? refereeCost : 'без судьи';
      const title = flag === 'coach' ? '' : ` title="${on ? 'Исключить судейство из расчёта' : 'Вернуть судейство в расчёт'} (${refereeCost})"`;
      return `<form class="inline" method="post" action="/games/${g.id}/flags" ${published ? 'onsubmit="return confirm(\'Сбор опубликован. Его суммы не изменятся; отметка тренера повлияет на начисления за месяц. Продолжить?\')"' : ''}>
        ${viewFields}<input type="hidden" name="coach_present" value="${nextCoach ? 'yes' : 'no'}">
        <input type="hidden" name="judge" value="${nextJudge ? 'yes' : 'no'}">
        <button class="${on ? 'ok' : 'ghost'}"${title}>${label}</button></form>`;
    };
    const rows = games
      .map((g) => {
        const played = g.participants?.length ?? 0;
        const published = isPublished(g.month, g.year);
        return `<tr>
          <td>${esc(isoToRu(g.played_on))}</td>
          <td>${g.team === 'MIXED' ? '<span class="badge black">MIXED</span>' : teamBadge(g.team)}</td>
          <td>${g.stat_url
            ? `<a href="${esc(g.stat_url)}" target="_blank" rel="noopener">${esc(g.opponent ?? 'протокол')}</a>`
            : esc(g.opponent ?? '')}</td>
          <td>${gameLifecycleBadge('accounted')}</td>
          <td>${played}</td>
          <td>${g.fee_per_player ? '+' + esc(g.fee_per_player) + '₽' : '—'}</td>
          <td>${g.month && g.year ? esc(monthLabel(g.month, g.year)) : '—'}</td>
          <td>${flagBtn(g, 'coach')}</td>
          <td>${flagBtn(g, 'judge')}</td>
          <td class="right"><form class="inline" method="post" action="/games/${g.id}/delete" onsubmit="return confirm('${published ? 'Сбор опубликован и останется неизменным. ' : ''}Удалить игру?')">
            ${viewFields}<button class="ghost">Удалить</button></form></td></tr>`;
      })
      .join('');

    const statuses = await listAutomaticStatsStatus(budgetPeriod.month, budgetPeriod.year);
    const today = now.toLocaleDateString('en-CA', { timeZone: 'Europe/Moscow' });
    const scheduledGameIsAccounted = (scheduled: (typeof statuses)[number]): boolean => games.some((game) => {
      if (scheduled.calendar_event_id && game.event_uid === scheduled.calendar_event_id) return true;
      if (!game.stat_url || scheduled.source === 'CALENDAR') return false;
      try {
        const ref = gameStatsRef(game.stat_url);
        return ref.source === scheduled.source && ref.externalId === scheduled.external_id;
      } catch { return false; }
    });
    const statsCard = `<div class="card"><h2>Статистика игр за ${esc(monthLabel(month, year))}</h2>
      <p class="muted">Статистика проверяется при сборке бюджета и повторно перед публикацией. Изменение состава или взносов требует пересборки бюджета. Фоновая проверка выполняется каждый час.
      Отсутствие статистики не мешает собрать базовую часть бюджета. Публикация требует проверки игр. Введённые вручную игры проверяет администратор.</p>
      <form method="post" action="/games/check-stats">${viewFields}<input type="hidden" name="month" value="${budgetPeriod.month}">
        <input type="hidden" name="year" value="${budgetPeriod.year}"><button class="ghost">Проверить статистику сейчас</button></form>
      ${statuses.length ? statuses.map((s) => {
        const shortTeam = (name: string) => name.trim().replace(/^yandex\s+(black|red)$/i,
          (_match, color: string) => color.toUpperCase());
        const label = `${esc(isoToRu(s.game_date))} ${esc(shortTeam(s.team_a))} vs ${esc(shortTeam(s.team_b))}`;
        let statsUrl: string | null = null;
        if (s.details_url) {
          try { statsUrl = gameStatsRef(s.details_url).url.toString(); } catch { /* Нет допустимого протокола. */ }
        }
        const matchLabel = statsUrl
          ? `<a href="${esc(statsUrl)}" target="_blank" rel="noopener noreferrer" title="Открыть статистику матча">${label}</a>`
          : label;
        const gameDate = s.game_date instanceof Date ? s.game_date.toISOString().slice(0, 10) : String(s.game_date).slice(0, 10);
        const lifecycle: GameLifecycle = scheduledGameIsAccounted(s) ? 'accounted' : gameDate < today ? 'completed' : 'planned';
        return `<p class="game-status-line">${gameLifecycleBadge(lifecycle)} ${matchLabel} — ${esc(s.error ?? (!s.checked_at ? 'Ещё не проверен' : s.plan ? 'Проверен' : 'Не удалось определить сыгравших'))}
          ${s.plan ? ` · ${s.plan.playedCount} игроков × ${s.plan.fee} ₽ = ${s.plan.playedCount * s.plan.fee} ₽` : ''}
          ${s.checked_at ? ` · ${esc(fmtDateTime(s.checked_at))}` : ''}</p>`;
      }).join('') : '<p class="muted">В расписании нет матчей выбранного месяца. Полнота дополнительно сверяется с календарями при сборке бюджета.</p>'}
      <p class="muted">Взнос округляется вверх до рубля. Начисление каждому сыгравшему — в бюджет его команды.</p>
      </div>`;
    const importForm = `<div class="card"><h2>Добавить по ссылке на протокол</h2>
      <div class="muted" style="margin-bottom:8px">
        Сыгравшие определяются по времени на площадке &gt; 0, сопоставляются с ростером, а взнос добавляется в выбранный месяц бюджета.
        Для МЛБЛ дата берётся автоматически из протокола. Можно указать несколько ссылок; для ЛЧБ после ссылки допустима дата ДД.ММ.ГГГГ.
      </div>
      <div class="muted" style="margin-bottom:12px;overflow-wrap:anywhere">
        Примеры статистики:<br>
        МЛБЛ — <a href="https://moscow.ilovebasket.ru/games/1090210?apiUrl=https%3A%2F%2Freg.infobasket.su#protocol" target="_blank" rel="noopener">https://moscow.ilovebasket.ru/games/1090210?apiUrl=https://reg.infobasket.su#protocol</a><br>
        ЛЧБ — <a href="https://basketball.businesschampions.ru/vesna-2026/matches/1469962/" target="_blank" rel="noopener">https://basketball.businesschampions.ru/vesna-2026/matches/1469962/</a>
      </div>
      <form method="post" action="/games/import" ${published ? 'onsubmit="return confirm(\'Сбор опубликован и останется неизменным. Добавить игры?\')"' : ''}>
        ${viewFields}<div class="row">
          <div style="flex:0"><label>Команда</label><select name="team"><option value="BLACK">BLACK</option><option value="RED">RED</option></select></div>
          <div style="flex:0"><label>Месяц бюджета</label><input name="month" type="number" min="1" max="12" value="${budgetPeriod.month}" required></div>
          <div style="flex:0"><label>Год бюджета</label><input name="year" type="number" min="2024" max="2100" value="${budgetPeriod.year}" required></div>
        </div>
        <div style="margin-top:8px"><label>Ссылки на сыгранные матчи</label>
          <textarea name="games" rows="3" placeholder="https://moscow.ilovebasket.ru/games/…?apiUrl=…&#10;https://basketball.businesschampions.ru/matches/…/ ДД.ММ.ГГГГ" required></textarea></div>
        <div style="margin-top:8px"><button>Проверить и добавить</button></div>
      </form></div>`;

    const statsPeriod = sourcePeriod(budgetPeriod.month,budgetPeriod.year);
    const manualCandidates = (await Promise.all((['RED','BLACK'] as const).map((team) =>
      listScheduledGamesInRange(team,statsPeriod.from,statsPeriod.to)))).flat();
    const addForm = `<div class="card"><h2>Добавить игру вручную</h2>
      <div class="muted" style="margin-bottom:8px">Ручной ввод для товарищеских игр и исключений.
        В состав можно включить игроков из обеих команд.</div>
      <form method="post" action="/games/add" ${published ? 'onsubmit="return confirm(\'Сбор опубликован и останется неизменным. Добавить игру?\')"' : ''}>
        ${viewFields}<input type="hidden" name="month" value="${budgetPeriod.month}"><input type="hidden" name="year" value="${budgetPeriod.year}">
        <p class="muted">Взнос будет включён в бюджет ${esc(monthLabel(budgetPeriod.month,budgetPeriod.year))}. Для игры без протокола выбери её из расписания: связь сохранится при появлении статистики.</p>
        <div><label>Игра расписания (для исключений без протокола)</label><select name="scheduled_game_id">
          <option value="">Без привязки к расписанию</option>
          ${manualCandidates.map((g) => `<option value="${esc(g.id)}">${esc(g.team)} · ${esc(isoToRu(g.game_date))} · ${esc(g.team_a)} — ${esc(g.team_b)}</option>`).join('')}
        </select></div>
        <div class="row">
          <div style="flex:0"><label>Команда (метка)</label>
            <select name="team"><option value="BLACK">BLACK</option><option value="RED">RED</option><option value="MIXED">MIXED</option></select></div>
          <div><label>Соперник</label><input name="opponent" placeholder="например, Соколы"></div>
          <div style="flex:0"><label>Дата</label><input name="date" type="date"></div>
        </div>
        ${manualPlayerField(roster)}
        <div class="row" style="margin-top:8px;align-items:center">
          <label class="inline" style="display:flex;gap:6px;align-items:center"><input type="checkbox" name="coach" value="yes" checked style="width:auto"> тренер был</label>
          <label class="inline" style="display:flex;gap:6px;align-items:center"><input id="game-judge" type="checkbox" name="judge" value="yes" aria-controls="game-referee-cost"> был судья</label>
          <div id="game-referee-cost" style="flex:0 1 200px">
            <label for="game-referee-fee">Судейство за всю игру, ₽</label>
            <input id="game-referee-fee" name="referee_fee" type="number" inputmode="decimal" min="0.01" step="0.01" max="9999999999.99" autocomplete="off">
          </div>
          <div style="flex:0 0 auto"><button>Добавить игру</button></div>
        </div>
        <script>(function () {
          const judge = document.getElementById('game-judge');
          const cost = document.getElementById('game-referee-cost');
          const fee = document.getElementById('game-referee-fee');
          function syncRefereeFee() {
            cost.hidden = fee.disabled = !judge.checked;
            fee.required = judge.checked;
          }
          judge.addEventListener('change', syncRefereeFee);
          window.addEventListener('pageshow', syncRefereeFee);
          syncRefereeFee();
        })();</script>
      </form></div>`;

    const body = `<h1>Игры <span class="muted">${esc(monthLabel(month, year))}</span></h1>
      <div class="card"><form method="get" action="/games" class="row">
          <div><label>Месяц проведения игр</label><input name="month" type="number" min="1" max="12" value="${month}" required></div>
          <div><label>Год</label><input name="year" type="number" min="2024" max="2100" value="${year}" required></div>
          <div style="flex:0"><label>&nbsp;</label><button class="ghost">Показать</button></div>
        </form></div>
      ${published ? '<div class="card muted">Сбор за следующий месяц опубликован. Изменение игр не меняет отправленные суммы, но может изменить начисления тренеру.</div>' : ''}
      ${statsCard}
      ${importForm}
      ${addForm}
      <div class="card"><h2>Учтённые игры за ${esc(monthLabel(month,year))}</h2><table class="games-table">
        <thead><tr><th>Дата</th><th>Команда</th><th>Соперник</th><th>Статус</th><th>Сыграло</th><th>Взнос</th><th>Месяц сбора взносов</th><th>Тренер</th><th>Судья</th><th></th></tr></thead>
        <tbody>${rows || `<tr><td colspan="10" class="muted">Игры за выбранный месяц ещё не добавлены. Проверка статистики сама по себе не добавляет игры: устрани ошибки выше и <a href="/budgets?month=${budgetPeriod.month}&year=${budgetPeriod.year}">собери бюджет</a>.</td></tr>`}</tbody></table></div>`;
    return html(reply, layout(`Игры ${monthLabel(month, year)}`, body, { flash: msg }));
  });

  app.post('/games/import', async (req, reply) => {
    const b = req.body as Record<string, string>;
    const team = b.team === 'BLACK' ? 'BLACK' : b.team === 'RED' ? 'RED' : null;
    const month = Number(b.month);
    const year = Number(b.year);
    const back = Number.isInteger(month) && month >= 1 && month <= 12 &&
      Number.isInteger(year) && year >= 2024 && year <= 2100
      ? gamesBack(b, { month, year })
      : '/games';
    if (!team) return redirect(reply, back, 'Выбери команду RED или BLACK');

    const parsed = parseBudgetArgs(`${team} ${b.month ?? ''} ${b.year ?? ''} ${b.games ?? ''}`);
    if (!parsed.value) return redirect(reply, back, parsed.error ?? 'Не удалось разобрать ссылки');
    if (parsed.value.games.length === 0) return redirect(reply, back, 'Добавь хотя бы одну ссылку на протокол');

    try {
      const [roster, tariffs] = await Promise.all([listPlayers(), getTariffs()]);
      const plans: GamePlan[] = [];
      const errors: string[] = [];
      for (const game of parsed.value.games) {
        const result = await validateGame(game.url, team, game.date, roster, tariffs);
        if (result.ok) plans.push(result.plan);
        else errors.push(...result.errors);
      }
      if (errors.length > 0) {
        const summary = errors.slice(0, 3).join('; ');
        const more = errors.length > 3 ? `; ещё ошибок: ${errors.length - 3}` : '';
        return redirect(reply, back, `Игры не добавлены: ${summary}${more}`);
      }

      await registerValidatedGames(plans, parsed.value.month, parsed.value.year);

      // Если бюджета ещё нет — создаём его; существующие черновики пересчитываем.
      const existing = await getBudget(team, parsed.value.month, parsed.value.year);
      const publishedBefore = (await monthBudgetsOf(parsed.value.month, parsed.value.year))
        .some((budget) => budget.message_id != null);
      if (!existing && !publishedBefore) {
        await buildAndSaveBudgets(parsed.value.month, parsed.value.year, [team], api);
      }
      await recalcMonthBudgets(parsed.value.month, parsed.value.year);

      const players = plans.reduce((sum, plan) => sum + plan.playedCount, 0);
      return redirect(
        reply,
        back,
        `Добавлено игр: ${plans.length}; распознано участий игроков: ${players}; ${publishedBefore ? 'опубликованный сбор не изменён' : 'черновик пересчитан'}`,
      );
    } catch (err) {
      return redirect(reply, back, `Игры не добавлены: ${(err as Error).message}`);
    }
  });

  app.post('/games/add', async (req, reply) => {
    const b = req.body as Record<string, string>;
    const teamRaw = b.team;
    const team = teamRaw === 'RED' || teamRaw === 'BLACK' || teamRaw === 'MIXED' ? teamRaw : 'BLACK';
    const logins = typeof b.logins === 'string' ? b.logins.match(MANUAL_PLAYER_TOKEN) ?? [] : [];
    if (logins.length === 0) return redirect(reply, '/games', 'Укажи хотя бы одного сыгравшего');
    const date = (b.date ?? '').trim() || null;
    const my = readPeriod(b) ?? (date
      ? { month: new Date(date).getMonth() === 11 ? 1 : new Date(date).getMonth() + 2,
          year: new Date(date).getFullYear() + (new Date(date).getMonth() === 11 ? 1 : 0) }
      : defaultBudgetPeriod());
    let res;
    try {
      res = await registerManualGame(
        { team, scheduledGameId: b.scheduled_game_id?.trim() || undefined, opponent: (b.opponent ?? '').trim() || null,
          date, logins, coach: b.coach === 'yes', judge: b.judge === 'yes', refereeFee: b.referee_fee },
        my.month,
        my.year,
      );
    } catch (err) {
      return redirect(reply, gamesBack(b, my), `Игра не добавлена: ${(err as Error).message}`);
    }
    await recalcMonthBudgets(my.month, my.year);
    return redirect(reply, gamesBack(b, my), `Игра добавлена: сыграло ${res.matched}, взнос ${res.fee}₽`);
  });

  app.post('/games/:id/flags', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const b = req.body as Record<string, string>;
    try {
      const res = await recomputeGameFee(id, { coach_present: b.coach_present === 'yes', judge: b.judge === 'yes' });
      if (!res || res.month == null || res.year == null) return redirect(reply, '/games', 'Игра не найдена');
      await recalcMonthBudgets(res.month, res.year);
      return redirect(reply, gamesBack(b, { month: res.month, year: res.year }), 'Взнос пересчитан, бюджеты обновлены');
    } catch (err) {
      return redirect(reply, '/games', `Игра не изменена: ${(err as Error).message}`);
    }
  });

  app.post('/games/:id/delete', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    try {
      const game = await deleteGameById(id);
      if (!game || game.month == null || game.year == null) return redirect(reply, '/games', 'Игра удалена');
      await recalcMonthBudgets(game.month, game.year);
      return redirect(reply, gamesBack(req.body, { month: game.month, year: game.year }), 'Игра удалена, бюджеты обновлены');
    } catch (err) {
      return redirect(reply, '/games', `Игра не удалена: ${(err as Error).message}`);
    }
  });

  // ── Импорт расписания лиг → БД + Google Calendar ─────────
  app.get('/schedule', async (req, reply) => {
    const msg = (req.query as Record<string, string>).msg;
    const [games, sources, cronConfig, duplicateGroups, pollWindow] = await Promise.all([
      listScheduledGames(),
      listScheduleSources(),
      getCronConfig(),
      listScheduleDuplicateGroups(),
      getCronJobWindow('game-polls'),
    ]);
    const duplicateIds = new Set(duplicateGroups.flatMap((group) => group.games.map((game) => game.id)));
    const sourceByName = new Map(sources.map((source) => [source.source, source]));
    const sourceRow = (source: ScheduleSource, example: string): string => {
      const saved = sourceByName.get(source);
      const team = SCHEDULE_SOURCE_TEAMS[source];
      const checked = saved?.enabled !== false ? 'checked' : '';
      const status = !saved
        ? '<span class="muted">ещё не настроен</span>'
        : saved.last_checked_at
          ? `${saved.last_error ? '<span class="badge no">ошибка</span>' : '<span class="badge yes">проверено</span>'} ` +
            `<span class="muted">${esc(fmtDateTime(saved.last_checked_at))}` +
            `${saved.last_found !== null ? ` · найдено ${esc(saved.last_found)}, новых ${esc(saved.last_new ?? 0)}, сохранено ${esc(saved.last_saved ?? 0)}, Calendar ${esc(saved.last_calendar_synced ?? 0)}` : ''}</span>` +
            `${saved.last_error ? `<span class="muted schedule-source-error">${esc(saved.last_error)}</span>` : ''}`
          : '<span class="muted">ссылка сохранена, ещё не проверялась</span>';
      return `<div class="schedule-source-row">
        <div class="schedule-source-name"><b>${source === 'LCHB' ? 'ЛЧБ' : 'МЛБЛ'}</b>${teamBadge(team)}</div>
        <div class="schedule-source-input">
          <input name="${source.toLowerCase()}_url" type="url" value="${esc(saved?.url ?? '')}" placeholder="${esc(example)}" aria-label="Страница расписания ${source}" required>
          <label class="schedule-enabled"><input type="checkbox" name="${source.toLowerCase()}_enabled" value="yes" ${checked}> авто</label>
        </div>
        <div class="schedule-source-status">${status}</div>
      </div>`;
    };
    const autoStatus = cronConfig.schedule_import_enabled
      ? `<span class="badge yes">автопроверка включена · интервал ${esc(scheduleIntervalLabel(cronConfig.schedule_import_interval_minutes))}` +
        `${cronConfig.schedule_import_send_polls ? ' · голосовалки новых игр включены' : ''}</span>`
      : '<span class="badge black">автопроверка выключена</span>';
    const pollContext = pollScheduleContext(cronConfig,pollWindow,new Date(),
      { timezone: env.TZ, cron: env.POLL_GAME_CRON, horizonDays: env.POLL_GAME_HORIZON_DAYS });
    const rows = games.map((g) => {
      const isDuplicate = duplicateIds.has(g.id);
      const date = g.game_date instanceof Date
        ? isoToRu(g.game_date)
        : isoToRu(String(g.game_date));
      const time = g.game_time ? String(g.game_time).slice(0, 5) : 'время не указано';
      const teams = [
        g.details_url
          ? `<a href="${esc(g.details_url)}" target="_blank" rel="noopener">${esc(g.team_a)}</a>`
          : esc(g.team_a),
        esc(g.team_b),
      ];
      const selected = (value: string) =>
        (value === 'auto' && g.coach_present === null) ||
        (value === 'yes' && g.coach_present === true) ||
        (value === 'no' && g.coach_present === false) ? 'selected' : '';
      const coachState = g.coach_conflict && g.coach_present === null
        ? '<span class="badge no">⚠️ решить конфликт</span>'
        : g.coach_present === false
          ? '<span class="badge black">без тренера</span>'
          : g.coach_conflict
            ? '<span class="badge yes">тренер здесь</span>'
            : '<span class="badge yes">тренер по плану</span>';
      const coachControl = `${coachState}<form class="schedule-coach" method="post" action="/schedule/${esc(g.id)}/coach">
        <select name="coach"><option value="auto" ${selected('auto')}>не задано</option><option value="yes" ${selected('yes')}>тренер будет</option><option value="no" ${selected('no')}>без тренера</option></select>
        <button class="ghost">OK</button></form>`;
      const pollStatus = scheduledPollStatus(g,pollContext);
      const pollState = `<span class="badge ${pollStatus.kind}" title="${esc(pollStatus.detail)}">${esc(pollStatus.text)}</span>`;
      const duplicateState = isDuplicate
        ? '<span class="badge no">возможный дубль</span>'
        : '<span class="muted">—</span>';
      const deleteConfirmation = JSON.stringify(
        `Удалить матч «${g.team_a} — ${g.team_b}» ${date} в ${time}? Его событие Google Calendar будет удалено. Telegram-опрос нужно удалить вручную.`,
      );
      const actions = isDuplicate
        ? `<form method="post" action="/schedule/${esc(g.id)}/delete" onsubmit="return confirm(${esc(deleteConfirmation)})"><button class="danger">Удалить лишнюю</button></form>`
        : '<span class="muted">—</span>';
      return `<tr>
        <td><b>${g.source === 'LCHB' ? 'ЛЧБ' : g.source === 'MLBL' ? 'МЛБЛ' : 'Calendar'}</b><div>${teamBadge(g.team)}</div></td>
        <td><div>${teams[0]}</div><div class="muted">${teams[1]}</div></td>
        <td><b>${esc(date)}</b><div class="muted">${esc(time)}</div></td>
        <td>${esc(g.location ?? '—')}</td>
        <td>${coachControl}</td>
        <td><div class="schedule-statuses">${g.calendar_event_id ? '<span class="badge yes">Google</span>' : '<span class="badge no">нет Google</span>'}${pollState}</div></td>
        <td><div class="schedule-statuses">${duplicateState}${actions}</div></td>
      </tr>`;
    }).join('');

    const body = `<h1>Расписание игр</h1>
      <form class="card schedule-import-card" method="post" action="/schedule/refresh">
        <div class="schedule-import-heading"><div><h2>Импорт в календарь</h2><div>${autoStatus} · <a href="/cron">настроить крон</a></div></div>
          <button>Проверить и сохранить</button></div>
        <div class="schedule-source-list">
          ${sourceRow('LCHB', 'https://basketball.businesschampions.ru/vesna-2026/komandy/142588/')}
          ${sourceRow('MLBL', 'https://moscow.ilovebasket.ru/schedule')}
        </div>
      </form>
      <div class="card schedule-manual-card"><div><b>Ручные игры из Google Calendar</b>
        <div class="muted">TYPE=GAME или TYPE=FRIENDLY, название «Игра Команда 1 - Команда 2». Автоимпорт идёт вместе с расписанием.</div></div>
        <form method="post" action="/schedule/calendar/import"><button class="ghost">Импортировать</button></form>
      </div>
      <div class="card table-scroll"><table class="schedule-table">
        <thead><tr><th>Лига / команда</th><th>Матч</th><th>Дата / время</th><th>Зал</th><th>Тренер</th><th>Google / опрос</th><th>Дубли / действия</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="7" class="muted">Импортированных матчей пока нет</td></tr>'}</tbody>
      </table></div>`;
    return html(reply, layout('Расписание', body, { flash: msg, wide: true }));
  });

  app.post('/schedule/refresh', async (req, reply) => {
    const b = req.body as Record<string, string>;
    try {
      const configs = (['LCHB', 'MLBL'] as const).map((source) => {
        const url = (b[`${source.toLowerCase()}_url`] ?? '').trim();
        if (!url) throw new Error(`Укажи страницу расписания ${source}`);
        const detected = scheduleSourceForUrl(url);
        if (detected !== source) throw new Error(`Для ${source} указана страница ${detected}`);
        return { source, url, enabled: b[`${source.toLowerCase()}_enabled`] === 'yes' };
      });
      for (const config of configs) {
        await upsertScheduleSource({
          source: config.source,
          team: SCHEDULE_SOURCE_TEAMS[config.source],
          url: config.url,
          enabled: config.enabled,
        });
      }
      const results = await refreshCalendarSchedules();
      for (const config of configs) results.push(await refreshScheduleSource(config.source));
      const known = await syncKnownLeagueGames();
      const totals = results.reduce((sum, item) => ({
        found: sum.found + item.found,
        newGames: sum.newGames + item.newGames,
        saved: sum.saved + item.saved,
        synced: sum.synced + item.calendarSynced,
      }), { found: 0, newGames: 0, saved: 0, synced: 0 });
      const errors = [...results.flatMap((item) => item.errors), ...known.errors];
      const summary = `Проверено: найдено ${totals.found}, новых ${totals.newGames}, сохранено ${totals.saved}, Calendar ${totals.synced}; обновлено будущих игр ${known.synced}, новых площадок ${known.locationsAdded}`;
      return redirect(reply, '/schedule', `${summary}${errors.length ? ` · ошибки: ${errors.slice(0, 3).join('; ')}` : ''}`);
    } catch (err) {
      return redirect(reply, '/schedule', `Импорт не выполнен: ${(err as Error).message}`);
    }
  });

  app.post('/schedule/calendar/import', async (_req, reply) => {
    try {
      const results = await refreshCalendarSchedules();
      const summary = results.map((r) => `${r.team}: найдено ${r.found}, новых ${r.newGames}, сохранено ${r.saved}`).join(' · ');
      const errors = results.flatMap((r) => r.errors);
      return redirect(reply, '/schedule', `${summary}${errors.length ? ` · ошибки: ${errors.slice(0, 3).join('; ')}` : ''}`);
    } catch (err) {
      return redirect(reply, '/schedule', `Ошибка импорта календаря: ${(err as Error).message}`);
    }
  });

  app.post('/schedule/sources', async (req, reply) => {
    const b = req.body as Record<string, string>;
    const source: ScheduleSource | null = b.source === 'LCHB' || b.source === 'MLBL' ? b.source : null;
    const url = (b.url ?? '').trim();
    if (!source || !url) return redirect(reply, '/schedule', 'Укажи турнир и URL страницы');
    try {
      const detected = scheduleSourceForUrl(url);
      if (detected !== source) throw new Error(`Для ${source} указана страница ${detected}`);
      await upsertScheduleSource({
        source,
        team: SCHEDULE_SOURCE_TEAMS[source],
        url,
        enabled: b.enabled === 'yes',
      });
      const result = await refreshScheduleSourceWithPolls(bot.api, source);
      const auto = b.enabled === 'yes' ? '' : ' · автопроверка источника выключена';
      const summary = `${source}: найдено ${result.found}, новых ${result.newGames}, сохранено ${result.saved}, Calendar ${result.calendarSynced}, голосовалок ${result.pollsSent}, ожидают окна ${result.pollsDeferred}${auto}`;
      const errors = [...result.errors, ...result.pollErrors];
      return redirect(reply, '/schedule', result.ok && errors.length === 0 ? summary : `${summary} · ошибки: ${errors.slice(0, 2).join('; ')}`);
    } catch (err) {
      return redirect(reply, '/schedule', `Источник не сохранён: ${(err as Error).message}`);
    }
  });

  app.post('/schedule/sources/:source/refresh', async (req, reply) => {
    const raw = (req.params as { source: string }).source;
    const source: ScheduleSource | null = raw === 'LCHB' || raw === 'MLBL' ? raw : null;
    if (!source) return redirect(reply, '/schedule', 'Неизвестный источник расписания');
    try {
      const result = await refreshScheduleSourceWithPolls(bot.api, source);
      const summary = `${source}: найдено ${result.found}, новых ${result.newGames}, сохранено ${result.saved}, Calendar ${result.calendarSynced}, голосовалок ${result.pollsSent}, ожидают окна ${result.pollsDeferred}`;
      const errors = [...result.errors, ...result.pollErrors];
      return redirect(reply, '/schedule', result.ok && errors.length === 0 ? summary : `${summary} · ошибки: ${errors.slice(0, 2).join('; ')}`);
    } catch (err) {
      return redirect(reply, '/schedule', `Ошибка проверки ${source}: ${(err as Error).message}`);
    }
  });

  app.post('/schedule/import', async (req, reply) => {
    const b = req.body as Record<string, string>;
    const team = b.team === 'BLACK' ? 'BLACK' : b.team === 'RED' ? 'RED' : null;
    const url = (b.url ?? '').trim();
    if (!team || !url) return redirect(reply, '/schedule', 'Укажи команду и URL страницы');
    try {
      const result = await importSchedule(team, url);
      const notification = await notifyScheduleDuplicatesToAdmins(bot.api, result.duplicates ?? []);
      const summary = `Найдено ${result.found}, сохранено ${result.saved}, синхронизировано с Google Calendar ${result.calendarSynced}`;
      const allErrors = [
        ...result.errors,
        ...notification.errors.map((error) => `уведомление о дубле: ${error}`),
      ];
      const errors = allErrors.length > 0
        ? ` · ошибок ${allErrors.length}: ${allErrors.slice(0, 2).join('; ')}`
        : '';
      return redirect(reply, '/schedule', summary + errors);
    } catch (err) {
      return redirect(reply, '/schedule', `Ошибка импорта: ${(err as Error).message}`);
    }
  });

  app.post('/schedule/:id/coach', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const value = (req.body as Record<string, string>).coach;
    const present = value === 'yes' ? true : value === 'no' ? false : null;
    try {
      const result = await setScheduleCoachDecision(id, present);
      const suffix = present === true && result.updated > 1
        ? `; пересекающихся матчей без тренера: ${result.updated - 1}`
        : '';
      return redirect(reply, '/schedule', `План тренера обновлён${suffix}`);
    } catch (err) {
      return redirect(reply, '/schedule', `Ошибка: ${(err as Error).message}`);
    }
  });

  app.post('/schedule/:id/delete', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    try {
      const result = await deleteScheduledGameWithArtifacts(id);
      const warning = result.syncWarnings.length > 0
        ? `; матч удалён, но синхронизация оставшейся записи не удалась: ${result.syncWarnings.slice(0, 2).join('; ')}`
        : '';
      return redirect(reply, '/schedule', `Лишняя игра и её событие календаря удалены. Telegram-опрос удали вручную${warning}`);
    } catch (err) {
      return redirect(reply, '/schedule', `Игра не удалена: ${(err as Error).message}`);
    }
  });

  // ── Misc actions ─────────────────────────────────────────
  app.post('/polls/run/:kind', async (req, reply) => {
    const kind = (req.params as { kind: string }).kind === 'game' ? 'game' : 'training';
    const label = kind === 'game' ? 'на игры' : 'на тренировки';
    try {
      const { sent, forwarded } = await sendWeeklyPolls(api, kind);
      return redirect(reply, '/', `Опросы ${label} отправлены: ${sent}, переслано: ${forwarded}`);
    } catch (err) {
      return redirect(reply, '/', `Ошибка: ${(err as Error).message}`);
    }
  });

  app.setErrorHandler((err, _req, reply) => {
    log.error('[http] ошибка маршрута', err.message);
    reply.status(500).type('text/html').send(layout('Ошибка', `<div class="card">Внутренняя ошибка: ${esc(err.message)}</div>`));
  });

  return app;
}
