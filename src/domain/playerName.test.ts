import assert from 'node:assert/strict';
import { test } from 'node:test';
import { composeRosterName, displayPlayerName, splitRosterName } from './playerName.js';

test('разделяет ФИО в порядке карточки игроков, отчество необязательно', () => {
  assert.deepEqual(splitRosterName('Александров Николай Анатольевич'), {
    surname: 'Александров', first_name: 'Николай', patronymic: 'Анатольевич',
  });
  assert.deepEqual(splitRosterName('Александров Николай'), {
    surname: 'Александров', first_name: 'Николай', patronymic: '',
  });
});

test('сохраняет порядок карточки и отображает имя, отчество, фамилию для сборов', () => {
  const parts = splitRosterName('Александров Николай Анатольевич');
  assert.equal(composeRosterName(parts), 'Александров Николай Анатольевич');
  assert.equal(displayPlayerName(parts), 'Николай Анатольевич Александров');
});
