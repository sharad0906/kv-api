import { Module } from '@nestjs/common';
import { CoachModule } from '../coach/coach.module';
import { AdminController } from './admin.controller';
import { AdminConfigService } from './admin-config.service';
import { AdminService } from './admin.service';

@Module({ imports: [CoachModule], controllers: [AdminController], providers: [AdminService, AdminConfigService] })
export class AdminModule {}
