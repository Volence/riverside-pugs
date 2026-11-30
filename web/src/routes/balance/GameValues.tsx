import { api } from '../../api';
import { useFetch } from '../../hooks/useFetch';
import { Empty } from '../../components/bits';
import { PageHeader } from '../../components/PageHeader';
import { SectionTabs, NEWS_SECTION } from '../../components/SectionTabs';
import { GameValuesView } from './GameValuesView';

/** The public Game values page: what every balance setting is right now, the
 *  vanilla L4D1 value beside it, and the rules our plugins add. */
export function GameValues() {
  const { data, error } = useFetch((s) => api.gameValues(s), []);
  return (
    <div class="page page--list">
      <SectionTabs section={NEWS_SECTION} active="values" />
      <PageHeader eyebrow="Balance" title="Game values">
        <p>
          Every balance setting as our servers run it, next to the vanilla Left 4 Dead value. Changes
          from vanilla are listed first in each group and highlighted. Recent balance updates are covered
          in <a href="/patch-notes">Patch notes</a>.
        </p>
      </PageHeader>
      {error ? <Empty>Could not load the game values.</Empty>
        : !data ? <Empty>Loading...</Empty>
        : <GameValuesView data={data} admin={false} />}
    </div>
  );
}
