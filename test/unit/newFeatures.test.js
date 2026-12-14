const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { checkMessageSpam, fingerprintOpener } = require('../../src/utils/spamFilter');
const { pickIcebreaker } = require('../../src/services/icebreakers');
const {
  extractClientGeo,
  GeoLookupService,
  buildPartnerGeoSummary,
  countryCodeToFlag,
} = require('../../src/services/geoService');
const { validateReaction } = require('../../src/utils/validation');
const {
  createGame,
  applyGameMove,
  serializeGameForViewer,
} = require('../../src/services/gameService');
const { TurnstileService } = require('../../src/services/turnstileService');
const { TranslationService } = require('../../src/services/translationService');
const { loadConfig } = require('../../src/config');
const { SessionStore } = require('../../src/services/sessionStore');
const { Matchmaker } = require('../../src/services/matchmaker');

describe('Spam filter, icebreakers, geo, games, Turnstile, trust-tier & language matching', () => {
  it('blocks links in early messages and blocks solicitation spam unconditionally', () => {
    const linkEarly = checkMessageSpam({
      text: 'check out https://example.com right now',
      roomMessageCount: 1,
      spamLinkMinMessages: 5,
    });
    assert.equal(linkEarly.allowed, false);
    assert.equal(linkEarly.code, 'LINKS_RESTRICTED');

    const linkLater = checkMessageSpam({
      text: 'check out https://example.com right now',
      roomMessageCount: 6,
      spamLinkMinMessages: 5,
    });
    assert.equal(linkLater.allowed, true);

    const promo = checkMessageSpam({
      text: 'hey add my snap right now',
      roomMessageCount: 20,
      spamLinkMinMessages: 5,
    });
    assert.equal(promo.allowed, false);
    assert.equal(promo.code, 'SPAM_DETECTED');

    assert.equal(fingerprintOpener('  Hello   World '), fingerprintOpener('hello world'));
  });

  it('picks interest-matched icebreakers and avoids repeats', () => {
    const first = pickIcebreaker(['movies']);
    assert.equal(first.topic, 'movies');
    const second = pickIcebreaker(['movies'], [first.id]);
    assert.equal(second.topic, 'movies');
    assert.notEqual(second.id, first.id);

    const general = pickIcebreaker([]);
    assert.equal(general.topic, 'general');
  });

  it('extracts coarse geo context only when proxy is trusted and computes rounded distance', () => {
    assert.equal(
      extractClientGeo({ headers: { 'cf-ipcountry': 'JP' } }, 0),
      null
    );

    const jp = extractClientGeo({ headers: { 'cf-ipcountry': 'JP' } }, 1);
    const us = extractClientGeo({ headers: { 'cf-ipcountry': 'US' } }, 1);
    assert.equal(jp.countryCode, 'JP');
    assert.equal(jp.countryName, 'Japan');
    assert.equal(jp.flag, countryCodeToFlag('JP'));

    const summary = buildPartnerGeoSummary(us, jp);
    assert.equal(summary.countryName, 'Japan');
    assert.ok(summary.approxDistanceKm > 9000);
    assert.equal(summary.approxDistanceKm % 100, 0);
  });

  it('runs Would You Rather, Tic-Tac-Toe, and Word Chain games cleanly', () => {
    const participants = ['sA', 'sB'];

    // Would You Rather
    const { game: wyr } = createGame('wyr', participants, 'sA');
    applyGameMove(wyr, 'sA', participants, 'A');
    const viewBefore = serializeGameForViewer(wyr, 'sB', participants);
    assert.equal(viewBefore.partnerPicked, true);
    assert.equal(viewBefore.partnerPick, null); // hidden until both pick!

    applyGameMove(wyr, 'sB', participants, 'B');
    const viewAfter = serializeGameForViewer(wyr, 'sB', participants);
    assert.equal(viewAfter.status, 'revealed');
    assert.equal(viewAfter.partnerPick, 'A');

    // Tic-Tac-Toe
    const { game: ttt } = createGame('ttt', participants, 'sA');
    assert.equal(applyGameMove(ttt, 'sB', participants, 0).ok, false); // not sB's turn
    applyGameMove(ttt, 'sA', participants, 0);
    applyGameMove(ttt, 'sB', participants, 3);
    applyGameMove(ttt, 'sA', participants, 1);
    applyGameMove(ttt, 'sB', participants, 4);
    applyGameMove(ttt, 'sA', participants, 2);
    const tttViewA = serializeGameForViewer(ttt, 'sA', participants);
    assert.equal(tttViewA.status, 'finished');
    assert.equal(tttViewA.outcome, 'win');

    // Word Chain
    const { game: wc } = createGame('wordchain', participants, 'sA');
    const reqLetter = wc.requiredLetter;
    assert.equal(applyGameMove(wc, 'sA', participants, 'zzzzzz').ok, false);
    const nextWord = `${reqLetter}apple`;
    assert.equal(applyGameMove(wc, 'sA', participants, nextWord).ok, true);
    assert.equal(wc.streak, 1);
    assert.equal(wc.requiredLetter, 'e');
  });

  it('issues and verifies peer-bound Turnstile session tokens and translates via mock fetch', async () => {
    const mockFetch = async (url) => {
      if (String(url).includes('turnstile')) {
        return { ok: true, json: async () => ({ success: true }) };
      }
      return {
        ok: true,
        json: async () => [[['Hola amigo', 'Hello friend', null, null, 10]], null, 'en'],
      };
    };

    const ts = new TurnstileService({
      siteKey: 'site_123',
      secretKey: 'secret_123',
      tokenTtlMs: 60000,
      fetchImpl: mockFetch,
    });

    const verified = await ts.verifyChallenge('cf_token_ok', '1.2.3.4');
    assert.equal(verified.ok, true);

    const peerKey = 'abcdef1234567890abcdef1234567890';
    const { token } = ts.issueSessionToken(peerKey, 1000);
    assert.equal(ts.verifySessionToken(token, peerKey, 2000), true);
    assert.equal(ts.verifySessionToken(token, 'other_peer_key_000000000000', 2000), false);
    assert.equal(ts.verifySessionToken(token, peerKey, 70000), false);

    const translator = new TranslationService({
      apiUrl: 'https://translate.googleapis.com/translate_a/single',
      fetchImpl: mockFetch,
    });
    const tr = await translator.translate({ text: 'Hello friend', targetLang: 'es' });
    assert.equal(tr.ok, true);
    assert.equal(tr.translatedText, 'Hola amigo');
    assert.equal(tr.detectedLang, 'en');
  });

  it('isolates low-trust peers, caches Heroku GeoIP fallback, and validates reactions', async () => {
    const config = loadConfig({ interestFallbackMs: 5000 });
    const store = new SessionStore();
    const mm = new Matchmaker({ sessionStore: store, config });

    store.createSession('good1', 'pGood1');
    store.createSession('bad1', 'pBad1');

    // Drop bad1 into low-trust tier (-5)
    store.adjustTrustScore('pBad1', -5, 100);
    mm.enqueue('bad1', [], 101);
    const goodWait = mm.enqueue('good1', [], 102);
    // Normal user is NOT matched with low-trust spammer!
    assert.equal(goodWait.status, 'waiting');
    mm.shutdown();

    // GeoLookupService skips private IPs and caches public lookups by peerKey
    let fetchCalls = 0;
    const geoSvc = new GeoLookupService({
      enabled: true,
      fetchImpl: async () => {
        fetchCalls += 1;
        return {
          ok: true,
          json: async () => ({
            success: true,
            country: 'Brazil',
            country_code: 'BR',
            latitude: -23.5,
            longitude: -46.6,
            timezone: { id: 'America/Sao_Paulo' },
          }),
        };
      },
    });
    assert.equal(await geoSvc.lookup('127.0.0.1', 'localPeer'), null);
    assert.equal(fetchCalls, 0);

    const br = await geoSvc.lookup('177.12.34.56', 'peerBR');
    assert.equal(br.countryCode, 'BR');
    assert.equal(br.countryName, 'Brazil');
    assert.equal(fetchCalls, 1);

    // Second lookup hits in-memory cache
    const brCached = await geoSvc.lookup('177.12.34.56', 'peerBR');
    assert.equal(brCached.countryCode, 'BR');
    assert.equal(fetchCalls, 1);

    // Reaction validation
    assert.equal(validateReaction({ messageId: 'm1', emoji: '❤️' }).valid, true);
    assert.equal(validateReaction({ messageId: 'm1', emoji: '💩' }).valid, false);
  });
});
