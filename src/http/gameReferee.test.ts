import '../test/env.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mock, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { Bot } from 'grammy';
import { parse } from 'node-html-parser';
import { migrate } from '../db/migrator.js';
import { pool } from '../db/pool.js';
import { parseTags } from '../google/tags.js';
import { buildServer } from './server.js';

test('перенос старого тарифа не меняет исторические взносы', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create table tariffs (id integer primary key, referee_default numeric);
      insert into tariffs values (1, 4200);
      create table games (id integer primary key, judge boolean, fee_per_player numeric);
      insert into games values (1, true, 888), (2, false, 500);
    `);
    await db.exec(await readFile(new URL('../db/migrations/0032_game_referee_fee.sql', import.meta.url), 'utf8'));
    await db.exec('update tariffs set referee_default=1');
    const saved = await db.query('select referee_fee::int, fee_per_player::int from games order by id');
    assert.deepEqual(saved.rows, [
      { referee_fee: 4200, fee_per_player: 888 },
      { referee_fee: null, fee_per_player: 500 },
    ]);
  } finally { await db.close(); }
});

test('сумму судье задают только при добавлении матча и используют при пересчёте', async () => {
  const db = new PGlite();
  const sql = async (text: string, params?: unknown[]) =>
    params ? db.query(text, params) : (await db.exec(text)).at(-1)!;
  mock.method(pool, 'query', sql);
  mock.method(pool, 'connect', async () => ({ query: sql, release() {} }));
  let app: Awaited<ReturnType<typeof buildServer>> | undefined;
  try {
    await migrate();
    await db.exec(`insert into players(name,tg_login,team) values
      ('Петров','@petr','RED'), ('Смирнов','@ivan','BLACK'), ('Котов','@kot','RED')`);
    app = await buildServer({ api: {} } as Bot);
    const login = await app.inject({ method: 'POST', url: '/login', payload: { username: 'test', password: 'test-password' } });
    const cookies = { bbg_auth: login.cookies[0]!.value };
    const get = async (url: string) => {
      const response = await app!.inject({ method: 'GET', url, cookies });
      assert.equal(response.statusCode, 200);
      return response.body;
    };
    const post = async (url: string, payload: Record<string, string>) => {
      const response = await app!.inject({ method: 'POST', url, cookies, payload });
      assert.equal(response.statusCode, 302);
      return new URL(response.headers.location!, 'http://localhost').searchParams.get('msg')!;
    };
    const tariffs = parse(await get('/tariffs')).querySelector('form[action="/tariffs"]')!;
    assert.doesNotMatch(tariffs.innerHTML, /referee|Судья/);
    await post('/tariffs', { referee_default: '9800', coach_per_game: '5000' });
    assert.equal((await db.query('select referee_default::int from tariffs')).rows[0]!.referee_default, 3500);
    assert.match(await post('/tags', { tag_key: 'referee_price', tag_value: '4500' }), /при добавлении игры/);
    assert.doesNotMatch(await get('/tags'), /REFEREE_PRICE/);
    assert.deepEqual(parseTags('TYPE=FRIENDLY\nREFEREE_PRICE=4500'), { TYPE: 'FRIENDLY' });

    const match = { team: 'MIXED', month: '11', year: '2026', date: '2026-10-10',
      logins: 'Петров, Смирнов, @kot', coach: 'yes', judge: 'yes' };
    for (const referee_fee of ['', '0', '-1', 'NaN', 'Infinity', '15.123', '1e3']) {
      assert.match(await post('/games/add', { ...match, referee_fee }), /Игра не добавлена/);
    }
    assert.match(await post('/games/add', match), /Игра не добавлена/);
    assert.equal((await db.query('select id from games')).rows.length, 0);

    const state = async (id: number) => (await db.query(
      'select judge, referee_fee::float, fee_per_player::int from games where id=$1', [id],
    )).rows[0];
    assert.match(await post('/games/add', { ...match, referee_fee: '4000' }), /взнос 3000/);
    assert.match(await post('/games/add', { ...match, referee_fee: '2100,50', coach: 'no' }), /взнос 701/);
    assert.match(await post('/games/add', { ...match, referee_fee: '4200', judge: 'no' }), /взнос 1667/);
    assert.deepEqual(await state(1), { judge: true, referee_fee: 4000, fee_per_player: 3000 });
    assert.deepEqual(await state(2), { judge: true, referee_fee: 2100.5, fee_per_player: 701 });
    assert.deepEqual(await state(3), { judge: false, referee_fee: null, fee_per_player: 1667 });
    const page = parse(await get('/games?month=10&year=2026'));
    assert.equal(page.querySelectorAll('input[name="referee_fee"]').length, 1);
    assert.ok(page.querySelector('form[action="/games/add"] input[name="referee_fee"]'));
    assert.match(page.querySelector('.games-table')!.textContent, /4\s?000 ₽/);

    await post('/games/1/flags', { coach_present: 'no', judge: 'yes', referee_fee: '1' });
    assert.deepEqual(await state(1), { judge: true, referee_fee: 4000, fee_per_player: 1334 });
    await post('/games/1/flags', { coach_present: 'no', judge: 'no' });
    assert.deepEqual(await state(1), { judge: false, referee_fee: 4000, fee_per_player: 0 });
    await post('/games/1/flags', { coach_present: 'yes', judge: 'yes' });
    assert.deepEqual(await state(1), { judge: true, referee_fee: 4000, fee_per_player: 3000 });
    assert.match(await post('/games/3/flags', { judge: 'yes', referee_fee: '10' }), /Игра не изменена/);
    assert.deepEqual(await state(3), { judge: false, referee_fee: null, fee_per_player: 1667 });
  } finally {
    await app?.close();
    mock.restoreAll();
    await db.close();
    await pool.end();
  }
});
