import { checkEligibility } from './eligibility';

describe('eligibility (age + gender)', () => {
  const batch = (gender: any) => ({ minAge: 10, maxAge: 16, gender });
  it('age bounds are inclusive', () => {
    expect(checkEligibility({ age: 10, gender: 'MALE' }, batch('OPEN'))).toBeNull();
    expect(checkEligibility({ age: 16, gender: 'MALE' }, batch('OPEN'))).toBeNull();
    expect(checkEligibility({ age: 9, gender: 'MALE' }, batch('OPEN'))).toBe('NOT_ELIGIBLE_AGE');
    expect(checkEligibility({ age: 17, gender: 'MALE' }, batch('OPEN'))).toBe('NOT_ELIGIBLE_AGE');
  });
  it('gendered batches', () => {
    expect(checkEligibility({ age: 12, gender: 'FEMALE' }, batch('GIRLS'))).toBeNull();
    expect(checkEligibility({ age: 12, gender: 'MALE' }, batch('GIRLS'))).toBe('NOT_ELIGIBLE_GENDER');
    expect(checkEligibility({ age: 12, gender: 'MALE' }, batch('BOYS'))).toBeNull();
    expect(checkEligibility({ age: 12, gender: 'UNDISCLOSED' }, batch('MEN'))).toBe('NOT_ELIGIBLE_GENDER');
    expect(checkEligibility({ age: 12, gender: 'OTHER' }, batch('OPEN'))).toBeNull();
  });
  it('age is checked before gender', () => {
    expect(checkEligibility({ age: 30, gender: 'MALE' }, batch('GIRLS'))).toBe('NOT_ELIGIBLE_AGE');
  });
});
