import { expect, test } from 'vitest';

import { completeWebAddress, webAddressError } from './web-address';

test('adds a missing https://', () => {
  expect(completeWebAddress(' mychurch.org/a ')).toBe('https://mychurch.org/a');
  expect(completeWebAddress('http://mychurch.org')).toBe('http://mychurch.org');
  expect(completeWebAddress('  ')).toBe('');
  expect(completeWebAddress('@grace.church')).toBe('@grace.church');
});

test('explains an address the server would refuse', () => {
  expect(webAddressError('')).toBeUndefined();
  expect(webAddressError('https://mychurch.org')).toBeUndefined();
  expect(webAddressError('mychurch.org')).toBeDefined();
  expect(webAddressError('https://mychurch')).toBeDefined();
  expect(webAddressError('@grace.church')).toBeDefined();
  expect(webAddressError('https://@grace.church')).toBeDefined();
  expect(webAddressError('https://pastor@gmail.com')).toBeDefined();
  expect(webAddressError('https://youtube.com/@grace')).toBeUndefined();
  expect(webAddressError('javascript:alert(1)')).toBeDefined();
});
