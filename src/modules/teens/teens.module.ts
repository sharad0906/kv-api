import { Module } from '@nestjs/common';
import { MeModule } from '../me/me.module';
import { TeensController } from './teens.controller';
import { TeensService } from './teens.service';

@Module({ imports: [MeModule], controllers: [TeensController], providers: [TeensService], exports: [TeensService] })
export class TeensModule {}
