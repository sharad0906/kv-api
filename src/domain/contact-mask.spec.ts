import { maskContact, MASK_TEXT } from './contact-mask';

describe('BR-50 contact masking', () => {
  it.each([
    ['call me on 9876543210', true],
    ['+91 98765 43210 works', true],
    ['my number is 98-7654-3210', true],
    ['see https://example.com/x', true],
    ['visit www.myacademy.in today', true],
    ['mail me at coach@example.com', true],
    ['coach at gmail dot com? no, myacademy.com', true],
    ['Batch fee is 2500 for 12 sessions', false],
    ['Can my 10 year old join on Saturday at 7?', false],
    ['I am 5.5 feet and 62 kg', false],
  ])('%s -> masked=%s', (t, m) => {
    const r = maskContact(t);
    expect(r.masked).toBe(m);
    if (m) expect(r.text).toContain(MASK_TEXT);
    else expect(r.text).toBe(t);
  });
  it('removes the contact itself', () => {
    expect(maskContact('call 9876543210 now').text).toBe(`call ${MASK_TEXT} now`);
    expect(maskContact('call 9876543210 now').text).not.toMatch(/\d{5}/);
  });
});
