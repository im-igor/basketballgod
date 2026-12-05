import '../test/env.js';
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { parse } from 'node-html-parser';
import { calendar_v3 } from 'googleapis/build/src/apis/calendar/index.js';
import type { Bot } from 'grammy';
import { pool } from '../db/pool.js';
import { migrate } from '../db/migrator.js';
import { buildServer } from './server.js';

test('переводы тренеру и залу сохраняются отдельно от расчёта, проверяют сумму и доступны только администратору', async () => {
  const db = new PGlite();
  const sql = async (text: string, params?: unknown[]) => params ? db.query(text, params) : (await db.exec(text)).at(-1)!;
  mock.method(pool, 'query', sql);
  mock.method(pool, 'connect', async () => ({ query: sql, release() {} }));
  let unavailable = false;
  let trainings = 1;
  mock.method(calendar_v3.Resource$Events.prototype, 'list', async (args: { calendarId: string; timeMin: string }) => {
    if (unavailable) throw new Error('Календарь недоступен');
    const month = args.timeMin.slice(0, 7);
    return { data: { items: args.calendarId === 'test-red' ? Array.from({ length: trainings }, (_, i) => ({
      id: `training-${i}`, summary: 'Тренировка', description: 'TYPE=TRAINING\nCOACH=PAID\nGYM=PAID',
      start: { dateTime: `${month}-${String(i + 10).padStart(2, '0')}T19:00:00+03:00` },
    })) : [] } };
  });
  let app: Awaited<ReturnType<typeof buildServer>> | undefined;
  try {
    await migrate();
    await db.exec(`insert into budgets(team,month,year,message_id) values ('RED',11,2026,1),('COMMON',12,2026,2);
      insert into monthly_payouts(month,year,coach_amount,gym_amount,coach_training_sessions,coach_games,
        paid_gym_sessions,coach_per_session,coach_per_game,gym_paid_price,locker_rent_price,coach_items,gym_items)
      values(11,2026,15000,60000,1,2,2,5000,5000,28500,3000,'[]','[]')`);
    await db.exec(`insert into games(team,opponent,played_on,month,year,coach_present,participants) values
      ('RED','Ноябрьская игра','2026-11-29',12,2026,true,'[]'),
      ('BLACK','Декабрьская игра','2026-12-01',1,2027,true,'[]')`);
    const budgetsBefore = (await db.query('select * from budgets order by id')).rows;
    const gamesBefore = (await db.query('select * from games order by id')).rows;
    const payoutBefore = (await db.query('select * from monthly_payouts')).rows;
    app = await buildServer({ api: {} } as Bot);
    const login = await app.inject({ method: 'POST', url: '/login', payload: { username: 'test', password: 'test-password' } });
    const cookies = { bbg_auth: login.cookies[0]!.value };
    const post = (period: string, payload: Record<string, string>, authenticated = true) => app!.inject({
      method: 'POST', url: `/collections/${period}/payout/transfer`, payload, ...(authenticated ? { cookies } : {}),
    });
    const panel = async (period: string) => app!.inject({ method: 'GET', url: `/collections/${period}/payout?card=1`, cookies });
    const markCoach = { recipient: 'COACH', paid: 'yes', amount: '15000' };
    assert.equal((await post('11-2026', markCoach, false)).statusCode, 302);
    assert.equal((await db.query('select * from payout_transfers')).rows.length, 0);
    assert.equal((await post('bad', markCoach)).statusCode, 404);
    assert.equal((await post('10-2026', markCoach)).statusCode, 404);
    assert.match(decodeURIComponent((await post('11-2026', { ...markCoach, recipient: 'OTHER' })).headers.location!), /Неверный получатель/);
    assert.match(decodeURIComponent((await post('11-2026', { ...markCoach, paid: 'invalid' })).headers.location!), /Неверный статус/);
    assert.match(decodeURIComponent((await post('11-2026', { ...markCoach, amount: '1' })).headers.location!), /Сумма начислений изменилась/);
    assert.equal((await db.query('select * from payout_transfers')).rows.length, 0);

    unavailable = true;
    const marked = await post('11-2026', markCoach);
    assert.match(marked.headers.location!, /#budget-11-2026$/);
    const firstTransfer = (await db.query('select * from payout_transfers')).rows;
    await post('11-2026', markCoach);
    assert.deepEqual((await db.query('select * from payout_transfers')).rows, firstTransfer);
    let doc = parse((await panel('11-2026')).body);
    assert.ok(doc.querySelector('[data-recipient="COACH"].settlement-metric--paid input[checked]'));
    assert.equal(doc.querySelector('[data-recipient="GYM"] input')!.hasAttribute('checked'), false);
    assert.match(doc.querySelector('[data-recipient="COACH"]')!.textContent, /Переведено/);
    await post('11-2026', { recipient: 'GYM', paid: 'yes', amount: '60000' });
    doc = parse((await app.inject({ method: 'GET', url: '/collections', cookies })).body);
    assert.equal(doc.querySelector('#budget-11-2026')!.querySelectorAll('.settlement-metric--paid').length, 2);
    const cleared = await post('11-2026', { recipient: 'COACH', return_to: 'detail' });
    assert.match(cleared.headers.location!, /\/collections\/11-2026\?msg=.*#payouts$/);
    assert.equal((await db.query("select * from payout_transfers where recipient='COACH'")).rows.length, 0);
    assert.equal((await db.query("select * from payout_transfers where recipient='GYM'")).rows.length, 1);

    unavailable = false;
    const december = await panel('12-2026');
    assert.match(december.body, /Предварительно/);
    assert.match(december.body, /Игра с Декабрьская игра/);
    assert.doesNotMatch(december.body, /Игра с Ноябрьская игра|Игровая часть — за Ноябрь/);
    const amount = parse(december.body).querySelector('[data-recipient="COACH"] input[name="amount"]')!.getAttribute('value')!;
    await post('12-2026', { recipient: 'COACH', paid: 'yes', amount });
    assert.equal((await db.query('select * from monthly_payouts where month=12')).rows.length, 0);
    trainings = 2;
    doc = parse((await panel('12-2026')).body);
    assert.match(doc.querySelector('[data-recipient="COACH"]')!.textContent, /Сумма изменилась/);
    assert.equal(doc.querySelector('[data-recipient="COACH"] input[name="paid"]')!.hasAttribute('checked'), false);
    assert.match(decodeURIComponent((await post('12-2026', { recipient: 'COACH', paid: 'yes', amount })).headers.location!), /Сумма начислений изменилась/);
    const updatedAmount = doc.querySelector('[data-recipient="COACH"] input[name="amount"]')!.getAttribute('value')!;
    await post('12-2026', { recipient: 'COACH', paid: 'yes', amount: updatedAmount });
    assert.ok(parse((await panel('12-2026')).body).querySelector('[data-recipient="COACH"].settlement-metric--paid'));
    unavailable = true;
    await post('12-2026', { recipient: 'COACH', paid: 'no' });
    assert.equal((await db.query('select * from payout_transfers where month=12')).rows.length, 0);
    assert.deepEqual((await db.query('select * from budgets order by id')).rows, budgetsBefore);
    assert.deepEqual((await db.query('select * from games order by id')).rows, gamesBefore);
    assert.deepEqual((await db.query('select * from monthly_payouts')).rows, payoutBefore);
  } finally {
    await app?.close();
    mock.restoreAll();
    await db.close();
    await pool.end();
  }
});
