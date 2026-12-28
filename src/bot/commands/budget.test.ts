import '../../test/env.js';
import assert from 'node:assert/strict';
import { after, before, beforeEach, mock, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { calendar_v3 } from 'googleapis/build/src/apis/calendar/index.js';
import type { Update } from 'grammy/types';

Object.assign(process.env, { ADMIN_TG_IDS: '101,102', COLLECTION_CHAT_ID: '-5', COLLECTION_THREAD_ID: '19' });
const { bot, BOT_ALLOWED_UPDATES, setupBotCommandsMenu } = await import('../bot.js');
const { pool } = await import('../../db/pool.js');
const { migrate } = await import('../../db/migrator.js');
const { sendBudgetDraftsByMonth } = await import('../../services/notify.service.js');
const db = new PGlite();

type Request = {
  method: string;
  chat_id: number;
  message_thread_id?: number;
  text: string;
  reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] };
  scope?: { chat_id: number };
  commands?: { command: string }[];
};
const requests: Request[] = [];
const posts = () => requests.filter((r) => r.method === 'sendMessage' && r.chat_id < 0);
const replies = () => requests.filter((r) => r.method === 'sendMessage' && r.chat_id === 101);
const button = () => replies().at(-1)?.reply_markup?.inline_keyboard[0]?.[0];
const user = (id: number) => ({ id, is_bot: false, first_name: 'Тест' });
const chat = (id: number) => id < 0 ? { id, type: 'supergroup' as const, title: 'Группа' }
  : { id, type: 'private' as const, first_name: 'Тест' };
let seq = 0;
const command = (text: string, id = 101, chatId = id) => bot.handleUpdate({
  update_id: ++seq, message: { date: 1, message_id: seq, from: user(id), chat: chat(chatId), text,
    entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0]!.length }] },
});
const click = (data: string, id = 101, chatId = id) => bot.handleUpdate({
  update_id: ++seq, callback_query: { id: String(seq), from: user(id), data, chat_instance: '1',
    message: { date: 1, message_id: 7, from: bot.botInfo, chat: chat(chatId), text: 'Черновик' } },
} as Update);

before(async () => {
  const sql = async (text: string, params?: unknown[]) =>
    params ? db.query(text, params) : (await db.exec(text)).at(-1)!;
  mock.method(pool, 'query', sql);
  mock.method(pool, 'connect', async () => ({ query: sql, release() {} }));
  mock.method(calendar_v3.Resource$Events.prototype, 'list', async () => ({ data: { items: [] } }));
  bot.botInfo = { ...user(500), username: 'test_bot', is_bot: true } as typeof bot.botInfo;
  bot.api.config.use(async (_prev, method, payload) => {
    requests.push({ ...payload, method } as Request);
    return { ok: true, result: method === 'sendMessage' ? { message_id: ++seq } : true } as never;
  });
  await migrate();
  await db.exec("insert into players (name,tg_login,team) values ('Тест Один','@one','BLACK'), ('Тест Два','@two','RED')");
});
beforeEach(async () => {
  requests.length = 0;
  await db.exec('truncate budgets cascade');
});
after(async () => { mock.restoreAll(); await db.close(); await pool.end(); });

test('кнопки разрешены в обновлениях, команды бюджета есть только в меню администраторов', async () => {
  assert.ok(BOT_ALLOWED_UPDATES.includes('callback_query'));
  await setupBotCommandsMenu();
  assert.deepEqual(requests.map((r) => r.scope?.chat_id), [undefined, 101, 102]);
  for (const r of requests) {
    assert.equal(r.method, 'setMyCommands');
    for (const key of ['calc_budget', 'publish_budget']) {
      assert.equal(r.commands!.some((c) => c.command === key), !!r.scope);
    }
  }
  await command('/help');
  assert.match(replies().at(-1)!.text, /\/calc_budget 01\.2027[\s\S]*\/publish_budget 01\.2027/);
});

test('без прав или точного периода команды ничего не меняют, публикация не создаёт бюджет', async () => {
  for (const name of ['calc_budget', 'publish_budget']) {
    await command('/' + name + ' 01.2027', 201);
    assert.match(requests.at(-1)!.text, /только администраторам/);
    for (const arg of ['', '00.2027', '13.2027', '01.202', '01.2027 02.2027', '01-2027', '01.2101']) {
      await command(('/' + name + ' ' + arg).trim());
      assert.match(replies().at(-1)!.text, /ММ.ГГГГ/);
    }
  }
  await command('/publish_budget 01.2027');
  assert.match(replies().at(-1)!.text, /Бюджет за 01\.2027 ещё не сформирован.*\/calc_budget 01\.2027/);
  assert.equal((await db.query('select id from budgets')).rows.length, 0);
  assert.equal(posts().length, 0);
});

test('сборка присылает черновик только автору, кнопка публикует его один раз в нужный топик', async () => {
  await command('/calc_budget 01.2027', 101, -10);
  assert.ok(requests.every((r) => r.chat_id === 101));
  const draft = replies().at(-1)!;
  assert.match(draft.text, /Бюджет Январь 2027/);
  const publish = button()!;
  assert.equal(publish.text, 'Опубликовать бюджет');
  assert.ok(Buffer.byteLength(publish.callback_data) <= 64);
  for (const [id, chatId] of [[201, 201], [101, -10], [101, 102]] as const) {
    await click(publish.callback_data, id, chatId);
    assert.equal(requests.at(-1)!.method, 'answerCallbackQuery');
    assert.match(requests.at(-1)!.text, /только/);
  }
  assert.equal(posts().length, 0);
  await click(publish.callback_data);
  assert.equal(posts().length, 1);
  assert.equal(posts()[0]!.chat_id, -5);
  assert.equal(posts()[0]!.message_thread_id, 19);
  assert.equal(posts()[0]!.text, draft.text);
  assert.equal(posts()[0]!.reply_markup, undefined);
  assert.equal(requests.at(-1)!.method, 'editMessageReplyMarkup');
  await click(publish.callback_data);
  assert.match(replies().at(-1)!.text, /уже опубликован/);
  await command('/publish_budget 01.2027');
  assert.match(replies().at(-1)!.text, /уже опубликован/);
  await command('/calc_budget 01.2027');
  assert.match(replies().at(-1)!.text, /Опубликованный бюджет нельзя/);
  assert.equal(posts().length, 1);
  assert.equal((await sendBudgetDraftsByMonth(bot.api, 1, 2027)).deliveries, 0);
});

test('старую кнопку нельзя применить к изменённому или удалённому черновику', async () => {
  await command('/calc_budget 01.2027');
  const old = button()!.callback_data;
  await db.exec("insert into players(name,tg_login,team) values ('Тест Три','@three','RED')");
  await command('/calc_budget 01.2027');
  const next = button()!.callback_data;
  assert.notEqual(next, old);
  await click(old);
  assert.match(replies().at(-1)!.text, /Черновик изменился/);
  await db.exec('delete from budgets');
  await click(next);
  assert.match(replies().at(-1)!.text, /Черновик удалён/);
  assert.equal(posts().length, 0);
});

test('для старых месяцев кнопка публикует одну команду, команда бота отправляет оставшийся сбор', async () => {
  await command('/calc_budget 10.2026');
  const drafts = replies().filter((r) => r.reply_markup);
  assert.equal(drafts.length, 2);
  const red = drafts.find((r) => r.text.includes('2026 RED'))!;
  await click(red.reply_markup!.inline_keyboard[0]![0]!.callback_data);
  assert.deepEqual(posts().map((r) => r.chat_id), [-2]);
  await command('/publish_budget 10.2026');
  assert.deepEqual(posts().map((r) => r.chat_id), [-2, -1]);
  await command('/publish_budget 10.2026');
  assert.equal(posts().length, 2);
});

test('команда и кнопка проверяют корректировки и готовность игр, публикация не пересчитывает бюджет', async () => {
  await command('/calc_budget 01.2027');
  const data = button()!.callback_data;
  await db.exec("update budgets set details=jsonb_set(details,'{correction,reviewed}','false')");
  await click(data);
  assert.match(replies().at(-1)!.text, /Подтверди корректировки/);
  await command('/publish_budget 01.2027');
  assert.match(replies().at(-1)!.text, /Подтверди корректировки/);
  await db.exec(`update budgets set details=jsonb_set(jsonb_set(details,'{correction,reviewed}','true'),'{game_stats_warnings}','["Матч не завершён"]')`);
  await command('/publish_budget 01.2027');
  assert.match(replies().at(-1)!.text, /Статистика игр ещё не готова/);
  assert.equal(posts().length, 0);
  await db.exec("update budgets set details=jsonb_set(details,'{game_stats_warnings}','[]')");
  await command('/publish_budget 01.2027');
  assert.match(replies().at(-1)!.text, /Бюджет за 01.2027 опубликован/);
  assert.equal(posts().length, 1);
});
