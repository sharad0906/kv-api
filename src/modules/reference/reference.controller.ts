import { RateLimit } from '../../common/rate-limit';
import { Body, Controller, Get, HttpCode, Post, Query } from '@nestjs/common';
import { AuthUser, CurrentUser, Public } from '../../common/auth';
import { ReferenceService } from './reference.service';

@Controller()
export class ReferenceController {
  constructor(private readonly ref: ReferenceService) {}
  @Public() @Get('cities') cities() { return this.ref.cities(); }
  @Public() @RateLimit(60, 60, 'geo') @Get('geo/resolve') geo(@Query('lat') lat?: string, @Query('lng') lng?: string) { return this.ref.resolveGeo(lat, lng); }
  @Public() @Get('sports') sports(@Query('cityId') cityId?: string) { return this.ref.sports(cityId); }
  @Post('sport-requests') @HttpCode(201) sportRequest(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.ref.createSportRequest(u.id, b); }
  @RateLimit(30, 600, 'upload') @Post('uploads') @HttpCode(201) upload(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.ref.presignUpload(u.id, b); }
}
