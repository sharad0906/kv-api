import { Body, Controller, Get, HttpCode, Post, Put, Query } from '@nestjs/common';
import { AuthUser, CurrentUser } from '../../common/auth';
import { NotificationsService } from './notifications.service';

@Controller()
export class NotificationsController {
  constructor(private readonly n: NotificationsService) {}
  @Get('notifications') list(@CurrentUser() u: AuthUser, @Query() q: Record<string, any>) { return this.n.list(u.id, q); }
  @Post('notifications/read-all') @HttpCode(204) async readAll(@CurrentUser() u: AuthUser) { await this.n.readAll(u.id); }
  @Get('me/notification-prefs') prefs(@CurrentUser() u: AuthUser) { return this.n.getPrefs(u.id); }
  @Put('me/notification-prefs') @HttpCode(204) async setPrefs(@CurrentUser() u: AuthUser, @Body() b: unknown) { await this.n.setPrefs(u.id, b); }
}
