import { createTestApp, login, TestCtx } from './support/app';
import { expectContract, expectProblem } from './support/contract';
import { allTemplates, rallyLine } from '../src/domain/commentary';

describe('Landing zones NET / OUT_LEFT / OUT_RIGHT / OUT_LONG / SHORT_SERVE (CC-24, D-94)', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.app.close(); });
  const S = '/v1';
  async function mk(name: string) {
    const s = await login(ctx);
    const me = await ctx.http().post(`${S}/me/roles`).set(s.auth).send({ role: 'STUDENT', selfPlayer: { firstName: name, lastName: 'Roy', dob: '1995-04-04', gender: 'MALE' } }).expect(201);
    return { ...s, playerId: me.body.players[0].id as string };
  }

  it('validates landing against the result, stores it, and writes commentary', async () => {
    const [a, b] = [await mk('La'), await mk('Lb')];
    const m = (await ctx.http().post(`${S}/matches`).set(a.auth).send({ sportCode: 'BADMINTON', category: 'SINGLES', format: 'SINGLE_GAME', pointsPerGame: 21, scoringMode: 'DETAILED', funCommentary: true, players: [{ playerId: b.playerId }] }).expect(201)).body;
    await ctx.http().post(`${S}/matches/${m.id}/invites/accept`).set(b.auth).send({}).expect(200);
    await ctx.http().post(`${S}/matches/${m.id}/start`).set(a.auth).expect(200);
    const rally = (body: any) => ctx.http().post(`${S}/matches/${m.id}/rallies`).set(a.auth).send(body);
    expectProblem(await rally({ pointWinnerSide: 1, lastHitterPlayerId: a.playerId, result: 'WINNER', landing: 'NET' }), 400, 'VALIDATION_FAILED');
    expectProblem(await rally({ pointWinnerSide: 2, lastHitterPlayerId: a.playerId, landing: 'OUT_LEFT', zoneRow: 'BACK' }), 400, 'VALIDATION_FAILED');
    expectProblem(await rally({ pointWinnerSide: 2, lastHitterPlayerId: a.playerId, result: 'UNFORCED_ERROR', landing: 'SHORT_SERVE' }), 400, 'VALIDATION_FAILED');
    // no result: an error is implied, so the hitter loses the point
    const r1 = await rally({ lastHitterPlayerId: a.playerId, shotType: 'SMASH', landing: 'OUT_RIGHT' }).expect(201);
    expectContract(r1, '/matches/{id}/rallies', 'post');
    const r2 = await rally({ lastHitterPlayerId: b.playerId, shotType: 'DROP', result: 'FORCED_ERROR', landing: 'NET' }).expect(201);
    expect(r2.body.score).toBeDefined();
    await rally({ landing: 'SHORT_SERVE' }).expect(201); // implies SERVICE_FAULT by the server
    const audit = await ctx.http().get(`${S}/matches/${m.id}/rallies/audit`).set(a.auth).expect(200);
    expect(JSON.stringify(audit.body)).toContain('OUT_RIGHT');
    const feed = await ctx.http().get(`${S}/matches/${m.id}/commentary`).set(b.auth).expect(200);
    const texts = feed.body.items.map((l: any) => l.text).join(' | ');
    expect(texts).toMatch(/wide of the right line/); expect(texts).toMatch(/clips the tape|hits the net|caught the net/);
  });

  it('templates: en and hi exist for every landing and tone, hi never empty', () => {
    for (const landing of ['NET', 'OUT_LEFT', 'OUT_RIGHT', 'OUT_LONG', 'SHORT_SERVE']) for (const tone of ['NEUTRAL', 'FUN', 'KIND'] as const) {
      const l = rallyLine({ landing, shotType: 'SMASH', result: 'UNFORCED_ERROR', pointWinnerSide: 2 }, [3, 4], tone, 'seed');
      expect(l.en.length).toBeGreaterThan(10); expect(l.hi).toMatch(/[ऀ-ॿ]/);
      expect(l.en + l.hi).not.toMatch(/\{/);
    }
    expect(rallyLine({ landing: 'OUT_RIGHT', shotType: 'SMASH', result: 'UNFORCED_ERROR', pointWinnerSide: 2 }, [1, 1], 'FUN', 's').en).toMatch(/smash sails wide of the right line/i);
    expect(allTemplates().length).toBeGreaterThan(40);
  });
});
