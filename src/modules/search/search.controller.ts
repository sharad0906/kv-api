import { RateLimit } from '../../common/rate-limit';
import { Controller, Get, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { AuthUser, CurrentUser } from '../../common/auth';
import { CoachesPublicService } from './coaches-public.service';
import { SearchService } from './search.service';

@Controller()
export class SearchController {
  constructor(private readonly search: SearchService, private readonly pub: CoachesPublicService) {}
  @RateLimit(120, 60, 'search') @Get('search/coaches') coaches(@Query() q: Record<string, any>) { return this.search.searchCoaches(q); }
  @Get('coaches/:id') profile(@CurrentUser() u: AuthUser, @Param('id', new ParseUUIDPipe()) id: string) { return this.pub.profile(u, id); }
  @Get('coaches/:id/batches') batches(@CurrentUser() u: AuthUser, @Param('id', new ParseUUIDPipe()) id: string, @Query('sportCode') sportCode?: string) { return this.pub.listBatches(u, id, sportCode); }
  @Get('coaches/:id/slots') slots(@Param('id', new ParseUUIDPipe()) id: string, @Query() q: Record<string, any>) { return this.pub.listSlots(id, q); }
  @Get('coaches/:id/reviews') reviews(@Param('id', new ParseUUIDPipe()) id: string, @Query() q: Record<string, any>) { return this.pub.listReviews(id, q); }
}
