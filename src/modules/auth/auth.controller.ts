import { Body, Controller, HttpCode, Post, Req } from '@nestjs/common';
import { z } from 'zod';
import { AuthUser, CurrentUser, Public } from '../../common/auth';
import { parse } from '../../common/validation';
import { AuthService } from './auth.service';

const phone = z.string().regex(/^[6-9][0-9]{9}$/, 'Enter a 10-digit Indian mobile number');
const otpBody = z.object({ phone });
const verifyBody = z.object({ phone, otp: z.string().regex(/^[0-9]{6}$/, 'OTP must be 6 digits'), deviceId: z.string().max(200).optional() });
const refreshBody = z.object({ refreshToken: z.string().min(10).max(200) });

@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public() @Post('otp') @HttpCode(202)
  otp(@Body() body: unknown, @Req() req: any) {
    return this.auth.sendOtp(parse(otpBody, body).phone, req.ip);
  }

  @Public() @Post('verify') @HttpCode(200)
  verify(@Body() body: unknown, @Req() req: any) {
    const b = parse(verifyBody, body);
    return this.auth.verify(b.phone, b.otp, b.deviceId, req.ip);
  }

  @Public() @Post('refresh') @HttpCode(200)
  refresh(@Body() body: unknown) {
    return this.auth.refresh(parse(refreshBody, body).refreshToken);
  }

  @Post('logout') @HttpCode(204)
  async logout(@CurrentUser() user: AuthUser) {
    await this.auth.logout(user.sid);
  }
}
