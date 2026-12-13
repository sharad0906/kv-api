import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { AuthUser, CurrentUser } from '../../common/auth';
import { parsePage } from '../../common/pagination';
import { RateLimit } from '../../common/rate-limit';
import { MatchesService } from './matches.service';
import { PlayerStatsService } from './player-stats.service';
import { RalliesService } from './rallies.service';
import { ScorerService } from './scorer.service';
import { SettleService } from './settle.service';
import { VolleyballService } from './volleyball.service';

const uuid = () => new ParseUUIDPipe();

@Controller()
export class MatchesController {
  constructor(private readonly matches: MatchesService, private readonly rallies: RalliesService, private readonly settle: SettleService, private readonly stats: PlayerStatsService, private readonly volleyball: VolleyballService, private readonly scorer: ScorerService) {}

  @Get('matches') list(@CurrentUser() u: AuthUser, @Query() q: Record<string, any>) { return this.matches.list(u, q, parsePage(q)); }
  @Put('matches/:id/public-consent') publicConsent(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.matches.publicConsent(u, id, b); }
  @Post('matches') @HttpCode(201) create(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.matches.create(u, b); }
  /** declared before matches/:id */
  @Get('matches/live') live(@CurrentUser() u: AuthUser, @Query() q: Record<string, any>) { return this.matches.live(u, q, parsePage(q)); }
  @Get('matches/:id') get(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string) { return this.matches.get(u, id); }
  @Patch('matches/:id') patch(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.matches.patch(u, id, b); }

  @Put('matches/:id/lineup') lineup(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.volleyball.setLineup(u, id, b); }
  @Post('matches/:id/invites') @HttpCode(201) invite(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.matches.addInvite(u, id, b); }
  @Post('matches/:id/invites/accept') @HttpCode(200) accept(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.matches.accept(u, id, b); }
  @Post('matches/:id/invites/decline') @HttpCode(200) decline(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.matches.decline(u, id, b); }
  @Get('match-invites/:token') preview(@CurrentUser() u: AuthUser, @Param('token') token: string) { return this.matches.invitePreview(u, token); }

  @Put('matches/:id/scorer') nominate(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.scorer.nominate(u, id, b); }
  @Post('matches/:id/scorer/accept') @HttpCode(200) scorerAccept(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string) { return this.scorer.accept(u, id); }
  @Post('matches/:id/scorer/decline') @HttpCode(200) scorerDecline(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string) { return this.scorer.decline(u, id); }
  @Post('matches/:id/handover') @HttpCode(200) handover(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.scorer.nominate(u, id, b, true); }

  @Post('matches/:id/start') @HttpCode(200) start(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string) { return this.matches.start(u, id); }
  @Get('matches/:id/live') liveScore(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string) { return this.rallies.live(u, id); }
  @Get('matches/:id/commentary') commentary(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Query() q: Record<string, any>) { return this.rallies.commentary(u, id, q); }

  @Post('matches/:id/rallies') @HttpCode(201) addRally(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.rallies.add(u, id, b); }
  @Delete('matches/:id/rallies') undo(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Query() q: Record<string, any>) { return this.rallies.undo(u, id, q); }
  @Post('matches/:id/touches') @HttpCode(201) touch(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.rallies.touch(u, id, b); }
  @Post('matches/:id/timeouts') @HttpCode(201) timeout(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.rallies.timeout(u, id, b); }
  @Post('matches/:id/substitutions') @HttpCode(201) substitute(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.rallies.substitute(u, id, b); }
  @Put('matches/:id/positions') positions(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.volleyball.setPositions(u, id, b); }
  @Get('matches/:id/rallies/audit') audit(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Query() q: Record<string, any>) { return this.rallies.audit(u, id, parsePage(q)); }
  @Patch('matches/:id/rallies/:rallyId') editRally(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Param('rallyId', uuid()) rid: string, @Body() b: unknown) { return this.rallies.edit(u, id, rid, b); }

  @Post('matches/:id/submit') @HttpCode(200) submit(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.settle.submit(u, id, b); }
  @Post('matches/:id/confirm') @HttpCode(200) confirm(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string) { return this.settle.confirm(u, id); }
  @Post('matches/:id/dispute') @HttpCode(200) dispute(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.settle.dispute(u, id, b); }
  @Post('matches/:id/resolve') @HttpCode(200) resolve(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.settle.resolve(u, id, b); }

  @RateLimit(60, 60, 'match-player-search') @Get('match-players/search') search(@CurrentUser() u: AuthUser, @Query() q: Record<string, any>) { return this.stats.search(u, q); }
  @RateLimit(30, 60, 'user-lookup') @Get('users/lookup') lookup(@CurrentUser() u: AuthUser, @Query() q: Record<string, any>) { return this.stats.lookupUser(u, q); }
  @Get('match-players/recent') recent(@CurrentUser() u: AuthUser, @Query() q: Record<string, any>) { return this.stats.recent(u, q); }
  @Get('me/highlights') highlights(@CurrentUser() u: AuthUser) { return this.stats.highlights(u); }
  @Get('players/:id/career') career(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Query() q: Record<string, any>) { return this.stats.career(u, id, q); }
  @Get('players/:id/form') form(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Query() q: Record<string, any>) { return this.stats.form(u, id, q); }
  @Get('players/:id/h2h') h2h(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Query() q: Record<string, any>) { return this.stats.h2h(u, id, q); }
}
