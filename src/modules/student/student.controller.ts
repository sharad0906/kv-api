import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Put, Query } from '@nestjs/common';
import { AuthUser, CurrentUser } from '../../common/auth';
import { StudentService } from './student.service';

@Controller('me')
export class StudentController {
  constructor(private readonly student: StudentService) {}
  @Get('sessions') sessions(@CurrentUser() u: AuthUser, @Query() q: Record<string, any>) { return this.student.sessions(u, q); }
  @Get('home') home(@CurrentUser() u: AuthUser) { return this.student.home(u); }
  @Get('favourites') favourites(@CurrentUser() u: AuthUser) { return this.student.listFavourites(u); }
  @Put('favourites/:coachId') @HttpCode(204)
  async save(@CurrentUser() u: AuthUser, @Param('coachId', new ParseUUIDPipe()) id: string, @Body() b: unknown) { await this.student.saveFavourite(u, id, b); }
  @Delete('favourites/:coachId') @HttpCode(204)
  async remove(@CurrentUser() u: AuthUser, @Param('coachId', new ParseUUIDPipe()) id: string) { await this.student.removeFavourite(u, id); }
}
