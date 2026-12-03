import { describe, expect, it } from 'vitest';
import { BUILT_IN_HR_RULES, hrRulesOf } from './useHrRules';

const DEFAULTS = {
  walkRate: 38, walkCap: 1100, walkFallback: 700, tankDmgPool: 100, tankHealthPool: 200, doorPool: 500,
  pills: 0.25, revives: 0.25, pillStore: 50, holdPoints: 250, holdSecs: 75,
};
const SITE = { ...DEFAULTS, walkRate: 40, tankDmgPool: 150, tankHealthPool: 250, doorPool: 400, pills: 0.5, revives: 0.5 };

describe('hrRulesOf', () => {
  it('built-in numbers before anything loads, or from an older site without rules', () => {
    expect(hrRulesOf(null)).toBe(BUILT_IN_HR_RULES);
    expect(hrRulesOf({})).toBe(BUILT_IN_HR_RULES);
    expect(BUILT_IN_HR_RULES).toMatchObject({ ...DEFAULTS, full: 127.5, teamSize: 4, reviveStore: 60, source: 'built-in' });
  });

  it('the site\'s own set when the site sends it', () => {
    expect(hrRulesOf({ rules: DEFAULTS })).toMatchObject({ ...DEFAULTS, source: 'site' });
    expect(hrRulesOf({ rules: SITE })).toMatchObject({ ...SITE, full: 155, source: 'site' });
  });

  it('a set with a missing or non-finite number is not used', () => {
    const { walkRate: _w, ...missing } = SITE;
    expect(hrRulesOf({ rules: missing })).toBe(BUILT_IN_HR_RULES);
    expect(hrRulesOf({ rules: { ...DEFAULTS, doorPool: Number.NaN } })).toBe(BUILT_IN_HR_RULES);
  });
});
