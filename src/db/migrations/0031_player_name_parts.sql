alter table players
  add column if not exists surname text,
  add column if not exists first_name text,
  add column if not exists patronymic text;

alter table player_applications
  add column if not exists surname text,
  add column if not exists first_name text,
  add column if not exists patronymic text;

-- Existing roster names are stored as “Фамилия Имя Отчество”; with two words,
-- the patronymic is absent. Any remaining words stay together as patronymic.
update players
set surname = split_part(regexp_replace(trim(name), '\s+', ' ', 'g'), ' ', 1),
    first_name = nullif(split_part(regexp_replace(trim(name), '\s+', ' ', 'g'), ' ', 2), ''),
    patronymic = case when array_length(regexp_split_to_array(trim(regexp_replace(name, '\s+', ' ', 'g')), ' '), 1) >= 3
      then nullif(regexp_replace(trim(regexp_replace(name, '\s+', ' ', 'g')), '^\S+\s+\S+\s*', ''), '') else null end
where surname is null or first_name is null;

update player_applications
set surname = split_part(regexp_replace(trim(name), '\s+', ' ', 'g'), ' ', 1),
    first_name = nullif(split_part(regexp_replace(trim(name), '\s+', ' ', 'g'), ' ', 2), ''),
    patronymic = case when array_length(regexp_split_to_array(trim(regexp_replace(name, '\s+', ' ', 'g')), ' '), 1) >= 3
      then nullif(regexp_replace(trim(regexp_replace(name, '\s+', ' ', 'g')), '^\S+\s+\S+\s*', ''), '') else null end
where surname is null or first_name is null;
