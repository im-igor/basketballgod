import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MANUAL_PLAYER_TOKEN, resolveManualPlayers } from './manualRoster.js';

const roster = [
  { id: 1, name: 'Пётр Семёнов', surname: 'Семёнов', tg_login: '@Petr_S' },
  { id: 2, name: 'Смирнова-Мирная Анна', surname: null, tg_login: '@anna' },
  { id: 3, name: 'Иванов Дмитрий', surname: 'Иванов', tg_login: '@dima' },
  { id: 4, name: 'Иванов Алексей', surname: 'Иванов', tg_login: '@alex' },
];

const resolve = (text: string) => resolveManualPlayers(text.match(MANUAL_PLAYER_TOKEN) ?? [], roster).map(p => p.id);

test('ручной состав принимает списки фамилий, логинов и смешанный ввод', () => {
  assert.deepEqual(resolve('  семенов,СМИРНОВА-МИРНАЯ, '), [1, 2]);
  assert.deepEqual(resolve('@petr_s, aNNa, @DIMA, alex'), [1, 2, 3, 4]);
  assert.deepEqual(resolve('Семёнов, @dima\r\nanna  @ALEX'), [1, 3, 2, 4]);
});

test('имя, часть фамилии, однофамильцы и повтор игрока не допускаются к начислению', () => {
  for (const text of ['Пётр', 'Семён', '@Семёнов', 'Семёнов, отсутствует']) {
    assert.throws(() => resolve(text), /Не найдены игроки/);
  }
  assert.throws(() => resolve('Иванов'), /Несколько игроков/);
  assert.throws(() => resolve('Семёнов, petr_s'), /несколько раз/);
  assert.throws(() => resolve('alex @ALEX'), /несколько раз/);
  assert.throws(() => resolve(' , , '), /хотя бы одного/);
});

test('совпадение фамилии с чужим логином требует явного @, со своим — однозначно', () => {
  const players = [
    { id: 1, name: 'Smith Tom', surname: 'Smith', tg_login: '@tom' },
    { id: 2, name: 'Green Tim', surname: 'Green', tg_login: '@smith' },
    { id: 3, name: 'Lee Alex', surname: 'Lee', tg_login: '@lee' },
  ];
  assert.throws(() => resolveManualPlayers(['smith'], players), /Несколько игроков/);
  assert.deepEqual(resolveManualPlayers(['@SMITH', 'lee'], players), players.slice(1));
});
