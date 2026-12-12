import { Module } from '@nestjs/common';
import { MeController } from './me.controller';
import { MeService } from './me.service';

import { MatchesModule } from '../matches/matches.module';

@Module({ imports: [MatchesModule], controllers: [MeController], providers: [MeService], exports: [MeService] })
export class MeModule {}
