import '../test/env.js';
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { Bot } from 'grammy';
import { pool } from '../db/pool.js';
import { migrate } from '../db/migrator.js';
import { buildServer } from './server.js';

test('форма добавления игрока собирает фамилию, имя и необязательное отчество отдельно', async () => {
  const db = new PGlite();
  const sql = (query: string, params?: unknown[]) => params
    ? db.query(query, params) : db.exec(query).then((results) => results.at(-1)!);
  mock.method(pool, 'query', sql);
  mock.method(pool, 'connect', async () => ({ query: sql, release: () => undefined }));
  let app: Awaited<ReturnType<typeof buildServer>> | undefined;
  try {
    await migrate();
    app = await buildServer({ api: {} } as unknown as Bot);
    const login = await app.inject({ method: 'POST', url: '/login', payload: { username: 'test', password: 'test-password' } });
    const response = await app.inject({ method: 'GET', url: '/players', cookies: { bbg_auth: login.cookies[0]!.value } });
    assert.equal(response.statusCode, 200);
    assert.match(response.body, /<label>Фамилия<\/label><input name="surname"[^>]*required/);
    assert.match(response.body, /<label>Имя<\/label><input name="first_name"[^>]*required/);
    assert.match(response.body, /<label>Отчество<\/label><input name="patronymic"/);
    assert.doesNotMatch(response.body, /<label>ФИО<\/label><input name="name"/);
  } finally {
    await app?.close();
    mock.restoreAll();
    await db.close();
  }
});
