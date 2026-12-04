import { createContext } from 'preact';
import { useContext } from 'preact/hooks';
import { api, type HrRuleNumbers } from '../api';
import { useFetch } from './useFetch';
import { HR2 } from '../../../src/altScore';

/** hr2's rule numbers as the public pages use them: the eleven settings plus
 *  the fixed numbers (team size, revive store) and a fresh survivor's points.
 *  Shaped like src/altScore.ts HR2, so code written against HR2 can take
 *  this instead. */
export interface HrRules extends HrRuleNumbers {
  reviveStore: number;
  teamSize: number;
  /** A fresh survivor's points: 100 + pills x pillStore + revives x reviveStore (127.5 by default). */
  full: number;
  /** 'site': the site's own rule set (src/altScoringReport.ts siteHrRules);
   *  'built-in': this build's own numbers (nothing loaded, or an older site). */
  source: 'site' | 'built-in';
}

const KEYS: readonly (keyof HrRuleNumbers)[] = [
  'walkRate', 'walkCap', 'walkFallback', 'tankDmgPool', 'tankHealthPool', 'doorPool',
  'pills', 'revives', 'pillStore', 'holdPoints', 'holdSecs',
];

/** The built-in numbers (src/altScore.ts HR2), the fallback for everything. */
export const BUILT_IN_HR_RULES: HrRules = withDerived(HR2, 'built-in');

function withDerived(n: HrRuleNumbers, source: HrRules['source']): HrRules {
  const nums = Object.fromEntries(KEYS.map((k) => [k, n[k]])) as unknown as HrRuleNumbers;
  return {
    ...nums, reviveStore: HR2.reviveStore, teamSize: HR2.teamSize, source,
    full: 100 + nums.pills * nums.pillStore + nums.revives * HR2.reviveStore,
  };
}

/** A set from the API when every number is there and finite, else null. */
function usable(n: Partial<HrRuleNumbers> | null | undefined): HrRuleNumbers | null {
  if (!n || typeof n !== 'object') return null;
  for (const k of KEYS) if (typeof n[k] !== 'number' || !Number.isFinite(n[k])) return null;
  return n as HrRuleNumbers;
}

type RulesBody = { rules?: Partial<HrRuleNumbers> | null } | null | undefined;

/** The rule numbers to show, from a /api/scoring/recent body: the site's own
 *  set (never a server's line), else the built-in numbers (an older site, a
 *  failed load, or before it loads). */
export function hrRulesOf(body: RulesBody): HrRules {
  const site = usable(body?.rules);
  return site ? withDerived(site, 'site') : BUILT_IN_HR_RULES;
}

/** The rule numbers in force, loaded on its own (one /api/scoring/recent
 *  read). A page that already loads that list passes its body to hrRulesOf
 *  instead. */
export function useHrRules(): HrRules {
  const res = useFetch((s) => api.scoringRecent(s), []);
  return hrRulesOf(res.data);
}

/** The rule numbers for the /scoring pictures (components/scoring/*): the
 *  page provides the set hrRulesOf gives it; with no provider (the Discord
 *  card script, a picture rendered on its own in a test) they draw with the
 *  built-in numbers. */
export const HrRulesContext = createContext<HrRules>(BUILT_IN_HR_RULES);

/** The rule numbers a /scoring picture draws with (see HrRulesContext). */
export function useHrRulesInScope(): HrRules {
  return useContext(HrRulesContext);
}
