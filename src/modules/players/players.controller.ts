import { Body, Controller, Delete, Get, Headers, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Req } from '@nestjs/common';
import { AuthUser, CurrentUser, Roles } from '../../common/auth';
import { PlayersService } from './players.service';

@Controller('players')
export class PlayersController {
  constructor(private readonly players: PlayersService) {}
  @Get() list(@CurrentUser() u: AuthUser) { return this.players.listOwned(u.id); }
  @Post() @Roles('PARENT') @HttpCode(201) create(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.players.createChild(u, b); }
  @Get(':id') get(@CurrentUser() u: AuthUser, @Param('id', new ParseUUIDPipe()) id: string) { return this.players.get(u, id); }
  @Patch(':id') patch(@CurrentUser() u: AuthUser, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.players.update(u, id, b); }
  @Put(':id/sports/:sportCode') @HttpCode(204)
  async putSport(@CurrentUser() u: AuthUser, @Param('id', new ParseUUIDPipe()) id: string, @Param('sportCode') code: string, @Body() b: unknown) { await this.players.putSport(u, id, code, b); }
  @Delete(':id/sports/:sportCode') @HttpCode(204)
  async removeSport(@CurrentUser() u: AuthUser, @Param('id', new ParseUUIDPipe()) id: string, @Param('sportCode') code: string) { await this.players.removeSport(u, id, code); }
  @Get(':id/consents') consents(@CurrentUser() u: AuthUser, @Param('id', new ParseUUIDPipe()) id: string) { return this.players.getConsents(u, id); }
  @Post(':id/consents') @HttpCode(201)
  setConsents(@CurrentUser() u: AuthUser, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown, @Req() req: any, @Headers('x-device-id') device?: string) {
    return this.players.setConsents(u, id, b, req.ip, device);
  }
}
