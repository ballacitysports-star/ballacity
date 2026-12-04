-- docs/paid-path-gates.md section 3e: "I have paid" sends every attempt at one proof under one claim id the app chose
-- (src/hooks/use-payment-claim-send.ts), so a claim whose outcome was unknown can be sent again, and read back, without
-- making a second one. What the app relies on, with no migration: a player may write their own claim with an id of
-- their choosing; the primary key takes one row per id, whoever sends it again (23505 on payment_submissions_pkey,
-- which the app reads as "maybe mine: look it up"); the look-up by id and player finds only the player's own claim;
-- and a re-send the game's rules now refuse is refused before the key is reached, which is why the app looks a claim
-- sent before up when it is refused. The control: without a chosen id, a second send is a second claim.
BEGIN;

SELECT t.person('host', 40), t.person('pa', 28), t.person('pb', 29);
INSERT INTO public.host_payment_methods (host_id, payment_type, username)
VALUES (t.id('host'), 'venmo', 'host-handle');
INSERT INTO public.hosted_games (id, host_id, title, sport, date, location, max_players, price, is_private)
VALUES ('s-open', t.id('host'), 'Open', 'Basketball', now() + interval '3 days', 'Gym', 10, 10, false),
       ('s-ctrl', t.id('host'), 'Control', 'Basketball', now() + interval '3 days', 'Gym', 10, 10, false);
INSERT INTO public.game_payment_settings (game_id, host_id, entry_fee, requires_approval)
SELECT id, host_id, 10, false FROM public.hosted_games WHERE id LIKE 's-%';

-- A player's own pending claim, as the pay page writes it, under the given id (NULL: the database picks one).
CREATE FUNCTION pg_temp.claim_stmt(_who text, _game text, _id uuid) RETURNS text LANGUAGE sql AS $$
  SELECT format('INSERT INTO public.payment_submissions (id, game_id, host_id, player_id, payment_type, notes) '
                'VALUES (COALESCE(%L::uuid, gen_random_uuid()), %L, (SELECT host_id FROM public.hosted_games WHERE id = %L), '
                '%L, ''venmo'', ''Sent on Venmo'')',
                _id, _game, _game, t.id(_who))
$$;
GRANT EXECUTE ON FUNCTION pg_temp.claim_stmt(text, text, uuid) TO authenticated;
-- How many claims the player can read back under that id, as the app's look-up asks (id and player).
CREATE FUNCTION pg_temp.lookup(_who text, _id uuid) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE n bigint;
BEGIN
  PERFORM t.as_user(t.id(_who));
  SELECT count(*) INTO n FROM public.payment_submissions WHERE id = _id AND player_id = t.id(_who);
  PERFORM t.reset();
  RETURN n;
END $$;

-- The first send.
SELECT t.as_user(t.id('pa'));
SELECT t.lives(pg_temp.claim_stmt('pa', 's-open', t.id('claim-1')), 'a player writes their claim under the id the app chose');
-- The same claim sent again (the first answer was lost): the key holds it to one row.
SELECT t.throws(pg_temp.claim_stmt('pa', 's-open', t.id('claim-1')), 'payment_submissions_pkey',
  'SAME_ID: a second send of the same claim is refused by the primary key, not recorded twice');
SELECT t.reset();
SELECT t.eq((SELECT count(*) FROM public.payment_submissions WHERE game_id = 's-open'), 1::bigint,
  'one claim for the game, after two sends');
SELECT t.eq((SELECT id FROM public.payment_submissions WHERE game_id = 's-open'), t.id('claim-1'),
  'under the id the app chose');

-- The look-up the app makes after an unknown outcome.
SELECT t.eq(pg_temp.lookup('pa', t.id('claim-1')), 1::bigint, 'the player reads their own claim back by its id');
SELECT t.eq(pg_temp.lookup('pb', t.id('claim-1')), 0::bigint,
  'another player never reads it back as theirs (and cannot read it at all)');
SELECT t.as_user(t.id('pb'));
SELECT t.eq((SELECT count(*) FROM public.payment_submissions WHERE id = t.id('claim-1')), 0::bigint,
  'another player cannot see the claim by its id');
-- Another player sending under a taken id is refused too, and the app's look-up (theirs) does not find it: unconfirmed,
-- never a success.
SELECT t.throws(pg_temp.claim_stmt('pb', 's-open', t.id('claim-1')), 'payment_submissions_pkey',
  'a taken id is refused for anyone');
SELECT t.reset();

-- A re-send the game's rules now refuse is refused before the key is reached: the app looks a claim sent before up
-- when it is refused, and finds it here.
UPDATE public.hosted_games SET joins_closed = true WHERE id = 's-open';
SELECT t.as_user(t.id('pa'));
SELECT t.throws(pg_temp.claim_stmt('pa', 's-open', t.id('claim-1')), 'GAME_JOINS_CLOSED',
  'a re-send after the game closed is the refusal, not the key');
SELECT t.reset();
SELECT t.eq(pg_temp.lookup('pa', t.id('claim-1')), 1::bigint, 'and the first send is still the player''s claim');

-- Control: without an id the app chose, a second send is a second claim (what main's re-send made).
SELECT t.as_user(t.id('pa'));
SELECT t.lives(pg_temp.claim_stmt('pa', 's-ctrl', NULL), 'CONTROL: a claim with no chosen id');
SELECT t.lives(pg_temp.claim_stmt('pa', 's-ctrl', NULL), 'CONTROL: the same claim sent again with no chosen id');
SELECT t.reset();
SELECT t.eq((SELECT count(*) FROM public.payment_submissions WHERE game_id = 's-ctrl'), 2::bigint,
  'CONTROL: two claims for one payment');

ROLLBACK;
