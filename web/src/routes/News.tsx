import { useLocation } from 'preact-iso';
import { newsApi, NEWS_BODY_MAX, ApiError, type NewsKind, type NewsPost } from '../api';
import { useFetch } from '../hooks/useFetch';
import { Empty, Panel } from '../components/bits';
import { PageHeader } from '../components/PageHeader';
import { SectionTabs, NEWS_SECTION } from '../components/SectionTabs';
import { RichText } from '../components/RichText';
import { localizeDiscordTimes } from '../richText';

export const NEWS_KIND_LABEL: Record<NewsKind, string> = { news: 'News', patch: 'Patch notes' };

/** "Oct 21, 2026" in the reader's own time zone. */
export function newsDate(iso: string): string {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? iso : new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function Meta({ post }: { post: Pick<NewsPost, 'kind' | 'publishedAt' | 'author'> }) {
  return (
    <p class="news__meta">
      <span class={`news__kind news__kind--${post.kind}`}>{NEWS_KIND_LABEL[post.kind]}</span>
      <time dateTime={post.publishedAt}>{newsDate(post.publishedAt)}</time>
      {post.author && <span class="muted">by <a href={`/player/${encodeURIComponent(post.author.steamid)}`}>{post.author.name}</a></span>}
    </p>
  );
}

/** /news: every published post, newest first, ten to a page (?page=2).
 *  Supports ?kind=news or ?kind=patch, and /patch-notes passes kind="patch". */
export function News({ kind }: { kind?: NewsKind } = {}) {
  const { query } = useLocation();
  const page = Math.max(1, Math.floor(Number(query.page) || 1));
  const activeKind: NewsKind | undefined = kind ?? (query.kind === 'news' || query.kind === 'patch' ? query.kind : undefined);
  const { data, error } = useFetch((s) => newsApi.list(s, page, undefined, activeKind), [page, activeKind]);
  const base = kind === 'patch' ? '/patch-notes' : '/news';
  const pageHref = (n: number) => {
    const params = new URLSearchParams();
    if (!kind && activeKind) params.set('kind', activeKind);
    if (n > 1) params.set('page', String(n));
    const qs = params.toString();
    return qs ? `${base}?${qs}` : base;
  };
  return (
    <div class="page page--news">
      <SectionTabs section={NEWS_SECTION} active="news" />
      {activeKind === 'patch' ? (
        <PageHeader eyebrow="Riverside" title="Patch notes">
          <p>What changed and why, in plain words. See <a href="/balance/values">Game values</a> for every live balance setting next to vanilla.</p>
        </PageHeader>
      ) : <PageHeader eyebrow="Riverside" title="News" />}
      <nav class="news__filter" aria-label="Filter posts">
        <a class={`chip${!activeKind ? ' is-on' : ''}`} href="/news" aria-current={!activeKind ? 'true' : undefined}>All</a>
        <a class={`chip${activeKind === 'news' ? ' is-on' : ''}`} href="/news?kind=news" aria-current={activeKind === 'news' ? 'true' : undefined}>News</a>
        <a class={`chip${activeKind === 'patch' ? ' is-on' : ''}`} href="/patch-notes" aria-current={activeKind === 'patch' ? 'true' : undefined}>Patch notes</a>
      </nav>
      {error && <Panel><p class="error">Could not load the news.</p></Panel>}
      {!error && !data && <Panel><p class="muted">Loading...</p></Panel>}
      {data && data.posts.length === 0 && <Panel><Empty>Nothing posted yet.</Empty></Panel>}
      {data && data.posts.length > 0 && (
        <ol class="news__list">
          {data.posts.map((p) => (
            <li key={p.id}>
              <Panel class="news__item">
                <Meta post={p} />
                <h3 class="news__title"><a href={`/news/${p.id}`}>{p.title}</a></h3>
                {p.excerpt && <p class="news__excerpt">{localizeDiscordTimes(p.excerpt)}</p>}
              </Panel>
            </li>
          ))}
        </ol>
      )}
      {data && data.pages > 1 && (
        <nav class="news__pager" aria-label="Pages">
          {page > 1 && <a class="chip" href={pageHref(page - 1)}>Newer</a>}
          <span class="muted">Page {page} of {data.pages}</span>
          {page < data.pages && <a class="chip" href={pageHref(page + 1)}>Older</a>}
        </nav>
      )}
    </div>
  );
}

/** /patch-notes: the hand-written patch notes only. */
export function PatchNotes() {
  return <News kind="patch" />;
}

/** /news/:id: one post in full. */
export function NewsPostPage({ id }: { id?: string }) {
  const n = Number(id);
  const { data, error } = useFetch((s) => newsApi.post(n, s), [n]);
  if (error) {
    const missing = error instanceof ApiError && error.status === 404;
    return (
      <div class="page page--news">
        <PageHeader eyebrow="News" title={missing ? 'Post not found' : 'Could not load this post'} />
        <Panel>
          <p class="muted">{missing ? 'That post does not exist, or it was taken down.' : 'Try again in a moment.'}</p>
          <a class="chip" href="/news">All news</a>
        </Panel>
      </div>
    );
  }
  if (!data) return <div class="page page--news"><Panel><p class="muted">Loading...</p></Panel></div>;
  const p = data.post;
  return (
    <div class="page page--news">
      <PageHeader eyebrow={NEWS_KIND_LABEL[p.kind]} title={p.title} />
      <article class="news__post">
        <Meta post={p} />
        <Panel>
          <RichText text={p.body} max={NEWS_BODY_MAX} class="news__body" />
        </Panel>
      </article>
      <p><a class="chip" href="/news">All news</a></p>
    </div>
  );
}

export default News;
