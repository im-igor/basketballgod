import type { Bot, Context } from 'grammy';
import { adminOnly, isAdmin } from '../middlewares/auth.js';
import { BudgetValidationError } from '../../domain/budget.js';
import { getBudgetById } from '../../db/repos/budgets.repo.js';
import { buildAndSaveBudgets } from '../../services/budget.service.js';
import { GameStatsNotReadyError } from '../../services/automaticGameStats.service.js';
import { publishBudgetsByMonth, sendBudgetDraftsByMonth, sendBudgetToChat } from '../../services/notify.service.js';
import { log } from '../../util/logger.js';

type Command = 'calc_budget' | 'publish_budget';

function parsePeriod(value: string) {
  const match = /^(0[1-9]|1[0-2])\.(\d{4})$/.exec(value);
  if (!match) return null;
  const year = Number(match[2]);
  return year >= 2024 && year <= 2100 ? { month: Number(match[1]), year } : null;
}

// Не пересылаем в Telegram ответы внешних сервисов и технические ошибки.
function budgetError(error: unknown): string {
  if (error instanceof GameStatsNotReadyError) {
    return 'Статистика игр ещё не готова. Проверь матчи в разделе «Игры» и пересобери бюджет.';
  }
  if (error instanceof BudgetValidationError) return error.message;
  log.error('[budget] ошибка команды', error instanceof Error ? error.name : 'unknown');
  return 'Не удалось завершить операцию. Проверь состояние бюджета в админке.';
}

function budgetCommand(command: Command) {
  return adminOnly(async (ctx: Context) => {
    const label = typeof ctx.match === 'string' ? ctx.match.trim() : '';
    const period = parsePeriod(label);
    if (!period) {
      await ctx.reply(`Укажи месяц и год в формате ММ.ГГГГ. Например, /${command} 01.2027`);
      return;
    }
    const { month, year } = period;
    const adminId = ctx.from!.id;
    // В группе не показываем состав, суммы и результаты проверок.
    const notify = (text: string) => ctx.api.sendMessage(adminId, text);
    try {
      if (command === 'calc_budget') {
        await notify(`Собираю бюджет за ${label}…`);
        await buildAndSaveBudgets(month, year, undefined, ctx.api);
        const { deliveries, failures } = await sendBudgetDraftsByMonth(ctx.api, month, year, adminId);
        if (!deliveries || failures) await notify('Бюджет собран. Проверь черновики в админке, не все удалось доставить.');
        return;
      }
      const { sent, alreadyPublished } = await publishBudgetsByMonth(ctx.api, month, year);
      if (sent) await notify(`Бюджет за ${label} опубликован.`);
      else if (alreadyPublished) await notify(`Бюджет за ${label} уже опубликован.`);
      else await notify(`Бюджет за ${label} ещё не сформирован. Сначала выполни /calc_budget ${label}`);
    } catch (error) {
      await notify(budgetError(error));
    }
  });
}

export function registerBudgetCommands(bot: Bot): void {
  bot.command('calc_budget', budgetCommand('calc_budget'));
  bot.command('publish_budget', budgetCommand('publish_budget'));

  bot.callbackQuery(/^publish_budget:/, async (ctx) => {
    if (!isAdmin(ctx.from.id) || ctx.chat?.type !== 'private' || ctx.chat.id !== ctx.from.id) {
      await ctx.answerCallbackQuery({ text: 'Публикация доступна только в личном чате администратора.', show_alert: true });
      return;
    }
    const match = /^publish_budget:([1-9]\d{0,9}):([\w-]{22})$/.exec(ctx.callbackQuery.data);
    if (!match) {
      await ctx.answerCallbackQuery({ text: 'Запроси новый черновик.', show_alert: true });
      return;
    }
    // Проверка календаря и протоколов может занять дольше срока жизни callback.
    await ctx.answerCallbackQuery({ text: 'Проверяю бюджет…' });
    try {
      const budget = await getBudgetById(Number(match[1]));
      if (!budget) {
        await ctx.reply('Черновик удалён. Сначала собери бюджет заново.');
      } else {
        const label = `${String(budget.month).padStart(2, '0')}.${budget.year}`;
        const team = budget.team === 'COMMON' ? '' : ' ' + budget.team;
        if (budget.message_id == null) await sendBudgetToChat(ctx.api, budget.id, match[2]!);
        await ctx.reply(`Бюджет${team} за ${label} ${budget.message_id == null ? '' : 'уже '}опубликован.`);
      }
    } catch (error) {
      await ctx.reply(budgetError(error));
      return;
    }
    await ctx.editMessageReplyMarkup().catch(() => undefined);
  });
}
