import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';

test('миграция раскладывает прежние ФИО и оставляет отчество пустым для двух слов', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create table players (id integer primary key, name text not null);
      create table player_applications (id integer primary key, name text not null);
      insert into players values (1, 'Александров Николай Анатольевич'), (2, 'Петров  Иван');
      insert into player_applications values (1, 'Сидоров Алексей');
    `);
    const migration = await readFile(new URL('./migrations/0031_player_name_parts.sql', import.meta.url), 'utf8');
    await db.exec(migration);
    const players = (await db.query('select surname, first_name, patronymic from players order by id')).rows;
    assert.deepEqual(players, [
      { surname: 'Александров', first_name: 'Николай', patronymic: 'Анатольевич' },
      { surname: 'Петров', first_name: 'Иван', patronymic: null },
    ]);
    assert.deepEqual((await db.query('select surname, first_name, patronymic from player_applications')).rows, [
      { surname: 'Сидоров', first_name: 'Алексей', patronymic: null },
    ]);
    await db.exec(migration);
    assert.deepEqual((await db.query('select surname, first_name, patronymic from players order by id')).rows, players);
  } finally {
    await db.close();
  }
});
