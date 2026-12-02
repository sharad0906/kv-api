import { RateLimit } from '../../common/rate-limit';
import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { AuthUser, CurrentUser } from '../../common/auth';
import { parsePage } from '../../common/pagination';
import { ChatService } from './chat.service';

@Controller()
export class ChatController {
  constructor(private readonly chat: ChatService) {}

  @Get('chat/threads') list(@CurrentUser() u: AuthUser, @Query() q: Record<string, any>) { return this.chat.list(u, parsePage(q)); }
  @RateLimit(20, 3600, 'chat-start') @Post('chat/threads') @HttpCode(201) start(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.chat.start(u, b); }
  @Get('chat/threads/:id/messages') messages(@CurrentUser() u: AuthUser, @Param('id', new ParseUUIDPipe()) id: string, @Query() q: Record<string, any>) { return this.chat.messages(u, id, parsePage(q)); }
  @RateLimit(30, 60, 'chat-send') @Post('chat/threads/:id/messages') @HttpCode(201) send(@CurrentUser() u: AuthUser, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.chat.send(u, id, b); }
  @Post('chat/threads/:id/read') @HttpCode(204) async read(@CurrentUser() u: AuthUser, @Param('id', new ParseUUIDPipe()) id: string) { await this.chat.markRead(u, id); }
  @RateLimit(10, 3600, 'report') @Post('reports') @HttpCode(201) async report(@CurrentUser() u: AuthUser, @Body() b: unknown) { await this.chat.report(u, b); }
}
