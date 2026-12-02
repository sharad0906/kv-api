import { hasProfanity } from './profanity';

describe('BR-31 profanity filter', () => {
  it.each(['What a sh1t coach', 'fuuuuck this', 'total BITCH', 'you are a madarchod', 'f u c k'])('flags %s', (t) => expect(hasProfanity(t)).toBe(true));
  it.each(['Great coach, my son loves the sessions', 'Scunthorpe classic assessment', 'Dickson was the best captain', 'Passionate and patient'])('allows %s', (t) => expect(hasProfanity(t)).toBe(false));
  it('handles empty', () => expect(hasProfanity(undefined)).toBe(false));
});
