import { useEffect } from 'preact/hooks';
import { useLocation } from 'preact-iso';
import { Empty, Panel } from '../components/bits';
import { PageHeader } from '../components/PageHeader';
import type { Session } from '../hooks/useLiveState';
import { BALANCE_TABS, PEOPLE_TABS, SETUP_TABS, deskItems, legacyRedirect, sectionHeading, parseAdminPath, ticketUrl } from './admin/adminRoutes';
import { AdminLive } from './admin/AdminLive';
import { AdminTickets } from './admin/AdminTickets';
import { AdminCalls } from './admin/AdminCalls';
import { StaffGuide } from './admin/StaffGuide';
import { AdminTicket } from './admin/AdminTicket';
import { AdminSettings } from './admin/AdminSettings';
import { AdminAudit } from './admin/AdminAudit';
import { AdminSeasons } from './admin/AdminSeasons';
import { AdminNews } from './admin/AdminNews';
import { AdminVault } from './admin/AdminVault';
import { AdminPatches } from './admin/AdminPatches';
import { Compare } from './admin/balance/Compare';
import { AdminFleet } from './admin/AdminFleet';
import { AdminDeploy } from './admin/AdminDeploy';
import { Knobs } from './admin/balance/Knobs';
import { Values } from './admin/balance/Values';
import { Looks } from './admin/balance/Looks';
import { TeamBalance } from './admin/balance/TeamBalance';
import { AltScoring } from './admin/balance/AltScoring';
import { AdminCampaigns } from './admin/AdminCampaigns';
import { PeopleSearch } from './admin/PeopleSearch';
import { NeedsALook } from './admin/NeedsALook';
import { PeopleBans } from './admin/PeopleBans';
import { PeopleAlts } from './admin/PeopleAlts';
import { PeoplePings } from './admin/PeoplePings';
import { PeopleAppeals } from './admin/PeopleAppeals';
import { AdminAppeal } from './admin/AdminAppeal';
import { PlayerFile } from './admin/file/PlayerFile';
import { EventsDesk } from './admin/events/EventsDesk';
import { EventEditor } from './admin/events/EventEditor';
import { AdminRulesets } from './admin/rulesets/AdminRulesets';
import { AdminGameConfigs } from './admin/rulesets/AdminGameConfigs';

/**
 * Desk and section navigation, in the site's tab and chip shapes.
 *
 * Links rather than the Tabs component's buttons, because every screen is a
 * URL now: these can be middle-clicked into a new tab, copied out of the
 * address bar and followed back. preact-iso intercepts the plain click, so
 * the panel is still one page. role="tab" is what they are to a screen
 * reader either way.
 */
function LinkTabs({ items, active, label, stripClass, itemClass, activeClass }: {
  items: readonly { key: string; label: string; path: string }[];
  active: string;
  label: string;
  stripClass: string;
  itemClass: string;
  activeClass: string;
}) {
  return (
    <nav class={stripClass} role="tablist" aria-label={label}>
      {items.map((t) => (
        <a
          key={t.key}
          role="tab"
          href={t.path}
          aria-selected={t.key === active}
          class={t.key === active ? `${itemClass} ${activeClass}` : itemClass}
        >
          {t.label}
        </a>
      ))}
    </nav>
  );
}

const NoSuchPage = () => <Panel><Empty>No such page in the panel.</Empty></Panel>;

/**
 * The staff panel: three desks, and the URL says which screen you are on.
 *
 * The tab state used to live in component memory, so nobody could link
 * anyone to what they were looking at and the back button left the panel.
 * Every screen is a path now, and the shell is only a switch over it.
 *
 * Setup holds today's screens unchanged; its own plan regroups them and adds
 * the Servers and Staff sections, so nothing here is its final shape.
 *
 * The server enforces every route behind this. The guard here only spares
 * somebody a page of refusals.
 */
export function Admin({ session }: { session: Session }) {
  const { path, route } = useLocation();
  const isAdmin = session.kind === 'active' && session.me.isAdmin;
  const isStaff = isAdmin || (session.kind === 'active' && session.me.isMod === true);
  const target = isStaff ? legacyRedirect(path, location.search, isAdmin) : null;
  useEffect(() => { if (target) route(target, true); }, [target]);

  if (session.kind === 'loading') return <div class="page page--admin" />;
  if (session.kind !== 'active' || !isStaff) {
    return (
      <div class="page page--list">
        <Panel><Empty>Staff only.</Empty></Panel>
      </div>
    );
  }
  // One frame of nothing while the redirect lands, rather than mounting a
  // screen that is about to be replaced and firing its requests.
  if (target) return <div class="page page--admin" />;

  const me = session.me.steamid;
  const r = parseAdminPath(path, { isAdmin });
  const sections = r.desk === 'people' ? PEOPLE_TABS : r.desk === 'setup' ? SETUP_TABS : r.desk === 'balance' ? BALANCE_TABS : [];
  // A file belongs under Players and a ticket under Tickets, so the strip
  // keeps a highlight while you are inside one.
  const activeSection = r.section === 'file' ? 'search' : r.section === 'ticket' ? 'tickets' : r.section === 'appeal' ? 'appeals' : r.section;

  const desks = deskItems(isAdmin);
  const heading = sectionHeading(r.desk, r.section);
  const deskLabel = desks.find((d) => d.key === r.desk)?.label;

  return (
    <div class="page page--admin">
      <PageHeader
        eyebrow={`${isAdmin ? 'Admin' : 'Moderation'}${deskLabel ? ` · ${deskLabel}` : ''}`}
        title={heading.title}
        aside={<LinkTabs items={desks} active={r.desk} label="Desks"
          stripClass="tabs admhead__desks" itemClass="tabs__tab" activeClass="is-active" />}
      >
        {heading.intro && <p class="admhead__intro">{heading.intro}</p>}
      </PageHeader>
      {sections.length > 0 && (
        <LinkTabs items={sections} active={activeSection} label={`${r.desk} sections`}
          stripClass="admin-sections admhead__sections" itemClass="chip" activeClass="is-on" />
      )}
      <div class="admin-body">
        {r.desk === 'live' && <AdminLive isAdmin={isAdmin} />}
        {r.desk === 'people' && r.section === 'search' && <PeopleSearch />}
        {r.desk === 'people' && r.section === 'file' && <PlayerFile steamid={r.param!} me={me} />}
        {r.desk === 'people' && r.section === 'review' && <NeedsALook isAdmin={isAdmin} />}
        {r.desk === 'people' && r.section === 'bans' && <PeopleBans />}
        {r.desk === 'people' && r.section === 'alts' && <PeopleAlts isAdmin={isAdmin} />}
        {r.desk === 'people' && r.section === 'pings' && <PeoplePings />}
        {r.desk === 'people' && r.section === 'tickets' && <AdminTickets onOpen={(id) => route(ticketUrl(id))} />}
        {r.desk === 'people' && r.section === 'calls' && <AdminCalls />}
        {r.desk === 'people' && r.section === 'appeals' && <PeopleAppeals />}
        {r.desk === 'people' && r.section === 'appeal' && <AdminAppeal key={r.param} id={Number(r.param)} />}
        {r.desk === 'people' && r.section === 'guide' && <StaffGuide />}
        {r.desk === 'people' && r.section === 'ticket' && (
          <AdminTicket
            key={r.param}
            id={Number(r.param)}
            onBack={() => route('/admin/people/tickets')}
            onOpen={(id) => route(ticketUrl(id))}
          />
        )}
        {r.desk === 'events' && r.section === 'list' && <EventsDesk canEdit={isAdmin} />}
        {r.desk === 'events' && r.section === 'event' && <EventEditor key={r.param} id={Number(r.param)} canEdit={isAdmin} />}
        {r.desk === 'setup' && r.section === 'campaigns' && <AdminCampaigns />}
        {r.desk === 'setup' && r.section === 'fleet' && <AdminFleet />}
        {r.desk === 'setup' && r.section === 'deploy' && <AdminDeploy />}
        {r.desk === 'setup' && r.section === 'seasons' && <AdminSeasons />}
        {r.desk === 'setup' && r.section === 'news' && <AdminNews />}
        {r.desk === 'setup' && r.section === 'vault' && <AdminVault />}
        {r.desk === 'setup' && r.section === 'rulesets' && <AdminRulesets />}
        {r.desk === 'setup' && r.section === 'configs' && <AdminGameConfigs />}
        {r.desk === 'setup' && r.section === 'settings' && <AdminSettings />}
        {r.desk === 'setup' && r.section === 'audit' && <AdminAudit />}
        {r.desk === 'balance' && r.section === 'compare' && <Compare />}
        {r.desk === 'balance' && r.section === 'patches' && <AdminPatches />}
        {r.desk === 'balance' && r.section === 'knobs' && <Knobs />}
        {r.desk === 'balance' && r.section === 'values' && <Values />}
        {r.desk === 'balance' && r.section === 'looks' && <Looks />}
        {r.desk === 'balance' && r.section === 'teams' && <TeamBalance />}
        {r.desk === 'balance' && r.section === 'alt' && <AltScoring />}
        {/* A desk that does not exist, or a section of one that does not.
            Either way the panel says so rather than showing an empty page. */}
        {r.section === 'unknown' && <NoSuchPage />}
      </div>
    </div>
  );
}
