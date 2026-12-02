import { RateLimit } from '../../common/rate-limit';
import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { AuthUser, CurrentUser, Roles } from '../../common/auth';
import { parsePage } from '../../common/pagination';
import { ReviewsService } from './reviews.service';

@Controller()
export class ReviewsController {
  constructor(private readonly reviews: ReviewsService) {}

  @RateLimit(10, 3600, 'review-create') @Post('reviews') @HttpCode(201) create(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.reviews.create(u, b); }
  @Patch('reviews/:id') edit(@CurrentUser() u: AuthUser, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.reviews.edit(u, id, b); }
  @Post('reviews/:id/reply') @Roles('COACH') @HttpCode(200) reply(@CurrentUser() u: AuthUser, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.reviews.reply(u, id, b); }

  @Get('admin/reviews') @Roles('PLATFORM_ADMIN') adminList(@Query() q: Record<string, any>) { return this.reviews.adminList(q.status, parsePage(q)); }
  @Post('admin/reviews/:id/moderate') @Roles('PLATFORM_ADMIN') @HttpCode(200) moderate(@CurrentUser() u: AuthUser, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.reviews.moderate(u, id, b); }
  @Get('admin/reports') @Roles('PLATFORM_ADMIN') reports(@Query('status') status?: string) { return this.reviews.adminReports(status); }
  @Post('admin/reports/:id/resolve') @Roles('PLATFORM_ADMIN') @HttpCode(204) async resolve(@CurrentUser() u: AuthUser, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { await this.reviews.resolveReport(u, id, b); }
}
