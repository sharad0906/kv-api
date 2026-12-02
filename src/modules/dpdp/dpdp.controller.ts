import { Controller, Get } from '@nestjs/common';
import { AuthUser, CurrentUser } from '../../common/auth';
import { DpdpService } from './dpdp.service';

@Controller('me')
export class DpdpController {
  constructor(private readonly dpdp: DpdpService) {}
  /** DPDP data principal right: everything we hold about the caller and their children, as JSON. */
  @Get('data-export') export(@CurrentUser() u: AuthUser) { return this.dpdp.exportData(u); }
}
