'use client';

import ReportProblem from '@/components/ReportProblem';
import Translate from '@/components/Translate';
import { t } from '@/lib/i18n';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { tutorialPath } from '@/lib/appPaths';
import type { CardRank } from '@/types/game';
import GuideCard from './GuideCard';
import { getChapters } from './chapters';
import { frames } from './cardPoses';
import styles from './Guide.module.css';

export default function TableGuide({ onPlay, playLabel, playDisabled, playError }: {
  onPlay: () => void;
  playLabel: ReactNode;
  playDisabled: boolean;
  playError: string;
}) {
  const [active, setActive] = useState(0);
  const section = useRef<HTMLElement>(null);
  const steps = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const chapters = getChapters();
  const chapter = chapters[active];

  useEffect(() => {
    const guide = section.current;
    const list = steps.current;
    const cards = stage.current;
    if (!guide || !list || !cards || !window.ResizeObserver || !window.IntersectionObserver) return;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    const compact = window.matchMedia('(max-width: 760px)');
    let draw: typeof import('./animateDeal').animateDeal | undefined;
    let scheduled = 0;
    let disposed = false;
    let near = false;
    let centers: number[] = [];

    function _update() {
      scheduled = 0;
      if (!list || !cards || !centers.length) return;
      const y = window.innerHeight * (compact.matches ? 0.69 : 0.5) - list.getBoundingClientRect().top;
      const next = centers.findIndex(center => center > y);
      let progress = 0;
      if (next === -1) progress = centers.length - 1;
      else if (next > 0) progress = next - 1 + (y - centers[next - 1]) / (centers[next] - centers[next - 1]);
      const index = Math.round(progress);
      setActive(index);
      if (draw) draw(cards, reduced.matches ? index : progress);
    }

    function _schedule() {
      if (near && !scheduled) scheduled = window.requestAnimationFrame(_update);
    }
    function _measure() {
      const top = list!.getBoundingClientRect().top;
      centers = Array.from(list!.children, (el) => {
        const rect = el.getBoundingClientRect();
        return rect.top - top + rect.height / 2;
      });
      _schedule();
    }

    const resize = new ResizeObserver(_measure);
    resize.observe(list);
    resize.observe(cards);
    const visibility = new IntersectionObserver(([entry]) => {
      near = entry.isIntersecting;
      if (!near) return;
      _measure();
      if (!draw) {
        import('./animateDeal').then(module => {
          if (disposed) return;
          draw = module.animateDeal;
          _schedule();
        }).catch(() => {});
      }
    }, { rootMargin: '200px' });
    visibility.observe(guide);
    window.addEventListener('scroll', _schedule, { passive: true });
    window.addEventListener('resize', _measure);
    reduced.addEventListener('change', _schedule);
    return () => {
      disposed = true;
      window.cancelAnimationFrame(scheduled);
      resize.disconnect();
      visibility.disconnect();
      window.removeEventListener('scroll', _schedule);
      window.removeEventListener('resize', _measure);
      reduced.removeEventListener('change', _schedule);
    };
  }, []);

  return (
    <>
      <section ref={section} className={styles.guide} aria-label={t('guide.howToPlayLiterature')}>
        <figure className={styles.sticky}>
          <div className={styles.plate} data-scene={active}>
            <div className={styles.cards} ref={stage} aria-hidden="true">
              {frames[active].map((pose, i) => (
                <div className={styles.mover} key={i} style={{
                  '--x': `${pose.x}%`, '--y': `${pose.y}%`, '--angle': `${pose.angle}deg`,
                  '--flip': `${pose.flip}deg`, '--scale': pose.scale, '--alpha': pose.opacity,
                } as React.CSSProperties}>
                  <GuideCard rank={(i + 1) as CardRank} />
                </div>
              ))}
            </div>
            <div className={styles.labels} key={active} aria-hidden="true">
              {chapter.labels.map(([label, x, y]) => (
                <span key={label} style={{ left: `${x}%`, top: `${y}%` }}>{label}</span>
              ))}
            </div>
          </div>
          <figcaption className={styles.caption}>
            <span>{chapter.caption}</span>
            <nav aria-label={t('guide.guideChapters')}>
              {active > 0 && <a href={`#lesson-${active}`} aria-label={t('guide.previousChapter')}>←</a>}
              <span>{t('guide.chapterProgress', { current: String(active + 1).padStart(2, '0'), total: chapters.length })}</span>
              <a href={active === 9 ? '#full-tutorial' : `#lesson-${active + 2}`} aria-label={active === 9 ? t('guide.goToTutorial') : t('guide.nextChapter')}>→</a>
            </nav>
          </figcaption>
        </figure>
        <div className={styles.steps} ref={steps}>
          {chapters.map((step, i) => (
            <article key={i} id={`lesson-${i + 1}`} className={styles.step} tabIndex={-1}>
              <div>
                <div className={styles.index}><Translate i18nKey="guide.chapterIndex" values={{ number: String(i + 1).padStart(2, '0') }} components={{ separator: <span /> }} /></div>
                <h2>{step.title}</h2>
                <p>{step.copy}</p>
              </div>
            </article>
          ))}
        </div>
      </section>
      <footer id="full-tutorial" className={styles.footer}>
        <div>
          <h2>{t('guide.tryAPracticeHand')}</h2>
          <a href={tutorialPath()}>{t('guide.startTheTutorial')} <span aria-hidden="true">↗</span></a>
          <small>{t('guide.learnToAskAndDeclareInUnder')}</small>
        </div>
        <div>
          <h2>{t('guide.theEasiestWayToLearnIsTo')}</h2>
          <button type="button" disabled={playDisabled} onClick={onPlay}>{playLabel}</button>
          <small>{t('guide.youAndFiveBotsAtAPrivate')}</small>
          {/* The alert is at the top of the page. */}
          {playError && <p>{playError}</p>}
        </div>
        <p className={styles.policyLinks}>
          <ReportProblem path="/" />
          <a href="/privacy.html" hrefLang="en">{t('app.privacyPolicy')}</a>
          <a href="/terms.html" hrefLang="en">{t('app.termsOfService')}</a>
        </p>
      </footer>
    </>
  );
}
