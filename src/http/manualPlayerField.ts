import type { Player } from '../db/types.js';
import { MANUAL_PLAYER_TOKEN, manualPlayerOption } from '../domain/manualRoster.js';
import { esc } from './views.js';

export function manualPlayerField(roster: Player[]): string {
  const options = roster.map(manualPlayerOption).sort((a, b) => a.name.localeCompare(b.name, 'ru'));
  return `<div class="manual-players" style="margin-top:12px">
    <label for="manual-players">Сыгравшие</label>
    <textarea id="manual-players" name="logins" rows="2" required autocomplete="off" spellcheck="false"
      autocapitalize="off" aria-autocomplete="list" aria-controls="manual-suggestions"
      aria-describedby="manual-hint manual-count" data-players="${esc(JSON.stringify(options))}"
      placeholder="Иванов, @petrov, Сидоров"></textarea>
    <div id="manual-suggestions" role="listbox" aria-label="Подходящие игроки" hidden></div>
    <div id="manual-hint" class="muted">Введи фамилию или Telegram-логин с @ или без него. Можно вставить список через запятую или пробел.</div>
    <div id="manual-count" role="status"></div>
    <div id="manual-preview"></div>
  </div>
  <style>
    .manual-players textarea { display:block; }
    #manual-hint, #manual-count { font-size:13px; margin-top:5px; }
    #manual-suggestions { max-height:190px; overflow:auto; margin-top:4px; background:var(--card); border:1px solid var(--field-line); border-radius:9px; box-shadow:var(--shadow); }
    #manual-suggestions [role=option] { cursor:pointer; padding:9px 12px; overflow-wrap:anywhere; }
    #manual-suggestions [role=option]:hover, #manual-suggestions [aria-selected=true] { background:var(--accent-soft); }
    #manual-preview { display:flex; flex-wrap:wrap; gap:6px; margin-top:6px; }
    #manual-preview button { min-height:32px; border-color:transparent; padding:4px 9px; font-size:13px; font-weight:500; overflow-wrap:anywhere; }
    #manual-preview button:hover { border-color:currentColor; }
  </style>
  <script>${MANUAL_PLAYERS_SCRIPT}</script>`;
}

const MANUAL_PLAYERS_SCRIPT = `(function () {
  const field = document.getElementById('manual-players');
  const list = document.getElementById('manual-suggestions');
  const preview = document.getElementById('manual-preview');
  const count = document.getElementById('manual-count');
  const players = JSON.parse(field.dataset.players);
  const label = player => player.name + ' · ' + player.login;
  const startsWith = (player, query) => player.keys.some(key => key.startsWith(query));
  let entries = [], selected = -1;

  function closeList() {
    selected = -1;
    field.removeAttribute('aria-activedescendant');
    list.hidden = true;
    list.replaceChildren();
  }

  function suggest() {
    closeList();
    const current = entries.find(e => e.start <= field.selectionStart && field.selectionEnd <= e.end);
    if (!current || current.player) return;
    const used = new Set(entries.filter(e => e !== current).map(e => e.player));
    const matches = players.filter(p => !used.has(p) && startsWith(p, current.key));
    matches.forEach((player, index) => {
      const option = document.createElement('div');
      option.id = 'manual-option-' + index;
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', 'false');
      option.textContent = label(player);
      option.addEventListener('mousedown', event => event.preventDefault());
      option.addEventListener('click', () => {
        const separator = current.end === field.value.length ? ', ' : '';
        field.setRangeText(player.login + separator, current.start, current.end, 'end');
        field.focus();
        check();
      });
      list.append(option);
    });
    list.hidden = !matches.length;
  }

  function check() {
    preview.replaceChildren();
    const seen = new Set();
    entries = Array.from(field.value.matchAll(${MANUAL_PLAYER_TOKEN}), match => {
      const raw = match[0], key = raw.toLowerCase().replace(/ё/g, 'е');
      const exact = players.filter(p => p.keys.includes(key));
      const player = exact.length === 1 ? exact[0] : null;
      let error = '';
      if (!player) error = players.some(p => startsWith(p, key)) ? 'выбери игрока' : 'нет совпадения';
      else if (seen.has(player)) error = 'повтор';
      if (player) seen.add(player);
      const start = match.index, end = start + raw.length;
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'badge ' + (error ? 'no' : 'yes');
      item.textContent = error ? raw + ' — ' + error : label(player);
      item.title = 'Изменить запись';
      item.addEventListener('click', () => {
        field.focus();
        field.setSelectionRange(start, end);
        suggest();
      });
      preview.append(item);
      return { key, start, end, player };
    });
    count.textContent = entries.length ? 'Распознано ' + seen.size + ' из ' + entries.length : '';
    field.setCustomValidity(!entries.length ? 'Укажи хотя бы одного игрока' :
      seen.size !== entries.length ? 'Исправь отмеченные записи в составе' : '');
    suggest();
  }

  // Не сворачиваем подсказки на mousedown, иначе кнопка под курсором сместится до click.
  preview.addEventListener('mousedown', event => event.preventDefault());
  field.addEventListener('input', check);
  field.addEventListener('click', suggest);
  field.addEventListener('blur', closeList);
  field.addEventListener('keyup', event => {
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) suggest();
  });
  field.addEventListener('keydown', event => {
    if (list.hidden || event.isComposing) return;
    const options = list.children;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeList();
    } else if (event.key === 'Enter' && (selected >= 0 || options.length === 1)) {
      event.preventDefault();
      options[Math.max(0, selected)].click();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (selected >= 0) options[selected].setAttribute('aria-selected', 'false');
      selected = event.key === 'ArrowDown' ? (selected + 1) % options.length :
        selected <= 0 ? options.length - 1 : selected - 1;
      const option = options[selected];
      option.setAttribute('aria-selected', 'true');
      field.setAttribute('aria-activedescendant', option.id);
      option.scrollIntoView({ block: 'nearest' });
    }
  });
  window.addEventListener('pageshow', check);
  check();
})();`;
