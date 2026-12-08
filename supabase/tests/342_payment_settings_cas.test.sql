-- A host's save of a game's payment settings goes only over the row it read (saveGamePaymentSettingsIfUnchanged,
-- src/lib/payments.ts): an UPDATE that matches the row only while its updated_at is the value read, or, for a game
-- with no row, an INSERT. These pin what that rests on: every UPDATE moves updated_at, the version the API hands back
-- matches exactly (microseconds, which a JavaScript Date would cut), a second row for the same host and game is
-- refused, and a host who cannot read or write the row matches nothing and is not raised an error.
-- The whole file is one transaction, so now() does not move between statements: versions are set to literals.
BEGIN;
-- The API's database runs on UTC; the JSON text of a version below is checked as it would be handed back.
SET LOCAL TIME ZONE 'UTC';
SELECT t.person('cashost', 35), t.person('casother', 36);
INSERT INTO public.hosted_games (id, host_id, sport, title, date, price) VALUES
  ('cas-g', t.id('cashost'), 'basketball', 'Settings run', now() + interval '3 days', 10);
-- INSERT keeps an updated_at it is given (no trigger resets it on INSERT).
INSERT INTO public.game_payment_settings (game_id, host_id, entry_fee, requires_approval, updated_at)
  VALUES ('cas-g', t.id('cashost'), 10, true, '2026-01-01 10:00:00.123456+00');

-- ---- what moves updated_at
SELECT t.eq(
  (SELECT string_agg(tgname, ',' ORDER BY tgname) FROM pg_trigger
    WHERE tgrelid = 'public.game_payment_settings'::regclass AND NOT tgisinternal),
  'enforce_direct_host_payment_mode_trg,trg_game_payment_settings_updated',
  'the table has these two triggers and no others');
SELECT t.ok(
  (SELECT pg_get_triggerdef(oid) FROM pg_trigger
    WHERE tgrelid = 'public.game_payment_settings'::regclass AND tgname = 'trg_game_payment_settings_updated')
  ~ 'BEFORE UPDATE ON public\.game_payment_settings FOR EACH ROW EXECUTE FUNCTION (public\.)?touch_updated_at\(\)$',
  'updated_at is set before every UPDATE, with no column list and no WHEN');
SELECT t.ok(pg_get_functiondef('public.touch_updated_at'::regproc) ~ 'NEW\.updated_at\s*=\s*now\(\)',
  'to now()');

-- ---- a write over the row read
SELECT t.as_user(t.id('cashost'));
SELECT t.eq(t.changed(format(
  $q$UPDATE public.game_payment_settings SET entry_fee = 11 WHERE game_id = 'cas-g' AND host_id = %L AND updated_at = %L$q$,
  t.id('cashost'), '2026-01-01 10:00:00.123+00')), 0,
  'a version cut to milliseconds (a trip through a JavaScript Date) matches nothing');
SELECT t.eq(
  (SELECT to_json(updated_at) #>> '{}' FROM public.game_payment_settings WHERE game_id = 'cas-g'),
  '2026-01-01T10:00:00.123456+00:00',
  'the API hands the version back as JSON text with its microseconds');
SELECT t.eq(t.changed(format(
  $q$UPDATE public.game_payment_settings SET entry_fee = 11 WHERE game_id = 'cas-g' AND host_id = %L AND updated_at = %L RETURNING *$q$,
  t.id('cashost'), '2026-01-01T10:00:00.123456+00:00')), 1,
  'that text matches the row, and the host''s write goes through');
SELECT t.eq(t.changed(format(
  $q$UPDATE public.game_payment_settings SET entry_fee = 12 WHERE game_id = 'cas-g' AND host_id = %L AND updated_at = %L$q$,
  t.id('cashost'), '2026-01-01T10:00:00.123456+00:00')), 0,
  'and a second write from the same version matches nothing: the first moved it');
SELECT t.eq((SELECT entry_fee FROM public.game_payment_settings WHERE game_id = 'cas-g'), 11.00::numeric,
  'the first write stands');
SELECT t.throws(format(
  $q$INSERT INTO public.game_payment_settings (game_id, host_id, entry_fee) VALUES ('cas-g', %L, 0)$q$,
  t.id('cashost')), 'duplicate key',
  'a create for a game that has a row since is refused (the app then reports the settings changed)');
SELECT t.reset();

-- ---- a write that changes nothing still moves the version
SET LOCAL session_replication_role = replica;
UPDATE public.game_payment_settings SET updated_at = '2026-01-02 08:00:00.000001+00' WHERE game_id = 'cas-g';
SET LOCAL session_replication_role = origin;
SELECT t.as_user(t.id('cashost'));
SELECT t.lives($q$UPDATE public.game_payment_settings SET entry_fee = entry_fee WHERE game_id = 'cas-g'$q$,
  'the host saves the same settings again');
SELECT t.ok((SELECT updated_at FROM public.game_payment_settings WHERE game_id = 'cas-g')
  <> '2026-01-02 08:00:00.000001+00'::timestamptz,
  'and the version moves all the same, so another tab''s write from the old version matches nothing');
SELECT t.reset();

-- ---- someone who is not the row's host
SET LOCAL session_replication_role = replica;
UPDATE public.game_payment_settings SET updated_at = '2026-01-03 08:00:00.000001+00' WHERE game_id = 'cas-g';
SET LOCAL session_replication_role = origin;
SELECT t.as_user(t.id('casother'));
SELECT t.eq(t.changed(format(
  $q$UPDATE public.game_payment_settings SET entry_fee = 0 WHERE game_id = 'cas-g' AND host_id = %L AND updated_at = %L RETURNING *$q$,
  t.id('cashost'), '2026-01-03T08:00:00.000001+00:00')), 0,
  'another account''s write, at the right version, matches nothing');
SELECT t.reset();

-- ---- the host is no longer the game's payee (no app path does this today; the helper's comment relies on it)
SET LOCAL session_replication_role = replica;
UPDATE public.hosted_games SET host_id = t.id('casother') WHERE id = 'cas-g';
SET LOCAL session_replication_role = origin;
SELECT t.as_user(t.id('cashost'));
SELECT t.lives(format(
  $q$UPDATE public.game_payment_settings SET entry_fee = 0 WHERE game_id = 'cas-g' AND host_id = %L AND updated_at = %L RETURNING *$q$,
  t.id('cashost'), '2026-01-03T08:00:00.000001+00:00'),
  'the old host''s write that hands its row back raises no error');
SELECT t.eq(t.changed(format(
  $q$UPDATE public.game_payment_settings SET entry_fee = 0 WHERE game_id = 'cas-g' AND host_id = %L AND updated_at = %L RETURNING *$q$,
  t.id('cashost'), '2026-01-03T08:00:00.000001+00:00')), 0,
  'it matches nothing: the read policy hides the row');
SELECT t.eq(t.count($q$SELECT 1 FROM public.game_payment_settings WHERE game_id = 'cas-g'$q$), 0,
  'and a read again finds no row, so the app reports the settings changed');
SELECT t.reset();
SELECT t.eq((SELECT entry_fee FROM public.game_payment_settings WHERE game_id = 'cas-g'), 11.00::numeric,
  'nothing was written');
ROLLBACK;
