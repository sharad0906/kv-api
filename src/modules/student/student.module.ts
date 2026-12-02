import { Module } from '@nestjs/common';
import { EnrolmentsModule } from '../enrolments/enrolments.module';
import { SearchModule } from '../search/search.module';
import { StudentController } from './student.controller';
import { StudentService } from './student.service';

@Module({ imports: [EnrolmentsModule, SearchModule], controllers: [StudentController], providers: [StudentService] })
export class StudentModule {}
