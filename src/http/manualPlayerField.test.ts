import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { parse } from 'node-html-parser';
import type { Player } from '../db/types.js';
import { manualPlayerField } from './manualPlayerField.js';

const roster = [
  { id: 1, name: 'Иванов Пётр', tg_login: '@petr', personal_email: 'private@example.test' },
  { id: 2, name: 'Иванов Олег', tg_login: '@oleg' },
  { id: 3, name: 'Орлов Антон', tg_login: '@anton' },
] as Player[];

test('подсказки не содержат приватных полей, ФИО экранируется', () => {
  const name = 'Иванов "Пётр" </textarea><script>1</script>';
  const html = manualPlayerField([{ ...roster[0]!, name }]);
  assert.doesNotMatch(html, /private@example|<script>1/);
  const options = JSON.parse(parse(html).querySelector('textarea')!.getAttribute('data-players')!);
  assert.equal(options[0].name, name);
});

test('подсказка заменяет только выбранную запись, проверка ловит повторы и неизвестных', () => {
  const html = parse(manualPlayerField(roster));
  class Control {
    children: Control[] = [];
    textContent = '';
    listeners: Record<string, () => void> = {};
    addEventListener(event: string, handler: () => void) { this.listeners[event] = handler; }
    append(child: Control) { this.children.push(child); }
    replaceChildren() { this.children = []; }
    setAttribute() {}
    removeAttribute() {}
    click() { this.listeners.click!(); }
  }
  const list = new Control(), preview = new Control();
  const field = Object.assign(new Control(), {
    dataset: { players: html.querySelector('textarea')!.getAttribute('data-players') },
    value: '', error: '', selectionStart: 0, selectionEnd: 0,
    focus() {},
    setCustomValidity(message: string) { this.error = message; },
    setSelectionRange(start: number, end: number) { this.selectionStart = start; this.selectionEnd = end; },
    setRangeText(value: string, start: number, end: number) {
      this.value = this.value.slice(0, start) + value + this.value.slice(end);
      this.setSelectionRange(start + value.length, start + value.length);
    },
  });
  const controls = new Map([
    ['manual-players', field], ['manual-suggestions', list], ['manual-preview', preview], ['manual-count', new Control()],
  ]);
  runInNewContext(html.querySelector('script')!.textContent, {
    window: new Control(), document: { getElementById: (id: string) => controls.get(id), createElement: () => new Control() },
  });
  function input(value: string) {
    field.value = value;
    field.setSelectionRange(value.length, value.length);
    field.listeners.input!();
  }
  input('Орлов, Иванов, @petr');
  assert.ok(field.error);
  preview.children[1]!.click();
  assert.deepEqual(list.children.map(c => c.textContent), ['Иванов Олег · @oleg']);
  list.children[0]!.click();
  assert.equal(field.value, 'Орлов, @oleg, @petr');
  assert.equal(field.error, '');
  input('Ива');
  assert.equal(list.children.length, 2);
  input('@ol');
  list.children[0]!.click();
  assert.equal(field.value, '@oleg, ');
  input('Орлов, ANTON, нетИгрока');
  assert.ok(field.error);
  assert.match(preview.children[1]!.textContent, /повтор/);
  assert.match(preview.children[2]!.textContent, /нет совпадения/);
});
