import { describe, expect, it } from 'vitest';

import { keywordKey, singularize } from './singularize';

describe('singularize', () => {
  it.each([
    ['gifts', 'gift'],
    ['churches', 'church'],
    ['crosses', 'cross'],
    ['heresies', 'heresy'],
    ['houses', 'house'],
    ["spirit's", 'spirit'],
    ['spirit’s', 'spirit'],
    ["apostles'", 'apostle'],
  ])('reduces %s to %s', (plural, singular) => {
    expect(singularize(plural)).toBe(singular);
    expect(singularize(singular)).toBe(singular);
  });

  it.each([
    'righteousness',
    'jesus',
    'exegesis',
    'his',
    'gas',
    'theses',
    'gracias',
    'dios',
    'logos',
    'ares',
  ])('leaves %s alone', (word) => expect(singularize(word)).toBe(word));

  it('keeps related words apart', () => {
    expect(singularize('singleness')).not.toBe(singularize('single'));
    expect(singularize('imputation')).not.toBe(singularize('imputed'));
  });
});

describe('keywordKey', () => {
  it('ignores number in the last word only', () => {
    const key = (text: string) => keywordKey(text.split(' ')).join(' ');
    expect(key('false teachers')).toBe(key('false teacher'));
    expect(key('sons of god')).not.toBe(key('son of god'));
    expect(key('god’s love')).toBe(key("god's love"));
  });
});
