import { Module } from '@nestjs/common';
import { BatchesModule } from '../batches/batches.module';
import { ReferenceModule } from '../reference/reference.module';
import { VenuesModule } from '../venues/venues.module';
import { CoachesPublicService } from './coaches-public.service';
import { SearchController } from './search.controller';
import { SearchService } from './search.service';

@Module({ imports: [BatchesModule, VenuesModule, ReferenceModule], controllers: [SearchController], providers: [SearchService, CoachesPublicService], exports: [SearchService] })
export class SearchModule {}
