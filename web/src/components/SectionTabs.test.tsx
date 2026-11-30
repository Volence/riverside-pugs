import { describe, it, expect, afterEach } from 'vitest';
import { cleanup, render, screen } from '@testing-library/preact';
import { NEWS_SECTION, STATS_SECTION, WATCH_SECTION, SectionTabs, sectionTabFor } from './SectionTabs';

afterEach(cleanup);

describe('SectionTabs', () => {
  it('links each page of the section at its own route, and marks only the active one', () => {
    render(<SectionTabs section={NEWS_SECTION} active="values" />);
    const links = screen.getAllByRole('link') as HTMLAnchorElement[];
    expect(links.map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['News', '/news'], ['Game values', '/balance/values'],
    ]);
    expect(links.filter((a) => a.getAttribute('aria-current') === 'page').map((a) => a.textContent)).toEqual(['Game values']);
    expect(screen.getByRole('navigation', { name: 'News' })).toBeTruthy();
  });
});

describe('sectionTabFor', () => {
  it('maps every route of a section to its tab, posts and Game values included', () => {
    expect(sectionTabFor(NEWS_SECTION, '/news')).toBe('news');
    expect(sectionTabFor(NEWS_SECTION, '/news/12')).toBe('news');
    expect(sectionTabFor(NEWS_SECTION, '/patch-notes')).toBe('news');
    expect(sectionTabFor(NEWS_SECTION, '/balance/values')).toBe('values');
    expect(sectionTabFor(STATS_SECTION, '/matches')).toBe('matches');
    expect(sectionTabFor(STATS_SECTION, '/maps')).toBe('campaigns');
    expect(sectionTabFor(WATCH_SECTION, '/live')).toBe('live');
    expect(sectionTabFor(WATCH_SECTION, '/streams')).toBe('streams');
    expect(sectionTabFor(WATCH_SECTION, '/clips')).toBe('clips');
  });

  it('knows nothing outside the section', () => {
    expect(sectionTabFor(NEWS_SECTION, '/newsletter')).toBeNull();
    expect(sectionTabFor(STATS_SECTION, '/match/4')).toBeNull();
    expect(sectionTabFor(STATS_SECTION, '/custom-campaigns')).toBeNull();
  });
});
