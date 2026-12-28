import type { Bot, Context } from 'grammy';
import { adminOnly, isAdmin } from '../middlewares/auth.js';
import { registerBudgetCommands } from './budget.js';
import { normalizeLogin } from '../../util/args.js';
import { computeActivityDates } from '../../domain/activity.js';
import { isoToRu } from '../../domain/dates.js';
import { getByLogin, setActive, linkTelegramUser } from '../../db/repos/players.repo.js';
import { log } from '../../util/logger.js';
import { syncMemberTags } from '../../services/memberTags.service.js';

const HELP = `<b>basketballgod — команды</b>

<b>Игроки (источник правды — БД; состав правится в админке):</b>
/active @login yes|no — активность игрока на след. месяц (пишет в БД)

<b>Управление:</b>
Состав, бюджеты, оплаты, должники, игры и голосовалки управляются в админке.`;

const helpFor = (ctx: Context) => isAdmin(ctx.from?.id) && ctx.chat?.type === 'private'
  ? `${HELP}

<b>Бюджет на месяц</b>
/calc_budget 01.2027 — собрать или пересчитать черновик и получить его в личке
/publish_budget 01.2027 — опубликовать готовый бюджет в чате`
  : HELP;

/** Текст аргументов команды (grammY типизирует ctx.match как string | RegExpMatchArray). */
const argText = (ctx: Context): string => (typeof ctx.match === 'string' ? ctx.match : '');

/** Безопасная обёртка: ловим ошибки команды и сообщаем админу. */
function safe(handler: (ctx: Context) => Promise<void>) {
  return async (ctx: Context) => {
    try {
      await handler(ctx);
    } catch (err) {
      log.error('[command] ошибка', (err as Error).message);
      await ctx.reply(`⚠️ Ошибка: ${(err as Error).message}`).catch(() => undefined);
    }
  };
}

export function registerCommands(bot: Bot): void {
  registerBudgetCommands(bot);
  bot.command('help', async (ctx) => {
    await ctx.reply(helpFor(ctx), { parse_mode: 'HTML' });
  });

  bot.command('start', safe(async (ctx) => {
    const username = ctx.from?.username;
    const login = username ? `@${username}` : null;
    const linked = username && ctx.from?.id
      ? await linkTelegramUser(login!, ctx.from.id)
      : false;
    const player = linked && login ? await getByLogin(login) : null;
    const tags = player ? await syncMemberTags(ctx.api, [player]) : null;
    const tagStatus = tags?.tagged
      ? ' Бейдж в общем чате назначен.'
      : tags?.alreadyCorrect ? ' Бейдж в общем чате уже актуален.'
        : tags?.skippedAdmins ? ' Титул администратора в общем чате оставлен без изменений.'
          : tags?.absent ? ' Добавьтесь в общий чат, затем повторите /start.'
            : tags?.errors ? ' Telegram не дал назначить бейдж; администратор сможет повторить синхронизацию.'
              : '';
    const status = ctx.chat?.type === 'private'
      ? linked
        ? `\n\n✅ Ваш Telegram ID привязан к составу.${tagStatus}`
        : '\n\nДля проверки участия в чате нужен @username, совпадающий с записью в составе команды.'
      : '';
    await ctx.reply(`${helpFor(ctx)}${status}`, { parse_mode: 'HTML' });
  }));

  // /active @login yes|no — меняет активность в БД (источник правды).
  bot.command('active', adminOnly(safe(async (ctx) => {
    const m = argText(ctx).trim().match(/^(@?[A-Za-z0-9_]+)\s+(yes|no)$/i);
    if (!m) {
      await ctx.reply('Формат: /active @tg_login yes|no');
      return;
    }
    const login = normalizeLogin(m[1]!);
    const active = m[2]!.toLowerCase() === 'yes';
    const existing = await getByLogin(login);
    if (!existing) {
      await ctx.reply(`Игрок ${login} не найден в базе.`);
      return;
    }
    const { active_from, active_to } = computeActivityDates(active);
    // active=yes → active_from = 1-е след. месяца, active_to очищается (см. setActive);
    // active=no → active_to = конец текущего месяца.
    const updated = await setActive(login, active, active_from, active_to);
    if (!updated) {
      await ctx.reply(`Не удалось обновить игрока ${login}.`);
      return;
    }
    await ctx.reply(
      `Изменения применены (в базе):\n` +
        `tg_login: ${updated.tg_login}\n` +
        `active: ${updated.active ? 'YES' : 'NO'}\n` +
        `active_from: ${isoToRu(updated.active_from)}\n` +
        `active_to: ${isoToRu(updated.active_to)}`,
    );
  })));

}
