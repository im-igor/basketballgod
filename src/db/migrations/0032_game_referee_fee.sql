-- Сумма за всю игру. NULL означает, что судейство для матча не задавали.
-- При временном отключении судьи сохраняем сумму для обратного переключения.
alter table games add column if not exists referee_fee numeric
  check (referee_fee >= 0);

-- До перехода у игр был только флаг. Фиксируем последний известный тариф
-- для дальнейших пересчётов, не меняя взнос за игру и начисления игрокам.
update games set referee_fee = (select referee_default from tariffs where id = 1)
where judge and referee_fee is null;

alter table games add constraint games_judge_requires_fee
  check (not judge or referee_fee is not null);
