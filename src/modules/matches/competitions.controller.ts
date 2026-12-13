import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { AuthUser, CurrentUser, Roles } from '../../common/auth';
import { parsePage } from '../../common/pagination';
import { CompetitionsService } from './competitions.service';
import { SelectorService } from './selector.service';
import { SessionsService } from './sessions.service';

const uuid = () => new ParseUUIDPipe();

@Controller()
export class CompetitionsController {
  constructor(private readonly comps: CompetitionsService, private readonly selector: SelectorService, private readonly sessions: SessionsService) {}

  @Get('competitions') list(@CurrentUser() u: AuthUser, @Query() q: Record<string, any>) { return this.comps.list(u, q, parsePage(q)); }
  @Post('competitions') @HttpCode(201) create(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.comps.create(u, b); }
  @Get('competitions/:id') get(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string) { return this.comps.get(u, id); }
  @Patch('competitions/:id') patch(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.comps.patch(u, id, b); }
  @Get('competitions/:id/entries') entries(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Query() q: Record<string, any>) { return this.comps.entries(u, id, q); }
  @Post('competitions/:id/entries') @HttpCode(201) enter(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.comps.enter(u, id, b); }
  @Delete('competitions/:id/entries') @HttpCode(204) async withdraw(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Query('entryId', uuid()) entryId: string) { await this.comps.withdraw(u, id, entryId); }
  @Post('competitions/:id/entries/:entryId/accept') @HttpCode(200) accept(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Param('entryId', uuid()) e: string) { return this.comps.acceptEntry(u, id, e); }
  @Post('competitions/:id/fixture') @HttpCode(201) generate(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.comps.generate(u, id, b); }
  @Get('competitions/:id/awards') awards(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string) { return this.comps.awards(u, id); }
  @Get('competitions/:id/fixture') fixture(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Query() q: Record<string, any>) { return this.comps.fixture(u, id, q); }

  @Get('admin/matches/disputes') @Roles('PLATFORM_ADMIN') disputes(@CurrentUser() u: AuthUser, @Query() q: Record<string, any>) { return this.comps.disputes(u, parsePage(q)); }

  @Post('selector/apply') @HttpCode(201) apply(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.selector.apply(u, b); }
  @Get('admin/selectors') @Roles('PLATFORM_ADMIN') adminList(@Query('status') s?: string) { return this.selector.adminList(s); }
  @Post('admin/selectors/:userId/verify') @Roles('PLATFORM_ADMIN') @HttpCode(200) verify(@CurrentUser() u: AuthUser, @Param('userId', uuid()) id: string, @Body() b: unknown) { return this.selector.verify(u, id, b); }

  @Get('selector/players') @Roles('SELECTOR') players(@CurrentUser() u: AuthUser, @Query() q: Record<string, any>) { return this.selector.players(u, q, parsePage(q)); }
  @Get('selector/shortlists') @Roles('SELECTOR') lists(@CurrentUser() u: AuthUser) { return this.selector.lists(u); }
  @Post('selector/shortlists') @Roles('SELECTOR') @HttpCode(201) createList(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.selector.createList(u, b); }
  @Patch('selector/shortlists/:id') @Roles('SELECTOR') patchList(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.selector.patchList(u, id, b); }
  @Delete('selector/shortlists/:id') @Roles('SELECTOR') @HttpCode(204) async delList(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string) { await this.selector.deleteList(u, id); }
  @Get('selector/shortlists/:id/players') @Roles('SELECTOR') listPlayers(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string) { return this.selector.listPlayers(u, id); }
  @Post('selector/shortlists/:id/players') @Roles('SELECTOR') @HttpCode(201) addPlayer(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.selector.addPlayer(u, id, b); }
  @Delete('selector/shortlists/:id/players') @Roles('SELECTOR') @HttpCode(204) async rmPlayer(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Query('playerId', uuid()) pid: string) { await this.selector.removePlayer(u, id, pid); }

  @Post('selector/contact-requests') @Roles('SELECTOR') @HttpCode(201) requestContact(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.selector.requestContact(u, b); }
  @Get('selector/contact-requests') @Roles('SELECTOR') myRequests(@CurrentUser() u: AuthUser) { return this.selector.myRequests(u); }
  @Get('me/contact-requests') inbox(@CurrentUser() u: AuthUser, @Query('status') s?: string) { return this.selector.inbox(u, s); }
  @Post('contact-requests/:id/respond') @HttpCode(200) respond(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.selector.respond(u, id, b); }

  @Get('sessions') mySessions(@CurrentUser() u: AuthUser) { return this.sessions.mine(u); }
  @Post('sessions') @HttpCode(201) createSession(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.sessions.create(u, b); }
  @Get('sessions/:id') getSession(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string) { return this.sessions.get(u, id); }
  @Patch('sessions/:id') patchSession(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.sessions.patch(u, id, b); }
  @Post('sessions/:id/close') @HttpCode(200) closeSession(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string) { return this.sessions.close(u, id); }
  @Post('sessions/:id/reopen') @HttpCode(200) reopen(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string) { return this.sessions.reopen(u, id); }
  @Post('sessions/:id/clone') @HttpCode(201) clone(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.sessions.clone(u, id, b); }
  @Post('sessions/:id/members') @HttpCode(201) invite(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.sessions.invite(u, id, b); }
  @Patch('sessions/:id/members/:userId') respondMember(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Param('userId', uuid()) uid: string, @Body() b: unknown) { return this.sessions.respond(u, id, uid, b); }
  @Delete('sessions/:id/members/:userId') removeMember(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Param('userId', uuid()) uid: string) { return this.sessions.remove(u, id, uid); }
  @Post('sessions/:id/matches') @HttpCode(201) queue(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Body() b: any) { return this.sessions.queue(u, id, b); }
  @Patch('sessions/:id/matches') reorder(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.sessions.reorder(u, id, b); }
  @Post('sessions/:id/follow') @HttpCode(201) followSession(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string) { return this.sessions.followSession(u, id); }
  @Delete('sessions/:id/follow') @HttpCode(204) async unfollowSession(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string) { await this.sessions.unfollow(u, 'SESSION', id); }
  @Post('competitions/:id/follow') @HttpCode(201) followComp(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string) { return this.sessions.followCompetition(u, id); }
  @Delete('competitions/:id/follow') @HttpCode(204) async unfollowComp(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string) { await this.sessions.unfollow(u, 'TOURNAMENT', id); }
  @Post('users/:id/follow') @HttpCode(201) followUser(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string) { return this.sessions.followUser(u, id); }
  @Delete('users/:id/follow') @HttpCode(204) async unfollowUser(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string) { await this.sessions.unfollow(u, 'USER', id); }
  @Get('follows') follows(@CurrentUser() u: AuthUser) { return this.sessions.follows(u); }
}
